/**
 * El control del cliente sobre lo suyo desde el Área de clientes
 * (`/api/portal/accounts/:ws/*`): su alojamiento (estado, registro y reinicio),
 * sus dominios (registros DNS y código para llevárselos) y sus claves de
 * alojamiento.
 *
 * Mismas reglas que `routes/portalgestion.ts`: clave `skp_`, propietario
 * comprobado en cada petición, un id de otra cuenta responde 404 y las gestiones
 * se pueden desactivar en «Área de clientes». Dos cosas no se desactivan nunca:
 * revocar una clave y pedir el código para llevarse un dominio.
 */
import { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import { ZodError, z } from 'zod';
import { registroDeCuenta, reiniciarDeCuenta, servicioDeCuenta, serviciosDeCuenta } from '../alojamientocliente';
import {
  AlojamientoKeyRow,
  DIAS_CLAVE_ALOJAMIENTO,
  MAX_CLAVES_ALOJAMIENTO,
  clavesDeCuenta,
  crearClaveAlojamiento,
  getClaveAlojamiento,
  renovarClaveAlojamiento,
  revocarClaveAlojamiento,
} from '../alojamientoauth';
import { brandName, getPortalSettings, saludoCorreo, sendBrandMail } from '../brandmail';
import { estadoClave } from '../clavecerrada';
import { pedirCodigoTraslado } from '../codigotraslado';
import { DnsClienteError, crearRegistroCliente, dnsDeDominio, eliminarRegistroCliente, registroSchema } from '../dnscliente';
import { dominioConDns } from '../altaservidores';
import { DominioDeCuenta } from '../dnssec';
import { EMPRESAS_DOMINIO } from '../empresadominio';
import { portalAudit, portalAuth, portalError, requirePortalOwner, portalClient } from '../portalauth';
import { enTraslado } from '../trasladodns';
import { TrasladoError, cambiarCodigo, olvidarPreparado, pedirTraslado, prepararServidores, prepararTraslado, trasladosDeCuenta } from '../trasladoentrada';
import { dentroDelLimite, rateLimit } from '../ratelimit';
import { skywayPublicUrl } from '../sso';
import type { UserRow, WorkspaceRow } from '../types';
import { autoservicio, owners, parseBody, validationErrors } from './portalgestion';

const HORA_MS = 60 * 60_000;
const idDe = (params: unknown): string => (params as { id?: string }).id ?? '';

/** Por servicio y común a la pantalla y a la clave: reiniciar en bucle deja la web caída. */
export const limiteReinicios = rateLimit({
  max: 5,
  windowMs: HORA_MS,
  key: (req) => `reinicio:${idDe(req.params)}`,
  code: 'rate_limited',
  message: 'Este servicio se ha reiniciado varias veces en la última hora. Espera un rato y, si el problema continúa, escríbenos desde «Ayuda».',
});
const limiteRegistro = rateLimit({ max: 30, windowMs: 10 * 60_000, key: (req) => `registro:${req.portalWorkspace?.id ?? ''}`, code: 'rate_limited' });
const limiteDns = rateLimit({ max: 60, windowMs: HORA_MS, key: (req) => `dns:${req.portalWorkspace?.id ?? ''}`, code: 'rate_limited' });
const limiteTraslado = rateLimit({
  max: 3,
  windowMs: 24 * HORA_MS,
  key: (req) => `traslado:${idDe(req.params)}`,
  code: 'rate_limited',
  message: 'Ya has solicitado este código varias veces hoy. Revisa el correo del titular del dominio, también la carpeta de correo no deseado.',
});

const limiteTraer = rateLimit({ max: 5, windowMs: 24 * HORA_MS, key: (req) => `traer:${req.portalWorkspace?.id ?? ''}`, code: 'rate_limited' });

const limiteCodigo = rateLimit({ max: 10, windowMs: 24 * HORA_MS, key: (req) => `codigo:${req.portalWorkspace?.id ?? ''}`, code: 'rate_limited' });

/** Cada comprobación consulta el registro del dominio. */
const limitePreparar = rateLimit({ max: 30, windowMs: HORA_MS, key: (req) => `preparar:${req.portalWorkspace?.id ?? ''}`, code: 'rate_limited' });
/** El cliente vuelve a comprobarlo mientras cambia sus servidores: con su propio tope, no le impide empezar otro. */
const limiteServidores = rateLimit({ max: 30, windowMs: HORA_MS, key: (req) => `servidores:${req.portalWorkspace?.id ?? ''}`, code: 'rate_limited' });

const dominioSchema = z.string().trim().min(4).max(253);
const prepararSchema = z.object({ dominio: dominioSchema, empresa: z.enum([...EMPRESAS_DOMINIO, 'otra']).optional() }).strict();

/** Además de comprobarlo: un nombre que falta en la copia de sus registros, o que está completa. */
const servidoresSchema = z.object({ dominio: dominioSchema, nombre: z.string().trim().min(1).max(253).optional(), revisada: z.literal(true).optional() }).strict();

const codigoSchema = z.object({ dominio: dominioSchema, codigo: z.string().trim().max(200) }).strict();

const traerSchema = z
  .object({
    dominio: dominioSchema,
    // «¿Caduca en los próximos 45 días?», solo en un .es. `caduca`, de una web anterior, sigue valiendo.
    caducaPronto: z.boolean().optional(),
    caduca: z.string().date().optional(),
    codigo: z.string().trim().max(200).optional(),
    cuotaCents: z.number().int().min(0),
    // El titular tiene que ser el cliente (Legal): lo declara al pedirlo.
    titular: z.literal(true),
    // Un .com con sus servidores DNS ya preparados. Solo lo envía una web que conoce ese paso.
    guiado: z.boolean().optional(),
  })
  .strict();

const claveSchema = z
  .object({
    nombre: z.string().trim().min(1, 'Indica un nombre para la clave.').max(60, 'El nombre no puede superar los 60 caracteres.'),
    reiniciar: z.boolean().default(false),
    dias: z.number().refine((d) => (DIAS_CLAVE_ALOJAMIENTO as readonly number[]).includes(d), 'Elige una duración de la lista.').default(90),
  })
  .strict();
const confirmarSchema = z.object({ confirmar: z.string().trim().toLowerCase().max(253) }).strict();

function vistaClave(k: AlojamientoKeyRow) {
  return { id: k.id, nombre: k.name, prefijo: k.prefix, reiniciar: k.reiniciar === 1, estado: estadoClave(k), creada: k.created_at, caduca: k.expires_at, usada: k.last_used_at };
}

/** Si no la ha creado ninguno de ellos, lo sabrán. Sin el secreto. */
function avisarDeClave(ws: WorkspaceRow, user: UserRow, key: AlojamientoKeyRow, hecho: 'creado' | 'renovado'): void {
  const area = getPortalSettings().publicUrl;
  for (const o of owners(ws)) {
    void sendBrandMail({
      to: o.email,
      kind: 'access_alojamiento',
      workspaceId: ws.id,
      label: 'Seguridad',
      preheader: `Aviso de seguridad: se ha ${hecho} una clave de alojamiento en tu cuenta.`,
      subject: `Se ha ${hecho} una clave de alojamiento · ${brandName()}`,
      heading: `Se ha ${hecho} una clave de alojamiento`,
      paragraphs: [
        saludoCorreo(ws.name),
        `Se ha ${hecho} desde el Área de clientes. Permite consultar el estado de tus servicios${key.reiniciar ? ' y reiniciarlos' : ''}. Te avisamos por seguridad: el correo no incluye la clave.`,
        'Si no has sido tú ni nadie de tu equipo, **revócala desde el Área de clientes** y responde a este correo.',
      ],
      details: [
        { label: 'Cuenta', value: ws.name },
        { label: 'Nombre de la clave', value: key.name },
        { label: 'Clave', value: `${key.prefix}…` },
        { label: 'Persona', value: user.email },
      ],
      action: area ? { label: 'Revisar las claves', url: `${area}/clientes/claves` } : undefined,
    });
  }
}

export async function portalControlRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', portalAuth);
  app.addHook('preHandler', requirePortalOwner);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof TrasladoError) return portalError(reply, err.status, err.code, err.message, err.datos);
    if (err instanceof DnsClienteError) return portalError(reply, err.status, err.code, err.message);
    if (err instanceof ZodError) return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(err) });
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status < 500) return portalError(reply, status, status === 413 ? 'payload_too_large' : 'validation', 'La petición no es válida.');
    req.log.error(err);
    return portalError(reply, 500, 'internal', 'Se ha producido un error interno. Vuelve a intentarlo más tarde.');
  });

  // ---- Alojamiento ----

  const servicioNoExiste = (reply: FastifyReply) => portalError(reply, 404, 'service_not_found', 'El servicio no existe en esta cuenta.');

  app.get('/api/portal/accounts/:ws/servicios', async (req) => ({
    gestion: getPortalSettings().selfService.hosting,
    servicios: await serviciosDeCuenta(req.portalWorkspace!.id),
  }));

  app.post('/api/portal/accounts/:ws/servicios/:id/reiniciar', async (req, reply) => {
    if (!autoservicio(reply, 'hosting')) return reply;
    const ws = req.portalWorkspace!;
    const s = servicioDeCuenta(ws.id, idDe(req.params));
    if (!s) return servicioNoExiste(reply);
    if (!(await dentroDelLimite(req, reply, limiteReinicios))) return reply;
    // La auditoría del propio reinicio lleva a la persona, no «sistema».
    req.authActor = `${req.portalUser!.email} · portal:${req.portalKey?.name ?? ''}`;
    const no = await reiniciarDeCuenta(req, ws, s.project, s.service);
    if (no) return portalError(reply, no.status, no.code, no.error);
    portalAudit(req, 'portal_service_restarted', { type: 'workspace', id: ws.id, detail: s.service.name });
    return { ok: true };
  });

  app.get('/api/portal/accounts/:ws/servicios/:id/registro', async (req, reply) => {
    if (!autoservicio(reply, 'hosting')) return reply;
    const s = servicioDeCuenta(req.portalWorkspace!.id, idDe(req.params));
    if (!s) return servicioNoExiste(reply);
    if (!(await dentroDelLimite(req, reply, limiteRegistro))) return reply;
    const r = await registroDeCuenta(req, s.project, s.service);
    return 'error' in r ? portalError(reply, r.status, r.code, r.error) : r;
  });

  // ---- Claves de alojamiento ----

  app.get('/api/portal/accounts/:ws/claves-alojamiento', async (req) => ({
    gestion: getPortalSettings().selfService.hosting,
    max: MAX_CLAVES_ALOJAMIENTO,
    dias: DIAS_CLAVE_ALOJAMIENTO,
    // La dirección a la que llama el programa del cliente.
    url: skywayPublicUrl() || null,
    claves: clavesDeCuenta(req.portalWorkspace!.id).map(vistaClave),
  }));

  app.post('/api/portal/accounts/:ws/claves-alojamiento', async (req, reply) => {
    if (!autoservicio(reply, 'hosting')) return reply;
    const body = parseBody(claveSchema, req.body, reply);
    if (!body) return reply;
    const ws = req.portalWorkspace!;
    const user = req.portalUser!;
    const r = crearClaveAlojamiento({ workspaceId: ws.id, userId: user.id, name: body.nombre, reiniciar: body.reiniciar, dias: body.dias });
    if (!r) return portalError(reply, 409, 'hosting_key_limit', `La cuenta ya tiene ${MAX_CLAVES_ALOJAMIENTO} claves activas, que es el máximo. Revoca alguna antes de crear otra.`);
    portalAudit(req, 'portal_hosting_key_created', { type: 'workspace', id: ws.id, detail: `${r.key.name} (${r.key.prefix}…)` });
    avisarDeClave(ws, user, r.key, 'creado');
    reply.code(201);
    return { secreto: r.secret, clave: vistaClave(r.key) };
  });

  app.post('/api/portal/accounts/:ws/claves-alojamiento/:id/renovar', async (req, reply) => {
    if (!autoservicio(reply, 'hosting')) return reply;
    const ws = req.portalWorkspace!;
    const user = req.portalUser!;
    const k = getClaveAlojamiento(ws.id, idDe(req.params));
    if (!k) return portalError(reply, 404, 'hosting_key_not_found', 'La clave no existe.');
    // Una caducada no se renueva: volvería a contar y podría pasar del máximo.
    if (estadoClave(k) !== 'active') return portalError(reply, 409, 'hosting_key_inactive', 'Esta clave ya no está activa. Crea una nueva.');
    const r = renovarClaveAlojamiento(k, user.id);
    portalAudit(req, 'portal_hosting_key_renewed', { type: 'workspace', id: ws.id, detail: `${r.key.name} (${k.prefix}… → ${r.key.prefix}…)` });
    avisarDeClave(ws, user, r.key, 'renovado');
    return { secreto: r.secret, clave: vistaClave(r.key) };
  });

  // Sin `autoservicio`: ante una clave filtrada, el cliente siempre puede cortarla.
  app.delete('/api/portal/accounts/:ws/claves-alojamiento/:id', async (req, reply) => {
    const ws = req.portalWorkspace!;
    const k = getClaveAlojamiento(ws.id, idDe(req.params));
    if (!k) return portalError(reply, 404, 'hosting_key_not_found', 'La clave no existe.');
    if (!k.revoked_at) {
      revocarClaveAlojamiento(ws.id, k.id);
      portalAudit(req, 'portal_hosting_key_revoked', { type: 'workspace', id: ws.id, detail: `${k.name} (${k.prefix}…)` });
    }
    return { ok: true };
  });

  // ---- Dominios ----

  function dominioDe(reply: FastifyReply, wsId: string, params: unknown): DominioDeCuenta | null {
    const d = dominioConDns(wsId, idDe(params));
    if (!d) portalError(reply, 404, 'domain_not_found', 'El dominio no existe en esta cuenta.');
    return d ?? null;
  }

  app.get('/api/portal/accounts/:ws/dominios/:id/dns', async (req, reply) => {
    const d = dominioDe(reply, req.portalWorkspace!.id, req.params);
    if (!d || !(await dentroDelLimite(req, reply, limiteDns))) return reply;
    return { dominio: d.dominio, gestion: getPortalSettings().selfService.domains, ...(await dnsDeDominio(d.dominio, enTraslado(req.portalWorkspace!.id, d.id))) };
  });

  app.post('/api/portal/accounts/:ws/dominios/:id/dns', async (req, reply) => {
    if (!autoservicio(reply, 'domains')) return reply;
    const ws = req.portalWorkspace!;
    const d = dominioDe(reply, ws.id, req.params);
    if (!d) return reply;
    const body = parseBody(registroSchema, req.body, reply);
    if (!body || !(await dentroDelLimite(req, reply, limiteDns))) return reply;
    const registro = await crearRegistroCliente(d.dominio, body);
    portalAudit(req, 'portal_dns_created', { type: 'workspace', id: ws.id, detail: `${d.dominio}: ${registro.tipo} ${registro.nombre}` });
    reply.code(201);
    return { registro };
  });

  app.delete('/api/portal/accounts/:ws/dominios/:id/dns/:registro', async (req, reply) => {
    if (!autoservicio(reply, 'domains')) return reply;
    const ws = req.portalWorkspace!;
    const d = dominioDe(reply, ws.id, req.params);
    if (!d || !(await dentroDelLimite(req, reply, limiteDns))) return reply;
    const quitado = await eliminarRegistroCliente(d.dominio, (req.params as { registro: string }).registro, enTraslado(ws.id, d.id));
    if (!quitado) return portalError(reply, 404, 'dns_record_not_found', 'El registro ya no existe.');
    portalAudit(req, 'portal_dns_deleted', { type: 'workspace', id: ws.id, detail: `${d.dominio}: ${quitado.tipo} ${quitado.nombre}` });
    return { ok: true };
  });

  app.get('/api/portal/accounts/:ws/traslados', async (req) => ({ gestion: getPortalSettings().selfService.domains, ...trasladosDeCuenta(req.portalWorkspace!, req.portalUser!.email) }));

  // El primer paso de la guía: comprueba el dominio y recuerda en qué empresa está.
  app.post('/api/portal/accounts/:ws/traslados/preparar', async (req, reply) => {
    if (!autoservicio(reply, 'domains')) return reply;
    const ws = req.portalWorkspace!;
    const body = parseBody(prepararSchema, req.body, reply);
    if (!body || !(await dentroDelLimite(req, reply, limitePreparar))) return reply;
    return { preparado: await prepararTraslado(ws, body.dominio, req.portalUser!.email, body.empresa) };
  });

  // El segundo, solo en un .com: prepara sus servidores DNS y comprueba si ya los ha cambiado.
  app.post('/api/portal/accounts/:ws/traslados/servidores', async (req, reply) => {
    if (!autoservicio(reply, 'domains')) return reply;
    const body = parseBody(servidoresSchema, req.body, reply);
    if (!body || !(await dentroDelLimite(req, reply, limiteServidores))) return reply;
    return { preparado: await prepararServidores(req.portalWorkspace!, body.dominio, req.portalUser!.email, { nombre: body.nombre, revisada: body.revisada }) };
  });

  app.delete('/api/portal/accounts/:ws/traslados/preparar', async (req, reply) => {
    const body = parseBody(z.object({ dominio: dominioSchema }).strict(), req.body, reply);
    if (!body) return reply;
    return { ok: olvidarPreparado(req.portalWorkspace!, body.dominio) };
  });

  app.post('/api/portal/accounts/:ws/traslados', async (req, reply) => {
    if (!autoservicio(reply, 'domains')) return reply;
    const ws = req.portalWorkspace!;
    const body = parseBody(traerSchema, req.body, reply);
    if (!body || !(await dentroDelLimite(req, reply, limiteTraer))) return reply;
    const { ip, ua } = portalClient(req);
    const quien = { id: req.portalUser!.id, correo: req.portalUser!.email, nombre: ws.contact_name?.trim() || req.portalUser!.email, ip, ua };
    const t = await pedirTraslado(ws, { dominio: body.dominio, caducaPronto: body.caducaPronto, caducaMs: body.caduca ? Date.parse(body.caduca) : undefined, codigo: body.codigo, cuotaCents: body.cuotaCents, guiado: body.guiado }, quien);
    portalAudit(req, 'portal_domain_transfer_in', { type: 'workspace', id: ws.id, detail: `${t.dominio}: ${t.presupuesto ? 'con presupuesto' : 'pedido al registrador'}` });
    reply.code(201);
    return { traslado: t };
  });

  // El registro no ha aceptado el código: se envía otro para el mismo traslado. En un .com ya pagado, también el primero.
  app.post('/api/portal/accounts/:ws/traslados/codigo', async (req, reply) => {
    if (!autoservicio(reply, 'domains')) return reply;
    const ws = req.portalWorkspace!;
    const body = parseBody(codigoSchema, req.body, reply);
    if (!body || !(await dentroDelLimite(req, reply, limiteCodigo))) return reply;
    const t = await cambiarCodigo(ws, body.dominio, body.codigo, req.portalUser!.email);
    portalAudit(req, 'portal_domain_transfer_retry', { type: 'workspace', id: ws.id, detail: t.dominio });
    return { traslado: t };
  });

  // Sin `autoservicio`: el dominio es del cliente y el código no se retiene nunca (Legal).
  app.post('/api/portal/accounts/:ws/dominios/:id/codigo-traslado', async (req, reply) => {
    const ws = req.portalWorkspace!;
    const d = dominioDe(reply, ws.id, req.params);
    if (!d) return reply;
    const body = parseBody(confirmarSchema, req.body, reply);
    if (!body) return reply;
    if (body.confirmar !== d.dominio) return portalError(reply, 400, 'confirm_mismatch', 'Escribe el nombre del dominio tal como aparece para confirmarlo.');
    if (!(await dentroDelLimite(req, reply, limiteTraslado))) return reply;
    const r = await pedirCodigoTraslado(ws, d.id);
    if (!r) return portalError(reply, 404, 'domain_not_found', 'El dominio no existe en esta cuenta.');
    portalAudit(req, 'portal_domain_transfer_code', { type: 'workspace', id: ws.id, detail: `${d.dominio}: ${r.estado === 'enviado' ? 'enviado al titular' : 'en preparación'}` });
    return r;
  });
}
