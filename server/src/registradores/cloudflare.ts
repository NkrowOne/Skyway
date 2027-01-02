/**
 * Cloudflare Registrar API (beta desde abril de 2026) y la creación de zonas.
 *
 * Solo lo que necesita la compra automática de dominios (`registrador.ts`):
 * comprobar disponibilidad y precio, registrar, consultar el estado de un
 * registro en curso y crear o localizar la zona DNS de un dominio.
 *
 * Campos tomados de la documentación oficial
 * (developers.cloudflare.com/registrar/registrar-api/ y
 * blog.cloudflare.com/registrar-api-beta/, consultadas el 21-12-2026):
 * - `POST /accounts/{id}/registrar/domain-check` `{domains: [...]}` (hasta 20) →
 *   `result.domains[]` con `name`, `registrable`, `tier`, `reason` y
 *   `pricing.{currency, registration_cost, renewal_cost}` (importes en texto).
 * - `POST /accounts/{id}/registrar/registrations` `{domain_name, contacts?}` →
 *   201 si ha terminado; 202 con `state: in_progress` si sigue en marcha.
 * - `GET /accounts/{id}/registrar/registrations/{dominio}/registration-status`
 *   → `state`: in_progress | succeeded | failed | action_required | blocked.
 * - `GET /accounts/{id}/registrar/registrations/{dominio}` → `status` (`active`,
 *   `transfer_pending`…), `expires_at` y `auto_renew` (consultada el 22-12-2026).
 * SIN CONFIRMAR en la documentación (beta): el nombre exacto de los campos del
 * contacto del titular (se usa la forma del ejemplo: `email`, `phone`,
 * `postal_info.{name, organization, address.{street, city, state,
 * postal_code, country_code}}`), si `result` envuelve la respuesta de la
 * registración y cómo se marca un dominio premium (solo se ve `tier:
 * "standard"`): todo lo que no es `standard` se trata como premium.
 *
 * Renovación (developers.cloudflare.com/api/registrar/registrations/, consultada
 * el 22-12-2026): no hay una orden para renovar a demanda. Lo que hay es la
 * renovación automática de cada dominio, que nace APAGADA (`auto_renew` es
 * `false` al registrar) y con ella encendida Cloudflare cobra y renueva en los 30
 * días anteriores a la caducidad:
 * - `PATCH /accounts/{id}/registrar/registrations/{dominio}` `{auto_renew}`.
 * - `GET /accounts/{id}/registrar/registrations/{dominio}` → `expires_at`,
 *   `auto_renew` y `status`.
 * `renovaciones.ts` la enciende al cobrar y la vuelve a apagar al renovarse.
 *
 * Traslados de entrada (en la API desde el 30-9-2026, beta; consultada el 27-12-2026):
 * - `POST /accounts/{id}/registrar/domain-transfer-check` `{domains: [{domain_name, auth_code?}]}`
 *   → `result.domains`, un objeto por nombre de dominio, con `transferable`,
 *   `reasons[].code` y `pricing.{currency, transfer_cost}`. Solo lee: sin el
 *   código dice lo demás que lo impide.
 * - `POST …/registrations/{dominio}/transfer-in` → 202. La zona tiene que estar
 *   activa. Se cobra al terminar y suma un año.
 * - `GET …/registrations/{dominio}/transfer-in-status` → `state`: pending |
 *   in_progress | action_required | blocked | succeeded | failed. `blocked` es lo
 *   normal: espera a la empresa actual, hasta 5 días.
 * El código de traslado viaja en base64.
 *
 * El token solo viaja en la cabecera Authorization: nunca en un mensaje.
 */
import { CLOUDFLARE_API } from '../cloudflare';

const TIMEOUT_MS = 20_000;

export interface CfCredenciales {
  accountId: string;
  token: string;
}

export interface CfComprobacion {
  dominio: string;
  libre: boolean;
  /** Precio de registro en céntimos de USD (null si no lo da). */
  precioUsdCents: number | null;
  premium: boolean;
  /** Motivo de Cloudflare cuando no se puede registrar. */
  motivo?: string;
}

export type CfEstadoRegistro = 'in_progress' | 'succeeded' | 'failed' | 'action_required' | 'blocked' | 'desconocido';

export interface CfContacto {
  email: string;
  phone: string;
  postal_info: {
    name: string;
    organization?: string;
    address: { street: string; city: string; state: string; postal_code: string; country_code: string };
  };
}

/** Error de Cloudflare ya traducido: `red` si no se sabe qué ha pasado. */
export class CfRegistrarError extends Error {
  constructor(
    message: string,
    readonly tipo: 'red' | 'proveedor' | 'auth',
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

interface Sobre<T> {
  success?: boolean;
  errors?: { code?: number; message?: string }[];
  result?: T;
}

async function llamar<T>(cred: CfCredenciales, metodo: string, ruta: string, cuerpo?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; sobre: Sobre<T> }> {
  let res: Response;
  try {
    res = await fetch(`${CLOUDFLARE_API}${ruta}`, {
      method: metodo,
      headers: { Authorization: `Bearer ${cred.token}`, 'Content-Type': 'application/json', ...extra },
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new CfRegistrarError('No se ha podido conectar con Cloudflare.', 'red');
  }
  const sobre = (await res.json().catch(() => ({}))) as Sobre<T>;
  if (res.status === 401 || res.status === 403) {
    throw new CfRegistrarError('Cloudflare ha rechazado el token del registrador (sin permiso o caducado).', 'auth', res.status);
  }
  if (res.status >= 500) throw new CfRegistrarError(`Cloudflare respondió HTTP ${res.status}.`, 'red', res.status);
  return { status: res.status, sobre };
}

function mensajeDe(sobre: Sobre<unknown>, status: number): string {
  const m = sobre.errors?.map((e) => e.message).filter(Boolean).join(' · ');
  return (m || `Cloudflare respondió HTTP ${status}`).slice(0, 300);
}

/** Importe en texto de Cloudflare («8.57») a céntimos, hacia arriba. */
export function aCentimos(texto: unknown): number | null {
  if (typeof texto !== 'string' && typeof texto !== 'number') return null;
  const n = Number(texto);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.ceil(Math.round(n * 1000) / 10);
}

const cuenta = (cred: CfCredenciales) => `/accounts/${encodeURIComponent(cred.accountId)}`;

export async function comprobarCf(cred: CfCredenciales, dominios: string[]): Promise<CfComprobacion[]> {
  const out: CfComprobacion[] = [];
  for (let i = 0; i < dominios.length; i += 20) {
    const lote = dominios.slice(i, i + 20);
    const { status, sobre } = await llamar<{ domains?: unknown[] }>(cred, 'POST', `${cuenta(cred)}/registrar/domain-check`, { domains: lote });
    if (status >= 400 || sobre.success === false) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
    const filas = Array.isArray(sobre.result?.domains) ? (sobre.result!.domains as Record<string, any>[]) : [];
    for (const d of lote) {
      const f = filas.find((x) => typeof x?.name === 'string' && x.name.toLowerCase() === d);
      if (!f) {
        out.push({ dominio: d, libre: false, precioUsdCents: null, premium: false, motivo: 'sin_respuesta' });
        continue;
      }
      const libre = f.registrable === true;
      const precio = libre ? aCentimos(f.pricing?.registration_cost) : null;
      const moneda = typeof f.pricing?.currency === 'string' ? f.pricing.currency.toUpperCase() : 'USD';
      out.push({
        dominio: d,
        // Un precio en otra moneda o ilegible no se puede comparar con el tope:
        // se trata como no disponible antes que comprar a ciegas.
        libre: libre && precio !== null && moneda === 'USD',
        precioUsdCents: moneda === 'USD' ? precio : null,
        premium: typeof f.tier === 'string' ? f.tier !== 'standard' : false,
        motivo: libre ? (precio === null || moneda !== 'USD' ? 'precio_desconocido' : undefined) : String(f.reason ?? 'domain_unavailable'),
      });
    }
  }
  return out;
}

/** Registra. Devuelve el estado: `succeeded` (201) o el que diga Cloudflare (202). */
export async function registrarCf(cred: CfCredenciales, dominio: string, contacto: CfContacto): Promise<CfEstadoRegistro> {
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'POST', `${cuenta(cred)}/registrar/registrations`, {
    domain_name: dominio,
    contacts: { registrant: contacto },
  });
  if (status === 201) return 'succeeded';
  if (status === 202) return estadoDe(sobre.result) === 'desconocido' ? 'in_progress' : estadoDe(sobre.result);
  if (status >= 400 || sobre.success === false) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
  return estadoDe(sobre.result);
}

function estadoDe(r: Record<string, any> | undefined): CfEstadoRegistro {
  const s = r?.state ?? r?.status;
  return s === 'in_progress' || s === 'succeeded' || s === 'failed' || s === 'action_required' || s === 'blocked' ? s : 'desconocido';
}

export async function estadoRegistroCf(cred: CfCredenciales, dominio: string): Promise<{ estado: CfEstadoRegistro; error?: string }> {
  const { status, sobre } = await llamar<Record<string, any>>(
    cred,
    'GET',
    `${cuenta(cred)}/registrar/registrations/${encodeURIComponent(dominio)}/registration-status`,
  );
  if (status === 404) return { estado: 'desconocido' };
  if (status >= 400) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
  const estado = estadoDe(sobre.result);
  const e = sobre.result?.error;
  return { estado, error: e ? String(e.message ?? e.code ?? '').slice(0, 300) : undefined };
}

const rutaRegistro = (cred: CfCredenciales, dominio: string): string => `${cuenta(cred)}/registrar/registrations/${encodeURIComponent(dominio)}`;

/** Estado y caducidad de un dominio de la cuenta; null si no está en ella. */
export async function dominioEnCuentaCf(cred: CfCredenciales, dominio: string): Promise<{ estado: string; expiraMs: number | null } | null> {
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'GET', rutaRegistro(cred, dominio));
  if (status === 404) return null;
  if (status >= 400 || sobre.success === false) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
  const r = sobre.result;
  if (String(r?.domain_name ?? '').toLowerCase() !== dominio) return null;
  const expira = Date.parse(String(r?.expires_at ?? ''));
  return { estado: String(r?.status ?? ''), expiraMs: Number.isFinite(expira) ? expira : null };
}

/** La consulta canónica es necesaria: la orden por sí sola no prueba el ajuste. */
export async function consultarRenovacionAutomaticaCf(cred: CfCredenciales, dominio: string, requiereActivo = false): Promise<boolean> {
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'GET', rutaRegistro(cred, dominio));
  if (status === 429) throw new CfRegistrarError('Cloudflare ha limitado temporalmente las consultas.', 'red', status);
  if (status >= 400) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
  const r = sobre.result;
  if (status !== 200 || sobre.success !== true || typeof r?.domain_name !== 'string' || r.domain_name.toLowerCase() !== dominio.toLowerCase() || typeof r.auto_renew !== 'boolean') {
    throw new CfRegistrarError('Cloudflare no ha confirmado el ajuste de renovación del dominio.', 'red', status);
  }
  if (requiereActivo && r.status !== 'active') throw new CfRegistrarError('Cloudflare no confirma que el dominio esté activo para renovar.', 'red', status);
  return r.auto_renew;
}

type EstadoActualizacion = 'sin_orden' | 'succeeded' | 'failed';

/** No se sigue una URL devuelta por el proveedor: se construye la ruta documentada de la misma cuenta y dominio. */
async function estadoActualizacionCf(cred: CfCredenciales, dominio: string): Promise<EstadoActualizacion> {
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'GET', `${rutaRegistro(cred, dominio)}/update-status`);
  // La API documenta una respuesta 4xx con el error «No workflow found for …» cuando no hay orden.
  if (status >= 400 && status < 500 && ![401, 403, 429].includes(status) && sobre.success === false && sobre.errors?.some((e) => e.code === 10000 && e.message?.toLowerCase() === `no workflow found for ${dominio.toLowerCase()}`)) return 'sin_orden';
  if (status === 429) throw new CfRegistrarError('Cloudflare ha limitado temporalmente las consultas.', 'red', status);
  if (status !== 200 || sobre.success !== true) throw new CfRegistrarError('Cloudflare no ha confirmado el estado de la actualización.', 'red', status);
  return comprobarActualizacion(sobre.result, dominio, status);
}

/** Una orden en curso, bloqueada o con respuesta dudosa nunca habilita un segundo PATCH. */
function comprobarActualizacion(r: Record<string, any> | undefined, dominio: string, status: number): 'succeeded' | 'failed' {
  if (r?.context?.domain_name !== undefined && (typeof r.context.domain_name !== 'string' || r.context.domain_name.toLowerCase() !== dominio.toLowerCase())) {
    throw new CfRegistrarError('Cloudflare ha devuelto el estado de otro dominio.', 'red', status);
  }
  if (r?.completed === true && (r.state === 'succeeded' || r.state === 'failed')) return r.state;
  if (r?.completed === false && r.state === 'action_required') throw new CfRegistrarError('La actualización de Cloudflare requiere revisión en su panel.', 'proveedor', status);
  throw new CfRegistrarError('La actualización de Cloudflare sigue pendiente o sin confirmar.', 'red', status);
}

/**
 * Cambia auto-renew solo cuando difiere del recurso canónico y no hay otro cambio pendiente.
 * El PATCH puede terminar con 200 o admitir una tarea con 202; tras ella se verifica el recurso.
 * Un rechazo terminal requiere revisión cuando el ajuste aún difiere. El planificador puede
 * consultar de nuevo en el siguiente ciclo, sin repetir una orden pendiente.
 * https://developers.cloudflare.com/api/registrar/registrations/methods/update/
 * https://developers.cloudflare.com/api/registrar/registrations/methods/get-update-status/
 */
export async function renovacionAutomaticaCf(cred: CfCredenciales, dominio: string, activa: boolean): Promise<void> {
  const previo = await estadoActualizacionCf(cred, dominio);
  if (await consultarRenovacionAutomaticaCf(cred, dominio, activa) === activa) return;
  if (previo === 'failed') throw new CfRegistrarError('La actualización previa de Cloudflare ha fallado; requiere revisión en su panel.', 'proveedor');
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'PATCH', rutaRegistro(cred, dominio), { auto_renew: activa });
  if (status === 429) throw new CfRegistrarError('Cloudflare ha limitado temporalmente las actualizaciones.', 'red', status);
  if (status >= 400 || sobre.success === false) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
  // No se considera confirmada ni siquiera una respuesta 200 sin workflow válido.
  if (sobre.success !== true || (status !== 200 && status !== 202)) throw new CfRegistrarError('Cloudflare no ha confirmado la actualización.', 'red', status);
  // Un 202 exige consultar el estado, no repetir la petición. El próximo ciclo sigue consultando.
  // La identidad, cuando está presente, también debe coincidir en la orden aceptada.
  const r = sobre.result;
  if (status === 202 && r?.completed === false && (r.state === 'pending' || r.state === 'in_progress' || r.state === 'blocked')) {
    if (r.context?.domain_name !== undefined && (typeof r.context.domain_name !== 'string' || r.context.domain_name.toLowerCase() !== dominio.toLowerCase())) {
      throw new CfRegistrarError('Cloudflare ha devuelto el estado de otro dominio.', 'red', status);
    }
    const final = await estadoActualizacionCf(cred, dominio);
    if (final === 'failed') throw new CfRegistrarError('Cloudflare ha rechazado el cambio de renovación.', 'proveedor', status);
    if (final !== 'succeeded') throw new CfRegistrarError('La actualización de Cloudflare sigue pendiente o sin confirmar.', 'red', status);
  } else if (comprobarActualizacion(r, dominio, status) !== 'succeeded') {
    throw new CfRegistrarError('Cloudflare ha rechazado el cambio de renovación.', 'proveedor', status);
  }
  if (await consultarRenovacionAutomaticaCf(cred, dominio, activa) !== activa) throw new CfRegistrarError('Cloudflare todavía no refleja el ajuste de renovación solicitado.', 'red', status);
}

/** Caducidad actual del dominio, o null si Cloudflare no la da. */
export async function caducidadCf(cred: CfCredenciales, dominio: string): Promise<number | null> {
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'GET', rutaRegistro(cred, dominio));
  if (status >= 400 || sobre.success === false) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
  const r = sobre.result;
  if (status !== 200 || sobre.success !== true || typeof r?.domain_name !== 'string' || r.domain_name.toLowerCase() !== dominio.toLowerCase()) {
    throw new CfRegistrarError('Cloudflare no ha confirmado la identidad del dominio.', 'red', status);
  }
  if (r.status !== 'active') return null;
  const ms = Date.parse(String(r.expires_at ?? ''));
  return Number.isFinite(ms) ? ms : null;
}

/** Zona de un dominio en la cuenta, o null. */
export async function buscarZonaCf(cred: CfCredenciales, dominio: string): Promise<{ id: string; nameServers: string[]; activa?: true } | null> {
  const q = new URLSearchParams({ name: dominio, 'account.id': cred.accountId });
  const { status, sobre } = await llamar<Record<string, any>[]>(cred, 'GET', `/zones?${q}`);
  if (status >= 400) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
  const z = (sobre.result ?? []).find((x) => x?.name === dominio);
  return z ? { id: String(z.id), nameServers: Array.isArray(z.name_servers) ? z.name_servers.map(String) : [], ...(z.status === 'active' ? { activa: true as const } : {}) } : null;
}

/** Pide a Cloudflare que mire ya si el dominio usa los servidores de la zona. */
export async function comprobarActivacionCf(cred: CfCredenciales, zonaId: string): Promise<void> {
  await llamar(cred, 'PUT', `/zones/${encodeURIComponent(zonaId)}/activation_check`);
}

/** Elimina una zona que nadie ha llegado a usar: con el nombre y el estado comprobados, nunca una activa. */
export async function eliminarZonaPendienteCf(cred: CfCredenciales, dominio: string, zonaId: string): Promise<void> {
  const ruta = `/zones/${encodeURIComponent(zonaId)}`;
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'GET', ruta);
  if (status >= 400 || sobre.result?.name !== dominio || sobre.result?.status !== 'pending') return;
  await llamar(cred, 'DELETE', ruta);
}

/**
 * Crea la zona (o devuelve la que ya hay) para que el DNS del dominio viva en Cloudflare. Con `soloNueva`, un
 * rechazo al crearla nunca devuelve la que haya creado otro.
 */
export async function asegurarZonaCf(cred: CfCredenciales, dominio: string, soloNueva = false): Promise<{ id: string; nameServers: string[] }> {
  const ya = await buscarZonaCf(cred, dominio);
  if (ya && ya.nameServers.length >= 2) return ya;
  if (!ya) {
    const { status, sobre } = await llamar<Record<string, any>>(cred, 'POST', '/zones', {
      name: dominio,
      account: { id: cred.accountId },
      type: 'full',
    });
    if (status < 400 && sobre.result?.id) {
      const ns = Array.isArray(sobre.result.name_servers) ? sobre.result.name_servers.map(String) : [];
      if (ns.length >= 2) return { id: String(sobre.result.id), nameServers: ns };
    } else if (status >= 400) {
      // Puede que otra pasada la haya creado entretanto: se vuelve a buscar abajo.
      const otra = soloNueva ? null : await buscarZonaCf(cred, dominio);
      if (!otra) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
      if (otra.nameServers.length >= 2) return otra;
    }
  }
  const final = await buscarZonaCf(cred, dominio);
  if (!final || final.nameServers.length < 2) throw new CfRegistrarError('Cloudflare no ha devuelto los servidores de nombres de la zona.', 'proveedor');
  return final;
}

/** Registro DS: lo que el registrador publica para enlazar la firma de la zona con su extensión. */
export interface RegistroDs {
  keytag: number;
  algorithm: number;
  digesttype: number;
  digest: string;
}

export interface CfDnssec {
  /** `active`: firmada y con su DS publicado. `pending`: firmada, sin DS. */
  estado: 'active' | 'pending' | 'disabled' | 'pending-disabled' | 'error' | 'desconocido';
  /** Último cambio de la firma, o null si nunca se ha activado. */
  cambiadoMs: number | null;
  ds: RegistroDs | null;
}

const ESTADOS_DNSSEC = ['active', 'pending', 'disabled', 'pending-disabled', 'error'] as const;

function aDnssec(r: Record<string, any> | undefined): CfDnssec {
  const cambiado = Date.parse(String(r?.modified_on ?? ''));
  const ds = { keytag: Number(r?.key_tag), algorithm: Number(r?.algorithm), digesttype: Number(r?.digest_type), digest: String(r?.digest ?? '') };
  const completo = [ds.keytag, ds.algorithm, ds.digesttype].every((n) => Number.isInteger(n) && n > 0) && /^[0-9a-f]{40,128}$/i.test(ds.digest);
  return {
    estado: ESTADOS_DNSSEC.find((e) => e === r?.status) ?? 'desconocido',
    cambiadoMs: Number.isFinite(cambiado) ? cambiado : null,
    ds: completo ? ds : null,
  };
}

export async function dnssecCf(cred: CfCredenciales, zonaId: string): Promise<CfDnssec> {
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'GET', `/zones/${encodeURIComponent(zonaId)}/dnssec`);
  if (status >= 400 || sobre.success === false) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
  return aDnssec(sobre.result);
}

/** Activa o desactiva DNSSEC en la zona. Al desactivarlo, Cloudflare la sigue firmando: quien tenga el DS en caché la valida igual. */
export async function cambiarDnssecCf(cred: CfCredenciales, zonaId: string, activo: boolean): Promise<CfDnssec> {
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'PATCH', `/zones/${encodeURIComponent(zonaId)}/dnssec`, { status: activo ? 'active' : 'disabled' });
  if (status >= 400 || sobre.success === false) throw new CfRegistrarError(mensajeDe(sobre, status), 'proveedor', status);
  return aDnssec(sobre.result);
}

export interface CfTrasladable {
  trasladable: boolean;
  /** Los códigos de Cloudflare de lo que lo impide (`domain_locked`, `invalid_auth_code`…). */
  motivos: string[];
  /** Lo que cuesta, en céntimos de USD. null si no lo da. */
  precioUsdCents: number | null;
}

const codigoCf = (codigo: string): string => Buffer.from(codigo, 'utf8').toString('base64');
const SOLO_CODIGO = /^[a-z0-9_]{1,60}$/;

/** ¿Se puede trasladar aquí? Solo lee. Los mensajes de Cloudflare no salen de aquí: podrían repetir el código. */
export async function comprobarTrasladoCf(cred: CfCredenciales, dominio: string, codigo?: string): Promise<CfTrasladable> {
  const { status, sobre } = await llamar<{ domains?: Record<string, any> }>(cred, 'POST', `${cuenta(cred)}/registrar/domain-transfer-check`, {
    domains: [{ domain_name: dominio, ...(codigo === undefined ? {} : { auth_code: codigoCf(codigo) }) }],
  });
  if (status >= 400) throw new CfRegistrarError(`Cloudflare no ha podido comprobar el traslado (${numeros(sobre, status)}).`, 'proveedor', status);
  const d = sobre.result?.domains?.[dominio];
  // Si falla solo ese dominio, la respuesta es correcta y no lo trae.
  if (typeof d?.transferable !== 'boolean') throw new CfRegistrarError(`Cloudflare no ha contestado por este dominio (${numeros(sobre, status)}).`, 'red', status);
  const motivos = (Array.isArray(d.reasons) ? d.reasons : []).map((r: any) => String(r?.code ?? '')).filter((c: string) => SOLO_CODIGO.test(c));
  const enDolares = typeof d.pricing?.currency === 'string' && d.pricing.currency.toUpperCase() === 'USD';
  return { trasladable: d.transferable, motivos, precioUsdCents: enDolares ? aCentimos(d.pricing.transfer_cost) : null };
}

const numeros = (sobre: Sobre<unknown>, status: number): string => {
  const n = (sobre.errors ?? []).flatMap((e) => (typeof e.code === 'number' ? [e.code] : []));
  return n.length > 0 ? `error ${n.slice(0, 3).join(', ')}` : `HTTP ${status}`;
};

/** Solicita el traslado a nombre del cliente. Un fallo de red no dice si ha llegado: se pregunta con `estadoTrasladoCf`. */
export async function trasladarCf(cred: CfCredenciales, dominio: string, codigo: string, contacto: CfContacto): Promise<void> {
  const { status, sobre } = await llamar(cred, 'POST', `${rutaRegistro(cred, dominio)}/transfer-in`, {
    auth_code: codigoCf(codigo),
    auto_renew: false,
    privacy_mode: 'redaction',
    contacts: { registrant: contacto },
  });
  if (status >= 400 || sobre.success === false) throw new CfRegistrarError(`Cloudflare no ha admitido el traslado (${numeros(sobre, status)}).`, 'proveedor', status);
}

export type CfEstadoTraslado = 'pending' | 'in_progress' | 'action_required' | 'blocked' | 'succeeded' | 'failed' | 'desconocido';
const ESTADOS_TRASLADO = ['pending', 'in_progress', 'action_required', 'blocked', 'succeeded', 'failed'] as const;

/** En qué punto está el traslado. null: Cloudflare no tiene ninguno de ese dominio. */
export async function estadoTrasladoCf(cred: CfCredenciales, dominio: string): Promise<{ estado: CfEstadoTraslado; detalle: string } | null> {
  const { status, sobre } = await llamar<Record<string, any>>(cred, 'GET', `${rutaRegistro(cred, dominio)}/transfer-in-status`);
  if (status === 404) return null;
  if (status >= 400 || sobre.success === false) throw new CfRegistrarError(`Cloudflare no ha dado el estado del traslado (${numeros(sobre, status)}).`, 'proveedor', status);
  const r = sobre.result;
  const detalle = [r?.error?.code, r?.context?.transfer_status].map((x) => String(x ?? '')).find((x) => SOLO_CODIGO.test(x)) ?? '';
  return { estado: ESTADOS_TRASLADO.find((e) => e === r?.state) ?? 'desconocido', detalle };
}
