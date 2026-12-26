import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  clearAuthCookie,
  clearLoginFailures,
  currentUser,
  loginBlocked,
  recordLoginFailure,
  requireSession,
  revokeCurrentBrowserSession,
  setAuthCookie,
  signToken,
} from '../auth';
import { codigoAlEntrar, entrarConCodigo, equiposRecordados, olvidarEquipos, reenviarCodigoAlEntrar } from '../accesopanel';
import { audit } from '../audit';
import { brandName, canSendMail, saludoCorreo, sendBrandMail } from '../brandmail';
import { claveIp } from '../claveip';
import { codigoParaContrasena, comprobarCodigoSeguridad, movilParaCodigos } from '../codigoseguridad';
import { cerrarSesionesDeCorreo } from '../cuentanubimio';
import { countUsers, createUser, getUser, getUserByEmail, getWorkspace, revocarCredencialesDeUsuario, updateUserPassword } from '../db';
import {
  PASSWORD_MAX,
  PASSWORD_MIN,
  PasswordLinkError,
  assertPasswordLinkPossible,
  lookupPasswordLink,
  redeemPasswordLink,
  reservarEnlacePropio,
  sendPasswordLink,
} from '../passwordlinks';
import { rateLimit } from '../ratelimit';
import {
  buscarCodigoVigente,
  canjearCodigoRecuperacion,
  eliminarCodigosRecuperacion,
  generarCodigosRecuperacion,
  resumenCodigosRecuperacion,
} from '../recoverycodes';
import { skywayPublicUrl } from '../sso';
import { UserRow } from '../types';
import { SmsError } from '../verificacionmovil';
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

/** Quién hace la petición: `GET /api/auth/me` y la página del panel (`sesioninicial.ts`). */
export function estadoDeSesion(req: FastifyRequest) {
  const needsSetup = countUsers() === 0;
  const user = currentUser(req);
  return {
    needsSetup,
    user: user ? publicUser(user) : null,
    // Solo si la pantalla de acceso puede ofrecer «recibir un enlace»: no
    // dice nada de ninguna cuenta, solo si hay correo y URL pública.
    recuperacion: { enlacePorCorreo: canSendMail() && Boolean(skywayPublicUrl()) },
  };
}

/**
 * Límite de las rutas públicas de los enlaces de contraseña, por IP: el token
 * tiene 256 bits, pero sin tope un bucle podría tantear sin coste.
 */
const limiteEnlaces = rateLimit({ max: 20, windowMs: 15 * 60_000, key: (req) => `pwl:${claveIp(req.ip)}`, code: 'rate_limited' });

/** Misma respuesta para un enlace que no existe, ya usado, caducado o de un administrador (sin enumeración). */
const ENLACE_NO_VALIDO = { error: 'El enlace no es válido o ha caducado. Solicita uno nuevo.', code: 'invalid_link' };

/** Misma respuesta para correo inexistente y para código incorrecto, usado o de otra cuenta. */
const RECUPERACION_NO_VALIDA = { error: 'El correo o el código de recuperación no son correctos.', code: 'invalid_recovery' };

const passwordSchema = z
  .string()
  .min(PASSWORD_MIN, `La contraseña debe tener al menos ${PASSWORD_MIN} caracteres.`)
  .max(PASSWORD_MAX, `La contraseña no puede superar los ${PASSWORD_MAX} caracteres.`);

/**
 * Generar códigos exige la contraseña actual: sin tope, una sesión robada
 * podría usar la ruta para tantearla. Va por usuario (la ruta exige sesión).
 */
const limiteGenerarCodigos = rateLimit({ max: 10, windowMs: 15 * 60_000, code: 'rate_limited' });

/**
 * Enlaces pedidos por uno mismo, por IP: además del freno por cuenta de
 * `reservarEnlacePropio`, que nadie pueda recorrer una lista de correos.
 */
const limiteEnlacePropio = rateLimit({ max: 5, windowMs: 15 * 60_000, key: (req) => `rcl:${claveIp(req.ip)}`, code: 'rate_limited' });

const limiteReenvio = rateLimit({ max: 10, windowMs: 15 * 60_000, key: (req) => `lcr:${claveIp(req.ip)}`, code: 'rate_limited' });

function falloDeCodigo(reply: FastifyReply, err: unknown) {
  if (err instanceof SmsError) return reply.code(err.status).send({ error: err.message, code: err.code });
  throw err;
}

/**
 * Aviso a la persona de que se ha usado un código: si no ha sido ella, es lo
 * único que le dice que alguien tiene sus códigos. Nunca lanza ni retrasa la
 * respuesta; a un administrador también se le envía (es un aviso, no un enlace).
 */
function avisarRecuperacion(user: UserRow, remaining: number): void {
  if (!canSendMail()) return;
  const marca = brandName();
  void sendBrandMail({
    to: user.email,
    kind: 'password',
    workspaceId: user.workspace_id ?? null,
    subject: `Acceso a tu cuenta recuperado · ${marca}`,
    heading: 'Acceso a tu cuenta recuperado',
    label: 'Seguridad',
    preheader: 'Aviso de seguridad: se ha cambiado tu contraseña con un código de recuperación.',
    paragraphs: [
      saludoCorreo(user.workspace_id ? getWorkspace(user.workspace_id)?.name : null),
      'Se ha cambiado la contraseña de tu cuenta con un código de recuperación y se han cerrado las demás sesiones.',
      remaining === 1 ? 'Te queda 1 código de recuperación sin usar.' : `Te quedan ${remaining} códigos de recuperación sin usar.`,
      '**Si no has sido tú**, recupera el acceso con otro de tus códigos o avisa a quien administra el servicio. Después, genera códigos nuevos en «Mi perfil» y revisa tus llaves de acceso y tokens de API.',
    ],
    details: [{ label: 'Usuario', value: user.email }],
  }).catch(() => undefined);
}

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
      .object({ password: passwordSchema, codigo: z.string().trim().regex(/^\d{6}$/, 'Escribe las 6 cifras del código.').optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
    // Antes del hash (caro) se descarta lo que no puede ser un enlace vigente.
    const enlace = lookupPasswordLink(token);
    if (!enlace) return reply.code(404).send(ENLACE_NO_VALIDO);
    // Con el móvil verificado, el enlace del correo no basta: quien tuviera el buzón se quedaría con la cuenta.
    const ws = enlace.user.workspace_id ? getWorkspace(enlace.user.workspace_id) : undefined;
    const conCodigo = !!ws && !!movilParaCodigos(ws.id, enlace.user.id);
    try {
      if (conCodigo && !parsed.data.codigo) {
        const codigo = await codigoParaContrasena(enlace.user, ws, 'contrasena');
        if (codigo) {
          audit(req, 'password_link_codigo', { type: 'user', id: enlace.user.id, detail: codigo.canal }, enlace.user.email);
          return { codigo };
        }
      }
      if (conCodigo && parsed.data.codigo) comprobarCodigoSeguridad(enlace.user, 'contrasena', parsed.data.codigo);
    } catch (err) {
      return falloDeCodigo(reply, err);
    }
    const passwordHash = await hashPasswordAsync(parsed.data.password);
    const r = redeemPasswordLink(token, passwordHash);
    if (!r) return reply.code(404).send(ENLACE_NO_VALIDO);
    audit(
      req,
      'password_link_redeemed',
      { type: 'user', id: r.user.id, detail: `${r.purpose === 'invite' ? 'invitación' : 'restablecimiento'}${conCodigo ? ' con código' : ''}: ${r.revocadas.tokens} tokens, ${r.revocadas.llaves} llaves de acceso y ${r.revocadas.codigos} códigos de recuperación revocados` },
      r.user.email,
    );
    await cerrarSesionesDeCorreo(r.user.email);
    // Ha demostrado las dos cosas que pide el acceso: sin esto, recibiría otro SMS un momento después.
    if (conCodigo) setAuthCookie(reply, signToken(r.user.id), req.protocol === 'https');
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => estadoDeSesion(req));

  // Recuperar el acceso con un código de recuperación (cualquier cuenta, también administración).
  app.post('/api/auth/recover', async (req, reply) => {
    if (loginBlocked(req.ip)) {
      audit(req, 'login_blocked', { type: 'ip', id: req.ip });
      return reply.code(429).send({ error: 'Demasiados intentos fallidos. Espera 15 minutos.' });
    }
    const parsed = z
      .object({
        email: z.string().max(254, 'Email inválido').email('Email inválido'),
        code: z.string().min(8, 'El código de recuperación no es válido.').max(40, 'El código de recuperación no es válido.'),
        password: passwordSchema,
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
    const email = parsed.data.email.toLowerCase();
    // Solo frena la IP (el mismo tope del inicio de sesión), nunca la cuenta:
    // un bloqueo por correo dejaría que cualquiera le cerrase esta vía a otro.
    const fallo = () => {
      recordLoginFailure(req.ip);
      audit(req, 'recovery_failed', { type: 'user', id: email });
      return reply.code(401).send(RECUPERACION_NO_VALIDA);
    };
    const user = getUserByEmail(email);
    // El hash de la contraseña (caro) va después de validar el código, en
    // todos los casos: así el tiempo no distingue una cuenta inexistente.
    const codeId = buscarCodigoVigente(user, parsed.data.code);
    if (!user || !codeId) return fallo();
    const passwordHash = await hashPasswordAsync(parsed.data.password);
    // Consumo atómico: si otro canje lo usó mientras se calculaba el hash, falla.
    const r = canjearCodigoRecuperacion(user.id, codeId, passwordHash);
    if (!r) return fallo();
    clearLoginFailures(req.ip);
    // La contraseña ha cambiado y las sesiones de Skyway han caducado (epoch):
    // las del correo abiertas con la cuenta, también.
    void cerrarSesionesDeCorreo(r.user.email);
    audit(req, 'recovery_code_used', { type: 'user', id: r.user.id, detail: `quedan ${r.remaining} códigos` }, r.user.email);
    setAuthCookie(reply, signToken(r.user.id), req.protocol === 'https');
    avisarRecuperacion(r.user, r.remaining);
    return { user: publicUser(r.user), remaining: r.remaining };
  });

  // Enlace de restablecimiento pedido por la propia persona (nunca para un administrador).
  app.post('/api/auth/recovery-link', { preHandler: limiteEnlacePropio }, async (req, reply) => {
    const parsed = z.object({ email: z.string().max(254, 'Email inválido').email('Email inválido') }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
    const user = getUserByEmail(parsed.data.email.toLowerCase());
    // Siempre la misma respuesta, sin esperar al envío: ni el cuerpo ni el
    // tiempo dicen si la cuenta existe, si es de administración o si hay correo.
    if (!user || user.role === 'admin' || !canSendMail()) return { ok: true };
    try {
      assertPasswordLinkPossible(user);
    } catch (err) {
      if (err instanceof PasswordLinkError) return { ok: true };
      throw err;
    }
    // El freno por cuenta va antes de crear el enlace: crear uno anula el vigente.
    if (!reservarEnlacePropio(user.id)) return { ok: true };
    audit(req, 'password_link_requested', { type: 'user', id: user.id }, user.email);
    void sendPasswordLink(user, 'reset', null)
      .then((r) => {
        if (!r.sent) req.log.warn({ userId: user.id, motivo: r.error }, 'No se ha podido enviar el enlace de restablecimiento');
      })
      .catch((err: unknown) => {
        // Sin el token ni la URL: solo el tipo de fallo.
        const motivo = err instanceof PasswordLinkError ? err.code : err instanceof Error ? err.name : 'desconocido';
        req.log.warn({ userId: user.id, motivo }, 'No se ha podido enviar el enlace de restablecimiento');
      });
    return { ok: true };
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
    try {
      const codigo = await codigoAlEntrar(req, user);
      if (codigo) {
        audit(req, 'login_codigo', { type: 'user', id: user.id, detail: codigo.canal }, user.email);
        return { codigo };
      }
    } catch (err) {
      return falloDeCodigo(reply, err);
    }
    setAuthCookie(reply, signToken(user.id), req.protocol === 'https');
    audit(req, 'login', { type: 'user', id: user.id, detail: user.email }, user.email);
    return { user: publicUser(user) };
  });

  // Segundo paso, solo si el primero ha devuelto `codigo` (ver `accesopanel.ts`).
  app.post('/api/auth/login/codigo', async (req, reply) => {
    if (loginBlocked(req.ip)) {
      audit(req, 'login_blocked', { type: 'ip', id: req.ip });
      return reply.code(429).send({ error: 'Demasiados intentos fallidos. Espera 15 minutos.' });
    }
    const parsed = z
      .object({ solicitud: z.string().max(300), codigo: z.string().trim().regex(/^\d{6}$/, 'Escribe las 6 cifras del código.'), recordar: z.boolean().default(false) })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
    try {
      const user = entrarConCodigo(req, reply, parsed.data.solicitud, parsed.data.codigo, parsed.data.recordar);
      setAuthCookie(reply, signToken(user.id), req.protocol === 'https');
      audit(req, 'login', { type: 'user', id: user.id, detail: `${user.email}, con código${parsed.data.recordar ? ' y equipo recordado' : ''}` }, user.email);
      return { user: publicUser(user) };
    } catch (err) {
      if (err instanceof SmsError && err.code === 'codigo_incorrecto') recordLoginFailure(req.ip);
      return falloDeCodigo(reply, err);
    }
  });

  app.post('/api/auth/login/reenviar', { preHandler: limiteReenvio }, async (req, reply) => {
    const parsed = z.object({ solicitud: z.string().max(300) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
    try {
      return { codigo: await reenviarCodigoAlEntrar(parsed.data.solicitud) };
    } catch (err) {
      return falloDeCodigo(reply, err);
    }
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const user = currentUser(req);
    audit(req, 'logout');
    revokeCurrentBrowserSession(req);
    clearAuthCookie(reply);
    // Cuenta única: lo que se abrió en el correo con esta cuenta se cierra con
    // ella. Espera como mucho unos segundos y nunca impide salir.
    if (user && req.authMethod === 'cookie') await cerrarSesionesDeCorreo(user.email);
    return { ok: true };
  });

  app.register(async (secured) => {
    // Cambiar contraseña exige sesión de navegador, no un token de API.
    secured.addHook('preHandler', requireSession);

    secured.get('/api/auth/equipos', async (req) => ({ total: equiposRecordados(currentUser(req)!) }));
    secured.delete('/api/auth/equipos', async (req) => {
      const user = currentUser(req)!;
      const total = olvidarEquipos(user.id);
      audit(req, 'equipos_olvidados', { type: 'user', id: user.id, detail: `${total}` });
      return { ok: true };
    });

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
          detail: `${revocadas.tokens} tokens, ${revocadas.llaves} llaves de acceso y ${revocadas.codigos} códigos de recuperación`,
        });
        return { ok: true, revocadas };
      }
      return { ok: true };
    });

    // Códigos de recuperación: solo con la sesión del navegador (el hook de arriba).
    secured.get('/api/auth/recovery-codes', async (req) => resumenCodigosRecuperacion(currentUser(req)!.id));

    secured.post('/api/auth/recovery-codes', { preHandler: limiteGenerarCodigos }, async (req, reply) => {
      const parsed = z.object({ current: z.string().min(1, 'Contraseña actual requerida').max(PASSWORD_MAX) }).safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
      const user = currentUser(req)!;
      if (!(await verifyPasswordAsync(parsed.data.current, user.password_hash))) {
        return reply.code(401).send({ error: 'La contraseña actual no es correcta' });
      }
      // La cuenta pudo eliminarse mientras se verificaba la contraseña.
      if (!getUser(user.id)) return reply.code(401).send({ error: 'No autenticado' });
      const r = generarCodigosRecuperacion(user.id);
      audit(req, 'recovery_codes_generated', { type: 'user', id: user.id, detail: `${r.codes.length} códigos` });
      return r;
    });

    secured.delete('/api/auth/recovery-codes', async (req) => {
      const user = currentUser(req)!;
      const n = eliminarCodigosRecuperacion(user.id);
      audit(req, 'recovery_codes_deleted', { type: 'user', id: user.id, detail: `${n} códigos` });
      return { ok: true };
    });
  });
}
