/**
 * Lectura de las respuestas por correo al «Elija el nombre de su web».
 *
 * El correo sale con `Reply-To` al buzón de respuestas de Nubimio (en Mailway).
 * Este módulo lo lee por JMAP (RFC 8620 y 8621, el protocolo de Stalwart) con
 * una contraseña de aplicación de ese buzón, y entiende la elección sin IA: un
 * número de la lista o un dominio escrito. Lo que no entiende no se adivina:
 * pasa a una persona.
 *
 * La contraseña se guarda cifrada (`cifrarSecreto`) y solo viaja en la
 * cabecera Authorization de las peticiones al servidor JMAP.
 */
import { getSetting, setSetting } from './db';
import { cifrarSecreto, descifrarSecreto } from './registrador';
import { normalizarDominio } from './nombresdominio';
import { textoVisible } from './textocorreo';
import { safeParse } from './util';

const AJUSTES = 'respuestas.ajustes';
const SECRETO = 'respuestas.clave';
const TIMEOUT_MS = 20_000;
/** Cuántos correos sin leer se traen por pasada. */
const POR_PASADA = 50;

interface AjustesGuardados {
  sessionUrl?: string;
  usuario?: string;
  buzon?: string;
  /**
   * La contraseña la creó Skyway en Mailway (`respuestasmailway.ts`): buzón y
   * contraseña de aplicación de Mailway, para revocarla al cambiarla.
   */
  mailway?: { mailboxId: string; appPasswordId: string };
}

export interface VistaAjustesRespuestas {
  configurado: boolean;
  sessionUrl: string | null;
  usuario: string | null;
  buzon: string | null;
}

function ajustes(): AjustesGuardados {
  const a = safeParse<AjustesGuardados>(getSetting(AJUSTES), {});
  return a && typeof a === 'object' ? a : {};
}

function credenciales(): { sessionUrl: string; usuario: string; clave: string } | null {
  const a = ajustes();
  const clave = descifrarSecreto(getSetting(SECRETO));
  return a.sessionUrl && a.usuario && clave ? { sessionUrl: a.sessionUrl, usuario: a.usuario, clave } : null;
}

export function respuestasConfiguradas(): boolean {
  return !!credenciales() && !!ajustes().buzon;
}

/** Dirección a la que el cliente responde (`Reply-To`), o null. */
export function buzonRespuestas(): string | null {
  return respuestasConfiguradas() ? ajustes().buzon! : null;
}

export function vistaAjustesRespuestas(): VistaAjustesRespuestas {
  const a = ajustes();
  return { configurado: respuestasConfiguradas(), sessionUrl: a.sessionUrl ?? null, usuario: a.usuario ?? null, buzon: a.buzon ?? null };
}

/** `null` borra todo; `clave` `undefined` conserva la guardada y `null` la borra. */
export function guardarAjustesRespuestas(c: { sessionUrl: string; usuario: string; buzon: string; clave?: string | null } | null): VistaAjustesRespuestas {
  if (c === null) {
    setSetting(AJUSTES, null);
    setSetting(SECRETO, null);
    return vistaAjustesRespuestas();
  }
  const antes = ajustes();
  // Una contraseña creada por Skyway sigue siéndolo mientras no se ponga otra a mano.
  const mailway = c.clave === undefined ? antes.mailway : undefined;
  setSetting(AJUSTES, JSON.stringify({ sessionUrl: c.sessionUrl, usuario: c.usuario, buzon: c.buzon, ...(mailway ? { mailway } : {}) }));
  if (c.clave === null) setSetting(SECRETO, null);
  else if (c.clave) setSetting(SECRETO, cifrarSecreto(c.clave));
  return vistaAjustesRespuestas();
}

/** La contraseña de aplicación que creó Skyway en Mailway para el buzón de respuestas, si la hay. */
export function contrasenaMailwayDeRespuestas(): { mailboxId: string; appPasswordId: string } | null {
  return ajustes().mailway ?? null;
}

/** Guarda lo que creó Skyway en Mailway: la clave cifrada y de dónde salió. Nunca se devuelve. */
export function guardarRespuestasDeMailway(c: {
  sessionUrl: string;
  usuario: string;
  buzon: string;
  clave: string;
  mailboxId: string;
  appPasswordId: string;
}): VistaAjustesRespuestas {
  setSetting(
    AJUSTES,
    JSON.stringify({ sessionUrl: c.sessionUrl, usuario: c.usuario, buzon: c.buzon, mailway: { mailboxId: c.mailboxId, appPasswordId: c.appPasswordId } }),
  );
  setSetting(SECRETO, cifrarSecreto(c.clave));
  return vistaAjustesRespuestas();
}

export class RespuestasError extends Error {}

// ---------------------------------------------------------------------------
// JMAP
// ---------------------------------------------------------------------------

const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'];

interface Sesion {
  apiUrl: string;
  /** Plantilla con `{accountId}`, `{blobId}`, `{name}` y `{type}`. */
  downloadUrl: string | null;
  accountId: string;
}

function autorizacion(c: { usuario: string; clave: string }): string {
  return `Basic ${Buffer.from(`${c.usuario}:${c.clave}`, 'utf8').toString('base64')}`;
}

async function pedir(url: string, c: { usuario: string; clave: string }, cuerpo?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: cuerpo === undefined ? 'GET' : 'POST',
      headers: { Authorization: autorizacion(c), Accept: 'application/json', ...(cuerpo === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new RespuestasError('No se ha podido conectar con el servidor de correo (JMAP).');
  }
  if (res.status === 401 || res.status === 403) throw new RespuestasError('El servidor de correo ha rechazado el usuario o la contraseña de aplicación.');
  if (!res.ok) throw new RespuestasError(`El servidor de correo respondió HTTP ${res.status}.`);
  const json = await res.json().catch(() => null);
  if (!json) throw new RespuestasError('El servidor de correo no ha devuelto JSON.');
  return json;
}

async function sesion(c: { sessionUrl: string; usuario: string; clave: string }): Promise<Sesion> {
  const s = await pedir(c.sessionUrl, c);
  const accountId = s?.primaryAccounts?.['urn:ietf:params:jmap:mail'];
  if (typeof s?.apiUrl !== 'string' || typeof accountId !== 'string') throw new RespuestasError('La sesión JMAP no trae la cuenta de correo.');
  // La apiUrl la elige el servidor: se acepta solo si es del mismo origen que la
  // sesión configurada, para que las credenciales no viajen a otro sitio.
  const api = new URL(s.apiUrl, c.sessionUrl);
  if (api.origin !== new URL(c.sessionUrl).origin) throw new RespuestasError('La URL de la API JMAP no es del mismo servidor que la sesión.');
  return { apiUrl: api.toString(), accountId, downloadUrl: typeof s.downloadUrl === 'string' ? s.downloadUrl : null };
}

export interface CredencialesJmap {
  sessionUrl: string;
  usuario: string;
  clave: string;
}

export async function llamarJmap(c: CredencialesJmap, metodos: unknown[]): Promise<any[]> {
  const s = await sesion(c);
  const conCuenta = (metodos as [string, Record<string, unknown>, string][]).map(([n, args, tag]) => [n, { accountId: s.accountId, ...args }, tag]);
  const r = await pedir(s.apiUrl, c, { using: USING, methodCalls: conCuenta });
  const out = Array.isArray(r?.methodResponses) ? r.methodResponses : [];
  const error = out.find((m: any) => m?.[0] === 'error');
  if (error) throw new RespuestasError(`El servidor de correo devolvió un error JMAP (${String(error[1]?.type ?? 'desconocido')}).`);
  return out;
}

/** El contenido de un archivo adjunto; si pasa de `max` bytes, null, o sus primeros `max` con `recortar`. Solo lee. */
export async function descargarJmap(c: CredencialesJmap, blobId: string, max: number, recortar = false): Promise<Buffer | null> {
  const s = await sesion(c);
  const valores: Record<string, string> = { accountId: s.accountId, blobId, name: 'archivo', type: 'application/octet-stream' };
  const url = new URL((s.downloadUrl ?? '').replace(/\{(\w+)\}/g, (_, k: string) => encodeURIComponent(valores[k] ?? '')), c.sessionUrl);
  // Como la de la API: la elige el servidor y lleva la contraseña del buzón.
  if (!s.downloadUrl || url.origin !== new URL(c.sessionUrl).origin) throw new RespuestasError('La URL de descarga JMAP no es del mismo servidor que la sesión.');
  try {
    const res = await fetch(url, { headers: { Authorization: autorizacion(c) }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok || !res.body) throw new RespuestasError(`El servidor de correo respondió HTTP ${res.status}.`);
    const trozos: Uint8Array[] = [];
    let bytes = 0;
    for await (const t of res.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += t.length;
      // Salir del bucle cierra la descarga: el tamaño que anuncia el correo no es de fiar.
      if (bytes > max && !recortar) return null;
      trozos.push(t);
      if (bytes > max) break;
    }
    return Buffer.concat(trozos).subarray(0, max);
  } catch (err) {
    if (err instanceof RespuestasError) throw err;
    throw new RespuestasError('No se ha podido descargar el archivo del servidor de correo.');
  }
}

export interface Respuesta {
  id: string;
  de: string;
  asunto: string;
  texto: string;
  recibidaAt: number;
  /** El servidor que lo recibió validó al remitente (DMARC, o DKIM y SPF). */
  autenticado: boolean;
  /** `sin_resultado`: no lleva ninguna comprobación, como lo que nace en el propio servidor. */
  remitente: 'comprobado' | 'sin_resultado' | 'fallido';
}

/** Lo que se lee de un correo. Lo escribe cualquiera y puede venir en muchas partes: sin tope, uno solo pararía el proceso. */
const MAX_CUERPO = 200_000;

/**
 * La versión en texto de una plantilla puede traer sus comentarios
 * («<!--[if !mso]><!-->») y, con ellos, los mismos párrafos dos veces: se quitan
 * los comentarios y las repeticiones. Un comentario sin cerrar se queda.
 */
export function sinPlantilla(texto: string): string {
  if (!texto.includes('<!--')) return texto;
  let limpio = '';
  let desde = 0;
  // De una pasada: una expresión hasta el cierre recorrería el resto del correo desde cada apertura sin cerrar.
  for (let abre = texto.indexOf('<!--'); abre >= 0; abre = texto.indexOf('<!--', desde)) {
    const cierre = texto.indexOf('-->', abre + 4);
    if (cierre < 0) break;
    limpio += texto.slice(desde, abre);
    desde = cierre + 3;
  }
  limpio += texto.slice(desde);
  const vistos = new Set<string>();
  return limpio
    .split(/\n[ \t]*\n/)
    .filter((p) => {
      const clave = p.replace(/\s+/g, ' ').trim();
      if (!clave || vistos.has(clave)) return false;
      vistos.add(clave);
      return true;
    })
    .join('\n\n');
}

/**
 * Lo que escribió el cliente, sin la cita del mensaje original: se corta en
 * la primera línea citada («>») o en la cabecera de la cita («El … escribió:»,
 * «On … wrote:», «-----Mensaje original-----», «De: …»).
 */
export function quitarCita(texto: string): string {
  const lineas = texto.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (const l of lineas) {
    // Los espacios, de uno en uno: miles seguidos detrás de «escribió» se recorrerían desde cada uno.
    const t = l.trim().replace(/\s+/g, ' ');
    if (t.startsWith('>')) break;
    if (/^(el|on)\b.*\b(escribi[oó]|wrote)\s*:?\s*$/i.test(t)) break;
    if (/^-{2,}\s*(mensaje original|original message)/i.test(t)) break;
    if (/^(de|from)\s*:\s*\S+/i.test(t) && out.some((x) => x.trim())) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

/** La dirección de quien firma un correo («De»), en minúsculas; vacía si no la trae. */
export const direccionDe = (e: any): string => (Array.isArray(e?.from) && typeof e.from[0]?.email === 'string' ? e.from[0].email.trim().toLowerCase() : '');

/**
 * Un `Email` de JMAP como respuesta: texto sin la cita y si el servidor validó al
 * remitente. `sessionUrl` es la del buzón: su host es el nombre con el que nuestro
 * servidor firma lo que comprueba.
 */
export function respuestaDeJmap(e: any, sessionUrl: string): Respuesta {
  const valores = e.bodyValues && typeof e.bodyValues === 'object' ? e.bodyValues : {};
  const valoresDe = (ps: unknown[]) => ps.map((p: any) => valores[p?.partId]?.value).filter((v: any) => typeof v === 'string');
  const lista = (ps: unknown) => (Array.isArray(ps) ? ps : []);
  // En un correo que solo es HTML, `textBody` trae esa misma parte (RFC 8621): no es texto plano.
  const plano = valoresDe(lista(e.textBody).filter((p: any) => p?.type !== 'text/html')).join('\n');
  const html = plano.trim() ? '' : valoresDe(lista(e.htmlBody)).join('\n');
  // Sin la marca de las listas: «· No me interesa» no se reconocería como un «no».
  const texto = quitarCita(plano.trim() ? sinPlantilla(plano.slice(0, MAX_CUERPO).replace(/\r\n?/g, '\n')) : textoVisible(html.slice(0, MAX_CUERPO), true).replace(/^· /gm, ''));
  const de = direccionDe(e);
  const t = Date.parse(e.receivedAt);
  // La cabecera `From` se puede falsificar: solo cuenta si el servidor que lo
  // recibió comprobó DMARC (o DKIM y SPF) del remitente. Ese servidor pone la
  // suya encima de todas; las de debajo venían en el correo y las puede haber
  // escrito quien lo envió. Además tiene que llevar el nombre de nuestro servidor
  // (RFC 8601): si un día dejara de poner la suya, la primera sería ajena.
  const cabeceras = e['header:Authentication-Results:asText:all'];
  const resultados = Array.isArray(cabeceras) && typeof cabeceras[0] === 'string' ? cabeceras[0] : '';
  const servidor = resultados.split(';', 1)[0].trim().split(/\s+/, 1)[0].toLowerCase().replace(/\.$/, '');
  const nuestro = servidor !== '' && servidor === new URL(sessionUrl).hostname;
  // DKIM y SPF pueden ser correctos y de otro dominio: si DMARC dice que no coinciden con el remitente, no vale.
  const autenticado =
    nuestro && (/\bdmarc=pass\b/i.test(resultados) || (/\bdkim=pass\b/i.test(resultados) && /\bspf=pass\b/i.test(resultados) && !/\bdmarc=fail\b/i.test(resultados)));
  const remitente = autenticado ? 'comprobado' : Array.isArray(cabeceras) && cabeceras.length > 0 ? 'fallido' : 'sin_resultado';
  return { id: String(e.id), de, asunto: typeof e.subject === 'string' ? e.subject : '', texto, recibidaAt: Number.isFinite(t) ? t : Date.now(), autenticado, remitente };
}

/**
 * ¿Comprobó nuestro servidor que lo envió ese dominio? Solo DMARC, y leyendo la
 * cabecera por partes: el resto del texto (la dirección del sobre, un comentario)
 * lo escribe quien envía y podría decir «dmarc=pass».
 */
export function dmarcCorrecto(cabeceras: unknown, sessionUrl: string, dominio: string): boolean {
  const dmarc = dmarcNuestro(cabeceras, sessionUrl);
  if (!dominio || !dmarc || !/^dmarc\s*=\s*pass\b/i.test(dmarc)) return false;
  const de = /\bheader\.from\s*=\s*([^\s;]+)/i.exec(dmarc)?.[1].toLowerCase().split('@').pop();
  return de === undefined || de === dominio || dominio.endsWith(`.${de}`) || de.endsWith(`.${dominio}`);
}

/**
 * ¿Dice nuestro servidor que el remitente es falso? Solo `dmarc=fail`: quien no tiene DMARC o DKIM no se puede
 * comprobar, pero eso no lo hace falso, y muchos negocios pequeños no los tienen.
 */
export const dmarcFalso = (cabeceras: unknown, sessionUrl: string): boolean => /^dmarc\s*=\s*fail\b/i.test(dmarcNuestro(cabeceras, sessionUrl) ?? '');

/** El resultado de DMARC que puso nuestro servidor; null si no hay, o si hay más de uno. */
function dmarcNuestro(cabeceras: unknown, sessionUrl: string): string | null {
  const primera = Array.isArray(cabeceras) && typeof cabeceras[0] === 'string' ? cabeceras[0] : '';
  const [quien, ...partes] = primera.replace(/"(?:[^"\\]|\\.)*"/g, '').replace(/\([^()]*\)/g, '').split(';');
  if (quien.trim().split(/\s+/, 1)[0].toLowerCase().replace(/\.$/, '') !== new URL(sessionUrl).hostname) return null;
  const dmarc = partes.map((p) => p.trim()).filter((p) => /^dmarc\s*=/i.test(p));
  return dmarc.length === 1 ? dmarc[0] : null;
}

/** Correos sin leer del buzón de entrada, del más antiguo al más reciente. */
export async function leerRespuestas(): Promise<Respuesta[]> {
  const c = credenciales();
  if (!c) throw new RespuestasError('El buzón de respuestas no está configurado.');
  const r = await llamarJmap(c, [['Mailbox/query', { filter: { role: 'inbox' } }, 'b']]);
  const inbox = r.find((m) => m[0] === 'Mailbox/query')?.[1]?.ids?.[0];
  if (typeof inbox !== 'string') throw new RespuestasError('No se encuentra el buzón de entrada.');
  const r2 = await llamarJmap(c, [
    ['Email/query', { filter: { inMailbox: inbox, notKeyword: '$seen' }, sort: [{ property: 'receivedAt', isAscending: true }], limit: POR_PASADA }, 'q'],
    [
      'Email/get',
      {
        '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
        properties: ['id', 'from', 'subject', 'receivedAt', 'textBody', 'htmlBody', 'bodyValues', 'header:Authentication-Results:asText:all'],
        fetchTextBodyValues: true,
        fetchHTMLBodyValues: true,
        maxBodyValueBytes: 100_000,
      },
      'g',
    ],
  ]);
  const lista = r2.find((m) => m[0] === 'Email/get')?.[1]?.list;
  if (!Array.isArray(lista)) return [];
  return lista.map((e) => respuestaDeJmap(e, c.sessionUrl));
}

/** Marca el correo como leído (`$seen`): no se vuelve a procesar. */
export async function marcarProcesada(id: string): Promise<void> {
  const c = credenciales();
  if (!c) throw new RespuestasError('El buzón de respuestas no está configurado.');
  const r = await llamarJmap(c, [['Email/set', { update: { [id]: { 'keywords/$seen': true } } }, 's']]);
  const res = r.find((m) => m[0] === 'Email/set')?.[1];
  if (res?.notUpdated?.[id]) throw new RespuestasError('El servidor de correo no ha marcado la respuesta como leída.');
}

// ---------------------------------------------------------------------------
// Qué ha elegido el cliente
// ---------------------------------------------------------------------------

// El borde lleva las mismas letras que el nombre: sin las tildes, miles de «á» seguidas se recorrerían desde cada una.
const DOMINIO_EN_TEXTO = /(^|[^a-z0-9áéíóúüñ@.-])((?:www\.)?[a-z0-9áéíóúüñ-]+(?:\.[a-z0-9-]+)*\.(?:es|com))(?![a-z0-9.-])/gi;

/**
 * La elección del cliente en su respuesta, o null si no queda clara. Vale:
 * - un número de la lista (1 a N) al principio del texto («2», «La 2, por
 *   favor», «Opción 3») o en una línea que solo tiene ese número;
 * - un dominio escrito (de la lista o no; si no, ya normalizado). Las
 *   direcciones de correo no cuentan (la firma lleva el dominio de su correo).
 * Si salen dos elecciones distintas, es ambiguo: null.
 */
export function interpretarEleccion(texto: string, opciones: string[]): { dominio: string } | null {
  const limpio = quitarCita(texto);
  const elegidos = new Set<string>();
  const lineas = limpio.split('\n').map((l) => l.trim()).filter(Boolean);
  const porNumero = (n: number) => {
    if (Number.isInteger(n) && n >= 1 && n <= opciones.length) elegidos.add(opciones[n - 1]);
  };
  const primera = lineas[0] ?? '';
  // El número tiene que cerrar la frase («La 2, por favor»): «El 2 de enero…» no es una elección.
  const alPrincipio = /^(?:(?:me quedo con|elijo|prefiero|quiero)\s+)?(?:(?:la|el)\s+)?(?:opci[oó]n\s*(?:n[uú]mero\s*)?|n[uú]mero\s*|n\.?[º°]\s*)?(\d{1,2})(?![.,]?\d)(?=\s*(?:$|[,.;:!)\-]|por favor|gracias))/i.exec(primera);
  if (alPrincipio) porNumero(Number(alPrincipio[1]));
  for (const l of lineas) {
    const solo = /^(?:opci[oó]n\s*)?(\d{1,2})[.)]?$/i.exec(l);
    if (solo) porNumero(Number(solo[1]));
  }
  for (const m of limpio.matchAll(DOMINIO_EN_TEXTO)) {
    const d = normalizarDominio(m[2]);
    if (d) elegidos.add(d);
  }
  return elegidos.size === 1 ? { dominio: [...elegidos][0] } : null;
}
