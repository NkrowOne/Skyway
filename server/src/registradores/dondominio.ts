/**
 * API de Dondominio (https://dondominio.dev/en/api/docs/api/, consultada el
 * 21-12-2026): solo lo que usa la compra automática de los .es.
 *
 * - Base `https://simple-api.dondominio.net/<orden>/`, siempre por POST (lo que
 *   llega por GET se ignora) con `apiuser`, `apipasswd` y `output-format=json`.
 *   Dondominio exige además dar de alta la IP de salida del servidor.
 * - Sobre: `success`, `errorCode` (0 = bien), `errorCodeMsg`, `responseData`.
 * - `domain/check` `{domain}` → `responseData.domains[]` con `name`,
 *   `available`, `premium`, `price` (anual) y `currency`.
 * - `domain/create` `{domain, period, premium, nameservers, ownerContact*}`.
 * - `domain/getinfo` `{domain, infoType: status}` y `domain/getauthcode`
 *   `{domain}` → `responseData.authcode`.
 * - `domain/update` `{domain, updateType: renewalMode, renewalMode}` con
 *   `autorenew`, `manual` o `letexpire`: Nubimio deja cada dominio en `manual`
 *   y lo renueva solo tras cobrar la renovación al cliente.
 * - `domain/renew` `{domain, curExpDate (AAAAMMDD), period}`: renueva; pide la
 *   caducidad actual precisamente para que una orden repetida no renueve dos
 *   veces el mismo año.
 * Comprobado (21-12-2026) contra el SDK oficial (github.com/dondominio/sdk-php,
 * `src/Wrappers/Domain.php`): `domain/update` admite `updateType: renewalMode`
 * con `autorenew`, `manual` o `letexpire`; `domain/renew` pide `curExpDate`
 * (AAAAMMDD o AAAA-MM-DD) y admite `period`; `tsExpir` es el campo de la
 * caducidad de cada dominio (lo usan sus ejemplos).
 * Comprobado (22-12-2026) en dondominio.dev: `tsExpir` va como «AAAA-MM-DD» en
 * `domain/getinfo`, con `renewable` (si está en plazo de renovación); en la
 * respuesta de `domain/create` llega vacía, así que la caducidad guardada tras
 * la compra es calculada y hay que preguntar la real antes de renovar.
 * SIN CONFIRMAR en la documentación: si `domain/check` admite varios dominios a
 * la vez (se pregunta de uno en uno).
 *
 * La contraseña solo viaja en el cuerpo de la petición: nunca en un mensaje.
 */

import { domainToASCII } from 'node:url';
import type { RegistroDs } from './cloudflare';

export const DONDOMINIO_API = 'https://simple-api.dondominio.net';

const TIMEOUT_MS = 30_000;

export interface DdCredenciales {
  usuario: string;
  clave: string;
}

export class DdError extends Error {
  constructor(
    message: string,
    readonly tipo: 'red' | 'proveedor' | 'auth',
    readonly errorCode: number | null = null,
  ) {
    super(message);
  }
}

interface Sobre {
  success?: boolean;
  errorCode?: number;
  errorCodeMsg?: string;
  responseData?: Record<string, any>;
}

/**
 * Errores de acceso (credenciales, IP no autorizada). SIN CONFIRMAR: el rango
 * 1000-1099 se toma por los de sesión y acceso. No decide si se compra, pero un
 * rechazo de acceso con otro código parecería un dominio que ya no está en la
 * cuenta: quien concluya eso comprueba antes el acceso (`caducidadEnRegistrador`).
 */
function esDeAcceso(code: number): boolean {
  return code >= 1000 && code < 1100;
}

async function llamar(cred: DdCredenciales, orden: string, params: Record<string, string>): Promise<Record<string, any>> {
  const cuerpo = new URLSearchParams({ apiuser: cred.usuario, apipasswd: cred.clave, 'output-format': 'json', ...params });
  let res: Response;
  try {
    res = await fetch(`${DONDOMINIO_API}/${orden}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: cuerpo.toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new DdError('No se ha podido conectar con Dondominio.', 'red');
  }
  if (res.status >= 500) throw new DdError(`Dondominio respondió HTTP ${res.status}.`, 'red');
  const sobre = (await res.json().catch(() => null)) as Sobre | null;
  if (!sobre || typeof sobre !== 'object') throw new DdError('Dondominio no ha devuelto una respuesta válida.', 'red');
  if (sobre.success !== true || (sobre.errorCode ?? 0) !== 0) {
    const code = typeof sobre.errorCode === 'number' ? sobre.errorCode : null;
    const msg = `Dondominio: ${String(sobre.errorCodeMsg || 'error sin descripción').slice(0, 250)}${code !== null ? ` (${code})` : ''}`;
    throw new DdError(msg, code !== null && esDeAcceso(code) ? 'auth' : 'proveedor', code);
  }
  return sobre.responseData ?? {};
}

export interface DdComprobacion {
  dominio: string;
  libre: boolean;
  /** Precio de registro en céntimos de euro, hacia arriba (null si no es en EUR o no lo da). */
  precioCents: number | null;
  premium: boolean;
  motivo?: string;
}

function centimosEur(precio: unknown, moneda: unknown): number | null {
  if (typeof moneda === 'string' && moneda.toUpperCase() !== 'EUR') return null;
  const n = typeof precio === 'number' ? precio : Number(precio);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.ceil(Math.round(n * 1000) / 10);
}

export async function comprobarDd(cred: DdCredenciales, dominio: string): Promise<DdComprobacion> {
  const data = await llamar(cred, 'domain/check', { domain: dominio });
  const filas = Array.isArray(data.domains) ? (data.domains as Record<string, any>[]) : [];
  const f = filas.find((x) => String(x?.name ?? '').toLowerCase() === dominio) ?? (filas.length === 1 ? filas[0] : undefined);
  if (!f) return { dominio, libre: false, precioCents: null, premium: false, motivo: 'sin_respuesta' };
  const libre = f.available === true;
  const precio = libre ? centimosEur(f.price, f.currency) : null;
  return {
    dominio,
    libre: libre && precio !== null,
    precioCents: precio,
    premium: f.premium === true,
    motivo: libre ? (precio === null ? 'precio_desconocido' : undefined) : 'no_disponible',
  };
}

export interface DdTitular {
  tipo: 'individual' | 'organization';
  nombre: string;
  apellidos: string;
  organizacion?: string;
  nif: string;
  email: string;
  /** Formato de Dondominio: +34.600000000 */
  telefono: string;
  direccion: string;
  codigoPostal: string;
  ciudad: string;
  provincia: string;
  pais: string;
}

export async function registrarDd(
  cred: DdCredenciales,
  i: { dominio: string; titular: DdTitular; nameServers: string[]; premium: boolean },
): Promise<{ referencia: string | null; expiraMs: number | null }> {
  const params: Record<string, string> = {
    domain: i.dominio,
    period: '1',
    premium: i.premium ? 'true' : 'false',
    nameservers: i.nameServers.join(','),
    ...paramsTitular(i.titular),
  };
  const data = await llamar(cred, 'domain/create', params);
  const d = Array.isArray(data.domains) ? data.domains[0] : undefined;
  const ref = d?.domainID ?? d?.domainId ?? null;
  return { referencia: ref == null ? null : String(ref), expiraMs: caducidadDe(d) };
}

/** Los datos del titular, como los piden el registro y el traslado. */
function paramsTitular(t: DdTitular): Record<string, string> {
  return {
    ownerContactType: t.tipo,
    ownerContactFirstName: t.nombre,
    ownerContactLastName: t.apellidos,
    ownerContactIdentNumber: t.nif,
    ownerContactEmail: t.email,
    ownerContactPhone: t.telefono,
    ownerContactAddress: t.direccion,
    ownerContactPostalCode: t.codigoPostal,
    ownerContactCity: t.ciudad,
    ownerContactState: t.provincia,
    ownerContactCountry: t.pais,
    ...(t.tipo === 'organization' && t.organizacion ? { ownerContactOrgName: t.organizacion } : {}),
  };
}

/** ¿Admite Dondominio el traslado de este dominio? Solo lee. */
export async function trasladableDd(cred: DdCredenciales, dominio: string): Promise<boolean> {
  const data = await llamar(cred, 'domain/checkfortransfer', { domain: dominio });
  const f = Array.isArray(data.domains) ? (data.domains as Record<string, any>[])[0] : undefined;
  return String(f?.name ?? '').toLowerCase() === dominio && f?.transferavail === true;
}

/**
 * Pide el traslado conservando los servidores DNS que tiene. `costeCents`: lo que
 * dice haber cobrado, null si no lo dice.
 */
export async function trasladarDd(cred: DdCredenciales, i: { dominio: string; codigo: string; titular: DdTitular }): Promise<{ costeCents: number | null; referencia: string | null }> {
  const data = await llamar(cred, 'domain/transfer', { domain: i.dominio, nameservers: 'keepns', authcode: i.codigo, ...paramsTitular(i.titular) });
  const ref = (Array.isArray(data.domains) ? data.domains[0] : undefined)?.domainID;
  return { costeCents: data.billing?.total == null ? null : centimosEur(data.billing.total, data.billing.currency), referencia: ref == null ? null : String(ref) };
}

/**
 * Envía otro código para un traslado ya pedido (`domain/transferrestart`; consultado el 26-12-2026). No pide otro
 * traslado, y su respuesta no trae cobro (`billing`). Si algún día lo trajera, se dice.
 */
export async function reiniciarTrasladoDd(cred: DdCredenciales, dominio: string, codigo: string): Promise<{ costeCents: number | null; estado: string }> {
  const data = await llamar(cred, 'domain/transferrestart', { domain: dominio, authcode: codigo });
  return { costeCents: data.billing?.total == null ? 0 : centimosEur(data.billing.total, data.billing.currency), estado: String(data.status ?? '').slice(0, 40) };
}

/** Lo que Dondominio ha anotado del dominio (`domain/gethistory`, consultado el 26-12-2026), del más antiguo al más reciente. */
export async function historialDd(cred: DdCredenciales, dominio: string): Promise<{ cuando: string; texto: string }[]> {
  const data = await llamar(cred, 'domain/gethistory', { domain: dominio });
  const lineas = Array.isArray(data.history) ? (data.history as Record<string, unknown>[]) : [];
  return lineas
    .map((l) => ({ cuando: String(l?.ts ?? ''), texto: [l?.title, l?.message].filter(Boolean).join(': ') }))
    .filter((l) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(l.cuando) && l.texto)
    .sort((a, b) => a.cuando.localeCompare(b.cuando));
}

/** Caducidad `tsExpir` de Dondominio («AAAA-MM-DD», con o sin hora) en milisegundos UTC, o null. */
export function caducidadDe(d: Record<string, any> | undefined | null): number | null {
  const t = d?.tsExpir;
  if (typeof t !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/.exec(t.trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Date.UTC normaliza fechas imposibles; no convertirlas en otra caducidad válida.
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === m[0].slice(0, 10) ? ms : null;
}

function aaaammdd(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Deja el dominio en renovación manual: Dondominio ya no lo renueva solo (ni
 * lo cobra) al caducar. Es la condición para renovar solo lo que el cliente ha
 * pagado.
 */
export async function renovacionManualDd(cred: DdCredenciales, dominio: string): Promise<void> {
  await ponerModoRenovacionDd(cred, dominio, 'manual');
}

/** §5.27.3 de la API. `letexpire` suprime también avisos del proveedor: solo con baja del dominio explícita. */
export type DdModoRenovacion = 'autorenew' | 'manual' | 'letexpire';

/** El ACK de `domain/update` no contiene renewalMode; confirmar la lectura antes de declararlo aplicado. */
export async function ponerModoRenovacionDd(cred: DdCredenciales, dominio: string, modo: DdModoRenovacion): Promise<void> {
  await llamar(cred, 'domain/update', { domain: dominio, updateType: 'renewalMode', renewalMode: modo });
  const estado = await vigenciaDd(cred, dominio);
  if (estado.modo !== modo) throw new DdError('Dondominio no ha confirmado el modo de renovación solicitado.', 'red');
}

/**
 * Servidores de nombres que tiene el dominio en Dondominio (`domain/getinfo`
 * con `infoType: nameservers`), en minúsculas. Se aceptan las dos formas en que
 * puede venir la lista: textos o filas con `name`.
 */
export async function nameserversDd(cred: DdCredenciales, dominio: string): Promise<string[]> {
  const data = await llamar(cred, 'domain/getinfo', { domain: dominio, infoType: 'nameservers' });
  const lista = Array.isArray(data.nameservers) ? data.nameservers : Array.isArray(data.domains?.[0]?.nameservers) ? data.domains[0].nameservers : [];
  return lista
    .map((n: unknown) => (typeof n === 'string' ? n : typeof (n as { name?: unknown })?.name === 'string' ? (n as { name: string }).name : ''))
    .map((n: string) => n.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
}

const HOST_NS_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;

/** ¿Es un nombre de host completo? Sin comas ni espacios: la lista viaja separada por comas. */
export function nameserverValido(ns: string): boolean {
  return HOST_NS_RE.test(ns);
}

/** Pone los servidores de nombres (`domain/update`, `updateType: nameservers`, de 2 a 7 separados por comas). */
export async function ponerNameserversDd(cred: DdCredenciales, dominio: string, nameServers: string[]): Promise<void> {
  // Cada uno se valida antes de unirlos: una coma colada añadiría un servidor ajeno.
  if (nameServers.length < 2 || nameServers.length > 7 || !nameServers.every(nameserverValido)) {
    throw new DdError('Los servidores de nombres no son válidos.', 'proveedor');
  }
  await llamar(cred, 'domain/update', { domain: dominio, updateType: 'nameservers', nameservers: nameServers.join(',') });
}

/** Caducidad actual del dominio en Dondominio (null si no la da). */
export async function caducidadDd(cred: DdCredenciales, dominio: string): Promise<number | null> {
  return (await vigenciaDd(cred, dominio)).expiraMs;
}

export interface DdVigencia {
  /** Caducidad actual, o null si no la da. */
  expiraMs: number | null;
  /** Solo true si el proveedor declara explícitamente que está en plazo. */
  renovable: boolean;
  estado: string | null;
  modo: DdModoRenovacion | null;
  referencia: string | null;
}

/** El proveedor devuelve nombres en formato UTF8 o IDNA; no aceptar una fila ajena ni una respuesta sin identidad. */
function filaDeDominio(data: Record<string, any>, dominio: string): Record<string, any> | undefined {
  const buscado = domainToASCII(dominio).toLowerCase();
  if (!buscado) return undefined;
  const filas = Array.isArray(data.domains) ? data.domains : [data];
  const propias = filas.filter((f: unknown) => {
    if (!f || typeof f !== 'object') return false;
    const fila = f as Record<string, unknown>;
    const nombre = typeof fila.name === 'string' ? fila.name : '';
    return domainToASCII(nombre).toLowerCase() === buscado;
  });
  return propias.length === 1 ? propias[0] : undefined;
}

/** §5.13 getinfo(status), antes de decidir una orden de renovación o confirmar un cambio de modo. */
export async function vigenciaDd(cred: DdCredenciales, dominio: string): Promise<DdVigencia> {
  const data = await llamar(cred, 'domain/getinfo', { domain: dominio, infoType: 'status' });
  const fila = filaDeDominio(data, dominio);
  if (!fila) throw new DdError('Dondominio no ha confirmado la identidad del dominio.', 'red');
  const modo = (['autorenew', 'manual', 'letexpire'] as const).find(m => m === fila.renewalMode) ?? null;
  return {
    expiraMs: caducidadDe(fila), renovable: fila.renewable === true,
    estado: typeof fila.status === 'string' && fila.status ? fila.status : null,
    modo, referencia: fila.domainID == null ? null : String(fila.domainID),
  };
}

export interface DdRenovacion {
  /** Solo fecha posterior confirmada con estado activo. `renewed` significa renovación en proceso (§5.27.1). */
  expiraMs: number | null;
  estado: string | null;
  costeCents: number | null;
  moneda: string | null;
}

/** Renueva un año con la caducidad real que comprobó el llamante. Nunca inventa la fecha ni confirma un pedido todavía en curso. */
export async function renovarDd(cred: DdCredenciales, dominio: string, expiraMs: number): Promise<DdRenovacion> {
  if (!Number.isFinite(expiraMs) || !Number.isFinite(new Date(expiraMs).getTime())) throw new DdError('Falta la caducidad actual de Dondominio.', 'red');
  const data = await llamar(cred, 'domain/renew', { domain: dominio, curExpDate: aaaammdd(expiraMs), period: '1' });
  const fila = filaDeDominio(data, dominio);
  if (!fila) throw new DdError('Dondominio no ha confirmado el resultado de la renovación del dominio.', 'red');
  const estado = typeof fila.status === 'string' && fila.status ? fila.status : null;
  const fecha = caducidadDe(fila);
  const moneda = typeof data.billing?.currency === 'string' && data.billing.currency ? data.billing.currency.toUpperCase() : null;
  const total = data.billing?.total;
  const costeCents = moneda === 'EUR' && (typeof total === 'number' || (typeof total === 'string' && total.trim())) ? centimosEur(total, moneda) : null;
  return { expiraMs: estado === 'active' && fecha !== null && fecha > expiraMs ? fecha : null, estado, costeCents, moneda };
}

/** ¿El dominio ya está en la cuenta de Dondominio? (para reconciliar una compra a medias). */
export async function estaEnCuentaDd(cred: DdCredenciales, dominio: string): Promise<{ si: boolean; referencia: string | null }> {
  try {
    const data = await llamar(cred, 'domain/getinfo', { domain: dominio, infoType: 'status' });
    const ref = data.domainID ?? null;
    return { si: String(data.name ?? dominio).toLowerCase() === dominio, referencia: ref == null ? null : String(ref) };
  } catch (e) {
    // «No es tuyo» es una respuesta de proveedor; la red o el acceso no lo son.
    if (e instanceof DdError && e.tipo === 'proveedor') return { si: false, referencia: null };
    throw e;
  }
}

/** Estado, caducidad y referencia de un dominio de la cuenta; null si no está en ella. */
export async function dominioEnCuentaDd(cred: DdCredenciales, dominio: string): Promise<{ estado: string; expiraMs: number | null; referencia: string | null; traslado: string | null } | null> {
  try {
    const data = await llamar(cred, 'domain/getinfo', { domain: dominio, infoType: 'status' });
    if (String(data.name ?? '').toLowerCase() !== dominio) return null;
    return { estado: String(data.status ?? ''), expiraMs: caducidadDe(data), referencia: data.domainID == null ? null : String(data.domainID), traslado: typeof data.transferStatus === 'string' && data.transferStatus ? data.transferStatus : null };
  } catch (e) {
    if (e instanceof DdError && e.tipo === 'proveedor') return null;
    throw e;
  }
}

/**
 * ¿Ha confirmado el titular su correo? (`domain/getinfo` con `infoType: contact`,
 * tabla 5.27.5; consultado el 25-12-2026). Un estado que no está en esa tabla es
 * `null`: no se le pide a nadie una confirmación que no consta.
 */
export type DdVerificacion = 'verified' | 'notapplicable' | 'inprocess' | 'failed';

export async function verificacionTitularDd(cred: DdCredenciales, dominio: string): Promise<{ estado: DdVerificacion | null; correo: string | null }> {
  const data = await llamar(cred, 'domain/getinfo', { domain: dominio, infoType: 'contact' });
  const titular = (data.contactOwner ?? {}) as Record<string, unknown>;
  const estado = (['verified', 'notapplicable', 'inprocess', 'failed'] as const).find((e) => e === titular.verificationstatus) ?? null;
  return { estado, correo: typeof titular.email === 'string' && titular.email ? titular.email : null };
}

/** Dondominio vuelve a enviar al titular su mensaje de confirmación. */
export async function reenviarVerificacionDd(cred: DdCredenciales, dominio: string): Promise<void> {
  await llamar(cred, 'domain/resendverificationmail', { domain: dominio });
}

/** Los DS que Dondominio tiene publicados para el dominio (`domain/getdnssec`; consultado el 23-12-2026). */
export async function dnssecDd(cred: DdCredenciales, dominio: string): Promise<RegistroDs[]> {
  const data = await llamar(cred, 'domain/getdnssec', { domain: dominio });
  const entradas = data.dnssec?.entries;
  // Una respuesta sin la lista no significa «no hay ninguno»: con eso se podría duplicar o dejar un DS.
  if (!data.dnssec || (entradas !== undefined && entradas !== null && !Array.isArray(entradas))) throw new DdError('Dondominio no ha devuelto el estado de DNSSEC.', 'red');
  return (entradas ?? []).map((e: Record<string, unknown>) => ({
    keytag: Number(e.keytag),
    algorithm: Number(e.algorithm),
    digesttype: Number(e.digesttype),
    digest: String(e.digest ?? ''),
  }));
}

const camposDs = (dominio: string, ds: RegistroDs): Record<string, string> => ({
  domain: dominio,
  keytag: String(ds.keytag),
  algorithm: String(ds.algorithm),
  digesttype: String(ds.digesttype),
  digest: ds.digest,
});

export async function publicarDsDd(cred: DdCredenciales, dominio: string, ds: RegistroDs): Promise<void> {
  await llamar(cred, 'domain/dnsseccreate', camposDs(dominio, ds));
}

export async function retirarDsDd(cred: DdCredenciales, dominio: string, ds: RegistroDs): Promise<void> {
  await llamar(cred, 'domain/dnssecdelete', camposDs(dominio, ds));
}

export async function codigoTrasladoDd(cred: DdCredenciales, dominio: string): Promise<string | null> {
  const data = await llamar(cred, 'domain/getauthcode', { domain: dominio });
  return typeof data.authcode === 'string' && data.authcode ? data.authcode : null;
}

export interface DdSaldo {
  /** Saldo disponible en céntimos (hacia abajo); null si no se entiende. */
  saldoCents: number | null;
  /** Umbral de aviso que tiene puesto la cuenta en Dondominio, en céntimos. */
  umbralCents: number | null;
  moneda: string | null;
}

/**
 * Saldo de la cuenta de Dondominio (`account/info`). Campos según su
 * documentación (consultada el 21-12-2026, https://dondominio.dev/es/api/docs/api/):
 * `balance` (saldo disponible), `threshold` (umbral de aviso) y `currency`.
 * Tolerante: acepta número o texto, y si no lo entiende devuelve null.
 */
export async function saldoDd(cred: DdCredenciales): Promise<DdSaldo> {
  const data = await llamar(cred, 'account/info', {});
  const cents = (v: unknown): number | null => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(',', '.')) : NaN;
    return Number.isFinite(n) ? Math.floor(Math.round(n * 1000) / 10) : null;
  };
  return {
    saldoCents: cents(data.balance),
    umbralCents: cents(data.threshold),
    moneda: typeof data.currency === 'string' ? data.currency.toUpperCase() : null,
  };
}
