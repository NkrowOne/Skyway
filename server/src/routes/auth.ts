import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  clearAuthCookie,
  clearLoginFailures,
  currentUser,
  loginBlocked,
  recordLoginFailure,
  requireSession,
  setAuthCookie,
  signToken,
} from '../auth';
import { audit } from '../audit';
import { cerrarSesionesDeCorreo } from '../cuentanubimio';
import { countUsers, createUser, getUser, getUserByEmail, getWorkspace, revocarCredencialesDeUsuario, updateUserPassword } from '../db';
import { PASSWORD_MAX, PASSWORD_MIN, lookupPasswordLink, redeemPasswordLink } from '../passwordlinks';
import { rateLimit } from '../ratelimit';
import { UserRow } from '../types';
import { decoyPasswordHash, hashPasswordAsync, verifyPasswordAsync } from '../util';

const credentialsSchema = z.object({
  email: z.string().email('Email inválido'),
  password: z.string().min(8, 'La contraseña debe tener al menos 8 caracteres'),
});

/** Vista pública del usuario para la sesión: incluye su workspace (owner/member). */
function publicUser(user: UserRow) {
  const workspace = user.workspace_id ? getWorkspace(user.workspace_id) : undefined;
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    workspaceId: user.workspace_id,
    workspaceName: workspace?.name ?? null,
  };
}

/**
 * Límite de las rutas públicas de los enlaces de contraseña, por IP: el token
 * tiene 256 bits, pero sin tope un bucle podría tantear sin coste.
 */
const limiteEnlaces = rateLimit({ max: 20, windowMs: 15 * 60_000, key: (req) => `pwl:${req.ip}`, code: 'rate_limited' });

/** Misma respuesta para un enlace que no existe, ya usado, caducado o de un administrador (sin enumeración). */
const ENLACE_NO_VALIDO = { error: 'El enlace no es válido o ha caducado. Solicita uno nuevo.', code: 'invalid_link' };

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // Enlace para crear o restablecer la contraseña (invitación o restablecimiento).
  app.get('/api/auth/password-link/:token', { preHandler: limiteEnlaces }, async (req, reply) => {
    const { token } = req.params as { token: string };
    const found = lookupPasswordLink(token);
    if (!found) return reply.code(404).send(ENLACE_NO_VALIDO);
    return { valid: true, email: found.user.email, purpose: found.purpose };
  });

  app.post('/api/auth/password-link/:token', { preHandler: limiteEnlaces }, async (req, reply) => {
    const { token } = req.params as { token: string };
    const parsed = z
      .object({
        password: z
          .string()
          .min(PASSWORD_MIN, `La contraseña debe tener al menos ${PASSWORD_MIN} caracteres.`)
          .max(PASSWORD_MAX, `La contraseña no puede superar los ${PASSWORD_MAX} caracteres.`),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
    // Antes del hash (caro) se descarta lo que no puede ser un enlace vigente.
    if (!lookupPasswordLink(token)) return reply.code(404).send(ENLACE_NO_VALIDO);
    const passwordHash = await hashPasswordAsync(parsed.data.password);
    const r = redeemPasswordLink(token, passwordHash);
    if (!r) return reply.code(404).send(ENLACE_NO_VALIDO);
    audit(
      req,
      'password_link_redeemed',
      { type: 'user', id: r.user.id, detail: `${r.purpose === 'invite' ? 'invitación' : 'restablecimiento'}: ${r.revocadas.tokens} tokens y ${r.revocadas.llaves} llaves de acceso revocados` },
      r.user.email,
    );
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => {
    const needsSetup = countUsers() === 0;
    const user = currentUser(req);
    return {
      needsSetup,
      user: user ? publicUser(user) : null,
    };
  });

  app.post('/api/auth/setup', async (req, reply) => {
    if (countUsers() > 0) {
      return reply.code(403).send({ error: 'Skyway ya está configurado' });
    }
    const body = credentialsSchema.parse(req.body);
    const passwordHash = await hashPasswordAsync(body.password);
    // Se vuelve a comprobar tras el `await`: dos peticiones de setup simultáneas
    // pasaban ambas la guarda de arriba y creaban dos administradores.
    if (countUsers() > 0) {
      return reply.code(403).send({ error: 'Skyway ya está configurado' });
    }
    // El primer usuario es siempre el administrador del servidor.
    const user = createUser(body.email.toLowerCase(), passwordHash, 'admin');
    setAuthCookie(reply, signToken(user.id), req.protocol === 'https');
    audit(req, 'setup', { type: 'user', id: user.id, detail: user.email }, user.email);
    return { user: publicUser(user) };
  });

  app.post('/api/auth/login', async (req, reply) => {
    if (loginBlocked(req.ip)) {
      audit(req, 'login_blocked', { type: 'ip', id: req.ip });
      return reply.code(429).send({ error: 'Demasiados intentos fallidos. Espera 15 minutos.' });
    }
    const body = credentialsSchema.parse(req.body);
    const user = getUserByEmail(body.email.toLowerCase());
    // Sin usuario se verifica igualmente contra un hash señuelo: así la respuesta
    // tarda lo mismo exista o no el email y el tiempo no delata qué cuentas hay.
    const ok = await verifyPasswordAsync(body.password, user?.password_hash ?? decoyPasswordHash());
    if (!user || !ok) {
      recordLoginFailure(req.ip);
      audit(req, 'login_failed', { type: 'user', id: body.email.toLowerCase() });
      return reply.code(401).send({ error: 'Credenciales incorrectas' });
    }
    clearLoginFailures(req.ip);
    setAuthCookie(reply, signToken(user.id), req.protocol === 'https');
    audit(req, 'login', { type: 'user', id: user.id, detail: user.email }, user.email);
    return { user: publicUser(user) };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const user = currentUser(req);
    audit(req, 'logout');
    clearAuthCookie(reply);
    // Cuenta única: lo que se abrió en el correo con esta cuenta se cierra con
    // ella. Espera como mucho unos segundos y nunca impide salir.
    if (user && req.authMethod === 'cookie') await cerrarSesionesDeCorreo(user.email);
    return { ok: true };
  });

  app.register(async (secured) => {
    // Cambiar contraseña exige sesión de navegador, no un token de API.
    secured.addHook('preHandler', requireSession);

    secured.post('/api/auth/password', async (req, reply) => {
      const body = z
        .object({
          current: z.string().min(1, 'Contraseña actual requerida'),
          next: z.string().min(8, 'La nueva contraseña debe tener al menos 8 caracteres'),
          // Opcional y desmarcado por defecto: revocar los tokens rompería sin
          // aviso las automatizaciones de quien solo cambia su contraseña.
          revocarAccesos: z.boolean().optional(),
        })
        .parse(req.body);
      const user = currentUser(req)!;
      if (!(await verifyPasswordAsync(body.current, user.password_hash))) {
        return reply.code(401).send({ error: 'La contraseña actual no es correcta' });
      }
      const nextHash = await hashPasswordAsync(body.next);
      // La cuenta pudo borrarse mientras se calculaba el hash.
      if (!getUser(user.id)) return reply.code(401).send({ error: 'No autenticado' });
      updateUserPassword(user.id, nextHash);
      // El bump de epoch invalida las cookies previas; renovamos la del solicitante.
      setAuthCookie(reply, signToken(user.id), req.protocol === 'https');
      audit(req, 'password_changed', { type: 'user', id: user.id });
      // Las demás sesiones de Skyway acaban de caducar: las del correo abiertas
      // con la cuenta, también (sin esperar a Mailway).
      void cerrarSesionesDeCorreo(user.email);
      if (body.revocarAccesos) {
        const revocadas = revocarCredencialesDeUsuario(user.id);
        audit(req, 'user_credentials_revoked', {
          type: 'user',
          id: user.id,
          detail: `${revocadas.tokens} tokens y ${revocadas.llaves} llaves de acceso`,
        });
        return { ok: true, revocadas };
      }
      return { ok: true };
    });
  });
}
