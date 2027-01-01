/**
 * Correo a nivel de cuenta: lo que el cliente (Área de clientes) y el panel
 * gestionan del cliente de Mailway de una cuenta — buzones, alias, enlaces de
 * configuración — y su actividad.
 *
 * Modelo de seguridad: el token de Mailway de Skyway es de administración y lo
 * puede todo, así que la pertenencia es responsabilidad de Skyway. Antes de
 * tocar un buzón, alias o dominio se lee el resumen del cliente de ESA cuenta
 * (sin caché) y se comprueba que el id está en él; si no, se responde como si
 * no existiera (404), sin llamar a Mailway con el id ajeno.
 *
 * Las contraseñas de buzón las genera Skyway (aleatorias, 20 caracteres) y se
 * devuelven una sola vez: nunca se guardan, se auditan ni se registran.
 */
import crypto from 'crypto';
import { marcarBuzonEnUso } from './buzonenuso';
import { altaDeBuzonEnTurno, buzonesContratados, buzonesPorLlevar, llevarBuzonesContratados } from './buzonescontratados';
import { getMailwayLink, listWorkspaceProjects, trasGuardar } from './db';
import { finDeContrato } from './legal';
import { checkOwnedSummary, isRefError } from './mailconnect';
import {
  MailwayDomain,
  MailwayError,
  MailwayMailbox,
  MailwaySummary,
  PORTAL_MAILWAY_TIMEOUT_MS,
  cachedInfo,
  ensureClient,
  getClientByRefWithin,
  getSummary,
  mailwayConfigured,
  mailwayFetch,
  publicPanelUrl,
  safeHttpUrl,
  workspaceExternalRef,
} from './mailway';
import { workspaceClientName } from './mailwaycuentas';
import { WorkspaceRow } from './types';

// 15 s: basta para que recargar la página no pregunte dos veces a Mailway, y lo que se
// cambia en el panel de correo (un dominio, un buzón) se ve en el Área casi al momento.
const CACHE_MS = 15_000;
const CACHE_MAX = 1000;
/** Plazo de las escrituras: crear un buzón en el motor tarda más que leer. */
const WRITE_TIMEOUT_MS = 15_000;

/** Error con el código estable del contrato (`{ error, code }`). */
export class CuentaCorreoError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CuentaCorreoError';
  }
}

const noHabilitado = () => new CuentaCorreoError(404, 'mail_not_enabled', 'La cuenta no tiene correo contratado.');
const noDisponible = () =>
  new CuentaCorreoError(502, 'mail_unavailable', 'No se ha podido conectar con el correo en este momento. Vuelve a intentarlo más tarde.');
const buzonNoEncontrado = () => new CuentaCorreoError(404, 'mailbox_not_found', 'El buzón no existe.');
const aliasNoEncontrado = () => new CuentaCorreoError(404, 'alias_not_found', 'El alias no existe.');
const dominioNoEncontrado = () => new CuentaCorreoError(404, 'domain_not_found', 'El dominio no existe.');
const direccionReservada = () => new CuentaCorreoError(409, 'mail_reserved', 'Esa dirección está reservada. Elige otro nombre.');

/**
 * Parte local que Mailway reserva en cada dominio para la cuenta desde la que
 * envía los correos de configuración (`configuration@<dominio>`). No es un buzón
 * del cliente: Mailway no la lista, pero un buzón con ese nombre de antes de
 * reservarla sí aparecería. Skyway no la enseña ni deja tocarla.
 */
export const PARTE_LOCAL_RESERVADA = 'configuration';

/** La dirección (o parte local) es la reservada de Mailway. */
export function esDireccionReservada(direccion: string): boolean {
  return direccion.trim().toLowerCase().split('@')[0] === PARTE_LOCAL_RESERVADA;
}

/**
 * Códigos de Mailway que la persona puede corregir en el formulario: se
 * devuelven como `400 validation` con el mensaje de Mailway (pensado para el
 * usuario de un cliente).
 */
const VALIDACION_MAILWAY = new Set([
  'invalid_local_part',
  'alias_loop',
  'destination_other_client',
  'destination_not_found',
  'validation',
  'bad_request',
  'invalid_password',
]);

/** Traduce un error de Mailway a los códigos estables del contrato. */
export function traducirErrorMailway(err: unknown, noEncontrado: () => CuentaCorreoError = noDisponible): CuentaCorreoError {
  if (err instanceof CuentaCorreoError) return err;
  if (!(err instanceof MailwayError)) return noDisponible();
  if (err.kind === 'config') return noHabilitado();
  if (err.kind !== 'http') return noDisponible();
  const code = err.code ?? '';
  switch (code) {
    case 'plan_limit_reached':
      return new CuentaCorreoError(409, 'mail_limit', 'Se ha alcanzado el máximo del plan de correo. Solicita una ampliación.');
    case 'mailbox_exists':
    case 'alias_exists':
      return new CuentaCorreoError(409, 'mail_exists', 'Ya existe un buzón o un alias con esa dirección.');
    case 'domain_ownership_pending':
    case 'domain_migrating':
      return new CuentaCorreoError(
        409,
        'mail_domain_not_ready',
        code === 'domain_migrating'
          ? 'El dominio está en un cambio de dominio y no admite cambios en este momento.'
          : 'Es necesario verificar la propiedad del dominio antes de crear buzones o alias.',
      );
    case 'reserved_address':
      return new CuentaCorreoError(409, 'mail_reserved', 'Esa dirección está reservada. Elige otro nombre.');
    case 'client_suspended':
      return new CuentaCorreoError(409, 'mail_suspended', 'El correo de la cuenta está suspendido.');
    case 'engine_maintenance':
      return new CuentaCorreoError(503, 'mail_maintenance', 'El servidor de correo está en mantenimiento. Vuelve a intentarlo en unos minutos.');
    case 'mailbox_in_use':
      return new CuentaCorreoError(409, 'mail_in_use', 'El buzón se usa para enviar correos automáticos. Ponte en contacto con soporte para eliminarlo.');
  }
  if (err.status === 404) return noEncontrado();
  if (err.status === 400 && (VALIDACION_MAILWAY.has(code) || !code)) {
    return new CuentaCorreoError(400, 'validation', err.message.slice(0, 300) || 'Revisa los datos del formulario.');
  }
  return noDisponible();
}

// ---------- cliente de la cuenta ----------

/**
 * Cliente de correo vinculado en Skyway a algún proyecto de la cuenta, solo si
 * en Mailway lleva una referencia de ESA cuenta o de ese proyecto
 * (`acceptedClientRefs`, que comprueba `checkOwnedSummary`). El vínculo local
 * no basta: un proyecto movido de cuenta conserva el de la anterior, y uno
 * vinculado a mano puede apuntar al cliente de otra integración. Si Mailway no
 * responde, el fallo se propaga: sin comprobarlo, no hay cliente.
 */
export async function clienteLocalComprobado(workspaceId: string, timeoutMs = PORTAL_MAILWAY_TIMEOUT_MS): Promise<string | null> {
  for (const p of listWorkspaceProjects(workspaceId)) {
    const link = getMailwayLink(p.id);
    if (!link) continue;
    let summary: MailwaySummary;
    try {
      summary = await getSummary(link.client_id, { timeoutMs });
    } catch (err) {
      // Un cliente que ya no existe no es de nadie: se mira el siguiente vínculo.
      if (err instanceof MailwayError && err.status === 404) continue;
      throw err;
    }
    try {
      checkOwnedSummary(p, link, summary);
      return link.client_id;
    } catch (err) {
      if (!isRefError(err) && !(err instanceof MailwayError)) throw err;
    }
  }
  return null;
}

/**
 * Cliente de Mailway de la cuenta: el que lleva su referencia (la fuente de
 * verdad) y, si Mailway RESPONDE que no hay ninguno, el del vínculo local de sus
 * proyectos comprobado en Mailway (`clienteLocalComprobado`). Si Mailway no
 * responde, el fallo se propaga (502 `mail_unavailable`): «sin correo» solo es
 * verdad cuando Mailway lo ha dicho, y el vínculo local sin comprobar podría
 * ser el cliente de otra cuenta.
 */
async function clienteDeCuenta(workspaceId: string): Promise<string | null> {
  if (!mailwayConfigured()) return null;
  try {
    const c = await getClientByRefWithin(workspaceExternalRef(workspaceId), PORTAL_MAILWAY_TIMEOUT_MS);
    return c?.id ?? (await clienteLocalComprobado(workspaceId));
  } catch (err) {
    throw traducirErrorMailway(err);
  }
}

// ---------- vista ----------

export interface CuentaCorreoBuzon {
  id: string;
  email: string;
  displayName: string;
  usedBytes: number | null;
  quotaMb: number;
  status: 'active' | 'suspended';
}

export interface CuentaCorreoAlias {
  id: string;
  address: string;
  destinations: string[];
}

export type CuentaCorreoVista =
  | { enabled: false }
  | {
      enabled: true;
      panelUrl: string;
      webmailUrl: string;
      plan: string;
      canManage: boolean;
      /**
       * `canCreate`: Mailway admite buzones y alias en el dominio (propiedad
       * comprobada y sin un cambio de dominio que lo cierre), aunque le falten
       * registros DNS (`status: 'pending_dns'`).
       */
      domains: { id: string; domain: string; status: 'active' | 'pending_dns' | 'error'; canCreate: boolean }[];
      mailboxes: CuentaCorreoBuzon[];
      aliases: CuentaCorreoAlias[];
      limits: { maxMailboxes: number; maxDomains: number; maxAliases: number };
      usage: { mailboxes: number; aliases: number; domains: number };
    };

/** Estados de un cambio de dominio en los que el dominio nuevo todavía no admite altas (como en Mailway). */
const DESTINO_SIN_ALTAS = new Set(['preparando', 'listo', 'pasando', 'volviendo']);

/**
 * ¿Deja Mailway crear buzones y alias en el dominio? Sí con la propiedad
 * comprobada (un Mailway anterior a esa comprobación no manda el campo: se
 * decide por el estado) y si no es el dominio anterior de un cambio de dominio.
 */
export function admiteAltas(d: MailwayDomain): boolean {
  // Lo mismo que `assertAltasPermitidas` de Mailway: el dominio anterior de un
  // cambio no admite altas, y el nuevo tampoco hasta que se pasa a él.
  if (d.migracion && (d.migracion.rol === 'origen' || DESTINO_SIN_ALTAS.has(d.migracion.estado))) return false;
  return d.ownershipVerifiedAt === undefined ? d.status === 'active' : d.ownershipVerifiedAt !== null;
}

function vistaBuzon(m: MailwayMailbox): CuentaCorreoBuzon {
  return {
    id: m.id,
    email: m.email,
    displayName: m.displayName ?? '',
    usedBytes: typeof m.usedBytes === 'number' ? m.usedBytes : null,
    quotaMb: m.quotaMb,
    status: m.status === 'suspended' ? 'suspended' : 'active',
  };
}

interface AliasMailway {
  id?: unknown;
  email?: unknown;
  clientId?: unknown;
  domainId?: unknown;
  destinations?: unknown;
}

function vistaAlias(a: AliasMailway): CuentaCorreoAlias | null {
  if (typeof a.id !== 'string' || typeof a.email !== 'string') return null;
  const destinations = Array.isArray(a.destinations) ? a.destinations.filter((d): d is string => typeof d === 'string') : [];
  return { id: a.id, address: a.email, destinations };
}

/**
 * Alias del cliente. Mailway los lista por cliente con el token de
 * administración; además se comprueba el cliente (o el dominio) de cada uno,
 * por si un Mailway anterior ignorase el filtro.
 */
async function aliasesDe(clientId: string, summary: MailwaySummary, timeoutMs: number): Promise<CuentaCorreoAlias[]> {
  const res = await mailwayFetch<{ aliases?: AliasMailway[] }>(`/api/aliases?clientId=${encodeURIComponent(clientId)}`, { timeoutMs });
  const dominios = new Set(summary.domains.map((d) => d.id));
  return (Array.isArray(res.aliases) ? res.aliases : [])
    .filter((a) => (typeof a.clientId === 'string' ? a.clientId === clientId : typeof a.domainId === 'string' && dominios.has(a.domainId)))
    .map(vistaAlias)
    .filter((a): a is CuentaCorreoAlias => a !== null);
}

/**
 * Lleva a Mailway los buzones contratados de la cuenta. Lanza si Mailway no
 * responde. Sin cambios, o sin correo todavía, no hace nada.
 */
export async function enviarBuzonesContratados(workspaceId: string): Promise<void> {
  if (!buzonesPorLlevar(workspaceId)) return;
  const clientId = await clienteDeCuenta(workspaceId);
  if (clientId && (await llevarBuzonesContratados(workspaceId, clientId))) olvidarCorreoCuenta(workspaceId);
}

/** Igual, en segundo plano, al cambiar las cuotas de la cuenta. Lo que falle lo corrige la revisión (`buzonesContratadosTick`). */
export function programarBuzonesContratados(workspaceId: string): void {
  trasGuardar(() => {
    olvidarCorreoCuenta(workspaceId);
    void enviarBuzonesContratados(workspaceId).catch(() => undefined);
  });
}

/** El límite de buzones de la cuenta: el de su plan o, si es menor, los que tiene contratados. */
function limiteDeBuzones(workspaceId: string, delPlan: number): number {
  return Math.min(delPlan, buzonesContratados(workspaceId) ?? delPlan);
}

const vistaCache = new Map<string, { at: number; vista: CuentaCorreoVista }>();

/** Olvida la vista de una cuenta (tras cada escritura) o de todas. */
export function olvidarCorreoCuenta(workspaceId?: string): void {
  if (workspaceId) vistaCache.delete(workspaceId);
  else vistaCache.clear();
}

/**
 * Correo de la cuenta, con caché de 15 s. Lanza `CuentaCorreoError` (502) si
 * Mailway no responde al leer el resumen; los alias son informativos y, si su
 * lista falla, se devuelven vacíos.
 */
export async function vistaCorreoCuenta(workspaceId: string, opts: { canManage: boolean }): Promise<CuentaCorreoVista> {
  const hit = vistaCache.get(workspaceId);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    return hit.vista.enabled ? { ...hit.vista, canManage: opts.canManage && hit.vista.canManage } : hit.vista;
  }
  const clientId = await clienteDeCuenta(workspaceId);
  if (!clientId) return { enabled: false };
  let s: MailwaySummary;
  try {
    s = await getSummary(clientId, { timeoutMs: PORTAL_MAILWAY_TIMEOUT_MS });
  } catch (err) {
    throw traducirErrorMailway(err);
  }
  let aliases: CuentaCorreoAlias[] = [];
  try {
    aliases = await aliasesDe(clientId, s, PORTAL_MAILWAY_TIMEOUT_MS);
  } catch {
    aliases = [];
  }
  const principal =
    (s.webmailDomains ?? []).find((d) => d.status === 'active' && d.isPrimary) ?? (s.webmailDomains ?? []).find((d) => d.status === 'active');
  const vista: CuentaCorreoVista = {
    enabled: true,
    panelUrl: publicPanelUrl() ?? '',
    webmailUrl: principal ? `https://${principal.hostname}` : (s.connection?.webmailUrl ?? cachedInfo()?.webmailUrl ?? ''),
    plan: s.plan?.name ?? '',
    // Un cliente suspendido en Mailway no admite cambios: la pantalla queda en solo lectura.
    canManage: !s.client.suspended,
    domains: s.domains.map((d) => ({ id: d.id, domain: d.domain, status: d.status, canCreate: admiteAltas(d) })),
    mailboxes: s.mailboxes.filter((m) => !esDireccionReservada(m.email)).map(vistaBuzon),
    aliases: aliases.filter((a) => !esDireccionReservada(a.address)),
    limits: { maxMailboxes: limiteDeBuzones(workspaceId, s.plan?.maxMailboxes ?? 0), maxDomains: s.plan?.maxDomains ?? 0, maxAliases: s.plan?.maxAliases ?? 0 },
    usage: {
      mailboxes: s.usage?.mailboxes ?? s.mailboxes.length,
      aliases: s.usage?.aliases ?? aliases.length,
      domains: s.usage?.domains ?? s.domains.length,
    },
  };
  vistaCache.delete(workspaceId);
  vistaCache.set(workspaceId, { at: Date.now(), vista });
  while (vistaCache.size > CACHE_MAX) {
    const oldest = vistaCache.keys().next().value;
    if (oldest === undefined) break;
    vistaCache.delete(oldest);
  }
  return vista.enabled ? { ...vista, canManage: opts.canManage && vista.canManage } : vista;
}

// ---------- escrituras (con la pertenencia comprobada) ----------

/** Cliente y resumen FRESCO de la cuenta: la base de toda comprobación de pertenencia. */
async function contexto(workspaceId: string): Promise<{ clientId: string; summary: MailwaySummary }> {
  const clientId = await clienteDeCuenta(workspaceId);
  if (!clientId) throw noHabilitado();
  try {
    return { clientId, summary: await getSummary(clientId, { timeoutMs: PORTAL_MAILWAY_TIMEOUT_MS }) };
  } catch (err) {
    throw traducirErrorMailway(err);
  }
}

/** Buzón de la cuenta que el cliente puede tocar; el reservado de Mailway responde `409 mail_reserved`. */
function buzonDeCuenta(summary: MailwaySummary, mailboxId: string): MailwayMailbox {
  const m = summary.mailboxes.find((x) => x.id === mailboxId);
  if (!m) throw buzonNoEncontrado();
  if (esDireccionReservada(m.email)) throw direccionReservada();
  return m;
}

/** Contraseña aleatoria válida para Mailway (10–200): 20 caracteres sin los que se confunden (0/O, 1/l/I). */
export function generarContrasenaBuzon(longitud = 20): string {
  const alfabeto = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < longitud; i++) out += alfabeto[crypto.randomInt(alfabeto.length)];
  return out;
}

async function llamar<T>(fn: () => Promise<T>, noEncontrado: () => CuentaCorreoError): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw traducirErrorMailway(err, noEncontrado);
  }
}

const enc = encodeURIComponent;

/** Terminado el contrato no se crea nada más, aunque el corte del correo aún no haya llegado a Mailway. */
function exigirContrato(ws: WorkspaceRow): void {
  if (finDeContrato(ws.id) !== null) throw new CuentaCorreoError(409, 'contract_ended', 'El contrato de la cuenta ha terminado. No se pueden crear buzones ni alias.');
}

export function crearBuzon(
  ws: WorkspaceRow,
  input: { domainId: string; localPart: string; displayName?: string; quotaMb?: number },
): Promise<{ mailbox: CuentaCorreoBuzon; password: string }> {
  return altaDeBuzonEnTurno(ws.id, () => crearBuzonAhora(ws, input));
}

async function crearBuzonAhora(ws: WorkspaceRow, input: Parameters<typeof crearBuzon>[1]): ReturnType<typeof crearBuzon> {
  // Antes de llamar a nadie: Mailway también la rechaza, pero no hace falta preguntarle.
  if (esDireccionReservada(input.localPart)) throw direccionReservada();
  exigirContrato(ws);
  const { clientId, summary } = await contexto(ws.id);
  if (!summary.domains.some((d) => d.id === input.domainId)) throw dominioNoEncontrado();
  // También con un Mailway que todavía no aplica los contratados.
  const contratados = buzonesContratados(ws.id);
  if (contratados !== null && (summary.usage?.mailboxes ?? summary.mailboxes.length) >= contratados) {
    olvidarCorreoCuenta(ws.id);
    throw new CuentaCorreoError(409, 'mail_limit', 'Los buzones contratados ya están creados. Solicita un buzón adicional para crear otro.');
  }
  await llamar(() => llevarBuzonesContratados(ws.id, clientId), noDisponible);
  const password = generarContrasenaBuzon();
  const res = await llamar(
    () =>
      mailwayFetch<{ mailbox?: MailwayMailbox }>('/api/mailboxes', {
        method: 'POST',
        body: {
          domainId: input.domainId,
          localPart: input.localPart,
          ...(input.displayName ? { displayName: input.displayName } : {}),
          ...(input.quotaMb !== undefined ? { quotaMb: input.quotaMb } : {}),
          password,
        },
        timeoutMs: WRITE_TIMEOUT_MS,
      }),
    dominioNoEncontrado,
  );
  olvidarCorreoCuenta(ws.id);
  if (!res.mailbox || typeof res.mailbox.id !== 'string') throw noDisponible();
  return { mailbox: vistaBuzon(res.mailbox), password };
}

export async function nuevaContrasenaBuzon(ws: WorkspaceRow, mailboxId: string): Promise<{ email: string; password: string }> {
  const { summary } = await contexto(ws.id);
  const m = buzonDeCuenta(summary, mailboxId);
  const password = generarContrasenaBuzon();
  await llamar(
    () => mailwayFetch(`/api/mailboxes/${enc(m.id)}/password`, { method: 'POST', body: { password }, timeoutMs: WRITE_TIMEOUT_MS }),
    buzonNoEncontrado,
  );
  marcarBuzonEnUso(m.id);
  olvidarCorreoCuenta(ws.id);
  return { email: m.email, password };
}

export async function cambiarEstadoBuzon(ws: WorkspaceRow, mailboxId: string, status: 'active' | 'suspended'): Promise<CuentaCorreoBuzon> {
  const { summary } = await contexto(ws.id);
  const m = buzonDeCuenta(summary, mailboxId);
  const res = await llamar(
    () => mailwayFetch<{ mailbox?: MailwayMailbox }>(`/api/mailboxes/${enc(m.id)}`, { method: 'PATCH', body: { status }, timeoutMs: WRITE_TIMEOUT_MS }),
    buzonNoEncontrado,
  );
  olvidarCorreoCuenta(ws.id);
  return res.mailbox && res.mailbox.id === m.id ? vistaBuzon(res.mailbox) : { ...vistaBuzon(m), status };
}

export async function enlaceConfiguracion(ws: WorkspaceRow, mailboxId: string): Promise<{ email: string; url: string; expiresAt: number }> {
  const { summary } = await contexto(ws.id);
  const m = buzonDeCuenta(summary, mailboxId);
  const res = await llamar(
    () =>
      mailwayFetch<{ link?: { url?: unknown; expiresAt?: unknown } }>(`/api/mailboxes/${enc(m.id)}/setup-links`, {
        method: 'POST',
        body: {},
        timeoutMs: WRITE_TIMEOUT_MS,
      }),
    buzonNoEncontrado,
  );
  // La URL llega al navegador de la persona: solo http(s).
  const url = safeHttpUrl(res.link?.url);
  if (!url || typeof res.link?.expiresAt !== 'number') throw noDisponible();
  return { email: m.email, url, expiresAt: res.link.expiresAt };
}

/**
 * Envía al titular, por correo y a `to`, el enlace de configuración del buzón
 * (Mailway lo manda desde `configuration@<dominio>`; nunca devuelve la URL ni
 * la contraseña). Con `includePassword`, Mailway pone una contraseña nueva
 * dentro del enlace (los dispositivos con la anterior dejan de conectar): es
 * el «cambio de contraseña» del WhatsApp. Pertenencia comprobada antes.
 */
export async function enviarConfiguracionBuzon(
  ws: WorkspaceRow,
  mailboxId: string,
  opts: { to: string; includePassword: boolean },
): Promise<{ email: string }> {
  const { summary } = await contexto(ws.id);
  const m = buzonDeCuenta(summary, mailboxId);
  await llamar(
    () =>
      mailwayFetch(`/api/mailboxes/${enc(m.id)}/setup-email`, {
        method: 'POST',
        body: { to: opts.to, includePassword: opts.includePassword },
        timeoutMs: WRITE_TIMEOUT_MS,
      }),
    buzonNoEncontrado,
  );
  olvidarCorreoCuenta(ws.id);
  return { email: m.email };
}

/** Baja de un buzón: exige escribir la dirección completa, exacta. */
export async function eliminarBuzon(ws: WorkspaceRow, mailboxId: string, confirm: string): Promise<{ email: string }> {
  const { summary } = await contexto(ws.id);
  const m = buzonDeCuenta(summary, mailboxId);
  if (confirm !== m.email) {
    throw new CuentaCorreoError(400, 'confirm_mismatch', 'Para eliminar el buzón, escribe su dirección completa.');
  }
  await llamar(() => mailwayFetch(`/api/mailboxes/${enc(m.id)}`, { method: 'DELETE', timeoutMs: WRITE_TIMEOUT_MS }), buzonNoEncontrado);
  olvidarCorreoCuenta(ws.id);
  return { email: m.email };
}

/** El buzón de una cuenta, leído ahora de Mailway. */
export async function buzonActual(workspaceId: string, mailboxId: string): Promise<MailwayMailbox> {
  return buzonDeCuenta((await contexto(workspaceId)).summary, mailboxId);
}

export async function crearAlias(
  ws: WorkspaceRow,
  input: { domainId: string; localPart: string; destinations: string[] },
): Promise<CuentaCorreoAlias> {
  if (esDireccionReservada(input.localPart)) throw direccionReservada();
  exigirContrato(ws);
  const { summary } = await contexto(ws.id);
  if (!summary.domains.some((d) => d.id === input.domainId)) throw dominioNoEncontrado();
  const res = await llamar(
    () =>
      mailwayFetch<{ alias?: AliasMailway; id?: unknown }>('/api/aliases', {
        method: 'POST',
        body: { domainId: input.domainId, localPart: input.localPart, destinations: input.destinations },
        timeoutMs: WRITE_TIMEOUT_MS,
      }),
    dominioNoEncontrado,
  );
  olvidarCorreoCuenta(ws.id);
  const alias = res.alias ? vistaAlias(res.alias) : null;
  if (!alias) throw noDisponible();
  return alias;
}

export async function eliminarAlias(ws: WorkspaceRow, aliasId: string): Promise<{ address: string }> {
  const { clientId, summary } = await contexto(ws.id);
  const aliases = await llamar(() => aliasesDe(clientId, summary, PORTAL_MAILWAY_TIMEOUT_MS), noDisponible);
  const a = aliases.find((x) => x.id === aliasId);
  if (!a) throw aliasNoEncontrado();
  if (esDireccionReservada(a.address)) throw direccionReservada();
  await llamar(() => mailwayFetch(`/api/aliases/${enc(a.id)}`, { method: 'DELETE', timeoutMs: WRITE_TIMEOUT_MS }), aliasNoEncontrado);
  olvidarCorreoCuenta(ws.id);
  return { address: a.address };
}

// ---------- panel: activar y actividad ----------

/** Activa el correo de la cuenta: crea (o reutiliza) su cliente en Mailway. Idempotente. */
export async function activarCorreoCuenta(
  ws: WorkspaceRow,
  input: { planId?: string; contactEmail?: string },
): Promise<{ clientId: string; created: boolean }> {
  if (!mailwayConfigured()) throw new CuentaCorreoError(409, 'mail_not_configured', 'Mailway no está configurado. Conéctalo en Ajustes → Correo (Mailway).');
  const r = await llamar(
    () =>
      ensureClient({
        externalRef: workspaceExternalRef(ws.id),
        name: workspaceClientName(ws),
        ...(input.contactEmail ? { contactEmail: input.contactEmail } : {}),
        ...(input.planId ? { planId: input.planId } : {}),
      }),
    noDisponible,
  );
  olvidarCorreoCuenta(ws.id);
  return { clientId: r.client.id, created: r.created };
}

interface EntradaAuditMailway {
  id?: unknown;
  action?: unknown;
  /** Nombre legible de la acción; falta en un Mailway anterior y es null si no la conoce. */
  label?: unknown;
  detail?: unknown;
  createdAt?: unknown;
  actor?: { name?: unknown; email?: unknown } | null;
}

/**
 * Campos de una anotación de Mailway que una persona entiende, con su etiqueta
 * (vacía: el valor se lee solo, como una dirección). Lo demás (ids internos
 * `mbx_…`, `via: token:…`, `externalRef`, `clientId`…) no se enseña.
 */
const CAMPOS_ACTIVIDAD: Record<string, string> = {
  email: '',
  address: '',
  mailbox: '',
  alias: '',
  login: 'usuario',
  domain: 'dominio',
  newDomain: 'dominio nuevo',
  destinations: 'destinos',
  displayName: 'nombre',
  name: 'nombre',
  status: 'estado',
  quotaMb: 'cuota (MB)',
};

/**
 * Identificadores internos de Mailway (`mbx_` y 16 hexadecimales: `randomId` de
 * Mailway) y marcas de token que pueden colarse en un texto libre. Solo
 * hexadecimales a propósito: `ana_martinez@dominio.es` es una dirección, no un id.
 */
const ID_INTERNO = /\b(?:[a-z]{2,6}_[0-9a-f]{12,}\b|token:[^\s,;·]+|skyway:[a-z]+:[A-Za-z0-9_-]+)/g;

/** Detalle de una anotación en una línea, solo con lo legible (Mailway nunca anota secretos). */
export function detalleEnLinea(detail: unknown): string {
  if (typeof detail === 'string') return detail.replace(ID_INTERNO, '').replace(/\s{2,}/g, ' ').trim().slice(0, 300);
  if (!detail || typeof detail !== 'object') return '';
  const partes: string[] = [];
  for (const [k, v] of Object.entries(detail as Record<string, unknown>)) {
    if (!(k in CAMPOS_ACTIVIDAD)) continue;
    const valor = Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string').join(', ')
      : typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
        ? String(v)
        : '';
    const limpio = valor.replace(ID_INTERNO, '').trim();
    if (!limpio) continue;
    partes.push(CAMPOS_ACTIVIDAD[k] ? `${CAMPOS_ACTIVIDAD[k]}: ${limpio}` : limpio);
  }
  return partes.join(' · ').slice(0, 300);
}

/** Actividad del cliente de correo de la cuenta en Mailway (solo administración). */
export async function actividadCorreoCuenta(
  ws: WorkspaceRow,
  limit: number,
): Promise<{ id: string; ts: number; action: string; label: string | null; actor: string | null; detail: string }[]> {
  const clientId = await clienteDeCuenta(ws.id);
  if (!clientId) throw noHabilitado();
  const res = await llamar(
    () =>
      mailwayFetch<{ entries?: EntradaAuditMailway[] }>(`/api/audit?clientId=${enc(clientId)}&limit=${limit}`, {
        timeoutMs: PORTAL_MAILWAY_TIMEOUT_MS,
      }),
    noDisponible,
  );
  return (Array.isArray(res.entries) ? res.entries : []).map((e) => ({
    id: String(e.id ?? ''),
    ts: typeof e.createdAt === 'number' ? e.createdAt : 0,
    action: typeof e.action === 'string' ? e.action : '',
    label: typeof e.label === 'string' && e.label.trim() ? e.label.trim().slice(0, 200) : null,
    actor:
      e.actor && typeof e.actor === 'object'
        ? typeof e.actor.email === 'string' && e.actor.email
          ? e.actor.email
          : typeof e.actor.name === 'string'
            ? e.actor.name
            : null
        : null,
    detail: detalleEnLinea(e.detail),
  }));
}
