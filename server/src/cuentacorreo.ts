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
import { getMailwayLink, listWorkspaceProjects } from './db';
import {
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

const CACHE_MS = 60_000;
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
          ? 'El dominio está en un cambio de dominio y no admite cambios ahora.'
          : 'Falta comprobar que el dominio es tuyo antes de crear buzones o alias.',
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

/** Cliente de correo vinculado en Skyway a algún proyecto de la cuenta (sin red). */
function clienteLocal(workspaceId: string): string | null {
  for (const p of listWorkspaceProjects(workspaceId)) {
    const link = getMailwayLink(p.id);
    if (link) return link.client_id;
  }
  return null;
}

/**
 * Cliente de Mailway de la cuenta: el que lleva su referencia (la fuente de
 * verdad) y, si no hay, el del vínculo local de sus proyectos. Los dos son de
 * la cuenta. `tolerante`: si Mailway no responde, se usa el vínculo local
 * (lecturas); si no, el fallo se propaga (escrituras).
 */
async function clienteDeCuenta(workspaceId: string, tolerante: boolean): Promise<string | null> {
  if (!mailwayConfigured()) return null;
  try {
    const c = await getClientByRefWithin(workspaceExternalRef(workspaceId), PORTAL_MAILWAY_TIMEOUT_MS);
    return c?.id ?? clienteLocal(workspaceId);
  } catch (err) {
    if (tolerante) return clienteLocal(workspaceId);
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
      domains: { id: string; domain: string; status: 'active' | 'pending_dns' | 'error' }[];
      mailboxes: CuentaCorreoBuzon[];
      aliases: CuentaCorreoAlias[];
      limits: { maxMailboxes: number; maxDomains: number; maxAliases: number };
      usage: { mailboxes: number; aliases: number; domains: number };
    };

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

const vistaCache = new Map<string, { at: number; vista: CuentaCorreoVista }>();

/** Olvida la vista de una cuenta (tras cada escritura) o de todas. */
export function olvidarCorreoCuenta(workspaceId?: string): void {
  if (workspaceId) vistaCache.delete(workspaceId);
  else vistaCache.clear();
}

/**
 * Correo de la cuenta, con caché de 60 s. Lanza `CuentaCorreoError` (502) si
 * Mailway no responde al leer el resumen; los alias son informativos y, si su
 * lista falla, se devuelven vacíos.
 */
export async function vistaCorreoCuenta(workspaceId: string, opts: { canManage: boolean }): Promise<CuentaCorreoVista> {
  const hit = vistaCache.get(workspaceId);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    return hit.vista.enabled ? { ...hit.vista, canManage: opts.canManage && hit.vista.canManage } : hit.vista;
  }
  const clientId = await clienteDeCuenta(workspaceId, true);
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
    domains: s.domains.map((d) => ({ id: d.id, domain: d.domain, status: d.status })),
    mailboxes: s.mailboxes.map(vistaBuzon),
    aliases,
    limits: { maxMailboxes: s.plan?.maxMailboxes ?? 0, maxDomains: s.plan?.maxDomains ?? 0, maxAliases: s.plan?.maxAliases ?? 0 },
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
  const clientId = await clienteDeCuenta(workspaceId, false);
  if (!clientId) throw noHabilitado();
  try {
    return { clientId, summary: await getSummary(clientId, { timeoutMs: PORTAL_MAILWAY_TIMEOUT_MS }) };
  } catch (err) {
    throw traducirErrorMailway(err);
  }
}

function buzonDeCuenta(summary: MailwaySummary, mailboxId: string): MailwayMailbox {
  const m = summary.mailboxes.find((x) => x.id === mailboxId);
  if (!m) throw buzonNoEncontrado();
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

export async function crearBuzon(
  ws: WorkspaceRow,
  input: { domainId: string; localPart: string; displayName?: string; quotaMb?: number },
): Promise<{ mailbox: CuentaCorreoBuzon; password: string }> {
  const { summary } = await contexto(ws.id);
  if (!summary.domains.some((d) => d.id === input.domainId)) throw dominioNoEncontrado();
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

export async function crearAlias(
  ws: WorkspaceRow,
  input: { domainId: string; localPart: string; destinations: string[] },
): Promise<CuentaCorreoAlias> {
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
  detail?: unknown;
  createdAt?: unknown;
  actor?: { name?: unknown; email?: unknown } | null;
}

/** Detalle de una anotación en una línea: solo valores simples (Mailway nunca anota secretos). */
function detalleEnLinea(detail: unknown): string {
  if (typeof detail === 'string') return detail.slice(0, 300);
  if (!detail || typeof detail !== 'object') return '';
  return Object.entries(detail as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(' · ')
    .slice(0, 300);
}

/** Actividad del cliente de correo de la cuenta en Mailway (solo administración). */
export async function actividadCorreoCuenta(
  ws: WorkspaceRow,
  limit: number,
): Promise<{ id: string; ts: number; action: string; actor: string | null; detail: string }[]> {
  const clientId = await clienteDeCuenta(ws.id, false);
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
