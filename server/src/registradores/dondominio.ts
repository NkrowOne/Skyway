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
 * SIN CONFIRMAR en la documentación: los campos de la respuesta de
 * `domain/create` (se lee `responseData.domains[0].domainID` si viene) y si
 * `domain/check` admite varios dominios a la vez (se pregunta de uno en uno).
 *
 * La contraseña solo viaja en el cuerpo de la petición: nunca en un mensaje.
 */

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
 * 1000-1099 se toma por los de sesión y acceso; solo cambia el texto del aviso,
 * nunca si se compra o no.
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
): Promise<{ referencia: string | null }> {
  const t = i.titular;
  const params: Record<string, string> = {
    domain: i.dominio,
    period: '1',
    premium: i.premium ? 'true' : 'false',
    nameservers: i.nameServers.join(','),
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
  };
  if (t.tipo === 'organization' && t.organizacion) params.ownerContactOrgName = t.organizacion;
  const data = await llamar(cred, 'domain/create', params);
  const d = Array.isArray(data.domains) ? data.domains[0] : undefined;
  const ref = d?.domainID ?? d?.domainId ?? null;
  return { referencia: ref == null ? null : String(ref) };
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

export async function codigoTrasladoDd(cred: DdCredenciales, dominio: string): Promise<string | null> {
  const data = await llamar(cred, 'domain/getauthcode', { domain: dominio });
  return typeof data.authcode === 'string' && data.authcode ? data.authcode : null;
}
