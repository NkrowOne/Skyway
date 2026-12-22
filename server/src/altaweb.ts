/**
 * Alta automática de la web tras el pago (Pack Arranque).
 *
 * Cuando consta el cobro de un presupuesto con una línea `web`, el
 * aprovisionamiento (`provision.ts`) deja aquí un alta. Desde ese momento el
 * circuito sigue solo, días si hace falta, y nunca da un paso caro sin que el
 * cliente haya dado el anterior (decisión de Eduardo, 21-12-2026):
 *
 *   esperando_dominio ─(elige un nombre)──▶ registrando ─▶ publicando ─▶ hecho
 *         │      ╲                                ▲
 *         │       ╲─(nombre más caro)─▶ esperando_pago_extra ─(paga)─┘
 *         │ (sin pagar: vuelve a elegir, `altaextra.ts`)
 *         └─(tiene dominio)─▶ esperando_dns ─(DNS correcto)─▶ publicando
 *
 * - `modo`: `nuevo` (el presupuesto lleva «Dominio nuevo»: Nubimio lo compra),
 *   `propio` (el cliente ya tiene dominio y pone los registros) o `pendiente`
 *   (todavía no lo ha dicho).
 * - Comprar un dominio es gastar dinero: solo tras el cobro, el nombre que
 *   eligió el cliente y por debajo del tope (`topeDominioCents`, 15 €). Uno más
 *   caro se ofrece con su sobrecoste y se compra cuando el cliente lo ha pagado
 *   (un presupuesto aparte con la línea `domain`).
 * - Todo paso es idempotente: lo creado (dominio, proyecto, servicio, dominio de
 *   Mailway, buzón) queda en la fila antes de seguir, y repetir no duplica.
 * - Un fallo que se puede arreglar solo (red, Mailway caído) se reintenta con
 *   espera creciente; uno que no, deja el alta en `atencion` y avisa a la
 *   administración. Nada se borra ni se deshace solo.
 * - El enlace del cliente (`/dominio/<token>` en la web) es un token de 32
 *   bytes; aquí solo se guarda su hash y una copia cifrada para volver a
 *   mandarlo en los recordatorios.
 */
import { createHash, randomBytes } from 'node:crypto';
import { avisarExtraTardio, extraPendiente, liberarPagosExtra } from './altaextra';
import { canSendMail, notifyAdmin, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { aplicarDnsDominios } from './cloudflaredns';
import { tokenCloudflareGuardado } from './cloudflareconfig';
import {
  createProject,
  createService,
  getProject,
  getService,
  getWorkspace,
  listProducts,
  listWorkspaceUsers,
  negocioAll,
  negocioGet,
  negocioRun,
  projectSlugExists,
  uniqueServiceSlug,
} from './db';
import { triggerDeploy } from './deploy/deployer';
import { domainClaimError, dominiosConPareja } from './domainguard';
import { checkDomain, getServerIp } from './domains';
import {
  MailwayError,
  createDomain,
  createMailbox,
  createSetupLink,
  ensureClient,
  getDomainDns,
  getSummary,
  mailwayConfigured,
  verifyDomain,
  workspaceExternalRef,
} from './mailway';
import { workspaceClientName } from './mailwaycuentas';
import { Opcion, candidatosDominio, elegirOpciones, normalizarDominio } from './nombresdominio';
import { parseProvision } from './provision';
import { QuoteRow, createQuote, getQuote, quotePublicUrl, sendQuote } from './quotes';
import {
  RegistradorError,
  cifrarSecreto,
  comprobarDominios,
  descifrarSecreto,
  extensionDe,
  obtenerCodigoTraslado,
  panelRegistradorUrl,
  registradorConfigurado,
  registrarDominio,
  titularDeCuenta,
  topeDominioCents,
} from './registrador';
import { buzonRespuestas, interpretarEleccion, leerRespuestas, marcarProcesada, respuestasConfiguradas } from './respuestascorreo';
import { escribirArchivo, leerArchivo, listarSitio, MAX_BYTES_SITIO } from './sitios';
import { ImageConfig, ServiceRow } from './types';
import { id as newId, safeParse, slugify } from './util';
import { imagenServidorWeb } from './webestatica';

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export type EstadoAlta =
  | 'esperando_dominio'
  | 'esperando_pago_extra'
  | 'registrando'
  | 'esperando_dns'
  | 'publicando'
  | 'hecho'
  | 'atencion'
  | 'cancelada';

export type ModoAlta = 'pendiente' | 'propio' | 'nuevo';

export interface AltaRow {
  id: string;
  workspace_id: string;
  quote_id: string;
  propuesta_slug: string | null;
  negocio: string;
  municipio: string | null;
  modo: ModoAlta;
  estado: EstadoAlta;
  dominio: string | null;
  opciones: string;
  token_hash: string;
  token_enc: string | null;
  extra_quote_id: string | null;
  registrador: string | null;
  proyecto_id: string | null;
  servicio_id: string | null;
  mail_domain_id: string | null;
  buzon_id: string | null;
  buzon: string | null;
  recordatorios: number;
  recordatorio_at: number | null;
  intentos: number;
  siguiente_at: number | null;
  ultimo_error: string | null;
  estado_dns: string | null;
  created_at: number;
  updated_at: number;
  hecha_at: number | null;
}

export interface RegistroDns {
  tipo: 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT';
  nombre: string;
  valor: string;
  prioridad?: number;
  para: 'web' | 'correo';
  listo: boolean;
}

interface EstadoDns {
  web: boolean;
  correo: boolean;
  registros: RegistroDns[];
  comprobadoAt: number;
}

/** Error con código estable para las rutas (`{ error, code }`). */
export class AltaError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Fallo de un paso: `reintentable` vuelve a probar más tarde; si no, el alta pasa a `atencion`. */
class FalloPaso extends Error {
  reintentable: boolean;
  constructor(message: string, reintentable: boolean) {
    super(message);
    this.reintentable = reintentable;
  }
}

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

const DIA = 86_400_000;
/** Recordatorios al cliente: a los 3 y a los 7 días; a los 14, a una persona. */
const RECORDATORIOS_DIAS = [3, 7];
const ATENCION_DIAS = 14;
/** Comprobación del DNS mientras se espera al cliente o a la propagación. */
const ESPERA_DNS_MS = 15 * 60_000;
/** Reintentos de un paso que falla por algo pasajero (1, 5, 15 y 60 min; después cada 6 h). */
const ESPERAS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 3_600_000];
const MAX_INTENTOS = 10;
/** Buzón que se crea por defecto. */
const BUZON_POR_DEFECTO = 'info';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Un dominio propio cualquiera (no solo .es/.com: el cliente puede tener un .net o un .cat). */
const DOMINIO_PROPIO_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

const ESTADOS_ABIERTOS: EstadoAlta[] = ['esperando_dominio', 'esperando_pago_extra', 'registrando', 'esperando_dns', 'publicando', 'atencion'];

// ---------------------------------------------------------------------------
// Lectura y escritura
// ---------------------------------------------------------------------------

export function getAlta(altaId: string): AltaRow | null {
  return negocioGet<AltaRow>('SELECT * FROM altas_web WHERE id = ?', altaId) ?? null;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function getAltaPorToken(token: string): AltaRow | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const a = negocioGet<AltaRow>('SELECT * FROM altas_web WHERE token_hash = ?', hashToken(token)) ?? null;
  return a && !enlaceCaducado(a, Date.now()) ? a : null;
}

/** Días que sigue abierto el enlace de un alta terminada o cancelada (para ver el resultado). */
export const ENLACE_TRAS_CERRAR_MS = 7 * 86_400_000;
/** Vida máxima del enlace, pase lo que pase: los recordatorios acaban a los 14 días. */
export const ENLACE_MAXIMO_MS = 90 * 86_400_000;

/**
 * El enlace del cliente caduca: a los 7 días de cerrar el alta (hecha o
 * cancelada) y, en cualquier caso, a los 90 días de crearla. Cada acción
 * (elegir, dominio propio, pedir uno nuevo) además solo vale una vez: después el
 * alta cambia de estado y la siguiente responde `ya_elegido` o `alta_cerrada`.
 */
export function enlaceCaducado(a: AltaRow, ahora: number): boolean {
  if (ahora - a.created_at > ENLACE_MAXIMO_MS) return true;
  if (a.estado === 'hecho' || a.estado === 'cancelada') return ahora - (a.hecha_at ?? a.updated_at) > ENLACE_TRAS_CERRAR_MS;
  return false;
}

export function listAltas(filtro: { estado?: string; q?: string; workspaceId?: string } = {}): AltaRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filtro.estado) {
    where.push('estado = ?');
    params.push(filtro.estado);
  }
  if (filtro.workspaceId) {
    where.push('workspace_id = ?');
    params.push(filtro.workspaceId);
  }
  const filas = negocioAll<AltaRow>(`SELECT * FROM altas_web ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 500`, ...params);
  const q = (filtro.q ?? '').trim().toLowerCase();
  if (!q) return filas;
  return filas.filter((a) => [a.negocio, a.dominio ?? '', a.ultimo_error ?? '', getWorkspace(a.workspace_id)?.name ?? ''].some((t) => t.toLowerCase().includes(q)));
}

function actualizar(altaId: string, campos: Partial<Record<keyof AltaRow, unknown>>): AltaRow {
  const claves = Object.keys(campos);
  if (claves.length > 0) {
    negocioRun(
      `UPDATE altas_web SET ${claves.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
      ...claves.map((k) => (campos as Record<string, unknown>)[k]),
      Date.now(),
      altaId,
    );
  }
  return getAlta(altaId)!;
}

function evento(altaId: string, tipo: string, mensaje: string): void {
  negocioRun('INSERT INTO altas_web_eventos (id, alta_id, tipo, mensaje, created_at) VALUES (?, ?, ?, ?, ?)', newId('ave'), altaId, tipo, mensaje.slice(0, 1000), Date.now());
}

export function eventosDeAlta(altaId: string): { tipo: string; mensaje: string; at: number }[] {
  return negocioAll<{ tipo: string; mensaje: string; created_at: number }>(
    'SELECT tipo, mensaje, created_at FROM altas_web_eventos WHERE alta_id = ? ORDER BY created_at DESC LIMIT 200',
    altaId,
  ).map((e) => ({ tipo: e.tipo, mensaje: e.mensaje, at: e.created_at }));
}

export function opcionesDe(a: AltaRow): Opcion[] {
  const raw = safeParse<unknown>(a.opciones, []);
  return Array.isArray(raw) ? (raw as Opcion[]).filter((o) => o && typeof o.dominio === 'string') : [];
}

function estadoDnsDe(a: AltaRow): EstadoDns | null {
  return a.estado_dns ? safeParse<EstadoDns | null>(a.estado_dns, null) : null;
}

/** Correo del cliente: el del propietario de la cuenta o, si no, el del presupuesto o el de facturación. */
function correoCliente(a: Pick<AltaRow, 'workspace_id' | 'quote_id'>): string | null {
  const owner = listWorkspaceUsers(a.workspace_id).find((u) => u.role === 'owner')?.email;
  if (owner && EMAIL_RE.test(owner)) return owner.toLowerCase();
  const q = getQuote(a.quote_id);
  if (q?.email && EMAIL_RE.test(q.email)) return q.email.toLowerCase();
  const ws = getWorkspace(a.workspace_id);
  return ws?.billing_email && EMAIL_RE.test(ws.billing_email) ? ws.billing_email.toLowerCase() : null;
}

/** Saludo de los correos al cliente: la persona de contacto del presupuesto o de la cuenta y, sin ella, el nombre de la cuenta. */
function saludoCliente(a: Pick<AltaRow, 'workspace_id' | 'quote_id'>): string {
  const ws = getWorkspace(a.workspace_id);
  return saludoCorreo(getQuote(a.quote_id)?.contact_name?.trim() || ws?.contact_name?.trim() || ws?.name);
}

/** Enlace del cliente a su página del alta, o null si no hay URL pública o no se puede descifrar. */
export function enlaceAlta(a: AltaRow, elegir?: string): string | null {
  const base = portalPublicUrl();
  const token = descifrarSecreto(a.token_enc);
  if (!base || !token) return null;
  return `${base}/dominio/${token}${elegir ? `?elegir=${encodeURIComponent(elegir)}` : ''}`;
}

/** Referencia corta que va en el asunto: así se reconoce la respuesta por correo. */
export function referenciaAlta(a: Pick<AltaRow, 'id'>): string {
  return `ALTA-${a.id.replace(/^[a-z]+_/, '').slice(0, 8).toUpperCase()}`;
}

// ---------------------------------------------------------------------------
// Inicio: desde el aprovisionamiento
// ---------------------------------------------------------------------------

function lineasConProvision(q: QuoteRow): string[] {
  const lineas = safeParse<{ provision?: unknown }[]>(q.lines, []);
  return (Array.isArray(lineas) ? lineas : []).map((l) => parseProvision(l.provision).kind);
}

/**
 * Crea el alta del presupuesto (una sola: la clave única de `quote_id`) y da el
 * primer paso. La llama el trabajo `web` del aprovisionamiento, ya cobrado.
 */
export async function iniciarAltaDesdePresupuesto(quoteId: string, workspaceId: string): Promise<{ result: Record<string, unknown>; summary: string }> {
  let alta = negocioGet<AltaRow>('SELECT * FROM altas_web WHERE quote_id = ?', quoteId) ?? null;
  if (!alta) {
    const q = getQuote(quoteId);
    if (!q) throw Object.assign(new Error('El presupuesto ya no existe.'), { definitivo: true });
    const ws = getWorkspace(workspaceId);
    if (!ws) throw Object.assign(new Error('La cuenta ya no existe.'), { definitivo: true });
    const conDominio = lineasConProvision(q).includes('domain');
    const token = randomBytes(32).toString('base64url');
    const ahora = Date.now();
    const id = newId('alw');
    negocioRun(
      `INSERT OR IGNORE INTO altas_web (id, workspace_id, quote_id, propuesta_slug, negocio, modo, estado, token_hash, token_enc, created_at, updated_at, siguiente_at)
       VALUES (?, ?, ?, ?, ?, ?, 'esperando_dominio', ?, ?, ?, ?, ?)`,
      id,
      workspaceId,
      quoteId,
      q.propuesta_slug ?? null,
      (q.customer_name || ws.name).trim().slice(0, 160),
      conDominio ? 'nuevo' : 'pendiente',
      hashToken(token),
      cifrarSecreto(token),
      ahora,
      ahora,
      ahora,
    );
    alta = negocioGet<AltaRow>('SELECT * FROM altas_web WHERE quote_id = ?', quoteId) ?? null;
    if (!alta) throw new Error('No se ha podido crear el alta.');
    if (alta.id === id) evento(alta.id, 'creada', conDominio ? 'Alta creada tras el cobro: Nubimio compra el dominio.' : 'Alta creada tras el cobro: falta saber si el cliente tiene dominio.');
  }
  await avanzarAlta(alta.id);
  return { result: { altaId: alta.id }, summary: 'alta de la web en marcha' };
}

/**
 * Cobro de una línea `domain`. Si es el presupuesto del sobrecoste o el de
 * «Dominio nuevo» que pidió un alta, la reanuda. Si es la línea del propio
 * presupuesto del alta, no hay nada más que hacer: el alta ya nace en modo
 * `nuevo`.
 */
export async function alCobrarDominio(quoteId: string, _workspaceId: string): Promise<{ result: Record<string, unknown>; summary: string }> {
  const alta = negocioGet<AltaRow>('SELECT * FROM altas_web WHERE extra_quote_id = ?', quoteId) ?? null;
  if (!alta) return { result: { altaId: null }, summary: avisarExtraTardio(quoteId) ? 'el alta ya no esperaba este dominio' : 'dominio incluido en el alta' };
  if (alta.estado === 'esperando_pago_extra') {
    const siguiente: EstadoAlta = alta.dominio ? 'registrando' : 'esperando_dominio';
    actualizar(alta.id, { estado: siguiente, modo: 'nuevo', siguiente_at: Date.now(), recordatorios: 0, recordatorio_at: null, intentos: 0 });
    evento(alta.id, 'pago_extra', alta.dominio ? `Cobrado el sobrecoste de ${alta.dominio}.` : 'Cobrado el dominio nuevo.');
    await avanzarAlta(alta.id);
  }
  return { result: { altaId: alta.id }, summary: 'alta del dominio reanudada' };
}

// ---------------------------------------------------------------------------
// El circuito
// ---------------------------------------------------------------------------

/** Un alta solo avanza en una ejecución a la vez (la tarea, una ruta y el aprovisionamiento se pueden cruzar). */
const enCurso = new Set<string>();

/** Da los pasos que tocan hasta que el alta espera algo de fuera. Nunca lanza. */
export async function avanzarAlta(altaId: string): Promise<void> {
  if (enCurso.has(altaId)) return;
  enCurso.add(altaId);
  try {
    for (let vuelta = 0; vuelta < 6; vuelta++) {
      const a = getAlta(altaId);
      if (!a) return;
      const antes = a.estado;
      try {
        await paso(a);
        const despues = getAlta(altaId);
        if (despues && despues.intentos > 0 && despues.estado === antes) {
          // El paso salió bien: los intentos fallidos anteriores ya no cuentan.
          actualizar(altaId, { intentos: 0, ultimo_error: null });
        }
      } catch (err) {
        fallo(getAlta(altaId) ?? a, err);
        return;
      }
      const ahora = getAlta(altaId);
      if (!ahora || ahora.estado === antes) return;
    }
  } finally {
    enCurso.delete(altaId);
  }
}

function fallo(a: AltaRow, err: unknown): void {
  const reintentable =
    err instanceof FalloPaso
      ? err.reintentable
      : err instanceof RegistradorError
        ? err.reintentable
        : err instanceof MailwayError
          ? err.kind !== 'http' || err.status == null || err.status >= 500 || err.status === 408 || err.status === 429
          : true;
  const mensaje = ((err as Error)?.message || 'Error desconocido.').slice(0, 1000);
  const intentos = a.intentos + 1;
  if (reintentable && intentos < MAX_INTENTOS) {
    actualizar(a.id, { intentos, ultimo_error: mensaje, siguiente_at: Date.now() + ESPERAS_MS[Math.min(intentos - 1, ESPERAS_MS.length - 1)] });
    if (intentos === 1) evento(a.id, 'reintento', `${mensaje} Se reintentará.`);
    return;
  }
  pasarAAtencion(a, mensaje);
}

/** Estado del alta dicho para la administración (el código no se enseña). */
const ESTADO_LEGIBLE: Record<EstadoAlta, string> = {
  esperando_dominio: 'Esperando la elección del dominio',
  esperando_pago_extra: 'Esperando el pago del dominio',
  registrando: 'Registrando el dominio',
  esperando_dns: 'Esperando la configuración del DNS',
  publicando: 'Publicando la web',
  hecho: 'Terminada',
  atencion: 'Necesita revisión',
  cancelada: 'Cancelada',
};

function pasarAAtencion(a: AltaRow, motivo: string): void {
  if (a.estado === 'atencion') return;
  actualizar(a.id, { estado: 'atencion', ultimo_error: motivo.slice(0, 1000), siguiente_at: null });
  evento(a.id, 'atencion', `Necesita a una persona: ${motivo}`);
  void notifyAdmin({
    subject: `Alta de ${a.negocio}: necesita revisión`,
    label: 'Alta web',
    preheader: 'Un alta automática de web se ha detenido y necesita revisión.',
    heading: 'Un alta web necesita revisión',
    paragraphs: ['El alta automática de la web se ha detenido y no continuará automáticamente. Revisa el motivo, corrígelo y pulsa «Reintentar» en «Altas web» del panel.'],
    details: [
      { label: 'Negocio', value: a.negocio },
      { label: 'Cuenta', value: getWorkspace(a.workspace_id)?.name ?? '' },
      { label: 'Dominio', value: a.dominio ?? '' },
      { label: 'Estado anterior', value: ESTADO_LEGIBLE[a.estado] ?? a.estado },
      { label: 'Motivo', value: motivo.slice(0, 500) },
    ],
    workspaceId: a.workspace_id,
    type: 'alta_web',
    dedupeKey: `alta_web:${a.id}`,
  });
}

async function paso(a: AltaRow): Promise<void> {
  switch (a.estado) {
    case 'esperando_dominio':
      return pasoEsperandoDominio(a);
    case 'registrando':
      return pasoRegistrando(a);
    case 'esperando_dns':
      return pasoEsperandoDns(a);
    case 'publicando':
      return pasoPublicando(a);
    default:
      return;
  }
}

/** Modo `nuevo`: proponer nombres. Modo `pendiente`: preguntar. Los recordatorios los pone la tarea. */
async function pasoEsperandoDominio(a: AltaRow): Promise<void> {
  if (a.modo === 'propio' && a.dominio) {
    actualizar(a.id, { estado: 'esperando_dns', siguiente_at: Date.now() });
    return;
  }
  if (a.modo === 'nuevo' && a.dominio) {
    actualizar(a.id, { estado: 'registrando', siguiente_at: Date.now() });
    return;
  }
  if (a.modo === 'nuevo' && opcionesDe(a).length === 0) {
    const ws = getWorkspace(a.workspace_id);
    const candidatos = candidatosDominio(a.negocio, a.municipio ?? ws?.billing_address ?? null).slice(0, 40);
    if (candidatos.length === 0) throw new FalloPaso(`No se han podido proponer nombres a partir de «${a.negocio}».`, false);
    if (!registradorConfigurado('es') && !registradorConfigurado('com')) throw new FalloPaso('No hay ningún registrador de dominios configurado (Ajustes → Dominios).', true);
    const disp = await comprobarDominios(candidatos);
    const opciones = elegirOpciones(disp, topeDominioCents());
    if (opciones.length === 0) throw new FalloPaso('Ninguno de los nombres propuestos está libre por debajo del tope.', false);
    a = actualizar(a.id, { opciones: JSON.stringify(opciones) });
    evento(a.id, 'opciones', `Nombres propuestos: ${opciones.map((o) => o.dominio).join(', ')}.`);
  }
  if (a.recordatorio_at == null) {
    await correoEleccion(a, false);
    actualizar(a.id, { recordatorio_at: Date.now(), siguiente_at: null });
  }
}

async function pasoRegistrando(a: AltaRow): Promise<void> {
  if (!a.dominio) throw new FalloPaso('El alta no tiene dominio elegido.', false);
  const ws = getWorkspace(a.workspace_id);
  if (!ws) throw new FalloPaso('La cuenta ya no existe.', false);
  const email = correoCliente(a);
  if (!email) throw new FalloPaso('No hay un correo del cliente para ponerlo como titular del dominio.', false);
  const opcion = opcionesDe(a).find((o) => o.dominio === a.dominio);
  // El máximo que se paga: el tope o, si el cliente pagó el sobrecoste, ese precio.
  const tope = topeDominioCents();
  const maxCents = a.extra_quote_id && opcion && opcion.precioCents > tope ? opcion.precioCents : tope;
  let titular;
  try {
    titular = titularDeCuenta(ws, email, ws.contact_phone ?? null);
  } catch (err) {
    throw new FalloPaso((err as Error).message, false);
  }
  const compra = await registrarDominio({ dominio: a.dominio, titular, maxCents, altaId: a.id, workspaceId: a.workspace_id });
  actualizar(a.id, { registrador: compra.registrador, estado: 'publicando', siguiente_at: Date.now() });
  evento(a.id, 'registrado', `Dominio ${a.dominio} registrado en ${compra.registrador === 'cloudflare' ? 'Cloudflare' : 'Dondominio'} a nombre del cliente.`);
}

/** Dominio propio: crea su dominio en Mailway, manda los registros y espera a que el DNS apunte aquí. */
async function pasoEsperandoDns(a: AltaRow): Promise<void> {
  if (!a.dominio) throw new FalloPaso('El alta no tiene dominio.', false);
  a = await asegurarDominioCorreo(a, false);
  const dns = await comprobarDns(a);
  if (a.recordatorio_at == null) {
    await correoRegistros(a, dns, false);
    a = actualizar(a.id, { recordatorio_at: Date.now() });
  }
  // Que apunte aquí no prueba que sea suyo: hace falta además la comprobación de
  // propiedad de Mailway (su MX o su TXT), que solo puede poner quien controla el dominio.
  if (dns.web && dns.correo) {
    actualizar(a.id, { estado: 'publicando', siguiente_at: Date.now() });
    evento(a.id, 'dns', `El DNS de ${a.dominio} ya apunta al servidor y la propiedad está comprobada.`);
    return;
  }
  actualizar(a.id, { siguiente_at: Date.now() + ESPERA_DNS_MS });
}

/** Web en su dominio y, con el correo listo, el buzón. Termina con el aviso al cliente. */
async function pasoPublicando(a: AltaRow): Promise<void> {
  if (!a.dominio) throw new FalloPaso('El alta no tiene dominio.', false);
  a = await asegurarDominioCorreo(a, a.modo === 'nuevo');
  a = await asegurarWeb(a);
  const dns = await comprobarDns(a);
  if (!a.buzon_id && dns.correo) a = await asegurarBuzon(a);
  if (dns.web && a.buzon_id) {
    await correoTerminada(a);
    actualizar(a.id, { estado: 'hecho', hecha_at: Date.now(), siguiente_at: null, ultimo_error: null });
    evento(a.id, 'hecho', `Web publicada en ${a.dominio} y buzón ${a.buzon ?? ''} creado.`);
    return;
  }
  actualizar(a.id, { siguiente_at: Date.now() + ESPERA_DNS_MS });
}

// ---------- piezas ----------

async function clienteCorreo(a: AltaRow): Promise<string> {
  if (!mailwayConfigured()) throw new FalloPaso('Mailway no está configurado.', true);
  const ws = getWorkspace(a.workspace_id);
  if (!ws) throw new FalloPaso('La cuenta ya no existe.', false);
  const r = await ensureClient({ externalRef: workspaceExternalRef(ws.id), name: workspaceClientName(ws), contactEmail: correoCliente(a) ?? undefined });
  return r.client.id;
}

/** El dominio del cliente en Mailway (una vez). Con `autoDns`, Mailway pone sus registros en Cloudflare. */
async function asegurarDominioCorreo(a: AltaRow, autoDns: boolean): Promise<AltaRow> {
  if (a.mail_domain_id || !a.dominio) return a;
  const clientId = await clienteCorreo(a);
  let domainId: string | null = null;
  try {
    const creado = await createDomain(clientId, a.dominio, { autoDns });
    domainId = creado.domain.id;
    if (creado.cloudflare?.errors?.length) evento(a.id, 'correo_dns', `Mailway no ha podido poner todos los registros del correo en Cloudflare (${creado.cloudflare.errors.length}).`);
  } catch (err) {
    // Repetido tras un corte: el dominio ya está en Mailway y se recupera su id.
    if (!(err instanceof MailwayError && err.status === 409)) throw err;
    const resumen = await getSummary(clientId);
    domainId = resumen.domains.find((d) => d.domain === a.dominio)?.id ?? null;
    if (!domainId) throw new FalloPaso(`El dominio ${a.dominio} ya existe en Mailway en otro cliente.`, false);
  }
  evento(a.id, 'correo', `Dominio ${a.dominio} dado de alta en el correo.`);
  return actualizar(a.id, { mail_domain_id: domainId });
}

const RE_TIPO = /^(A|AAAA|CNAME|MX|TXT)$/i;

/** Registros que tiene que tener el dominio, con su estado. Guarda el resultado para la página del cliente. */
async function comprobarDns(a: AltaRow): Promise<EstadoDns> {
  const dominio = a.dominio!;
  const { ip } = await getServerIp();
  let web = false;
  try {
    web = (await checkDomain(dominio, { sinCache: true })).status === 'ok';
  } catch {
    web = false;
  }
  const registros: RegistroDns[] = [];
  if (ip) registros.push({ tipo: 'A', nombre: dominio, valor: ip, para: 'web', listo: web });
  registros.push({ tipo: 'CNAME', nombre: `www.${dominio}`, valor: dominio, para: 'web', listo: web });
  let correo = false;
  if (a.mail_domain_id) {
    try {
      const d = await verifyDomain(a.mail_domain_id);
      correo = !!d.ownershipVerifiedAt || d.status === 'active';
      const checks = d.dnsStatus?.checks ?? [];
      for (const r of await getDomainDns(a.mail_domain_id)) {
        if (!RE_TIPO.test(r.type)) continue;
        const tipo = r.type.toUpperCase() as RegistroDns['tipo'];
        let valor = r.content;
        let prioridad: number | undefined;
        const mx = tipo === 'MX' ? /^(\d+)\s+(.+)$/.exec(r.content) : null;
        if (mx) {
          prioridad = Number(mx[1]);
          valor = mx[2];
        }
        const check = checks.find((c) => (c as { type?: string; name?: string }).type?.toUpperCase() === tipo && (c as { name?: string }).name === r.name) as { ok?: boolean } | undefined;
        registros.push({ tipo, nombre: r.name, valor, ...(prioridad != null ? { prioridad } : {}), para: 'correo', listo: check?.ok ?? correo });
      }
    } catch (err) {
      if (!(err instanceof MailwayError)) throw err;
    }
  }
  const estado: EstadoDns = { web, correo, registros, comprobadoAt: Date.now() };
  actualizar(a.id, { estado_dns: JSON.stringify(estado) });
  return estado;
}

/** Servicio de la maqueta (`maqueta-<slug>`, web estática subida) del que sale la web del cliente. */
function servicioMaqueta(slug: string): ServiceRow | null {
  const filas = negocioAll<{ id: string }>('SELECT id FROM services WHERE slug = ?', `maqueta-${slug}`);
  if (filas.length !== 1) return null;
  const s = getService(filas[0].id);
  return s && s.type === 'image' && (s.config as ImageConfig).staticSite ? s : null;
}

/** Quita lo que solo vale para la propuesta (banda, `noindex`): lo marca el generador de maquetas. */
export function sinPropuesta(html: string): string {
  return html.replace(/<!--nubimio:propuesta-->[\s\S]*?<!--\/nubimio:propuesta-->/g, '');
}

function esSoloPropuesta(html: string): boolean {
  return /<meta\s+name=["']nubimio-solo-propuesta["']/i.test(html);
}

/** Proyecto y web estática en la cuenta del cliente, con la maqueta limpia y su dominio. */
async function asegurarWeb(a: AltaRow): Promise<AltaRow> {
  if (a.servicio_id && getService(a.servicio_id)) return a;
  const ws = getWorkspace(a.workspace_id);
  if (!ws) throw new FalloPaso('La cuenta ya no existe.', false);
  if (!a.propuesta_slug) throw new FalloPaso('El presupuesto no indica la maqueta (campo «Maqueta»).', false);
  const maqueta = servicioMaqueta(a.propuesta_slug);
  if (!maqueta) throw new FalloPaso(`No se encuentra la maqueta «${a.propuesta_slug}» publicada en Skyway.`, false);
  const dominio = a.dominio!;

  let proyectoId = a.proyecto_id && getProject(a.proyecto_id) ? a.proyecto_id : null;
  if (!proyectoId) {
    const base = slugify(`web-${a.negocio}`).slice(0, 40) || 'web';
    let slug = base;
    for (let i = 2; projectSlugExists(slug); i++) slug = `${base}-${i}`;
    proyectoId = createProject(`Web de ${a.negocio}`.slice(0, 80), slug, ws.name, ws.id).id;
    a = actualizar(a.id, { proyecto_id: proyectoId });
  }

  // La misma regla que para un cliente: nunca un nombre de Mailway ni uno reservado por el operador.
  const claim = { projectId: proyectoId, serviceId: null, isAdmin: false };
  const conflicto = domainClaimError([dominio], claim);
  if (conflicto) throw new FalloPaso(conflicto, false);
  const { domains, sinPareja } = dominiosConPareja([dominio], { claim });

  const { files } = await listarSitio(maqueta.id);
  const cfg: ImageConfig = {
    image: imagenServidorWeb(),
    port: 80,
    staticSite: {},
    // La maqueta no lleva «Aviso legal y privacidad», y sin esa página no se
    // cuentan visitas (docs/VISITAS.md): se activa al publicarla con los datos
    // del cliente.
    visitas: false,
    healthcheckPath: '/.skyway/health',
    domains,
    dominiosSinPareja: sinPareja.length > 0 ? sinPareja : undefined,
  };
  let servicio: ServiceRow;
  try {
    servicio = createService(proyectoId, 'Web', uniqueServiceSlug(proyectoId, 'Web'), 'image', cfg);
  } catch (err) {
    // El tope de la cuenta o la cuota: no se arregla solo.
    throw new FalloPaso((err as Error).message || 'No se ha podido crear la web.', false);
  }
  a = actualizar(a.id, { servicio_id: servicio.id });

  // Copia de la maqueta, sin lo que solo es de la propuesta.
  let copiados = 0;
  for (const f of files) {
    let contenido = await leerArchivo(maqueta.id, f.path, MAX_BYTES_SITIO);
    if (/\.html?$/i.test(f.path)) {
      const html = contenido.toString('utf8');
      if (esSoloPropuesta(html)) continue;
      contenido = Buffer.from(sinPropuesta(html), 'utf8');
    } else if (f.path === 'robots.txt' && contenido.toString('utf8').startsWith('# nubimio:solo-propuesta')) {
      contenido = Buffer.from(`User-agent: *\nAllow: /\n\nSitemap: https://${dominio}/sitemap.xml\n`, 'utf8');
    }
    await escribirArchivo(servicio.id, f.path, contenido, { bytesSitio: MAX_BYTES_SITIO });
    copiados++;
  }
  if (copiados === 0) throw new FalloPaso('La maqueta no tiene archivos que publicar.', false);
  triggerDeploy(servicio.id, 'initial');
  evento(a.id, 'web', `Web creada en el proyecto «Web de ${a.negocio}» con ${copiados} archivos de la maqueta y publicada para ${domains.join(' y ')}.`);

  // Dominio comprado por Nubimio: la zona es nuestra y el DNS de la web se pone solo.
  if (a.modo === 'nuevo') {
    const token = tokenCloudflareGuardado();
    if (token) {
      const r = await aplicarDnsDominios(token, domains, { projectId: proyectoId });
      const malos = r.filter((x) => x.action === 'error');
      evento(a.id, 'dns_web', malos.length ? `DNS de la web con errores: ${malos.map((m) => m.message).join(' ')}` : 'DNS de la web creado en Cloudflare.');
    } else {
      evento(a.id, 'dns_web', 'No hay token de Cloudflare en Skyway (Ajustes → Cloudflare): el registro de la web hay que ponerlo a mano.');
    }
  }
  return a;
}

async function asegurarBuzon(a: AltaRow): Promise<AltaRow> {
  if (a.buzon_id || !a.mail_domain_id) return a;
  let creado;
  try {
    creado = await createMailbox({ domainId: a.mail_domain_id, localPart: BUZON_POR_DEFECTO, displayName: a.negocio.slice(0, 80) });
  } catch (err) {
    if (err instanceof MailwayError && err.status === 409) {
      throw new FalloPaso(`El buzón ${BUZON_POR_DEFECTO}@${a.dominio} ya existe en Mailway: revísalo.`, false);
    }
    throw err;
  }
  evento(a.id, 'buzon', `Buzón ${creado.mailbox.email} creado.`);
  return actualizar(a.id, { buzon_id: creado.mailbox.id, buzon: creado.mailbox.email });
}

// ---------------------------------------------------------------------------
// Lo que hace el cliente (página del dominio y respuesta por correo)
// ---------------------------------------------------------------------------

function asegurarAbierta(a: AltaRow): void {
  if (a.estado === 'hecho' || a.estado === 'cancelada') throw new AltaError(409, 'alta_cerrada', 'Esta alta ya está cerrada.');
}

function dominioPropioValido(texto: string): string | null {
  const d = texto
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  if (!DOMINIO_PROPIO_RE.test(d)) return null;
  // Solo el dominio registrable (sunegocio.es, sunegocio.com.es), nunca un
  // subdominio: un subdominio de otra zona podría ser de otro cliente.
  const partes = d.split('.');
  if (partes.length === 2) return d;
  if (partes.length === 3 && SEGUNDO_NIVEL.has(`${partes[1]}.${partes[2]}`)) return d;
  return null;
}

/** Segundos niveles públicos habituales en los que el dominio registrable tiene tres partes. */
const SEGUNDO_NIVEL = new Set(['com.es', 'org.es', 'nom.es', 'gob.es', 'edu.es', 'co.uk', 'org.uk', 'com.ar', 'com.mx', 'com.co', 'com.pe', 'com.br']);

/** Precio y sobrecoste de un nombre que escribe el cliente. */
export async function comprobarNombre(a: AltaRow, nombre: string): Promise<{ dominio: string; libre: boolean; precioCents: number | null; sobrecosteCents: number; motivo?: string }> {
  asegurarAbierta(a);
  const dominio = normalizarDominio(nombre);
  if (!dominio) throw new AltaError(400, 'dominio_invalido', 'Escriba un nombre terminado en .es o .com.');
  const ext = extensionDe(dominio);
  if (!ext || !registradorConfigurado(ext)) throw new AltaError(503, 'registrador_no_configurado', 'Ahora mismo no se pueden comprobar dominios. Inténtelo más tarde.');
  const [d] = await comprobarDominios([dominio]);
  const tope = topeDominioCents();
  const precio = d?.precioCents ?? null;
  return {
    dominio,
    libre: !!d?.libre,
    precioCents: precio,
    sobrecosteCents: precio != null && precio > tope ? Math.ceil((precio - tope) / 100) * 100 : 0,
    ...(d?.motivo ? { motivo: d.motivo } : {}),
  };
}

/** Producto del catálogo que compra un dominio (`provision.kind === 'domain'`). */
function productoDominio() {
  return listProducts(false).find((p) => parseProvision((p as { provision?: unknown }).provision).kind === 'domain') ?? null;
}

/** Presupuesto aparte (sobrecoste o «Dominio nuevo»), enviado al cliente. Devuelve su enlace. */
async function presupuestoExtra(a: AltaRow, linea: { label: string; unitCents: number }): Promise<{ id: string; url: string | null }> {
  const producto = productoDominio();
  if (!producto) throw new AltaError(503, 'registrador_no_configurado', 'Ahora mismo no se puede ofrecer este dominio. Le escribiremos en breve.');
  const ws = getWorkspace(a.workspace_id)!;
  const q = createQuote(
    {
      workspaceId: ws.id,
      customerName: a.negocio,
      email: correoCliente(a) ?? undefined,
      title: linea.label,
      lines: [{ productId: producto.id, label: linea.label, qty: 1, unitCents: linea.unitCents, period: 'once' }],
      recurringStart: 'on_payment',
    },
    'sistema',
  );
  const r = await sendQuote(q, { sendEmail: true }, 'sistema');
  return { id: q.id, url: r.url ?? quotePublicUrl(r.quote) };
}

/** El cliente elige un nombre (de la lista o uno que ha comprobado). */
export async function elegirDominio(a: AltaRow, texto: string, via: 'web' | 'correo' | 'whatsapp'): Promise<{ alta: AltaRow; presupuestoUrl: string | null }> {
  asegurarAbierta(a);
  if (a.dominio && a.estado !== 'esperando_dominio') throw new AltaError(409, 'ya_elegido', 'Ya ha elegido un dominio.');
  if (a.modo !== 'nuevo' || a.estado !== 'esperando_dominio') throw new AltaError(409, 'ya_elegido', 'En este momento no se puede elegir un dominio.');
  const dominio = normalizarDominio(texto);
  if (!dominio) throw new AltaError(400, 'dominio_invalido', 'Escriba un nombre terminado en .es o .com.');
  const comprobado = await comprobarNombre(a, dominio);
  if (!comprobado.libre || comprobado.precioCents == null) throw new AltaError(409, 'dominio_ocupado', `${dominio} ya no está libre. Elija otro nombre.`);
  const opciones = opcionesDe(a).filter((o) => o.dominio !== dominio);
  const ext = extensionDe(dominio) ?? 'es';
  opciones.push({ dominio, precioCents: comprobado.precioCents, sobrecosteCents: comprobado.sobrecosteCents, extension: ext });
  evento(a.id, 'elegido', `El cliente ha elegido ${dominio} (${via === 'correo' ? 'respondiendo al correo' : via === 'whatsapp' ? 'por WhatsApp' : 'en la web'}).`);
  if (comprobado.sobrecosteCents > 0) {
    const reservada = negocioRun(
      "UPDATE altas_web SET dominio = ?, opciones = ?, estado = 'esperando_pago_extra', siguiente_at = NULL, updated_at = ? WHERE id = ? AND estado = 'esperando_dominio' AND modo = 'nuevo' AND dominio IS NULL",
      dominio,
      JSON.stringify(opciones),
      Date.now(),
      a.id,
    );
    if (reservada !== 1) throw new AltaError(409, 'ya_elegido', 'Ya ha elegido un dominio.');
    const extra = await presupuestoExtra(a, { label: `Sobrecoste del dominio ${dominio}`, unitCents: comprobado.sobrecosteCents });
    const alta = actualizar(a.id, { extra_quote_id: extra.id });
    evento(a.id, 'pago_extra', `Enviado el presupuesto del sobrecoste de ${dominio}.`);
    return { alta, presupuestoUrl: extra.url };
  }
  // Reserva atómica: dos elecciones cruzadas (dos pestañas, la web y el correo)
  // no pueden pasar las dos a comprar.
  const reservada = negocioRun(
    "UPDATE altas_web SET dominio = ?, opciones = ?, estado = 'registrando', siguiente_at = ?, updated_at = ? WHERE id = ? AND estado = 'esperando_dominio' AND modo = 'nuevo' AND dominio IS NULL",
    dominio,
    JSON.stringify(opciones),
    Date.now(),
    Date.now(),
    a.id,
  );
  if (reservada !== 1) throw new AltaError(409, 'ya_elegido', 'Ya ha elegido un dominio.');
  await avanzarAlta(a.id);
  return { alta: getAlta(a.id)!, presupuestoUrl: null };
}

/** El cliente ya tiene dominio. */
export async function indicarDominioPropio(a: AltaRow, texto: string): Promise<AltaRow> {
  asegurarAbierta(a);
  if (a.estado !== 'esperando_dominio' || a.modo === 'nuevo') throw new AltaError(409, 'ya_elegido', 'En este momento no se puede cambiar el dominio.');
  const dominio = dominioPropioValido(texto);
  if (!dominio) throw new AltaError(400, 'dominio_invalido', 'Escriba su dominio, por ejemplo «sunegocio.es».');
  actualizar(a.id, { modo: 'propio', dominio, estado: 'esperando_dns', recordatorio_at: null, recordatorios: 0, siguiente_at: Date.now() });
  evento(a.id, 'propio', `El cliente indica que ya tiene el dominio ${dominio}.`);
  await avanzarAlta(a.id);
  return getAlta(a.id)!;
}

/** El cliente no tiene dominio (o prefiere uno nuevo): presupuesto «Dominio nuevo» al precio del catálogo. */
export async function pedirDominioNuevo(a: AltaRow): Promise<{ alta: AltaRow; presupuestoUrl: string | null }> {
  asegurarAbierta(a);
  if (a.modo === 'nuevo' || a.extra_quote_id) throw new AltaError(409, 'ya_elegido', 'El dominio nuevo ya está pedido.');
  if (a.estado !== 'esperando_dominio' && a.estado !== 'esperando_dns') throw new AltaError(409, 'ya_elegido', 'En este momento no se puede cambiar el dominio.');
  const producto = productoDominio();
  if (!producto) throw new AltaError(503, 'registrador_no_configurado', 'Ahora mismo no se puede ofrecer un dominio nuevo. Le escribiremos en breve.');
  const extra = await presupuestoExtra(a, { label: producto.name, unitCents: producto.price_cents });
  // El dominio propio anterior deja de contar: el correo irá en el nuevo.
  const alta = actualizar(a.id, { modo: 'nuevo', dominio: null, mail_domain_id: null, estado_dns: null, estado: 'esperando_pago_extra', extra_quote_id: extra.id, siguiente_at: null, recordatorio_at: null, recordatorios: 0 });
  evento(a.id, 'pago_extra', 'El cliente pide un dominio nuevo: enviado su presupuesto.');
  return { alta, presupuestoUrl: extra.url };
}

// ---------------------------------------------------------------------------
// Administración
// ---------------------------------------------------------------------------

export async function reintentarAlta(altaId: string): Promise<AltaRow> {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  if (a.estado === 'hecho' || a.estado === 'cancelada') throw new AltaError(409, 'alta_cerrada', 'Esta alta ya está cerrada.');
  if (a.estado === 'atencion') {
    // Vuelve al paso que corresponde a lo que ya se tiene.
    const estado: EstadoAlta = a.servicio_id || (a.registrador && a.dominio) ? 'publicando' : a.modo === 'propio' && a.dominio ? 'esperando_dns' : a.modo === 'nuevo' && a.dominio ? 'registrando' : 'esperando_dominio';
    actualizar(a.id, { estado, intentos: 0, siguiente_at: Date.now() });
  } else {
    actualizar(a.id, { intentos: 0, siguiente_at: Date.now() });
  }
  evento(a.id, 'reintento_manual', 'Reintento pedido desde el panel.');
  await avanzarAlta(a.id);
  return getAlta(a.id)!;
}

export function cancelarAlta(altaId: string): AltaRow {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  if (a.estado === 'hecho' || a.estado === 'cancelada') throw new AltaError(409, 'alta_cerrada', 'Esta alta ya está cerrada.');
  evento(a.id, 'cancelada', 'Alta cancelada desde el panel. No se ha borrado nada de lo creado.');
  return actualizar(a.id, { estado: 'cancelada', siguiente_at: null });
}

/**
 * Código de traslado: va por correo al cliente (el titular), nunca por la API.
 * El .es no lo usa; el de Cloudflare se saca a mano en su panel.
 */
export async function enviarCodigoTraslado(altaId: string): Promise<{ enviado: boolean; motivo: 'enviado' | 'es_sin_codigo' | 'manual_cloudflare' | 'sin_dominio'; panelUrl?: string }> {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  if (!a.dominio || !a.registrador) return { enviado: false, motivo: 'sin_dominio' };
  const r = await obtenerCodigoTraslado(a.dominio);
  if (r.motivo === 'no_registrado') return { enviado: false, motivo: 'sin_dominio' };
  if (r.motivo === 'es_sin_codigo') {
    const to = correoCliente(a);
    if (to && canSendMail()) {
      await sendBrandMail({
        to,
        formal: true,
        subject: `Traslado del dominio ${a.dominio}`,
        label: 'Dominio',
        preheader: 'Instrucciones para trasladar su dominio .es a otro proveedor.',
        heading: 'Cómo trasladar su dominio',
        paragraphs: [
          saludoCliente(a),
          'Los dominios .es no utilizan código de traslado. Para llevar su dominio a otro proveedor, solicite el traslado en el proveedor nuevo.',
          'Recibirá un correo en esta dirección, que es la del titular del dominio, para confirmarlo. El traslado se completa en unos días.',
        ],
        details: [{ label: 'Dominio', value: a.dominio }],
        kind: 'alta_web',
        workspaceId: a.workspace_id,
      });
      evento(a.id, 'traslado', 'Enviadas al titular las instrucciones de traslado del .es.');
    }
    return { enviado: !!to, motivo: 'es_sin_codigo' };
  }
  if (!r.codigo) {
    const panelUrl = panelRegistradorUrl(a.dominio);
    return { enviado: false, motivo: 'manual_cloudflare', ...(panelUrl ? { panelUrl } : {}) };
  }
  const to = correoCliente(a);
  if (!to || !canSendMail()) throw new AltaError(503, 'sin_correo', 'No hay correo configurado o falta la dirección del cliente.');
  await sendBrandMail({
    to,
    formal: true,
    subject: `Código de traslado de ${a.dominio}`,
    label: 'Dominio',
    preheader: 'El código para trasladar su dominio a otro proveedor.',
    heading: 'Código de traslado de su dominio',
    paragraphs: [
      saludoCliente(a),
      'Este es el código para trasladar su dominio a otro proveedor. Introdúzcalo en el proveedor nuevo cuando se lo solicite.',
      '**No lo comparta con nadie más**: permite trasladar el dominio.',
    ],
    details: [
      { label: 'Dominio', value: a.dominio },
      { label: 'Código', value: r.codigo },
    ],
    kind: 'alta_web',
    workspaceId: a.workspace_id,
  });
  evento(a.id, 'traslado', 'Enviado al titular el código de traslado.');
  return { enviado: true, motivo: 'enviado' };
}

// ---------------------------------------------------------------------------
// Vistas
// ---------------------------------------------------------------------------

export function vistaPortal(a: AltaRow) {
  const dns = estadoDnsDe(a);
  const extra = extraPendiente(a);
  return {
    negocio: a.negocio,
    estado: a.estado,
    modo: a.modo,
    dominio: a.dominio,
    opciones: a.modo === 'nuevo' ? opcionesDe(a).map((o) => ({ dominio: o.dominio, precioCents: o.precioCents, sobrecosteCents: o.sobrecosteCents, extension: o.extension })) : [],
    registros: a.modo === 'propio' ? (dns?.registros ?? []) : [],
    puedeElegir: a.estado === 'esperando_dominio' && a.modo === 'nuevo' && !a.dominio,
    puedeIndicarPropio: a.estado === 'esperando_dominio' && a.modo === 'pendiente',
    presupuestoUrl: extra ? quotePublicUrl(extra) : null,
    topeCents: topeDominioCents(),
  };
}

export function vistaAdmin(a: AltaRow, conDetalle = false) {
  const ws = getWorkspace(a.workspace_id);
  const q = getQuote(a.quote_id);
  const base = {
    id: a.id,
    workspaceId: a.workspace_id,
    workspaceName: ws?.name ?? '',
    quoteId: a.quote_id,
    quoteNumber: q?.number ?? '',
    negocio: a.negocio,
    estado: a.estado,
    modo: a.modo,
    dominio: a.dominio,
    registrador: a.registrador,
    createdAt: a.created_at,
    updatedAt: a.updated_at,
    ultimoError: a.ultimo_error,
  };
  if (!conDetalle) return base;
  return {
    ...base,
    opciones: opcionesDe(a),
    registros: estadoDnsDe(a)?.registros ?? [],
    buzon: a.buzon,
    eventos: eventosDeAlta(a.id),
  };
}

// ---------------------------------------------------------------------------
// Correos al cliente (de usted)
// ---------------------------------------------------------------------------

function fmtEur(cents: number): string {
  return `${new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100)}\u00a0€`;
}

interface CorreoAlta {
  subject: string;
  label: string;
  preheader: string;
  heading: string;
  paragraphs: string[];
  action?: { label: string; url: string };
  choices?: { label: string; url: string }[];
  details?: { label: string; value: string }[];
  footnote?: string;
  showUrl?: boolean;
}

async function enviar(a: AltaRow, correo: CorreoAlta, clave: string): Promise<boolean> {
  const to = correoCliente(a);
  if (!to || !canSendMail()) {
    evento(a.id, 'correo_no_enviado', `No se ha enviado «${correo.subject}»: no hay correo configurado o falta la dirección del cliente.`);
    return false;
  }
  const r = await sendBrandMail({
    to,
    formal: true,
    ...correo,
    paragraphs: [saludoCliente(a), ...correo.paragraphs],
    subject: `${correo.subject} [${referenciaAlta(a)}]`,
    replyTo: buzonRespuestas() ?? undefined,
    kind: 'alta_web',
    workspaceId: a.workspace_id,
    idempotencyKey: `${a.id}:${clave}`,
  });
  if (!r.ok) {
    evento(a.id, 'correo_no_enviado', `No se ha podido enviar «${correo.subject}»: ${r.error}`);
    return false;
  }
  evento(a.id, 'correo', `Enviado «${correo.subject}».`);
  return true;
}

async function correoEleccion(a: AltaRow, recordatorio: boolean): Promise<void> {
  const enlace = enlaceAlta(a);
  const pre = recordatorio ? 'Recordatorio: ' : '';
  if (a.modo === 'nuevo') {
    const opciones = opcionesDe(a);
    const respuestas = buzonRespuestas();
    await enviar(
      a,
      {
        subject: `${pre}Elija el nombre de su web`,
        label: 'Dominio',
        preheader: 'Elija la dirección de su web entre los nombres disponibles.',
        heading: 'Elija el nombre de su web',
        paragraphs: [
          'Hemos recibido su pago. Para publicar su web y crear su correo profesional, elija la dirección que prefiera entre estos nombres, cuya disponibilidad hemos comprobado.',
          respuestas ? 'Pulse el botón del nombre que prefiera o responda a este correo con su número.' : 'Pulse el botón del nombre que prefiera.',
          'Si prefiere otro nombre, puede comprobar su disponibilidad en la página de su alta.',
        ],
        details: [
          { label: 'Negocio', value: a.negocio },
          ...opciones.map((o, i) => ({ label: `Opción ${i + 1}`, value: o.sobrecosteCents > 0 ? `${o.dominio} (+${fmtEur(o.sobrecosteCents)} + IVA)` : o.dominio })),
        ],
        choices: opciones.map((o, i) => ({ label: `${i + 1}. ${o.dominio}`, url: enlaceAlta(a, o.dominio) ?? '' })).filter((c) => c.url),
        action: enlace ? { label: 'Ver todas las opciones', url: enlace } : undefined,
        footnote: 'El dominio se registra a su nombre en cuanto lo elija.',
      },
      `eleccion:${a.recordatorios}`,
    );
    return;
  }
  await enviar(
    a,
    {
      subject: `${pre}¿Tiene ya un dominio para su web?`,
      label: 'Dominio',
      preheader: 'Indique en qué dirección se publicará su web.',
      heading: '¿Tiene ya un dominio?',
      paragraphs: [
        'Hemos recibido su pago. Para publicar su web y activar su correo profesional, necesitamos saber en qué dirección se publicarán.',
        'Si ya tiene un dominio (por ejemplo, sunegocio.es), indíquelo y le enviaremos los registros que debe añadir. Si no lo tiene, podemos registrar uno a su nombre.',
      ],
      details: [{ label: 'Negocio', value: a.negocio }],
      action: enlace ? { label: 'Indicar el dominio', url: enlace } : undefined,
    },
    `pregunta:${a.recordatorios}`,
  );
}

async function correoRegistros(a: AltaRow, dns: EstadoDns, recordatorio: boolean): Promise<void> {
  const enlace = enlaceAlta(a);
  const pendientes = dns.registros.filter((r) => !r.listo);
  await enviar(
    a,
    {
      subject: `${recordatorio ? 'Recordatorio: ' : ''}Configure el dominio ${a.dominio}`,
      label: 'Dominio',
      preheader: 'Los registros que debe añadir para publicar su web y activar su correo.',
      heading: 'Configure su dominio',
      paragraphs: [
        'Para publicar su web y activar su correo profesional, añada estos registros en el panel de su proveedor de dominio (la empresa en la que lo contrató). Si lo prefiere, reenvíe este correo a la persona que gestiona su dominio.',
        'Comprobamos el dominio cada 15 minutos. Cuando esté correcto, publicaremos la web y le enviaremos los datos de su correo.',
      ],
      details: [
        { label: 'Dominio', value: a.dominio ?? '' },
        ...(pendientes.length > 0 ? pendientes : dns.registros).map((r) => ({
          label: `${r.tipo} ${r.nombre}`,
          value: `${r.prioridad != null ? `${r.prioridad} ` : ''}${r.valor}`,
        })),
      ],
      action: enlace ? { label: 'Ver los registros y su estado', url: enlace } : undefined,
    },
    `registros:${a.recordatorios}`,
  );
}

async function correoTerminada(a: AltaRow): Promise<void> {
  let enlaceCorreo: string | null = null;
  if (a.buzon_id) {
    try {
      enlaceCorreo = (await createSetupLink(a.buzon_id, { includePassword: true })).url;
    } catch {
      enlaceCorreo = null;
    }
  }
  await enviar(
    a,
    {
      subject: 'Su web y su correo ya están activos',
      label: 'Bienvenida',
      preheader: 'Su web está publicada y su correo profesional está activo.',
      heading: 'Su web y su correo ya están activos',
      paragraphs: [
        'Su web ya está publicada y su correo profesional está activo.',
        enlaceCorreo
          ? 'Pulse el botón para configurar su buzón en el móvil o en el ordenador. **El enlace caduca**: le recomendamos utilizarlo cuanto antes.'
          : '',
        'Si necesita cambiar algo de la web, responda a este correo.',
      ],
      details: [
        { label: 'Negocio', value: a.negocio },
        { label: 'Web', value: `https://${a.dominio}` },
        { label: 'Buzón', value: a.buzon ?? '' },
      ],
      action: enlaceCorreo ? { label: 'Configurar el correo', url: enlaceCorreo } : { label: 'Ver la web', url: `https://${a.dominio}` },
      showUrl: !!enlaceCorreo,
    },
    'terminada',
  );
}

// ---------------------------------------------------------------------------
// Tarea periódica
// ---------------------------------------------------------------------------

let tickEnCurso = false;

/** Reanuda lo que toca, manda recordatorios y lee las respuestas por correo. Nunca lanza ni se solapa. */
export async function altasTick(now = Date.now()): Promise<void> {
  if (tickEnCurso) return;
  tickEnCurso = true;
  try {
    liberarPagosExtra(now);
    const listas = negocioAll<{ id: string }>(
      `SELECT id FROM altas_web WHERE estado IN ('esperando_dominio', 'registrando', 'esperando_dns', 'publicando') AND siguiente_at IS NOT NULL AND siguiente_at <= ? ORDER BY siguiente_at ASC LIMIT 50`,
      now,
    );
    for (const { id } of listas) await avanzarAlta(id);
    await recordatorios(now);
    if (respuestasConfiguradas()) await procesarRespuestas();
  } catch {
    /* aislado: el resto del tick sigue */
  } finally {
    tickEnCurso = false;
  }
}

async function recordatorios(now: number): Promise<void> {
  const esperando = negocioAll<AltaRow>(
    "SELECT * FROM altas_web WHERE estado IN ('esperando_dominio', 'esperando_dns') AND recordatorio_at IS NOT NULL",
  );
  for (const a of esperando) {
    const desde = a.recordatorio_at!;
    const primero = a.created_at;
    if (now - primero >= ATENCION_DIAS * DIA && a.recordatorios >= RECORDATORIOS_DIAS.length) {
      pasarAAtencion(a, a.estado === 'esperando_dns' ? 'El cliente no ha configurado el DNS en 14 días.' : 'El cliente no ha elegido dominio en 14 días.');
      continue;
    }
    const toca = RECORDATORIOS_DIAS[a.recordatorios];
    if (toca == null || now - primero < toca * DIA || now - desde < DIA) continue;
    // Se marca antes de enviar: dos pasadas no mandan dos.
    if (negocioRun('UPDATE altas_web SET recordatorios = recordatorios + 1, recordatorio_at = ? WHERE id = ? AND recordatorios = ?', now, a.id, a.recordatorios) !== 1) continue;
    const fila = getAlta(a.id)!;
    try {
      if (fila.estado === 'esperando_dns') {
        const dns = estadoDnsDe(fila) ?? (await comprobarDns(fila));
        await correoRegistros(fila, dns, true);
      } else {
        await correoEleccion(fila, true);
      }
    } catch {
      /* el siguiente recordatorio lo intentará otra vez */
    }
  }
}

/** Respuestas al correo de los nombres: un número o un dominio. Lo que no se entiende va a una persona. */
async function procesarRespuestas(): Promise<void> {
  const respuestas = await leerRespuestas();
  for (const r of respuestas) {
    try {
      const ref = /\[ALTA-([A-Z0-9]{4,8})\]/.exec(r.asunto)?.[1];
      const a = ref
        ? negocioAll<AltaRow>("SELECT * FROM altas_web WHERE estado IN ('esperando_dominio', 'esperando_dns', 'esperando_pago_extra', 'atencion')").find((x) => referenciaAlta(x) === `ALTA-${ref}`) ?? null
        : null;
      if (!a) {
        await marcarProcesada(r.id);
        continue;
      }
      // Solo cuenta lo que escribe el propio cliente: cualquiera puede responder a un correo reenviado.
      const remite = r.de.toLowerCase();
      const cliente = correoCliente(a);
      if (!cliente || remite !== cliente) {
        evento(a.id, 'respuesta', `Respuesta de ${remite}, que no es el correo del cliente: no se tiene en cuenta.`);
        await marcarProcesada(r.id);
        continue;
      }
      if (!r.autenticado) {
        evento(a.id, 'respuesta', 'Respuesta sin remitente comprobado (DMARC): no se compra nada por correo.');
        await avisarRespuesta(a, r.texto);
        await marcarProcesada(r.id);
        continue;
      }
      const opciones = opcionesDe(a).map((o) => o.dominio);
      const leida = a.estado === 'esperando_dominio' && a.modo === 'nuevo' ? interpretarEleccion(r.texto, opciones) : null;
      // Por correo solo vale una de las opciones propuestas: un nombre escrito a mano se elige en la web.
      const eleccion = leida && opciones.includes(leida.dominio) ? leida : null;
      if (eleccion) {
        try {
          await elegirDominio(a, eleccion.dominio, 'correo');
        } catch (err) {
          evento(a.id, 'respuesta', `No se ha podido aplicar la respuesta (${(err as Error).message}).`);
          await avisarRespuesta(a, r.texto);
        }
      } else {
        evento(a.id, 'respuesta', 'El cliente ha respondido y no se ha podido entender la respuesta.');
        await avisarRespuesta(a, r.texto);
      }
      await marcarProcesada(r.id);
    } catch {
      /* se vuelve a leer en la próxima pasada */
    }
  }
}

async function avisarRespuesta(a: AltaRow, texto: string): Promise<void> {
  await notifyAdmin({
    subject: `Alta de ${a.negocio}: respuesta del cliente`,
    label: 'Alta web',
    preheader: 'La respuesta del cliente sobre su dominio necesita revisión.',
    heading: 'El cliente ha respondido sobre su dominio',
    paragraphs: [
      'No se ha podido interpretar automáticamente la respuesta del cliente. Contéstale y, si es necesario, elige el dominio desde la página de su alta.',
      `**Respuesta del cliente:**\n${texto.slice(0, 1500)}`,
    ],
    details: [
      { label: 'Negocio', value: a.negocio },
      { label: 'Cuenta', value: getWorkspace(a.workspace_id)?.name ?? '' },
      { label: 'Dominio', value: a.dominio ?? '' },
    ],
    workspaceId: a.workspace_id,
    type: 'alta_web',
  });
}

export const _pruebas = { ESTADOS_ABIERTOS, hashToken, dominioPropioValido };
