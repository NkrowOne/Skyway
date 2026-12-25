/**
 * Lista Robinson (Adigital): si una dirección de correo está inscrita para no
 * recibir publicidad. Es obligatorio consultarla antes de escribir a un negocio
 * cuyo titular es una persona (Ley Orgánica 3/2018, art. 23.4).
 *
 * Documentación: https://legal.adigital.org/documentacion-tecnica-api/ (1.3.1).
 * - Solo sale la huella SHA-256 de la dirección, nunca la dirección.
 * - Cada petición va firmada con AWS Signature V4: las credenciales son dos y
 *   no viajan. Se guardan cifradas y nunca se devuelven.
 * - Cada dirección consultada cuenta para la tarifa, que es la gratuita: hasta
 *   30.000 al año (`TOPE_ANUAL`; Eduardo, 23-12-2026). Una consulta vale 28 días
 *   y en ese plazo no se repite. `TOPE_DIARIO` acota un error de quien pregunta.
 *   Comprobar las claves también cuenta: se hace al guardarlas, nunca de forma
 *   periódica.
 * - Cada respuesta trae un comprobante que hay que conservar para poder
 *   demostrar la consulta. Se guarda cifrado, porque lleva la huella de la
 *   dirección. Una respuesta sin él no vale. Solo se conserva si se escribe a esa
 *   dirección (`anotarUsoRobinson`); si no, se elimina al mes (`plazos.ts`).
 * - Lo que no se ha podido saber es `null`: quien envía no escribe.
 */
import crypto from 'node:crypto';
import { type AjusteSecreto, guardarSecreto, leerSecreto, secretoIlegible } from './ajustessecretos';
import { huellaRobinson, normalizarCorreo } from './captacionbajas';
import { getSetting, negocioGet, negocioRun, setSetting, transaction } from './db';
import { diaMadrid } from './fechamadrid';
import { ClaveRechazada, probarClave } from './probarclave';
import { cifrarSecreto } from './registrador';
import { id as newId, safeParse } from './util';

const HOST = 'api.listarobinson.es';
const REGION = 'eu-west-1';
const SERVICIO = 'execute-api';
const TIMEOUT_MS = 30_000;
const DIA_MS = 86_400_000;

/** El servicio da por buena la consulta un mes, y febrero tiene 28 días (Legal, 23-12-2026). */
export const DIAS_VALIDEZ = 28;
/** Direcciones que se preguntan al servicio en un día, contesten o no: puede cobrar también lo que no llega. */
export const TOPE_DIARIO = 200;
/** El máximo de la tarifa gratuita, por año natural y con las comprobaciones de las claves. La siguiente cuesta 1.900 €. */
export const TOPE_ANUAL = 30_000;
/** Las que admite una petición. */
export const MAX_DIRECCIONES = 100;

const SECRETOS = ['listaRobinson.claveAcceso', 'listaRobinson.secreto'] as const satisfies readonly AjusteSecreto[];
/** Cómo fue la última petición: `{ at, error }`. */
const AJUSTE_ULTIMA = 'listaRobinson.ultima';
/** Cuántas direcciones se han preguntado hoy y este año: `{ dia, n, anual }`. */
const AJUSTE_PEDIDAS = 'listaRobinson.pedidas';

export interface CredencialesRobinson {
  claveAcceso: string;
  secreto: string;
}

export type CodigoRobinson = 'sin_configurar' | 'tope' | 'tope_anual' | 'clave_rechazada' | 'sin_respuesta';

const TEXTO: Record<CodigoRobinson, string> = {
  sin_configurar: 'Faltan las claves de la Lista Robinson.',
  tope: `Se ha alcanzado el máximo de ${TOPE_DIARIO} consultas al día.`,
  tope_anual: `Se ha alcanzado el máximo de ${TOPE_ANUAL.toLocaleString('es-ES')} consultas al año de la tarifa gratuita.`,
  clave_rechazada: 'La Lista Robinson ha rechazado las claves.',
  sin_respuesta: 'La Lista Robinson no ha respondido correctamente. Inténtalo de nuevo más tarde.',
};

export interface ResultadoRobinson {
  correo: string;
  /** Null: no se sabe. */
  inscrito: boolean | null;
  /** Día de Madrid de la consulta (AAAA-MM-DD). */
  fecha: string | null;
}

function credenciales(): CredencialesRobinson | null {
  const [claveAcceso, secreto] = SECRETOS.map(leerSecreto);
  return claveAcceso && secreto ? { claveAcceso, secreto } : null;
}

export function guardarCredencialesRobinson(c: CredencialesRobinson | null): void {
  transaction(() => {
    guardarSecreto('listaRobinson.claveAcceso', c?.claveAcceso ?? null);
    guardarSecreto('listaRobinson.secreto', c?.secreto ?? null);
    setSetting(AJUSTE_ULTIMA, null);
    if (c) anotarUltima(null);
  });
}

const anotarUltima = (error: CodigoRobinson | null, at = Date.now()): void => setSetting(AJUSTE_ULTIMA, JSON.stringify({ at, error }));

/** Lo preguntado hasta ahora. Al cambiar el día o el año, su cuenta empieza en cero. */
function pedidas(now: number): { hoy: number; anual: number } {
  const p = safeParse<{ dia: string; n: number; anual?: number } | null>(getSetting(AJUSTE_PEDIDAS), null);
  const dia = diaMadrid(now);
  if (!p?.dia) return { hoy: 0, anual: 0 };
  return { hoy: p.dia === dia ? p.n : 0, anual: p.dia.slice(0, 4) === dia.slice(0, 4) ? (p.anual ?? p.n) : 0 };
}
/** `n` direcciones, o la comprobación de las claves, que solo cuenta para el año. */
function anotarPedidas(n: number, now: number, soloAnual = false): void {
  const { hoy, anual } = pedidas(now);
  setSetting(AJUSTE_PEDIDAS, JSON.stringify({ dia: diaMadrid(now), n: hoy + (soloAnual ? 0 : n), anual: anual + n }));
}

// ---------- la petición ----------

const sha256 = (texto: string): string => crypto.createHash('sha256').update(texto).digest('hex');
const hmac = (clave: crypto.BinaryLike, texto: string): Buffer => crypto.createHmac('sha256', clave).update(texto).digest();

/** La huella que espera el servicio: canal de correo («02») y la dirección con solo los caracteres de su reglamento (anexo I, art. 5). */
export function huellaParaConsultar(correo: string): string {
  const normalizado = correo.replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/[^a-z0-9.@_\-+]/g, '');
  return sha256(`02${normalizado}`);
}

/** Cabeceras de AWS Signature V4 con solo `host` firmado, como el cliente oficial (apartado 3.2.2 de la documentación). */
export function firmar(metodo: 'GET' | 'POST', ruta: string, cuerpo: string, c: CredencialesRobinson, ahora = new Date()): Record<string, string> {
  const fecha = `${ahora.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
  const dia = fecha.slice(0, 8);
  const ambito = `${dia}/${REGION}/${SERVICIO}/aws4_request`;
  const canonica = [metodo, ruta, '', `host:${HOST}\n`, 'host', sha256(cuerpo)].join('\n');
  const porFirmar = ['AWS4-HMAC-SHA256', fecha, ambito, sha256(canonica)].join('\n');
  const clave = [REGION, SERVICIO, 'aws4_request'].reduce(hmac, hmac(`AWS4${c.secreto}`, dia));
  const firma = hmac(clave, porFirmar).toString('hex');
  return { Authorization: `AWS4-HMAC-SHA256 Credential=${c.claveAcceso}/${ambito}, SignedHeaders=host, Signature=${firma}`, 'X-Amz-Date': fecha };
}

/**
 * Si el servicio acepta esas claves. Pregunta cuántas consultas se han hecho, que
 * cuenta como una; 404 es que todavía no hay ninguna. Lanza `ClaveRechazada` si no valen.
 */
export async function probarRobinson(c: CredencialesRobinson): Promise<void> {
  const ruta = '/v1/api/requests';
  anotarPedidas(1, Date.now(), true);
  try {
    await probarClave('La Lista Robinson', `https://${HOST}${ruta}`, { headers: firmar('GET', ruta, '', c), admite: [404] });
  } catch (err) {
    if (err instanceof ClaveRechazada) anotarPedidas(-1, Date.now(), true);
    throw err;
  }
}

interface Respuesta {
  inscrito: boolean;
  comprobante: string;
}

/** Lo que dice de una dirección. El servicio documenta `found` como booleano y como texto. */
function interpretar(valor: unknown): Respuesta | null {
  const { found, signature } = (valor ?? {}) as { found?: unknown; signature?: unknown };
  const inscrito = found === true || found === 'true' ? true : found === false || found === 'false' ? false : null;
  return inscrito !== null && typeof signature === 'string' && signature ? { inscrito, comprobante: signature } : null;
}

/** Sin reintentos: cada petición se cobra, y ante un 403 o un 429 el servicio pide parar. */
async function preguntar(huellas: readonly string[], c: CredencialesRobinson): Promise<Record<string, unknown> | CodigoRobinson> {
  const ruta = '/v1/api/user';
  const cuerpo = huellas.join(',');
  try {
    const res = await fetch(`https://${HOST}${ruta}`, {
      method: 'POST',
      headers: firmar('POST', ruta, cuerpo, c),
      body: cuerpo,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 200) return ((await res.json()) ?? {}) as Record<string, unknown>;
    await res.body?.cancel().catch(() => undefined);
    return res.status === 401 || res.status === 403 ? 'clave_rechazada' : 'sin_respuesta';
  } catch {
    return 'sin_respuesta';
  }
}

// ---------- la consulta ----------

interface Fila {
  id: string;
  inscrito: number;
  consultada_at: number;
}

const vigente = (huella: string, now: number): Fila | undefined =>
  negocioGet<Fila>(
    'SELECT id, inscrito, consultada_at FROM lista_robinson WHERE huella = ? AND consultada_at > ? AND consultada_at <= ? ORDER BY consultada_at DESC LIMIT 1',
    huella,
    now - DIAS_VALIDEZ * DIA_MS,
    now,
  );

export interface ConsultaRobinson {
  resultados: ResultadoRobinson[];
  /** Por qué falta algún resultado. */
  error: { code: CodigoRobinson; error: string } | null;
  /** Cuántas direcciones se han preguntado ahora al servicio. */
  nuevas: number;
}

async function consultar(correos: readonly string[], now: number): Promise<ConsultaRobinson> {
  const unicos = [...new Set(correos.map(normalizarCorreo).filter((c): c is string => c !== null))];
  // Dos direcciones distintas pueden tener la misma huella: el servicio rechaza la petición si se repite.
  const pendientes = new Map<string, string[]>();
  for (const correo of unicos) {
    if (vigente(huellaRobinson(correo), now)) continue;
    const h = huellaParaConsultar(correo);
    pendientes.set(h, [...(pendientes.get(h) ?? []), correo]);
  }
  let fallo: CodigoRobinson | null = null;
  let nuevas = 0;
  if (pendientes.size > 0) {
    const c = credenciales();
    if (!c) fallo = 'sin_configurar';
    else if (pedidas(now).anual + pendientes.size > TOPE_ANUAL) fallo = 'tope_anual';
    else if (pedidas(now).hoy + pendientes.size > TOPE_DIARIO) fallo = 'tope';
    else {
      // Antes de preguntar: si no contesta o contesta algo que no se entiende, también cuenta.
      anotarPedidas(pendientes.size, now);
      const r = await preguntar([...pendientes.keys()], c);
      // Con las claves rechazadas no hay consulta: al corregirlas se puede seguir.
      if (r === 'clave_rechazada') anotarPedidas(-pendientes.size, now);
      anotarUltima(typeof r === 'string' ? r : null);
      if (typeof r === 'string') fallo = r;
      else {
        nuevas = pendientes.size;
        transaction(() => {
          for (const [h, suyos] of pendientes) {
            const dato = interpretar(r[h]);
            if (!dato) {
              fallo = 'sin_respuesta';
              continue;
            }
            for (const correo of suyos) {
              negocioRun(
                'INSERT INTO lista_robinson (id, huella, inscrito, comprobante, consultada_at) VALUES (?, ?, ?, ?, ?)',
                newId('rob'),
                huellaRobinson(correo),
                dato.inscrito ? 1 : 0,
                cifrarSecreto(dato.comprobante),
                now,
              );
            }
          }
        });
      }
    }
  }
  return {
    resultados: correos.map((correo) => {
      const normalizado = normalizarCorreo(correo);
      const f = normalizado ? vigente(huellaRobinson(normalizado), now) : undefined;
      return { correo, inscrito: f ? f.inscrito === 1 : null, fecha: f ? diaMadrid(f.consultada_at) : null };
    }),
    error: fallo && { code: fallo, error: TEXTO[fallo] },
    nuevas,
  };
}

/**
 * Se va a escribir a estas direcciones: su consulta pasa a ser la prueba de que se
 * podía, y se conserva 37 meses. Sin envío no hay nada que demostrar.
 */
export function anotarUsoRobinson(correos: readonly string[], now: number): void {
  for (const correo of correos) {
    const f = vigente(huellaRobinson(correo), now);
    if (f?.inscrito === 0) negocioRun('UPDATE lista_robinson SET usada_at = ? WHERE id = ?', now, f.id);
  }
}

let enCurso: Promise<unknown> = Promise.resolve();

/** Una cada vez: dos a la vez para la misma dirección se cobrarían las dos. */
export function consultarRobinson(correos: readonly string[], now = Date.now()): Promise<ConsultaRobinson> {
  const esta = enCurso.then(() => consultar(correos, now));
  enCurso = esta.catch(() => undefined);
  return esta;
}

export interface EstadoRobinson {
  configurada: boolean;
  /** Qué falla: lo último que respondió el servicio o que no se pueden leer las claves. */
  problema: string | null;
  /** La última petición. */
  comprobadaEn: number | null;
  /** Consultas de este año, con las comprobaciones de las claves, y las que admite la tarifa. */
  consultasAnio: number;
  topeAnual: number;
}

/** Lo que se sabe sin preguntar al servicio. Nunca lleva una clave. */
export function estadoRobinson(now = Date.now()): EstadoRobinson {
  const ultima = safeParse<{ at: number; error: CodigoRobinson | null } | null>(getSetting(AJUSTE_ULTIMA), null);
  const ilegible = SECRETOS.some(secretoIlegible);
  const configurada = ilegible || credenciales() !== null;
  return {
    configurada,
    problema: ilegible ? 'No se han podido leer las claves guardadas. Introduce las claves de nuevo.' : configurada && ultima?.error ? TEXTO[ultima.error] : null,
    comprobadaEn: ultima?.at ?? null,
    consultasAnio: pedidas(now).anual,
    topeAnual: TOPE_ANUAL,
  };
}
