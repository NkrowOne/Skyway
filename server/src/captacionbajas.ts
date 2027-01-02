/**
 * Bajas de captación: quien pidió que no se le escriba. Solo se guarda la
 * huella de cada correo y dominio normalizados, no se borra ninguna y sirve
 * para bloquear envíos, no para saber de quién es.
 */
import crypto from 'crypto';
import { existeCaptacionBaja, getSetting, insertCaptacionBaja, marcarCaptacionNoContactar, setSetting } from './db';
import { cifrarToken, descifrarToken } from './servers';

/** Correo sin espacios y en minúsculas; null si no lo parece. */
export function normalizarCorreo(valor: string): string | null {
  const v = valor.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

/** Dominio sin esquema, ruta, puerto ni «www.», en minúsculas; null si no lo parece. */
export function normalizarDominio(valor: string): string | null {
  let v = valor.trim().toLowerCase();
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  v = v.split(/[/?#]/)[0] ?? '';
  v = v.replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/\.$/, '').replace(/^www\./, '');
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(v) ? v : null;
}

const AJUSTE_SECRETO_BAJAS = 'captacion_bajas_hmac';
let secretoBajasEnMemoria: Buffer | null = null;

/**
 * Secreto del HMAC de las bajas (condición de Ciberseguridad): con un SHA-256
 * plano, quien se llevara la base podría probar correos uno a uno. Se crea la
 * primera vez, se guarda en los ajustes cifrado (AES-256-GCM, la clave de
 * `servers.ts` en la carpeta de datos) y nunca sale por ninguna ruta. Si se
 * perdiera, las bajas anteriores dejarían de reconocerse: por eso va con la
 * base y la carpeta de datos en las copias.
 */
function secretoBajas(): Buffer {
  if (secretoBajasEnMemoria) return secretoBajasEnMemoria;
  const guardado = descifrarToken(getSetting(AJUSTE_SECRETO_BAJAS));
  if (guardado && /^[0-9a-f]{64}$/.test(guardado)) {
    secretoBajasEnMemoria = Buffer.from(guardado, 'hex');
    return secretoBajasEnMemoria;
  }
  if (getSetting(AJUSTE_SECRETO_BAJAS)) {
    // Hay uno que no se puede descifrar: crear otro borraría en silencio todas las bajas.
    throw new Error('No se puede descifrar el secreto de las bajas de captación.');
  }
  const nuevo = crypto.randomBytes(32);
  setSetting(AJUSTE_SECRETO_BAJAS, cifrarToken(nuevo.toString('hex')));
  secretoBajasEnMemoria = nuevo;
  return nuevo;
}

/** Olvida el secreto en memoria (solo para las pruebas, que abren otra base). */
export function olvidarSecretoBajas(): void {
  secretoBajasEnMemoria = null;
}

/** Huella de una dirección consultada en la Lista Robinson. Con otro prefijo: no se puede cruzar con las bajas. */
export function huellaRobinson(correoNormalizado: string): string {
  return crypto.createHmac('sha256', secretoBajas()).update(`lista-robinson:${correoNormalizado}`).digest('hex');
}

/**
 * La firma que acompaña a cada correo a un negocio, en `X-Envio-Ref`. Un informe de abuso solo da de baja
 * sin una persona si la trae: así nadie puede hacerlo con el nombre de otro negocio.
 */
export function firmaEnvio(slug: string): string {
  return crypto.createHmac('sha256', secretoBajas()).update(`envio-ref:${slug}`).digest('hex').slice(0, 16);
}

/** Huella de quien se sacó de «Spam» a mano. Con otro prefijo: no se puede cruzar con las demás. */
export function huellaNoSpam(correoNormalizado: string): string {
  return crypto.createHmac('sha256', secretoBajas()).update(`no-es-spam:${correoNormalizado}`).digest('hex');
}

/** Huella de una baja (HMAC-SHA-256): lo justo para reconocerla, no para saber de quién es. */
export function huellaBaja(tipo: 'correo' | 'dominio', valorNormalizado: string): string {
  return crypto.createHmac('sha256', secretoBajas()).update(`captacion-baja:${tipo}:${valorNormalizado}`).digest('hex');
}

/** ¿Está de baja alguno de estos correos o dominios? (Se ignoran los que no son válidos.) */
export function motivosDeBaja(correos: string[], dominios: string[]): Set<'correo' | 'dominio'> {
  const motivos = new Set<'correo' | 'dominio'>();
  for (const c of correos) {
    const n = normalizarCorreo(c);
    if (n && existeCaptacionBaja('correo', huellaBaja('correo', n))) motivos.add('correo');
  }
  for (const d of dominios) {
    const n = normalizarDominio(d);
    if (n && existeCaptacionBaja('dominio', huellaBaja('dominio', n))) motivos.add('dominio');
  }
  return motivos;
}

/**
 * Registra una baja: la oportunidad (si se indica) y la huella de cada correo y
 * dominio, ya normalizados. Devuelve cuántas marcas son nuevas.
 */
export function registrarBaja(b: { slug?: string | null; correos: string[]; dominios: string[] }): number {
  let registradas = 0;
  if (b.slug && marcarCaptacionNoContactar(b.slug)) registradas++;
  for (const c of b.correos) if (insertCaptacionBaja('correo', huellaBaja('correo', c))) registradas++;
  for (const d of b.dominios) if (insertCaptacionBaja('dominio', huellaBaja('dominio', d))) registradas++;
  return registradas;
}
