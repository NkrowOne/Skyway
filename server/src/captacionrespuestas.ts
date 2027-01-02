/**
 * Respuestas a las propuestas: Skyway lee el buzón de captación y el de soporte
 * y apunta qué ha llegado (decisión de Dirección, 22-12-2026: ninguna sesión de
 * agente tiene la contraseña de un buzón).
 *
 * - Dos vistas. `/api/captacion/respuestas` (la herramienta y cualquier token) da
 *   el negocio, el tipo y un resumen sin datos personales. El mensaje, el
 *   remitente y el borrador solo salen por `/api/captacion-admin/respuestas`,
 *   que exige a una persona con su sesión (Legal, 22-12-2026).
 *
 * - Solo lectura. Las peticiones JMAP pasan por `leer`, que solo admite
 *   `METODOS_LECTURA`: nada se envía, borra, mueve ni marca como leído. Los
 *   adjuntos no se descargan (solo se dice si hay) y los enlaces no se abren.
 * - El texto y el remitente no se guardan: cada consulta los lee del buzón. En
 *   la base queda qué correo es, de qué oportunidad y si está atendido.
 * - El texto de un correo es un dato, nunca una orden. Sin IA: por el remitente
 *   se sabe de qué negocio es, y una petición de baja clara se registra sola.
 *   El resumen y el borrador los hace `respuestasia.ts`; contesta una persona.
 * - Un «no» lo corta todo: baja de sus direcciones, la propuesta se retira
 *   (`captacioncircuito.ts`) y no se le escribe ni para confirmarlo. Las reglas
 *   reconocen lo inequívoco; el resto lo lee la IA (`bajaLeidaPorIa`).
 * - La contraseña de aplicación la crea Skyway en Mailway y se guarda cifrada
 *   (`conectarBuzonDeMailway`): no la ve nadie. Para contestar se crea aparte una
 *   clave que solo envía, desde ese buzón (`respuestasenvio.ts`).
 */
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { avisarSeguro, avisoResuelto, tocaAvisar } from './avisoseguro';
import { anotarDevuelto } from './correosdevueltos';
import { CABECERA_AVISO, CorreoCrudo, consumirAvisoPropio, esAvisoAnterior, esRemitentePropio } from './avisospropios';
import { portalPublicUrl } from './brandmail';
import { firmaEnvio, huellaNoSpam, normalizarCorreo, registrarBaja } from './captacionbajas';
import { contactoDe, dominioDe, dominioPropio } from './captacionficha';
import {
  getCaptacionOportunidad,
  getSetting,
  insertAlert,
  listCaptacionOportunidades,
  listWorkspaces,
  marcarCaptacionRespondio,
  negocioAll,
  negocioGet,
  negocioRun,
  resolveAlertsByDedupe,
  setSetting,
  transaction,
} from './db';
import { CABECERAS_DE_ENVIO, deAdministracion, deLista, deProveedor, envioEnMasa, remitenteAutomatico } from './correosmaquina';
import { tipoDeEntrega } from './correosdevueltos';
import { sinPie, vigilarCorreo } from './enviocomercialparadas';
import { estadoIaInterna } from './iainterna';
import { createApiKey, revokeApiKey, revokeAppPassword } from './mailway';
import { cifrarSecreto, descifrarSecreto } from './registrador';
import { anotarFotografias } from './declaracioncambio';
import { datosDelInforme, deProveedorDeInformes, ParteInforme, partesDelInforme } from './informesabuso';
import { getRequest, solicitudDelCorreo } from './requests';
import { algunaConSoportePrioritario, MARCA_PRIORITARIO } from './soporteprioritario';
import { reservaDeTexto } from './respuestasia';
import { CredencialesJmap, Respuesta, descargarJmap, direccionDe, dmarcCorrecto, dmarcFalso, llamarJmap, quitarCita, respuestaDeJmap } from './respuestascorreo';
import { conectarBuzonDeMailway, esBuzonPropio } from './respuestasmailway';
import { suplantaMarca } from './suplantacion';
import { MAX_HTML, textoVisible } from './textocorreo';
import { id as newId, safeParse, sumarMeses } from './util';

/**
 * `captacion`: lo que contestan los negocios. `soporte`: el buzón general (hola@), abierto a cualquiera.
 * `clientes`: el que se da a los clientes (soporte@, con web@ y facturas@); es opcional y se trata como el general.
 */
export type UsoBuzon = 'captacion' | 'soporte' | 'clientes';
export const USOS_BUZON: readonly UsoBuzon[] = ['captacion', 'soporte', 'clientes'];
/** `envio`: el buzón que envía las propuestas (`captacionrebotes.ts`). Se conecta igual, pero no se contesta desde él. */
export type UsoLeido = UsoBuzon | 'envio';
export type TipoRespuesta = 'respuesta' | 'baja' | 'automatica' | 'sin_identificar' | 'soporte';

const DIA_MS = 86_400_000;
/** La primera lectura mira tan atrás como dura una propuesta sin respuesta, y un poco más. */
const PRIMERA_LECTURA_MS = 90 * DIA_MS;
/** Lo que se vuelve a mirar por si un correo entró mientras se leía. */
const SOLAPE_MS = 10 * 60_000;
/** Sin una lectura buena en este tiempo no se cierra ninguna oportunidad. */
const LECTURA_FRESCA_MS = DIA_MS;
/** Un corte breve no se avisa; pasado este tiempo sin poder leer un buzón, sí. */
const SIN_LEER_MS = 60 * 60_000;
/** Respuestas por correo de aviso: con más, el resto sale en la pasada siguiente. */
const POR_AVISO = 200;
const POR_PAGINA = 100;
const MAX_PAGINAS = 20;
/** Lo que enseña la API: los últimos días o lo que siga sin atender. */
const DIAS_VISIBLES = 30;
const MAX_TEXTO = 20_000;
const NOMBRE_CONTRASENA = 'Skyway: lectura de captación y soporte';
const NOMBRE_CLAVE_ENVIO = 'Skyway: contestar respuestas';
/** Cada respuesta la envía una persona: de sobra para un día y un freno si la clave se filtrara. */
const ENVIOS_AL_DIA = 100;

// ---------- ajustes de cada buzón ----------

export interface AjusteBuzon {
  sessionUrl: string;
  usuario: string;
  buzon: string;
  clave: string;
  mailboxId: string;
  appPasswordId: string;
  /** Clave de Mailway que solo envía desde este buzón, cifrada. */
  envio?: { clave: string; id: string } | null;
  /** Recepción del último correo tratado. */
  hasta?: number;
  leidoAt?: number;
  error?: string | null;
  /** Desde cuándo falla la lectura; null si va bien. */
  errorDesde?: number | null;
}

const claveAjuste = (uso: UsoLeido) => `captacion.buzon.${uso}`;

export function ajuste(uso: UsoLeido): AjusteBuzon | null {
  const a = safeParse<AjusteBuzon | null>(getSetting(claveAjuste(uso)), null);
  return a && typeof a.buzon === 'string' && typeof a.clave === 'string' ? a : null;
}

/** Donde escriben los clientes: el suyo o, si no está conectado, el general. */
export const buzonDeClientes = (): AjusteBuzon | null => ajuste('clientes') ?? ajuste('soporte');

/** Cuentas de cliente de esa dirección, para `cuentas`: «,id1,id2,», o null. La dirección no se guarda. */
function cuentasDe(de: string): string | null {
  const ids = negocioAll<{ id: string }>(
    `SELECT id FROM workspaces WHERE LOWER(TRIM(COALESCE(billing_email, ''))) = ?
      UNION SELECT workspace_id FROM users WHERE LOWER(email) = ? AND role = 'owner' AND workspace_id IS NOT NULL`,
    de,
    de,
  ).map((w) => w.id);
  return ids.length > 0 ? `,${ids.join(',')},` : null;
}

/** ¿Hay un correo de esa cuenta que nadie ha atendido todavía? */
export const correoSinAtender = (workspaceId: string): boolean =>
  !!negocioGet('SELECT 1 AS n FROM captacion_respuestas WHERE atendida_at IS NULL AND cuentas LIKE ?', `%,${workspaceId},%`);

/** Cambia solo la marca de lectura; si mientras tanto se cambió o quitó el buzón, no escribe. */
export function anotarLectura(uso: UsoLeido, appPasswordId: string, cambios: Pick<AjusteBuzon, 'hasta' | 'leidoAt' | 'error' | 'errorDesde'>): void {
  const a = ajuste(uso);
  if (a?.appPasswordId === appPasswordId) setSetting(claveAjuste(uso), JSON.stringify({ ...a, ...cambios }));
}

export interface VistaBuzon<U extends UsoLeido = UsoBuzon> {
  uso: U;
  buzon: string | null;
  leidoAt: number | null;
  error: string | null;
  /** Se puede contestar desde Skyway. */
  puedeEnviar: boolean;
}

/** Sin la contraseña ni rastro de ella. */
function vistaBuzon<U extends UsoLeido>(uso: U): VistaBuzon<U> {
  const a = ajuste(uso);
  return { uso, buzon: a?.buzon ?? null, leidoAt: a?.leidoAt ?? null, error: a?.error ?? null, puedeEnviar: !!a?.envio };
}
export const vistaBuzones = (): VistaBuzon[] =>
  // El de clientes es opcional: sin conectar no es un fallo, y un panel anterior no lo conoce.
  USOS_BUZON.map((uso) => vistaBuzon(uso)).filter((b) => b.uso !== 'clientes' || b.buzon);

/** Para el panel de Skyway: todos, también el de envío y los que faltan por conectar. */
export const vistaBuzonesConEnvio = (): VistaBuzon<UsoLeido>[] => [...USOS_BUZON, 'envio' as const].map((uso) => vistaBuzon(uso));

/** Credencial que ya no usa Skyway y sigue activa en Mailway: hay que revocarla allí. */
export type SinRevocar = 'contrasena' | 'clave';

async function revocar(a: AjusteBuzon | null, cuales: SinRevocar[]): Promise<SinRevocar[]> {
  if (!a) return [];
  // Cada una por su lado: que falle una no deja la otra activa.
  const hechas = await Promise.allSettled(
    cuales.map(async (c) => {
      if (c === 'contrasena') await revokeAppPassword(a.mailboxId, a.appPasswordId);
      else if (a.envio) await revokeApiKey(a.envio.id);
    }),
  );
  return cuales.filter((_, i) => hechas[i].status === 'rejected');
}

export async function conectarBuzon(uso: UsoLeido, direccion: string): Promise<{ anteriorRevocada: boolean; sinRevocar: SinRevocar[] }> {
  const antes = ajuste(uso);
  let destino = null as { clientId: string; mailboxId: string; appPasswordId: string } | null;
  const r = await conectarBuzonDeMailway(direccion, NOMBRE_CONTRASENA, antes, (b) => {
    // El mismo buzón con otra contraseña sigue por donde iba.
    const marca = antes?.buzon === b.buzon ? { hasta: antes.hasta, leidoAt: antes.leidoAt } : {};
    const { clientId, ...buzon } = b;
    destino = { clientId, mailboxId: b.mailboxId, appPasswordId: b.appPasswordId };
    setSetting(claveAjuste(uso), JSON.stringify({ ...buzon, clave: cifrarSecreto(b.clave), envio: null, ...marca } satisfies AjusteBuzon));
  });
  const sinRevocar: SinRevocar[] = [...(antes && !r.anteriorRevocada ? (['contrasena'] as const) : []), ...(await revocar(antes, ['clave']))];
  if (destino && uso !== 'envio') await crearClaveDeEnvio(uso, destino);
  return { ...r, sinRevocar };
}

/** Sin ella el buzón se lee igual, pero no se puede contestar: se ve en `puedeEnviar`. */
async function crearClaveDeEnvio(uso: UsoBuzon, d: { clientId: string; mailboxId: string; appPasswordId: string }): Promise<void> {
  try {
    const { key, info } = await createApiKey({ clientId: d.clientId, name: NOMBRE_CLAVE_ENVIO, senderMailboxId: d.mailboxId, dailyLimit: ENVIOS_AL_DIA });
    const a = ajuste(uso);
    if (a?.appPasswordId === d.appPasswordId) setSetting(claveAjuste(uso), JSON.stringify({ ...a, envio: { clave: cifrarSecreto(key), id: info.id } }));
    else await revokeApiKey(info.id);
  } catch {
    /* se reintenta al volver a conectar el buzón */
  }
}

/** La clave que envía desde ese buzón y su dirección; null si no se puede contestar. */
export function envioDeBuzon(uso: UsoBuzon): { clave: string; buzon: string } | null {
  const a = ajuste(uso);
  const clave = descifrarSecreto(a?.envio?.clave ?? null);
  return a && clave ? { clave, buzon: a.buzon } : null;
}

/** Deja de leer el buzón y revoca su contraseña y su clave en Mailway. Devuelve las que no se han podido revocar. */
export async function quitarBuzon(uso: UsoLeido): Promise<SinRevocar[]> {
  const a = ajuste(uso);
  setSetting(claveAjuste(uso), null);
  resolveAlertsByDedupe(claveSinLeer(uso));
  return revocar(a, ['contrasena', 'clave']);
}

// ---------- lectura (JMAP) ----------

/** Lista cerrada: los únicos métodos JMAP que usa este módulo. Ninguno cambia nada. */
export const METODOS_LECTURA: ReadonlySet<string> = new Set(['Mailbox/query', 'Email/query', 'Email/get']);

function leer(c: CredencialesJmap, metodos: [string, Record<string, unknown>, string][]): Promise<any[]> {
  for (const [nombre] of metodos) if (!METODOS_LECTURA.has(nombre)) throw new Error(`Método JMAP no permitido: ${nombre}.`);
  return llamarJmap(c, metodos);
}

export interface Correo {
  id: string;
  de: string;
  asunto: string;
  texto: string;
  recibidaAt: number;
  autenticado: boolean;
  remitente: Respuesta['remitente'];
  automatico: boolean;
  /** Un boletín o un aviso de una plataforma (`correosmaquina.ts`). */
  masivo: boolean;
  /** Llega por una lista o un grupo. */
  lista: boolean;
  adjuntos: boolean;
  /** Cuántos archivos lleva, sin contar las imágenes que van dentro del texto. */
  numAdjuntos: number;
  /** Los que dicen ser una fotografía, también dentro del texto: el contenido se comprueba al descargarlos (`cambiosweb.ts`). */
  imagenes: { blobId: string; bytes: number }[];
  /** Los que no son una fotografía que se pueda utilizar. */
  otrosArchivos: number;
  /** El nombre que lleva el remitente. */
  nombreDe: string;
  /** El servidor comprobó que lo envió el dominio que dice (DMARC). Más estricto que `autenticado`. */
  dominioComprobado: boolean;
  /** Nuestro servidor dice que el remitente es falso (`dmarc=fail`). Que no se pueda comprobar no cuenta. */
  remitenteFalso: boolean;
  messageId: string | null;
  references: string[];
  enRespuestaA: string[];
  /** A quién va dirigido («Para» y «Cc»). */
  para: string[];
  /** A quién pide que se le conteste («Responder a»). */
  responderA: string[];
  /** Sin recortar, para reconocer los avisos de Skyway. */
  crudo: CorreoCrudo;
  /** Las partes de un informe de abuso (`informesabuso.ts`); null si no lo es. */
  informe: ParteInforme[] | null;
}

const PROPIEDADES = [
  'id',
  'from',
  'to',
  'cc',
  'replyTo',
  'subject',
  'receivedAt',
  'messageId',
  'references',
  'hasAttachment',
  'attachments',
  'textBody',
  'htmlBody',
  'bodyValues',
  'header:Authentication-Results:asText:all',
  'header:Auto-Submitted:asText',
  `header:${CABECERA_AVISO}:asText`,
  'header:Precedence:asText',
  'header:Content-Type:asText',
  'header:X-Autoreply:asText',
  'header:X-Autorespond:asText',
  'inReplyTo',
  ...CABECERAS_DE_ENVIO,
];

function crudoDeJmap(e: any): CorreoCrudo {
  const partes = (ps: unknown): any[] => (Array.isArray(ps) ? ps : []);
  const valor = (p: any) => e.bodyValues?.[p?.partId];
  const cuerpo = [...partes(e.textBody), ...partes(e.htmlBody)].filter((p) => valor(p) || !/^image\//.test(p?.type ?? ''));
  const texto = (ps: unknown, tipo: string) => partes(ps).filter((p) => p?.type === tipo).map((p) => valor(p)?.value ?? '').join('');
  const aviso = e[`header:${CABECERA_AVISO}:asText`];
  return {
    aviso: typeof aviso === 'string' ? aviso.trim() : '',
    asunto: typeof e.subject === 'string' ? e.subject : '',
    texto: texto(e.textBody, 'text/plain'),
    html: texto(e.htmlBody, 'text/html'),
    cortado: [...partes(e.textBody), ...partes(e.htmlBody)].some((p) => valor(p)?.isTruncated === true),
    integro:
      cuerpo.every((p) => typeof valor(p)?.value === 'string' && !valor(p).isTruncated && !valor(p).isEncodingProblem) &&
      Array.isArray(e.attachments) &&
      e.attachments.every((p: any) => p?.type === 'image/png' && typeof p.cid === 'string'),
  };
}

/** Cómo empiezan los asuntos de las ausencias de quien no pone ninguna cabecera. */
const ASUNTO_AUTOMATICO = /^\s*(respuesta autom[aá]tica|automatic reply|auto[- ]?reply|fuera de (la )?oficina|out of (the )?office)\b/i;

function esAutomatico(e: any, de: string, asunto: string): boolean {
  const cabecera = (n: string) => (typeof e[`header:${n}:asText`] === 'string' ? (e[`header:${n}:asText`] as string).trim() : '');
  const auto = cabecera('Auto-Submitted');
  return (
    (auto !== '' && !/^no\b/i.test(auto)) ||
    /^auto[-_]reply/i.test(cabecera('Precedence')) ||
    cabecera('X-Autoreply') !== '' ||
    cabecera('X-Autorespond') !== '' ||
    ASUNTO_AUTOMATICO.test(asunto) ||
    remitenteAutomatico(de)
  );
}

/** Dentro del texto y más pequeña que esto es el logotipo de una firma. */
const MIN_FOTO_EN_TEXTO = 30_000;

function archivosDeJmap(e: any): Pick<Correo, 'imagenes' | 'otrosArchivos'> {
  const partes: any[] = Array.isArray(e.attachments) ? e.attachments : [];
  const enTexto = (p: any) => typeof p?.cid === 'string' && /^image\//.test(p?.type ?? '');
  const utiles = partes.filter((p) => !enTexto(p) || Number(p?.size) >= MIN_FOTO_EN_TEXTO);
  const imagenes = utiles
    .filter((p) => /^image\/(?:jpe?g|png|webp)$/i.test(p?.type ?? '') && typeof p?.blobId === 'string')
    .map((p) => ({ blobId: p.blobId as string, bytes: Number(p.size) || 0 }));
  return { imagenes, otrosArchivos: utiles.length - imagenes.length };
}

function correoDeJmap(e: any, sessionUrl: string): Correo {
  const base = respuestaDeJmap(e, sessionUrl);
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && /^[^\s<>]{1,300}$/.test(x)) : []);
  return {
    ...base,
    asunto: base.asunto.slice(0, 300),
    texto: base.texto.slice(0, MAX_TEXTO),
    // «Fuera de la oficina» y devoluciones: no es el negocio contestando.
    automatico: esAutomatico(e, base.de, base.asunto),
    masivo: envioEnMasa(e),
    lista: deLista(e),
    adjuntos: e.hasAttachment === true,
    numAdjuntos: Array.isArray(e.attachments) ? e.attachments.filter((p: any) => !(typeof p?.cid === 'string' && /^image\//.test(p?.type ?? ''))).length : e.hasAttachment === true ? 1 : 0,
    ...archivosDeJmap(e),
    nombreDe: Array.isArray(e.from) && typeof e.from[0]?.name === 'string' ? e.from[0].name.slice(0, 200) : '',
    dominioComprobado: Array.isArray(e.from) && e.from.length === 1 && dmarcCorrecto(e['header:Authentication-Results:asText:all'], sessionUrl, dominioDe(base.de)),
    remitenteFalso: dmarcFalso(e['header:Authentication-Results:asText:all'], sessionUrl),
    messageId: ids(e.messageId)[0] ?? null,
    references: ids(e.references).slice(-20),
    enRespuestaA: ids(e.inReplyTo).slice(-5),
    crudo: crudoDeJmap(e),
    informe: partesDelInforme(e),
    responderA: (Array.isArray(e.replyTo) ? e.replyTo : []).flatMap((d: any) => (typeof d?.email === 'string' ? [d.email.trim().toLowerCase()] : [])),
    para: [e.to, e.cc].flatMap((l) => (Array.isArray(l) ? l : [])).flatMap((d) => (typeof d?.email === 'string' ? [d.email.trim().toLowerCase()] : [])),
  };
}

/** Para comparar dos versiones de un mensaje: sin espacios, signos, direcciones ni la marca de una imagen de la firma. */
const soloLetras = (t: string) =>
  t.replace(/(?:https?:\/\/|mailto:)[^\s>)\]]+|\[cid:[^\s[\]]+\]/gi, '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * El mensaje para una persona, como lo vería en su programa de correo: la versión en
 * texto de muchos envíos llega con las frases pegadas. Solo para enseñarlo: lo que
 * decide una baja o una respuesta sigue leyendo `texto`. Por eso, lo que diga `texto`
 * y no esté en el HTML va en `soloEnTexto`: es lo que han leído la IA y las reglas.
 */
export function mensajeParaLeer(c: Pick<Correo, 'texto' | 'crudo'>): { texto: string; soloEnTexto: string } {
  const html = c.crudo.html.slice(0, MAX_HTML);
  const leido = quitarCita(textoVisible(html, true)).slice(0, MAX_TEXTO);
  // Con el HTML a medias, la versión en texto puede decir más.
  if (c.crudo.cortado && leido.length < c.texto.length) return { texto: c.texto, soloEnTexto: '' };
  // Si solo queda la cita, mejor enseñarla que decir que el mensaje no lleva texto.
  if (!leido) return { texto: c.texto || textoVisible(html).slice(0, MAX_TEXTO), soloEnTexto: '' };
  const sinEstar = (lineas: string[], donde: string) => {
    const letras = soloLetras(donde);
    return lineas.filter((l) => !letras.includes(soloLetras(l)));
  };
  let aparte = sinEstar(c.texto.split('\n'), leido);
  // La cabecera de la cita puede quedarse en la versión en texto: no es nada nuevo.
  if (aparte.length > 0) aparte = sinEstar(aparte, textoVisible(html));
  return { texto: leido, soloEnTexto: aparte.join('\n').trim() };
}

const pedirCorreos = (ids: unknown) =>
  ['Email/get', { ...(ids as object), properties: PROPIEDADES, fetchTextBodyValues: true, fetchHTMLBodyValues: true, maxBodyValueBytes: 100_000 }, 'g'] as [
    string,
    Record<string, unknown>,
    string,
  ];

function credencialesDe(a: AjusteBuzon): CredencialesJmap {
  const clave = descifrarSecreto(a.clave);
  if (!clave) throw new Error('No se puede descifrar la contraseña del buzón: vuelve a conectarlo.');
  return { sessionUrl: a.sessionUrl, usuario: a.usuario, clave };
}

/** Correos de la bandeja de entrada recibidos desde `desde`, del más antiguo al más reciente. */
export async function correosDesde(a: AjusteBuzon, desde: number, carpeta: 'inbox' | 'junk' = 'inbox'): Promise<Correo[]> {
  const c = credencialesDe(a);
  const inbox = (await leer(c, [['Mailbox/query', { filter: { role: carpeta } }, 'b']])).find((m) => m[0] === 'Mailbox/query')?.[1]?.ids?.[0];
  if (typeof inbox !== 'string') {
    if (carpeta === 'junk') return [];
    throw new Error('No se encuentra la bandeja de entrada del buzón.');
  }
  const out: Correo[] = [];
  for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
    const r = await leer(c, [
      [
        'Email/query',
        {
          filter: { inMailbox: inbox, after: new Date(desde).toISOString().replace(/\.\d+Z$/, 'Z') },
          sort: [{ property: 'receivedAt', isAscending: true }],
          position: pagina * POR_PAGINA,
          limit: POR_PAGINA,
        },
        'q',
      ],
      pedirCorreos({ '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' } }),
    ]);
    const lista = r.find((m) => m[0] === 'Email/get')?.[1]?.list;
    if (!Array.isArray(lista) || lista.length === 0) break;
    out.push(...lista.map((e) => correoDeJmap(e, c.sessionUrl)));
    if (lista.length < POR_PAGINA) break;
  }
  return out.sort((x, y) => x.recibidaAt - y.recibidaAt);
}

// ---------- de quién es y qué pide ----------

/**
 * La oportunidad de un remitente: su correo exacto o, si contesta otra persona
 * del negocio, su mismo dominio propio. Si encajan varias, ninguna.
 */
export function oportunidadDe(remitente: string): string | null {
  const todas = listCaptacionOportunidades().map((o) => ({ slug: o.slug, ...contactoDe(o) }));
  const exactas = todas.filter((o) => o.correos.includes(remitente));
  const encajan = exactas.length > 0 ? exactas : todas.filter((o) => dominioPropio(o) === dominioDe(remitente));
  return encajan.length === 1 ? encajan[0].slug : null;
}

/** Lo que puede seguir a «no me escriban» sin cambiar lo que pide: nada que lo limite («… al correo antiguo»). */
const COLA = '(?: mas)?(?: (?:correos?|mensajes?|publicidad|propaganda|spam|e-?mails?|propuestas|cosas|nada))?(?: (?:mas|de este tipo))?(?: (?:suyos?|vuestros?|tuyos?|de ustedes|de vosotros))?(?: (?:por favor|gracias|un saludo))*$';
const RUEGO = '(?:(?:rogamos|ruego|pido|pedimos|solicito|les? ruego|les? pido|(?:(?:les?|os|te) )?agradec(?:eria|eriamos|emos)|(?:(?:les?|os|te) )?agradezco)(?: que)? )?';
const VERBO_CONTACTO = '(?:escrib(?:a|an|as|ais|ir|iera|ieran)|envi(?:e|en|es|eis|ar|ara|aran)|mand(?:e|en|es|eis|ar|ara|aran)|contact(?:e|en|es|eis|ar|ara|aran)|llam(?:e|en|es|eis|ar|ara|aran)|molest(?:e|en|es|eis|ar|ara|aran))';

/** Darse de baja de un servicio que se tiene contratado no es pedir que no se le escriba. */
const DE_UN_SERVICIO = '(?! (?:de |del )?(?:(?:un|una|el|la|mi|nuestro|nuestra|ese|este) )?(?:buzon|cuenta|servicio|dominio|web|plan|contrato|alias|temporada|precio))';

const BAJA_DE_UN_SERVICIO = /\bbaja (?:de |del )(?:(?:un|una|el|la|mi|nuestro|nuestra|ese|este) )?(?:buzon|cuenta|servicio|dominio|web|plan|contrato|alias)\b/;

/** Frases que piden que no se le escriba, sobre el texto en minúsculas, sin tildes ni comas. */
const PIDE_BAJA: readonly RegExp[] = [
  '^(?:(?:baja|stop|unsubscribe) ?)+(?: (?:por favor|gracias))*$',
  '^(?:not interested )?(?:please )?(?:remove|unsubscribe) me(?: please)?$',
  '^(?:me |nos )?(?:quiero|quisiera|queremos|solicito|solicitamos|deseo|deseamos|ruego|rogamos|pido|pedimos)(?: que)?(?: me| nos)?(?: den| de| dar| darme| darnos)?(?: de)?(?: la)? baja\\b' + DE_UN_SERVICIO,
  '^(?:dar|dad|den|de)(?:me|nos) de baja\\b' + DE_UN_SERVICIO,
  `^${RUEGO}no (?:me |nos )?(?:vuelvan?|vuelvas|volvais|volver) a (?:escribir|enviar|mandar|contactar|llamar)(?:me|nos)?${COLA}`,
  `^${RUEGO}no (?:me|nos) ${VERBO_CONTACTO}${COLA}`,
  `^${RUEGO}no ${VERBO_CONTACTO} mas(?: (?:correos?|mensajes?|publicidad))?(?: (?:por favor|gracias))*$`,
  `^(?:deja|dejad|deje|dejen) de (?:escribir|enviar|mandar|contactar|llamar)(?:me|nos)?${COLA}`,
  `^no (?:quiero|queremos|deseo|deseamos) (?:recibir|que (?:me|nos) ${VERBO_CONTACTO})${COLA}`,
  `^${RUEGO}no (?:quiero|queremos|deseo|deseamos)(?: mas)? (?:publicidad|propaganda|spam|correos comerciales)${COLA}`,
  `^${RUEGO}no (?:quiero|queremos|deseo|deseamos) mas (?:correos?|mensajes?|e-?mails?)${COLA}`,
  `^basta(?: ya)? de (?:correos?|mensajes?|publicidad|propaganda|e-?mails?|escribir(?:me|nos)?|molestar)${COLA}`,
  `^(?:estoy|estamos) hart[oa]s? de (?:estos|sus|vuestros|tus) (?:correos?|mensajes?|e-?mails?)(?: no (?:quiero|queremos) recibir (?:ninguno|mas)(?: mas)?)?(?: (?:por favor|gracias))*$`,
  `^(?:deja|dejad|deje|dejen)(?:me|nos) en paz(?: (?:por favor|gracias))*$`,
  `^${RUEGO}(?:quit(?:a|e|ad|en)|sa(?:ca|cad|que|quen)|borr(?:a|e|ad|en)|elimin(?:a|e|ad|en)) (?:mi|nuestr[oa]|este|esta) (?:direccion(?: de (?:correo|e-?mail))?|correo|e-?mail|contacto) de (?:vuestr[ao]s?|su|sus|la|las|tu) (?:listas?|base de datos|envios)(?: (?:por favor|gracias))*$`,
  `^(?:deja|dejad|deje|dejen) de molestar(?:me|nos)?${COLA}`,
  `^no (?:quiero|queremos) saber nada(?: mas)?(?: de (?:esto|vosotros|ustedes))?(?: no (?:me|nos) ${VERBO_CONTACTO}(?: mas)?)?$`,
  '^(?:quit|sac|saqu|borr|elimin|suprim)(?:a|e|ad|en)?(?:me|nos) de (?:vuestr[ao]s?|su|sus|la|las|tu|est[ao]s?) (?:listas?|base de datos|envios)\\b',
  '^(?:borr|elimin|suprim)\\w* (?:todos )?(?:mis|nuestros|los) datos\\b',
].map((x) => new RegExp(x));

/** «No volváis a escribir a este correo»: baja, salvo que a continuación dé otra vía. */
const NO_A_ESTE_CORREO = new RegExp(
  `^${RUEGO}no (?:me |nos )?(?:vuelvan?|vuelvas|volvais|volver) a (?:escribir|enviar|mandar|contactar)(?:me|nos)?(?: nada)? a (?:este|esta) (?:correo|direccion)(?: (?:por favor|gracias))*$`,
);
const DA_OTRA_VIA = /\b(?:escrib(?:e|a|an|id|eme|idme|anme|irme|irnos)|envi(?:arme|arnos)|al otr[oa]|usa|usad|usen|mejor|otr[oa] (?:correo|direccion))\b|@/;

const GRACIAS = '(?:(?:muchas |muchisimas |mil |moltes |moitas )?(?:gracias|gracies|grazas)|eskerrik asko|thanks|thank you)';
const WEB = '(?:web|pagina(?: web)?|sitio web)';
const AGRADECE = `${GRACIAS}(?: por (?:escribir(?:me|nos)?|contactar(?:me|nos)?|pensar en (?:mi|nosotr[oa]s)|todo|(?:el|la|tu|su|vuestr[oa]) (?:correo|mensaje|interes|tiempo|trabajo|propuesta|oferta|informacion|ofrecimiento|atencion)))?(?: (?:de todos modos|de todas (?:formas|maneras)|igualmente))?`;
const DISCULPA = 'lo siento|lo sentimos|disculpad?|disculpe|disculpen|perdon|perdona|perdonad';
/**
 * Un «no» a la propuesta es también una baja: la respuesta que le toca promete no volver a escribir.
 * Son frases enteras y solo valen si todo lo demás que escribe es conocido (`rechaza`). Fuera a
 * propósito, porque los lee la IA o una persona: «de momento no», que no es rotundo; «no lo vemos»,
 * que puede ser un enlace que no se abre; «no queremos cambiar nada», que puede ser un sí; y «esto es
 * spam» o «no he pedido esto», que son una queja y hay que saber que ha llegado.
 */
const RECHAZO = new RegExp(
  `^(?:(?:${AGRADECE}|${DISCULPA}|(?:os |se |te |le |les )?lo agrade(?:zco|cemos)|pero|no|ya (?:tengo|tenemos)(?: una?)? ${WEB}) )*(?:${[
    `no(?: y no)?|(?:non|ez|nada|paso) ${GRACIAS}|${GRACIAS} (?:pero non?|baina ez)`,
    'que no|va a ser que no|mejor no|not interested',
    `no (?:me|nos) interesa(?: (?:la|su|vuestra|tu|ninguna) (?:propuesta|oferta|${WEB}))?(?: (?:en absoluto|para nada|nada))?`,
    'no (?:estoy|estamos) interesad[oa]s?',
    `no (?:me|nos) hacen? falta(?: nada| (?:la |una |otra |ninguna )?${WEB})?`,
    `no (?:necesito|necesitamos|quiero|queremos) (?:nada|(?:una |otra |ninguna |vuestra |su |tu )?${WEB}|(?:la |ninguna |vuestra |su |tu )?(?:propuesta|oferta)|cambiar de ${WEB})`,
    `ya (?:tengo|tenemos) quien (?:me|nos) (?:lleva|hace|gestiona) (?:la|nuestra|mi) ${WEB}`,
    `(?:estoy|estamos) content[oa]s? con (?:(?:nuestra|mi) ${WEB}(?: actual)?|la (?:${WEB} )?(?:actual|nuestra|mia|que (?:tengo|tenemos)))`,
    'no es para (?:mi|nosotr[oa]s)',
    '(?:lo (?:he|hemos) (?:hablado|pensado|valorado) y )?(?:no (?:voy|vamos) a|(?:he|hemos) decidido no) (?:seguir(?: adelante)?|hacerlo|contratar(?:lo|la|os)?)',
    '(?:declin|rechaz)(?:o|amos) (?:la|su|vuestra|tu) (?:oferta|propuesta)',
    "no (?:ens |m')interessa|non (?:me|nos) interesa|ez zai(?:gu|t) interesatzen",
    // «Borradme» a secas pide además que se supriman sus datos: se da de baja y la lee una persona (`DERECHOS`).
    '(?:borr|elimin|olvid)(?:a|e|ad|en)(?:me|nos)|olvida(?:os|te) de (?:mi|nosotr[oa]s)|no insist(?:a|an|as|ais)(?: mas)?',
  ].join('|')})(?: (?:${AGRADECE}|${DISCULPA}|ya (?:tengo|tenemos)(?: una?)? ${WEB}|por favor|un saludo|saludos))*$`,
);
/** Lo que acompaña a un «no» sin cambiarlo. Con cualquier otra frase lo lee la IA o una persona. */
const ACOMPANA = new RegExp(`^(?:(?:${AGRADECE}|${DISCULPA}|(?:os |se |te |le |les )?(?:lo )?agrade(?:zco|cemos)(?: (?:el interes|el correo|el mensaje|la propuesta|la oferta))?|ya (?:tengo|tenemos)(?: una?| nuestra)? ${WEB}(?: propia)?|por favor)(?: |$))+$`);
/** Quien dice que no y después añade «P. D.: …» puede pedir otra cosa. */
const POSDATA = /(?:^|\n)[ \t]*(?:p\.? ?[ds]\b|posdata)/i;
/** El final de lo que escribe: después solo puede ir la firma (`esFirma`). «Un saludo y hablamos» no lo es. */
const DESPEDIDA = /^(?:(?:un|muchos|recibid?|recibe|reciban?)\s+)*(?:(?:cordial(?:es)?|fuerte)\s+)?(?:saludos?|abrazos?)(?:\s+(?:cordial(?:es)?|a tod[oa]s))?|^(?:cordialmente|atentamente|feliz navidad|felices fiestas|feliz a[nñ]o(?: nuevo)?|buen a[nñ]o|feliz d[ií]a|buen d[ií]a)/i;
const ENVIADO_DESDE = /^(?:enviado (?:desde|con)|enviat des de|sent from my|(?:obtener|obten|get) outlook (?:para|for)) /;
/** El aviso legal de una firma, y lo que lo distingue de «Este correo sí me interesa». */
const AVISO_LEGAL = /^\W*(?:aviso|confidencial|clausula|este (?:mensaje|correo|e-?mail)|la informacion|en cumplimiento|de (?:conformidad|acuerdo) con|conforme a|(?:politica de )?(?:proteccion de datos|privacidad)|informacion basica|(?:le|les|te|os) informamos|responsable|antes de imprimir|this (?:message|e-?mail)|disclaimer)/;
const DE_AVISO_LEGAL = /\b(?:confidencial\w*|destinatari\w*|legal(?:es)?|proteccion de datos|privacidad|reglamento|rgpd|lopd\w*|2016\/679|virus|imprimir|recipients?|confidential|privileged)\b/;
/** El teléfono, la calle, el correo o la web de una firma. */
const CONTACTO = /^\W*(?:(?:tel|tfno|tlf|telf|telefono|movil|fax|whatsapp)\b[\s.:]*)?\+?\d[\d\s().-]{6,}$|^\W*(?:c\/|calle|avda|avenida|plaza|paseo|carretera|poligono)\b[^?]{0,80}$|^\d{5}\s+[a-z\s()]{2,40}$|^\W*(?:(?:e-?mail|correo|web)\s*:?\s*)?(?:\S+@\S+\.[a-z]+|(?:https?:\/\/|www\.)\S+)$/;
/** «Ana López», «Bar López»: cada palabra con mayúscula, salvo las de enlace. «Firmamos» no es un nombre. */
const NOMBRE = /^(?!(?!Ramos$).*[aei]mos$)[A-ZÁÉÍÓÚÜÑ][a-záéíóúüñç'’]+$/;
const ENLACE = /^(?:de|del|la|las|los|y|e|i)$/;
/** Una línea de firma es corta. Con una larga no se prueba nada: un correo preparado a propósito detendría el servidor. */
const MAX_FIRMA = 120;
const esContacto = (llana: string): boolean => llana.length <= MAX_FIRMA && CONTACTO.test(llana);
function esNombre(t: string, minimo: number): boolean {
  if (t.length > MAX_FIRMA) return false;
  const p = t.replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, ' ').split(/[^\p{L}\d'’]+/u).filter(Boolean);
  return p.length <= 8 && p.filter((x) => NOMBRE.test(x)).length >= minimo && p.every((x) => NOMBRE.test(x) || ENLACE.test(x));
}
/** Un segundo control, en la firma: lo que pueda ser interés deja el mensaje para la IA o una persona. */
const PUEDE_INTERESAR =
  /\?|\b(?:si|pero|aunque|sin embargo|solo|solamente|salvo|excepto|mejor|precio|presupuesto|cuant[oa]s?|(?:me|nos) interesa|gust\w*|encant\w*|perfect\w*|acept\w*|compr\w*|contrat\w*|firmad\w*|web|idea|adelante|vale|espera\w*|quiero|queremos|quisier\w*|querria\w*|necesit\w*|llam\w*|hablamos|mandad\w*|enviad(?!o (?:desde|con))\w*|contad\w*|escribid\w*)\b/;

/**
 * Las primeras frases de lo que escribe, sin saludos ni tildes. Solo las primeras: más abajo van la
 * firma y los avisos legales, que hablan de bajas y de eliminar el mensaje sin que nadie lo pida.
 */
const primerasFrases = (texto: string): string[] => enFrases(texto).slice(0, 3);

const esEnviadoDesde = (llana: string): boolean => llana.length <= MAX_FIRMA && ENVIADO_DESDE.test(llana) && !PUEDE_INTERESAR.test(llana);
const esAvisoLegal = (llana: string): boolean => AVISO_LEGAL.test(llana) && DE_AVISO_LEGAL.test(llana);
const EN_FRASES = /[.!;:\n¿]+|(?<=\?)/;
const enLlanas = (texto: string): string => texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function enFrases(texto: string): string[] {
  return enLlanas(texto)
    .split(EN_FRASES)
    .map((f) =>
      f
        .replace(/[,¡¿"«»]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^(?:(?:hola|buenas tardes|buenas noches|buenas|buenos dias|por favor|asi que)(?: (?:eduardo|nubimio)\b)? ?)+/, ''),
    )
    .filter((f) => f && !/^(?:saludos|estimad\w+(?: \w+){0,3}|apreciad\w+(?: \w+){0,3}|senor(?:es)?)$/.test(f));
}

/** Preguntas que acompañan a un «no» sin suavizarlo: si se le confirma, si se deja de escribirle, si se le borra. */
const SOBRE_LA_BAJA = new RegExp(
  [
    '^(?:me |nos )?(?:lo )?(?:(?:podeis|podrias?|podriais|puedes?|pueden) )?confirm\\w*(?: (?:lo|por favor|gracias))*\\?$',
    '\\bconfirm\\w*\\b.*\\b(?:baja|escrib\\w*|recib\\w*|envi\\w*|mand\\w*|contact\\w*|borr\\w*|elimin\\w*|lista|datos|anotad\\w*)\\b',
    '\\b(?:dej|par|ces)\\w* de (?:escrib|envi|mand|contact|llam|molest)\\w*',
    '\\bno (?:me |nos )?(?:va\\w* a |volv\\w* a |vuelv\\w* a )?(?:escrib|envi|mand|contact|llam|molest)\\w*',
    '\\bde baja\\b' + DE_UN_SERVICIO,
    '\\b(?:(?:me|nos) (?:(?:podeis|puedes?|pueden) )?(?:quit|sac)\\w*|(?:quit|sac)\\w*(?:me|nos)) de\\b',
  ].join('|'),
);

/**
 * ¿La frase solo habla de la baja o de sus datos? Con una pregunta sobre otra cosa, el «no» no es rotundo.
 * Una frase larguísima no se prueba: `confirm\w*.*` repetido miles de veces detendría el servidor.
 */
const sobreLaBaja = (f: string): boolean =>
  f.length <= 400 &&
  !/\b(?:pero|aunque|sin embargo|precio|presupuesto|cuanto cuesta|interesa)\b/.test(f) && (SOBRE_LA_BAJA.test(f) || DERECHOS.test(f) || PREGUNTA_ORIGEN.test(f));

/**
 * ¿Pide que no se le escriba? Solo lo inequívoco: el asunto «baja» (lo pone el
 * enlace de baja del propio correo) o una de las primeras frases que lo pide.
 */
function pideNoEscribir(asunto: string, texto: string): boolean {
  const frases = primerasFrases(texto);
  // Con el asunto «baja» y el texto pidiendo la de un buzón o un servicio, manda el texto.
  if (/^\s*(re:\s*|rv:\s*|fwd?:\s*)*(baja|unsubscribe|stop)\s*[.!]*\s*$/i.test(asunto)) return !frases.some((f) => BAJA_DE_UN_SERVICIO.test(f));
  if (frases.some((f) => PIDE_BAJA.some((r) => r.test(f)))) return true;
  return frases.some((f, i) => NO_A_ESTE_CORREO.test(f) && !DA_OTRA_VIA.test(frases.slice(i + 1).join(' . ')));
}

/** Una frase que habla de la baja y no de cuándo o por dónde escribirle: «no me llaméis por la tarde» no es una baja. */
const hablaDeLaBaja = (f: string): boolean => sobreLaBaja(f) && /\?$|\b(?:confirm\w*|baja|listas?|datos)\b/.test(f);

/**
 * ¿Dice que no, sin nada más? Una frase de rechazo, y alrededor solo lo que se conoce: el saludo, las
 * gracias, otro «no», la pregunta por la baja, la despedida y la firma. Cualquier otra frase puede ser un
 * sí («No necesito nada. La compro.»), y entonces lo lee la IA o una persona (Auditoría, A-33): una baja
 * de más retira la propuesta sin que nadie lo vea; una de menos solo espera a que se lea.
 */
function rechaza(texto: string): boolean {
  if (POSDATA.test(texto)) return false;
  const lineas = texto.split('\n');
  let dice = false;
  for (const [i, linea] of lineas.entries()) {
    // Debajo de «Enviado desde mi iPhone» también se escribe: «Perdón, sí que la quiero».
    if (esEnviadoDesde(enLlanas(linea).trim())) continue;
    if (dice && esAvisoLegal(enLlanas(linea).trim())) return true;
    // Firma sin despedirse: «No, gracias.» y debajo «Ana López». Una sola palabra puede ser «Acepto».
    if (dice && esNombre(linea, 2)) return esFirma(lineas.slice(i));
    const trozos = linea.split(EN_FRASES);
    for (const [k, crudo] of trozos.entries()) {
      const [f] = enFrases(crudo);
      if (!f) continue;
      if (RECHAZO.test(f) || PIDE_BAJA.some((r) => r.test(f))) dice = true;
      else if (!ACOMPANA.test(f) && !hablaDeLaBaja(f)) return dice && seDespide(crudo) && trozos.slice(k + 1).every((x) => vaEnFirma(x, 2)) && esFirma(lineas.slice(i + 1));
    }
  }
  return dice;
}

/** «Un saludo», «Felices fiestas, Marta»: detrás, un nombre o nada. */
function seDespide(crudo: string): boolean {
  const t = crudo.trim();
  const adios = DESPEDIDA.exec(t)?.[0];
  return adios !== undefined && (!/[\p{L}\d]/u.test(t.slice(adios.length)) || esNombre(t.slice(adios.length), 1));
}

/** Un trozo de la firma. En la misma línea que otra cosa, un nombre lleva dos palabras o más. */
function vaEnFirma(crudo: string, minimo: number): boolean {
  if (!/[\p{L}\d]/u.test(crudo)) return true;
  const f = enFrases(crudo)[0] ?? '';
  return !PUEDE_INTERESAR.test(f) && (f === '' || esNombre(crudo, minimo) || esContacto(enLlanas(crudo).trim()) || ACOMPANA.test(f) || RECHAZO.test(f) || seDespide(crudo));
}

/** ¿Lo que queda es solo la firma, hasta el aviso legal? */
function esFirma(lineas: readonly string[]): boolean {
  for (const linea of lineas) {
    const l = enLlanas(linea).trim();
    if (esAvisoLegal(l)) return true;
    if (esEnviadoDesde(l) || esContacto(l)) continue;
    const trozos = linea.split(EN_FRASES).filter((x) => /[\p{L}\d]/u.test(x));
    if (!trozos.every((x) => vaEnFirma(x, trozos.length > 1 ? 2 : 1))) return false;
  }
  return true;
}

/** Lo que acompaña a una baja sin decir nada más, además de `ACOMPANA`: la despedida, de qué lista y la firma del móvil. */
const CORTESIA =
  /^(?:(?:un |muchos )?(?:cordial )?(?:saludos?|abrazos?)(?: cordial(?:es)?)?|(?:muy )?atentamente|enviado (?:desde|con) .{1,40}|de (?:vuestr[ao]s?|sus?|la|las|tu|est[ao]s?) (?:listas?|base de datos|envios|boletin)(?: de (?:correos?|distribucion|envios?|contactos?))?)$/;
const esCortesia = (f: string): boolean => ACOMPANA.test(f) || CORTESIA.test(f);

/**
 * ¿Dice algo más que la baja? «No me escribáis más. Habéis copiado mi web» es una baja y una queja: la
 * baja se registra igual, y además la lee la IA o una persona. Lo que no se reconoce cuenta como algo más.
 */
export function diceAlgoMas(texto: string): boolean {
  return enFrases(sinPie(texto)).some((f) => {
    if (RECHAZO.test(f) || NO_A_ESTE_CORREO.test(f) || esCortesia(f)) return false;
    const baja = PIDE_BAJA.map((r) => r.exec(f)?.[0]).find((x) => x !== undefined);
    const resto = baja === undefined ? f : f.slice(baja.length).trim();
    return resto !== '' && !esCortesia(resto);
  });
}

/** Una petición de baja o un rechazo claro. En la duda es una respuesta y la leen la IA o una persona. */
export const pideBaja = (asunto: string, texto: string): boolean => pideNoEscribir(asunto, texto) || rechaza(texto);

/** Lo que se hace con unos datos cuando se ejerce un derecho sobre ellos. */
const GESTION_DATOS = '(?:borr|elimin|suprim|supresion|destru|rectific|cancel|limit|acced|acces|consult|copia|portab|transfer)[a-z]*';
const DATOS = '(?:datos|informacion (?:personal|que (?:ten|guard|conserv)))';
const MI_CONTACTO = '(?:mi|mis|nuestr[oa]s?) (?:datos|correos?|e-?mails?|mail|direccion de (?:correo|e-?mail))';
/** Lo que alguien dice que tienen o saben de él. */
const SE_TIENE = '(?:teneis|tengais|tienen?|tengan?|guardais|guardeis|guarden?|sabeis|sepais|saben?|sepan?)';
/** De dónde salieron sus datos: también es un derecho. No «¿dónde veo mi correo?». */
const ORIGEN = [
  '(?:quien|donde|como)\\b[^.;:!?]{0,40}\\b(?:sac[a-z]*|obt[a-z]*|consegu[a-z]*|encontra(?:do|ron|steis)|dado|dio|dieron|facilit[a-z]*|sal(?:e|en|io|ido)|tiene[ns]?|teneis)\\b[^.;:!?]{0,20}\\b(?:mi|mis|nuestr[oa]s?|este|esta) (?:datos|correo|e-?mail|mail|direccion|telefono|numero|contacto)',
  'de donde (?:me|nos|lo|los|la|las) (?:han |habeis |ha )?(?:sac|obt|consegu)[a-z]*',
  '(?:donde|como)\\b[^.;:!?]{0,40}\\b(?:mis|nuestros) datos',
  // «¿Por qué tenéis mi correo?»; no «¿por qué no sale mi correo?».
  `por que (?:me |nos )?(?:tiene[ns]?|teneis|usa[ns]?|usais|utiliza[ns]?|utilizais|guarda[ns]?|guardais)\\b[^.;:!?]{0,20}\\b${MI_CONTACTO}`,
  'where did you (?:get|find) (?:my|our)',
  // «Mi correo no es público, ¿por qué me escribís?».
  '(?:mi|este|nuestro) (?:correo|e-?mail|mail|direccion|telefono|numero) no (?:es|esta) public[oa]',
  'por que (?:me|nos) (?:escribis|contactais)',
].join('|');
const DERECHOS = new RegExp(
  [
    // La ley, o el derecho por su nombre.
    'rgpd|gdpr|lopd(?:gdd)?|proteccion de datos|delegado de proteccion|derechos? arco',
    'derechos? (?:de |del |al |a la )(?:acceso|rectificacion|supresion|cancelacion|oposicion|olvido|portabilidad|limitacion|interesado)',
    'supresion|portabilidad|(?:me|nos) (?:opongo|oponemos)|oponer(?:me|nos)|oposicion al|limitacion (?:del|de) (?:el )?tratamiento',
    'tratamiento de (?:mis|sus|nuestros|los) datos|datos (?:personales|de caracter personal)',
    '(?:ejerc|ejerz)[a-z]*\\b[^.;:!?]{0,30}\\bderechos?',
    `(?:borr|elimin|suprim)[a-z]* ${MI_CONTACTO}`,
    `no (?:autoriz|consient|(?:doy|di|he dado) (?:mi |el )?(?:permiso|consentimiento|autorizacion))[a-z]*\\b[^.;:!?]{0,40}\\b${MI_CONTACTO}`,
    'que (?:sabeis|saben?) (?:de|sobre) (?:mi|nosotr[oa]s|nuestr[oa]s?)',
    '(?:my|our) (?:data|information|details|e-?mail)\\b[^.;:!?]{0,30}\\b(?:deleted|removed|erased)',
    // Pedirlo sin nombrarlo: «borrad todos los datos que tengáis», «¿qué datos tienen de mí?».
    `${GESTION_DATOS}\\b[^.;:!?]{0,60}\\b${DATOS}`,
    `(?:corr(?:eg|ig|ij)|modific|actualic|actualiz|cambi|quit|retir|ten|teng|tien|guard|conserv|us|utiliz|trat|ced|compart)[a-z]*\\b[^.;:!?]{0,20}\\b(?:mis|nuestros) datos`,
    // «Que me borren», «bórrenme de su lista»; no «bórrame la foto».
    `(?:(?:me|nos) (?:borr|elimin|suprim)[a-z]*|(?:borr|elimin|suprim)[a-z]*(?:me|nos))\\b(?! (?:el|la|los|las|un|una|unos|unas|es[aeo]s?|est[aeo]s?) )`,
    `(?:mis|nuestros) datos\\b[^.;:!?]{0,40}\\b(?:borr|elimin|suprim|rectific)[a-z]*`,
    // «Borrad todo lo que tengáis mío», «cuanto sepan de mí»: sin decir «datos».
    `(?:borr|elimin|suprim)[a-z]* (?:todo (?:lo que|cuanto)|cuanto) ${SE_TIENE} (?:mio|mia|nuestro|nuestra|(?:de|sobre) (?:mi|nosotros))\\b`,
    // Sin verbo, detrás no puede venir nada: «todo lo de mi portada» es un cambio de la web.
    '(?:borr|elimin|suprim)[a-z]* todo (?:lo )?(?:mio|nuestro|(?:de|sobre) (?:mi|nosotros))\\b(?! [a-z])',
    // «Que me quiten de sus ficheros»; las listas de envío son solo una baja.
    '(?:(?:me|nos) (?:quit|sac|saqu)[a-z]*|(?:quit|sac|saqu)[a-z]*(?:me|nos)) de (?:su|sus|vuestr[oa]s?|tus?|la|las|los) (?:ficheros?|bases? de datos|registros?)',
    '(?:que|cuales|cuantos) (?:son los )?(?:datos|informacion)\\b[^.;:!?]{0,30}\\b(?:tiene[ns]?|teneis|tengan|tengais|guarda[ns]?|guardais|conserva[ns]?|conservais|almacena[ns]?)',
    ORIGEN,
    '(?:delete|remove|erase|access|correct|copy of)\\b[^.;:!?]{0,30}\\b(?:my|our) (?:data|information|details)|(?:my|our) personal data|data protection|remove me|(?:meves|nostres) dades|proteccio de dades',
  ]
    .map((x) => `\\b(?:${x})\\b`)
    .join('|'),
);

const enLlano = (c: Pick<Correo, 'asunto' | 'texto'>) =>
  `${c.asunto}. ${c.texto}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ');

const PREGUNTA_ORIGEN = new RegExp(`\\b(?:${ORIGEN})\\b`);
/** Pregunta de dónde salió su correo: tiene un texto fijo de Legal (`textoInicial`). */
export const preguntaOrigen = (c: Pick<Correo, 'asunto' | 'texto'>): boolean => PREGUNTA_ORIGEN.test(enLlano(c));

/**
 * ¿Puede ser una solicitud sobre datos personales (acceso, rectificación,
 * supresión, oposición, portabilidad, limitación u origen)? Tiene plazo legal: la lleva
 * una persona y nunca pasa por la IA (Ciberseguridad, 22-12-2026). En la duda, sí.
 */
export function pideDerechosDeDatos(c: Pick<Correo, 'asunto' | 'texto' | 'para'>): boolean {
  if (c.para.some((d) => d.startsWith('privacidad@'))) return true;
  const texto = enLlano(c);
  // Nombrar a la Agencia es una amenaza de denuncia, no una solicitud (`motivoAMano`).
  return DERECHOS.test(texto.replace(/agencia (espanola )?de proteccion de datos/g, 'aepd'));
}

/** Suena a reclamación: lo lee una persona. */
export const RECLAMACION =
  /\b(aepd|agencia (espanola )?de proteccion de datos|abogad\w*|letrad\w*|bufete|procurador\w*|denunci\w*|demanda(r|rles|mos|remos)?|juzgado|tribunal\w*|burofax|querella\w*|accion(es)? (legal|judicial)\w*|via judicial)\b/;

/** Pide que se le confirme la baja: es de los pocos casos en los que se le contesta, una vez (Legal, 22-12-2026). */
export const pideConfirmacion = (c: Pick<Correo, 'asunto' | 'texto'>): boolean => /\bconfirm|\bjustificante\b/.test(enLlano(c));

// ---------- tratamiento ----------

export interface FilaRespuesta {
  id: string;
  uso: UsoBuzon;
  jmap_id: string;
  slug: string | null;
  tipo: TipoRespuesta;
  recibida_at: number;
  atendida_at: number | null;
  created_at: number;
  /** Lo que ha dicho la IA (`respuestasia.ts`). */
  categoria: string | null;
  resumen: string | null;
  /** Cifrado; se borra al atenderla. */
  borrador: string | null;
  ia_estado: 'hecha' | 'a_mano' | 'error' | null;
  ia_motivo: string | null;
  ia_intentos: number;
  enviada_at: number | null;
  /** La solicitud del cliente a la que pertenece, por el código del asunto. */
  solicitud_id: string | null;
  /** Las cuentas de cliente del remitente («,id,»), o null: con uno sin atender no se cobra con la tarjeta. */
  cuentas: string | null;
  /** Huella de quien escribió, si una persona la sacó de «Spam». */
  no_spam: string | null;
}

const claveAviso = (f: Pick<FilaRespuesta, 'uso' | 'slug'> & Partial<Pick<FilaRespuesta, 'solicitud_id'>>) => `captacion:respuesta:${f.uso}:${f.solicitud_id ?? f.slug ?? '-'}`;

/** Lo que quiere un negocio, según la clase que le ha dado la IA. Sin clase, solo que ha respondido. */
const QUE_QUIERE: Readonly<Record<string, string>> = {
  interesado: 'quiere seguir adelante',
  pregunta: 'pide información',
  cambio: 'solicita cambios en su propuesta',
  incidencia: 'necesita ayuda',
  queja: 'ha enviado una queja',
};
const PREGUNTA_POR_SUS_DATOS = 'pregunta por sus datos';
const NO_QUIERE_MAS = 'no quiere más mensajes y dice algo más';
const HA_RESPONDIDO = 'ha respondido a la propuesta';
/** Todo lo que un aviso dice detrás del nombre de un negocio: con esto se tapa el nombre al leerlo un agente (`correoagentes.ts`). */
export const TRAS_EL_NOMBRE: readonly string[] = [...Object.values(QUE_QUIERE), PREGUNTA_POR_SUS_DATOS, NO_QUIERE_MAS, HA_RESPONDIDO];
const EN_EL_PANEL = 'en el panel de Nubimio, en Captación → Respuestas';

/** Lo que se dice de una respuesta. Sin el texto, el resumen ni la dirección: sale por canales de fuera. */
export function textoAviso(f: Pick<FilaRespuesta, 'uso' | 'slug'> & Partial<Pick<FilaRespuesta, 'categoria' | 'ia_motivo' | 'tipo' | 'solicitud_id'>>): { titulo: string; mensaje: string } {
  const nombre = f.slug ? getCaptacionOportunidad(f.slug)?.nombre : null;
  if (f.ia_motivo === 'datos') {
    return {
      titulo: nombre ? `${nombre} ${PREGUNTA_POR_SUS_DATOS}` : 'Un mensaje pregunta por sus datos personales',
      mensaje: `Hay un mes para contestarle, contado desde que escribió. El mensaje está ${EN_EL_PANEL}.`,
    };
  }
  // Las reclamaciones y las peticiones de datos conservan su aviso, aunque lleven un código.
  const codigo = f.solicitud_id && !f.ia_motivo ? getRequest(f.solicitud_id)?.referencia : null;
  if (codigo) return { titulo: `Correo nuevo de la petición ${codigo}`, mensaje: `El cliente ha enviado un correo para su petición de cambio. El mensaje y sus archivos están ${EN_EL_PANEL}.` };
  if (f.uso !== 'captacion') return { titulo: `Correo nuevo en el buzón ${f.uso === 'clientes' ? 'de clientes' : 'general'}`, mensaje: `Está pendiente de respuesta. El mensaje y la respuesta sugerida están ${EN_EL_PANEL}.` };
  if (!nombre) {
    return {
      titulo: 'Respuesta sin identificar en el buzón de captación',
      mensaje: 'No se sabe de qué negocio es. Mientras siga sin atender no se cierra ninguna propuesta por falta de respuesta.',
    };
  }
  const queja = f.categoria === 'queja' || f.ia_motivo === 'legal';
  if (f.tipo === 'baja') return { titulo: `${nombre} ${queja ? QUE_QUIERE.queja : NO_QUIERE_MAS}`, mensaje: `La baja ya está registrada. El mensaje está ${EN_EL_PANEL}.` };
  if (queja) return { titulo: `${nombre} ${QUE_QUIERE.queja}`, mensaje: `Todavía no se le ha contestado. El mensaje está ${EN_EL_PANEL}.` };
  const quiere = QUE_QUIERE[f.categoria ?? ''];
  if (quiere) return { titulo: `${nombre} ${quiere}`, mensaje: `Todavía no se le ha contestado. La respuesta sugerida está ${EN_EL_PANEL}, y no se envía hasta que la apruebes.` };
  return { titulo: `${nombre} ${HA_RESPONDIDO}`, mensaje: `${f.categoria ? 'No queda claro si le interesa' : 'Está pendiente de lectura'}. El mensaje está ${EN_EL_PANEL}.` };
}

/** La alerta del panel: una por negocio mientras siga sin atender. El correo va aparte (`avisarNuevas`). */
function avisar(f: Pick<FilaRespuesta, 'uso' | 'slug'> & Partial<Pick<FilaRespuesta, 'solicitud_id' | 'cuentas'>>): void {
  const { titulo, mensaje } = textoAviso(f);
  const marca = algunaConSoportePrioritario(f.cuentas ?? null) ? MARCA_PRIORITARIO : '';
  insertAlert({ severity: 'info', type: 'captacion_respuesta', title: `${marca}${titulo}`, message: mensaje, dedupe_key: claveAviso(f) });
}

/** Si la IA no ha podido leer un mensaje en este tiempo, se avisa sin decir qué quiere. */
const SIN_LEER_IA_MS = 60 * 60_000;

/**
 * Un correo con todo lo que ha llegado y no se ha avisado, antes de contestar a
 * nadie (Eduardo, 22-12-2026). Espera a que la IA lo lea para decir qué quiere
 * cada negocio: un «no» se cierra al leerlo y no llega aquí. Una respuesta
 * automática no se avisa. El que no sale se repite en otra pasada.
 *
 * Lo que ya está en el buzón general no se avisa: allí lo lee una persona y el
 * aviso le llegaría repetido, junto al propio mensaje (Eduardo, 23-12-2026). Vale
 * también para lo de captación que ha llegado a los dos (`leerBuzones`).
 */
export async function avisarNuevas(ahora: number): Promise<void> {
  const iaLee = estadoIaInterna().disponible;
  const filas = negocioAll<FilaRespuesta>(
    `SELECT * FROM captacion_respuestas
      WHERE uso <> 'soporte' AND aviso_at IS NULL AND atendida_at IS NULL AND categoria IS NOT 'automatico' AND (? = 0 OR ia_estado IN ('hecha', 'a_mano') OR created_at < ?)
      ORDER BY recibida_at ASC LIMIT ?`,
    iaLee ? 1 : 0,
    ahora - SIN_LEER_IA_MS,
    POR_AVISO,
  );
  if (filas.length === 0) return avisoResuelto('respuestas');
  if (!tocaAvisar('respuestas', ahora)) return;
  const una = filas.length === 1 ? filas[0] : null;
  const { titulo, mensaje } = una ? textoAviso(una) : { titulo: `${filas.length} mensajes nuevos de negocios y clientes`, mensaje: `Todavía no se ha contestado a ninguno. Los mensajes y las respuestas sugeridas están ${EN_EL_PANEL}, y no se envían hasta que las apruebes.` };
  const titulos = una ? [] : [...new Set(filas.map((f) => textoAviso(f).titulo))];
  const web = portalPublicUrl();
  const ok = await avisarSeguro({
    familia: 'respuestas',
    ids: filas.map((f) => f.id),
    correo: {
      subject: `${filas.some((f) => algunaConSoportePrioritario(f.cuentas)) ? MARCA_PRIORITARIO : ''}${titulo}`,
      heading: titulo,
      label: 'Respuesta',
      preheader: mensaje,
      paragraphs: [mensaje, ...titulos.slice(0, 10).map((t) => `· ${t}`), ...(titulos.length > 10 ? [`Y ${titulos.length - 10} más.`] : [])],
      action: web ? { label: una ? 'Revisar la respuesta' : 'Ver las respuestas', url: `${web}/panel/captacion/respuestas${una ? `/${una.id}` : ''}` } : undefined,
    },
    // El nombre del negocio se queda en el correo y en el panel.
    sinCorreo: {
      titulo: una ? 'Hay un mensaje nuevo de un negocio o un cliente' : `Hay ${filas.length} mensajes nuevos de negocios y clientes`,
      mensaje: `${una ? 'Está pendiente' : 'Están pendientes'} de respuesta en el panel de Nubimio, en Captación → Respuestas.`,
    },
    accionFallo: 'captacion_aviso_fallido',
    soloSkyway: true,
    ahora,
  });
  if (ok) negocioRun(`UPDATE captacion_respuestas SET aviso_at = ? WHERE id IN (${filas.map(() => '?').join(',')})`, Date.now(), ...filas.map((f) => f.id));
}

const claveSinLeer = (uso: UsoLeido) => `captacion:buzon_sin_leer:${uso}`;

/** Sin leer el buzón, lo que llega no avisa a nadie: es la avería que hay que contar. */
function avisarSinLeer(uso: UsoBuzon, clave = claveSinLeer(uso)): void {
  const cual = { captacion: 'de captación', soporte: 'general', clientes: 'de clientes' }[uso];
  fireAlert({
    severity: 'warning',
    type: 'captacion_buzon_sin_leer',
    title: `No se puede leer el buzón ${cual}`,
    message: 'Skyway lleva más de una hora sin poder leerlo. Los mensajes que lleguen no generan ningún aviso hasta que se recupere.',
    explanation: 'Consulta el buzón directamente. El motivo figura en «Área de clientes» → «Buzones de respuestas», donde se puede volver a conectar. El aviso se cierra automáticamente con la primera lectura correcta.',
    dedupeKey: clave,
  });
}

/** La baja de un negocio y de quien escribe: sus correos y su dominio propio. */
export function registrarBajaDe(slug: string | null, de: string | null): void {
  const o = slug ? getCaptacionOportunidad(slug) : undefined;
  const suyos = o ? contactoDe(o) : null;
  const dominio = suyos ? dominioPropio(suyos) : null;
  registrarBaja({ slug, correos: [...new Set([...(de ? [de] : []), ...(suyos?.correos ?? [])])], dominios: dominio ? [dominio] : [] });
}

/** ¿Lo ha enviado una dirección nuestra, sin que el servidor la haya dado por falsa? */
function deCasa(c: Correo): boolean {
  if (c.remitente === 'fallido') return false;
  return esRemitentePropio(c.de) || USOS_BUZON.some((u) => ajuste(u)?.buzon.toLowerCase() === c.de);
}

/** ¿Es de uno de nuestros dominios (los de los buzones que se leen) o de un subdominio suyo? Cualquier dirección. */
function deNuestroDominio(direccion: string): boolean {
  const dominio = dominioDe(direccion);
  return USOS_BUZON.some((u) => {
    const nuestro = dominioDe(ajuste(u)?.buzon.toLowerCase() ?? '');
    return nuestro !== '' && (dominio === nuestro || dominio.endsWith(`.${nuestro}`));
  });
}

/**
 * ¿Trae el texto de otra persona? Un reenvío (por el asunto o por la cabecera del original dentro del texto) o
 * la copia de un formulario, que pide contestar a una dirección que no es nuestra.
 */
const REENVIO_ASUNTO = /^\s*(rv|fwd?)\s*:/i;
const REENVIO_TEXTO = /^\s*-{2,}\s*(mensaje (reenviado|original)|forwarded message|original message)\b|^\s*(begin forwarded message|inicio del mensaje reenviado)\b/im;
const conTextoAjeno = (c: Correo): boolean =>
  REENVIO_ASUNTO.test(c.asunto) || REENVIO_TEXTO.test(c.texto) || c.responderA.some((d) => !deNuestroDominio(d));

/**
 * Un correo nuestro de verdad: de una dirección o un dominio nuestros y, además, comprobado por nuestro servidor
 * (DMARC) o nacido en él. El «De» se puede falsificar, así que no basta. No lo lee la IA, no queda pendiente y no
 * abre ningún plazo (Eduardo, 27-12-2026). Si trae el texto de otra persona con una petición de datos o una
 * reclamación, sigue pendiente (Legal, art. 12.3 RGPD), aunque lo envíe una dirección nuestra.
 */
const correoDeLaCasa = (c: Correo): boolean =>
  c.remitente !== 'fallido' &&
  // Una devolución de nuestro propio servidor no lleva comprobación: tiene que verla el freno del envío.
  tipoDeEntrega(c) === null &&
  (deCasa(c) || deNuestroDominio(c.de)) &&
  (c.dominioComprobado || c.remitente === 'sin_resultado') &&
  !c.para.some((d) => BUZON_RESERVADO.test(d)) &&
  !(conTextoAjeno(c) && motivoReservado(c) !== null);

/** ¿Ya es cliente? Lo que pida sobre su servicio lo lleva una persona, aunque suene a una baja. */
export function esCliente(slug: string | null, de: string): boolean {
  if (slug && getCaptacionOportunidad(slug)?.estado === 'aceptada') return true;
  return listWorkspaces().some((w) => (w.billing_email ?? '').trim().toLowerCase() === de);
}

/** ¿Ya se le ha contestado o tiene un presupuesto abierto? Entonces un «no» puede ser la respuesta a una pregunta nuestra. */
function enConversacion(slug: string | null): boolean {
  if (!slug) return false;
  return !!negocioGet(
    `SELECT 1 AS n WHERE EXISTS (SELECT 1 FROM captacion_respuestas WHERE slug = ? AND enviada_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM quotes WHERE propuesta_slug = ? AND status IN ('sent', 'changes_requested'))`,
    slug,
    slug,
  );
}

/**
 * ¿Se registra la baja al llegar? Pedir que no se le escriba, siempre; un simple «no», solo a la propuesta.
 * `hablando`: una persona ya le ha contestado por otra vía (WhatsApp).
 */
export const esBaja = (slug: string | null, c: Pick<Correo, 'asunto' | 'texto'>, hablando = false): boolean =>
  pideNoEscribir(c.asunto, c.texto) || (!hablando && !enConversacion(slug) && rechaza(c.texto));

/** Se registra aunque no se pueda comprobar el remitente (DMARC): ante la duda, no se le vuelve a escribir. */
function bajaPorCorreo(slug: string | null, de: string, c: Correo): void {
  registrarBajaDe(slug, de);
  auditSystem('captacion_baja', `pedida por correo${c.autenticado ? '' : ' (remitente sin comprobar)'}`, { type: 'captacion_baja', id: slug ?? '-' });
}

/**
 * La copia, en el buzón general, de lo que un negocio contesta a su propuesta. El «Responder a» de las propuestas
 * es un alias del dominio de captación con dos destinos, el buzón de captación y el general, para que se pueda leer
 * también a mano. Allí ya se trata: contarlo otra vez daría dos avisos y dos respuestas pendientes.
 *
 * El «Para» lo escribe quien envía, y al general llega también lo de otras direcciones de ese dominio (abuse@,
 * postmaster@): solo es copia lo que ya se ha leído en captación (`leidos`, sus Message-ID). Sin esa prueba, o si va
 * dirigido además al dominio del buzón general, se trata como cualquier otro: mejor dos veces que ninguna.
 */
function esCopiaDeCaptacion(uso: UsoBuzon, c: Correo, leidos: ReadonlyMap<string, string>): boolean {
  const captacion = ajuste('captacion');
  const general = ajuste('soporte');
  if (uso !== 'soporte' || !captacion || captacion.error || !general || !c.messageId || !leidos.has(c.messageId)) return false;
  const [suyo, nuestro] = [dominioDe(captacion.buzon), dominioDe(general.buzon)];
  if (suyo === nuestro) return false;
  const dominios = c.para.map(dominioDe);
  return dominios.includes(suyo) && !dominios.includes(nuestro);
}

/** Lo que no puede apartarse aunque lo envíe un programa: ahí llegan las solicitudes de datos y los abusos. */
const BUZON_RESERVADO = /^(privacidad|abuse|security|seguridad)@/;
/** Una devolución dice que algo no ha llegado: en soporte sigue pendiente. */
const DEVOLUCION = /^(mailer-daemon|postmaster)@/i;
/** Lo que distingue a quien escribe por nuestra propuesta desde una dirección que no consta. */
const NOS_NOMBRA = /\b(nubimio|propuesta|presupuesto|(?:me|nos) interesa)\b/;

/** Las cabeceras dicen que contesta a un mensaje que salió de la casa. */
const citaNuestra = (c: Correo): boolean => [...c.references, ...c.enRespuestaA].some((id) => esBuzonPropio(id));

/** Lo envía un programa o es un boletín: no admite respuesta. */
export const sinRespuestaPosible = (c: Correo): boolean => c.automatico || (c.masivo && !citaNuestra(c));

/**
 * ¿Va a «Automáticas», sin esperar respuesta ni correr plazo? Lo usan la llegada y
 * la revisión de lo ya guardado. Una solicitud de datos de una persona nunca entra.
 */
function vaAAutomaticas(uso: UsoBuzon, c: Correo, slug: string | null, solicitud: string | null): boolean {
  // Una queja la mira una persona, aunque el informe lo envíe un programa.
  if (c.informe || deAdministracion(c.de)) return false;
  if (uso === 'captacion' && c.automatico) return true;
  // Sus boletines sí se apartan.
  if (!c.masivo && deProveedor(c.de)) return false;
  if (solicitud || deCasa(c) || DEVOLUCION.test(c.de) || c.para.some((d) => BUZON_RESERVADO.test(d))) return false;
  if (sinRespuestaPosible(c)) return true;
  if (/^\s*(re|rv|fwd?)\s*:/i.test(c.asunto) || citaNuestra(c) || pideDerechosDeDatos(c)) return false;
  // Una reclamación, un menor o quien no quiere IA lo mira una persona, escriba quien escriba.
  if (RECLAMACION.test(enLlano(c)) || reservaDeTexto(`${c.asunto}\n${c.texto}`)) return false;
  // A captación solo escribe quien ha recibido una propuesta.
  return c.lista || (uso === 'captacion' && !slug && !NOS_NOMBRA.test(enLlano(c)));
}

/** De cada parte de un informe se lee solo el principio: ahí están las cabeceras, que es lo único que interesa. */
const MAX_INFORME = 64 * 1024;
const INTENTOS_INFORME = 3;

const yaApuntado = (uso: UsoBuzon, id: string): boolean => !!negocioGet('SELECT 1 AS n FROM captacion_respuestas WHERE uso = ? AND jmap_id = ?', uso, id);

/** ¿Se le ha escrito? Un informe de otro negocio no puede ser suyo. */
function escrito(slug: string): boolean {
  const o = getCaptacionOportunidad(slug);
  return !!o && (o.presentada_at !== null || !!negocioGet('SELECT 1 AS n FROM envio_comercial_permisos WHERE slug = ?', slug));
}

/** Tras los intentos se sigue sin esa parte: un correo que no se descarga no puede dejar el buzón sin leer. */
async function principioDeParte(uso: UsoBuzon, blobId: string): Promise<string> {
  for (let intento = 1; ; intento++) {
    try {
      return (await descargarAdjunto(uso, blobId, MAX_INFORME, true))?.toString('utf8') ?? '';
    } catch (err) {
      if (intento < INTENTOS_INFORME) continue;
      console.warn(`[captación] no se ha podido descargar un informe de abuso (${uso}): ${err instanceof Error ? err.message : String(err)}`);
      return '';
    }
  }
}

/** Con cualquiera de sus correos en una cuenta, o con la propuesta aceptada. */
function negocioCliente(slug: string): boolean {
  const o = getCaptacionOportunidad(slug);
  return !!o && (o.estado === 'aceptada' || contactoDe(o).correos.some((d) => cuentasDe(d) !== null));
}

/**
 * Alguien ha marcado un correo como no deseado: se detiene el envío. Devuelve el negocio que nombra el informe.
 * Solo queda de baja si lo envía un proveedor comprobado, trae la firma del correo que se le envió y no es
 * cliente: cualquiera puede escribir un informe con el nombre de otro, así que en los demás casos decide una persona.
 */
async function atenderInforme(uso: UsoBuzon, c: Correo, partes: ParteInforme[]): Promise<string | null> {
  // La parada, antes de descargar nada.
  vigilarCorreo(uso, c, false);
  const textos: string[] = [];
  for (const p of partes) textos.push(await principioDeParte(uso, p.blobId));
  const { referencia, firma, correos } = datosDelInforme(textos);
  // «…-2» puede ser el segundo intento o el final del nombre del negocio: primero, tal cual.
  const slug =
    (referencia ? [referencia, referencia.replace(/-\d+$/, '')].find(escrito) : undefined) ??
    correos.map(oportunidadDe).find((s): s is string => s !== null && escrito(s)) ??
    null;
  if (!slug || !c.dominioComprobado || !deProveedorDeInformes(c.de) || firma !== firmaEnvio(slug) || negocioCliente(slug)) return slug;
  registrarBajaDe(slug, null);
  auditSystem('captacion_baja', 'queja al proveedor de correo (informe de abuso)', { type: 'captacion_baja', id: slug });
  return slug;
}

// ---------- spam ----------

/** Quien ya tiene relación con la casa, o un buzón que no puede perder nada: nunca va a «Spam». */
function esConocido(uso: UsoBuzon, c: Correo): boolean {
  if (citaNuestra(c) || solicitudDelCorreo(c) || c.para.some((d) => BUZON_RESERVADO.test(d))) return true;
  if (deCasa(c) || deAdministracion(c.de) || deProveedor(c.de)) return true;
  if (uso === 'captacion' && NOS_NOMBRA.test(enLlano(c))) return true;
  const de = normalizarCorreo(c.de);
  if (!de) return false;
  if (esCliente(null, de) || cuentasDe(de) || oportunidadDe(de)) return true;
  return !!negocioGet('SELECT 1 AS n FROM captacion_respuestas WHERE no_spam = ?', huellaNoSpam(de));
}

/**
 * ¿Puede apartarse lo que la IA ha leído como spam? En la duda, no: quien ya tiene relación, lo que dice ser una
 * respuesta y lo que una persona ya sacó de «Spam» siguen pendientes, solo con la nota.
 */
export function puedeSerSpam(f: Pick<FilaRespuesta, 'uso' | 'slug' | 'tipo' | 'solicitud_id' | 'no_spam'>, c: Correo): boolean {
  return !f.no_spam && !f.slug && !f.solicitud_id && f.tipo !== 'baja' && !/^\s*re\s*:/i.test(c.asunto) && !esConocido(f.uso, c);
}

const RESUMEN_FILTRO = 'Apartado por el filtro del servidor de correo.';
const RESUMEN_SUPLANTACION = 'Dice ser una empresa conocida y escribe desde otro dominio.';

/** Una suplantación de quien no tiene relación con la casa: va a «Spam», sin IA ni plazo, y se puede recuperar. */
// Un informe de abuso lo envía el proveedor de correo en su nombre: es una queja, no una suplantación.
const esSuplantacion = (uso: UsoBuzon, c: Correo): boolean => !c.informe && suplantaMarca(c) && !esConocido(uso, c);

/** Lo que tiene que leer una persona, y por qué; null si puede pasar por la IA. */
function motivoReservado(c: Correo): 'datos' | 'legal' | null {
  if (pideDerechosDeDatos(c)) return 'datos';
  const abuso = c.para.some((d) => BUZON_RESERVADO.test(d));
  return abuso || RECLAMACION.test(enLlano(c)) || reservaDeTexto(`${c.asunto}\n${c.texto}`) === 'legal' ? 'legal' : null;
}

/** ¿Lleva algo que no se puede perder, escriba quien escriba? Derechos, reclamaciones, bajas, respuestas a la casa y buzones reservados. */
const noSePierde = (c: Correo): boolean => motivoReservado(c) !== null || citaNuestra(c) || pideBaja(c.asunto, c.texto) || reservaDeTexto(`${c.asunto}\n${c.texto}`) !== null;

/**
 * Lo que el servidor de correo dejó en la carpeta de spam. Lo de alguien conocido, y lo que no se puede perder, se
 * trata como si hubiera llegado bien. Si el servidor dice que el remitente es falso, no basta con que parezca
 * conocido, y lo que no se puede perder queda pendiente sin más efectos: no registra una baja ni una respuesta en
 * nombre de otro. El resto se apunta cerrado y sin aviso, para que se vea en el panel y se pueda recuperar.
 */
function tratarSpam(uso: UsoBuzon, c: Correo, leidosEnCaptacion: ReadonlyMap<string, string>): void {
  if (negocioGet('SELECT 1 AS n FROM captacion_respuestas WHERE uso = ? AND jmap_id = ?', uso, c.id)) return;
  const reservado = c.para.some((d) => BUZON_RESERVADO.test(d));
  // Un aviso a abuse@ suele enviarlo un programa: en captación, `tratar` lo cerraría por automático.
  const sinEfectos = c.remitenteFalso || (reservado && c.automatico);
  const pendiente = noSePierde(c);
  if (!sinEfectos && (pendiente || esConocido(uso, c))) return tratar(uso, c, leidosEnCaptacion);
  const motivo = pendiente ? motivoReservado(c) : null;
  const ahora = Date.now();
  const cierre = pendiente ? null : ahora;
  negocioRun(
    `INSERT OR IGNORE INTO captacion_respuestas (id, uso, jmap_id, slug, tipo, recibida_at, atendida_at, created_at, aviso_at, ia_estado, ia_motivo, categoria, resumen)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId('crp'),
    uso,
    c.id,
    uso === 'captacion' ? 'sin_identificar' : 'soporte',
    c.recibidaAt,
    cierre,
    ahora,
    cierre,
    // Lo apartado no lo ha leído nadie: consta así, y al recuperarlo se lee.
    motivo ? 'a_mano' : null,
    motivo,
    pendiente ? null : 'spam',
    pendiente ? null : RESUMEN_FILTRO,
  );
  if (pendiente) avisar({ uso, slug: null, solicitud_id: null, cuentas: null });
}

/** El motor elimina el spam a los 30 días: antes no queda nada que leer. */
const SPAM_VISIBLE_MS = 30 * DIA_MS;
const claveSpam = (uso: UsoBuzon) => `captacion.spam_leido.${uso}`;
const claveSpamError = (uso: UsoBuzon) => `captacion.spam_error.${uso}`;
/** Con su propia clave: la lectura correcta de la bandeja de entrada no debe cerrar este aviso. */
const claveSpamSinLeer = (uso: UsoBuzon) => `${claveSinLeer(uso)}:spam`;

/** La bandeja de entrada se lee bien y la carpeta de spam no: se avisa igual, porque puede haber algo bueno dentro. */
function spamSinLeer(uso: UsoBuzon, now: number, err: unknown): void {
  console.warn(`[captación] no se ha podido leer la carpeta de spam (${uso}): ${err instanceof Error ? err.message : String(err)}`);
  const desde = Number(getSetting(claveSpamError(uso))) || now;
  setSetting(claveSpamError(uso), String(desde));
  if (now - desde >= SIN_LEER_MS) avisarSinLeer(uso, claveSpamSinLeer(uso));
}

async function leerSpam(uso: UsoBuzon, a: AjusteBuzon, now: number, leidosEnCaptacion: ReadonlyMap<string, string>): Promise<void> {
  const hasta = Number(getSetting(claveSpam(uso))) || now - SPAM_VISIBLE_MS;
  const correos = await correosDesde(a, hasta - SOLAPE_MS, 'junk');
  for (const c of correos) {
    // Lleva copia de nuestro correo y un filtro puede apartarlo: se atiende como si hubiera llegado bien.
    if (c.informe && !c.remitenteFalso) await atenderYTratar(uso, c, leidosEnCaptacion);
    else tratarSpam(uso, c, leidosEnCaptacion);
  }
  const ultimo = correos.at(-1)?.recibidaAt;
  if (ultimo && ultimo > hasta) setSetting(claveSpam(uso), String(ultimo));
}

/** Recuperada sin poder leer quién la envió: no hay huella que guardar, pero la IA no la vuelve a apartar. */
const SIN_REMITENTE = '-';

/**
 * Una persona dice que no es spam: vuelve a los pendientes y lo siguiente que envíe esa dirección no se aparta.
 * Se repite lo que se mira al llegar (datos, reclamación, baja), que estando apartada nadie había mirado, y la IA la lee.
 */
export function recuperarDeSpam(f: FilaRespuesta, c: Correo | null): boolean {
  const de = c ? normalizarCorreo(c.de) : null;
  const motivo = c ? motivoReservado(c) : null;
  const hecho = negocioRun(
    `UPDATE captacion_respuestas SET categoria = NULL, resumen = NULL, atendida_at = NULL, aviso_at = COALESCE(aviso_at, ?), ia_estado = ?, ia_motivo = ?, ia_intentos = 0, no_spam = ?
     WHERE id = ? AND categoria = 'spam'`,
    // Quien la recupera ya la ha visto: no hace falta el correo.
    Date.now(),
    motivo ? 'a_mano' : null,
    motivo,
    de ? huellaNoSpam(de) : SIN_REMITENTE,
    f.id,
  );
  if (hecho === 0) return false;
  if (!c || !de || c.remitenteFalso) return true;
  const slug = f.slug ?? oportunidadDe(de);
  // Las mismas condiciones que en `tratar`: en soporte, solo quien recibió una propuesta y no es cliente.
  if ((f.uso === 'captacion' || (slug && !esCliente(slug, de))) && esBaja(slug, c)) {
    bajaPorCorreo(slug, de, c);
    // Sigue pendiente: la persona que la ha recuperado la tiene delante y decide si contesta.
    negocioRun("UPDATE captacion_respuestas SET slug = ?, tipo = CASE uso WHEN 'captacion' THEN 'baja' ELSE tipo END WHERE id = ?", slug, f.id);
  } else if (slug && !f.slug) negocioRun('UPDATE captacion_respuestas SET slug = ? WHERE id = ?', slug, f.id);
  return true;
}

/**
 * Un informe de abuso se atiende antes de apuntar el correo: si el proceso se corta, la pasada siguiente lo
 * repite. Con el remitente falso no nombra a nadie.
 */
async function atenderYTratar(uso: UsoBuzon, c: Correo, leidosEnCaptacion: ReadonlyMap<string, string>): Promise<void> {
  const delInforme = c.informe && !c.remitenteFalso && !yaApuntado(uso, c.id) ? await atenderInforme(uso, c, c.informe) : null;
  tratar(uso, c, leidosEnCaptacion, delInforme);
}

/** Clasifica un correo y lo apunta una sola vez. */
function tratar(uso: UsoBuzon, c: Correo, leidosEnCaptacion: ReadonlyMap<string, string>, delInforme: string | null = null): void {
  if (yaApuntado(uso, c.id)) return;
  if (esCopiaDeCaptacion(uso, c, leidosEnCaptacion) && apuntarAtendido(uso, c, () => true)) return;
  const nuestra = deCasa(c);
  // Antes de apuntarlo: si el proceso se corta aquí, la pasada siguiente lo mira otra vez.
  if (!nuestra && !correoDeLaCasa(c) && !esSuplantacion(uso, c)) vigilarCorreo(uso, c, uso === 'captacion' || oportunidadDe(c.de) !== null);
  if (nuestra && esRemitentePropio(c.de) && apuntarAtendido(uso, c, () => consumirAvisoPropio({ ...c.crudo, recibidaAt: c.recibidaAt }))) return;
  // Un aviso a un cliente que vuelve sin entregar queda en «Pendiente», con su cuenta.
  if (uso !== 'captacion' && apuntarAtendido(uso, c, () => anotarDevuelto(c))) return;
  if (correoDeLaCasa(c) && apuntarAtendido(uso, c, () => true)) return;
  if (esSuplantacion(uso, c)) {
    const ahora = Date.now();
    negocioRun(
      "INSERT OR IGNORE INTO captacion_respuestas (id, uso, jmap_id, slug, tipo, recibida_at, atendida_at, created_at, aviso_at, categoria, resumen) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, 'spam', ?)",
      newId('crp'), uso, c.id, uso === 'captacion' ? 'sin_identificar' : 'soporte', c.recibidaAt, ahora, ahora, ahora, RESUMEN_SUPLANTACION,
    );
    return;
  }
  let tipo: TipoRespuesta = 'soporte';
  let slug: string | null = delInforme;
  const solicitud = !nuestra && !c.automatico ? solicitudDelCorreo(c) : null;
  const de = normalizarCorreo(c.de);
  if (uso === 'captacion' && c.informe) {
    // No es el negocio contestando: se une a él sin contarlo como respuesta y queda para una persona.
    tipo = slug ? 'respuesta' : 'sin_identificar';
  } else if (uso === 'captacion') {
    slug = de && !c.automatico ? oportunidadDe(de) : null;
    if (c.automatico && !deAdministracion(c.de)) tipo = 'automatica';
    else if (de && esBaja(slug, c)) {
      tipo = 'baja';
      bajaPorCorreo(slug, de, c);
    } else if (vaAAutomaticas(uso, c, slug, solicitud)) {
      tipo = 'automatica';
    } else if (slug) {
      tipo = 'respuesta';
      if (marcarCaptacionRespondio(slug, c.recibidaAt)) {
        auditSystem('captacion_respondio', 'respuesta por correo', { type: 'captacion_oportunidad', id: slug });
      }
    } else tipo = 'sin_identificar';
  } else {
    let baja = false;
    if (de && !c.automatico) {
      // Quien recibió una propuesta puede escribir también al buzón del pie (hola@): sin saber que es suyo,
      // una queja no se distinguiría de la consulta de un cliente.
      const suyo = oportunidadDe(de);
      if (suyo && !esCliente(suyo, de)) {
        slug = suyo;
        // La baja se registra igual; el mensaje sigue pendiente, porque puede pedir otra cosa.
        if (esBaja(suyo, c)) {
          bajaPorCorreo(suyo, de, c);
          baja = true;
        }
      }
    }
    if (!baja && vaAAutomaticas(uso, c, slug, solicitud)) tipo = 'automatica';
  }
  // Se decide al llegar, sin esperar a la IA ni a que tenga clave: el plazo ya corre.
  // El aviso automático de un proveedor queda pendiente, pero no es una persona pidiendo sus datos.
  const deDatos = tipo !== 'automatica' && !(c.automatico && deProveedor(c.de)) && pideDerechosDeDatos(c);
  const reclama = tipo === 'baja' && !deDatos && RECLAMACION.test(enLlano(c));
  // Una baja o un aviso automático no esperan respuesta: nacen atendidos. Una baja que además pide
  // algo sobre sus datos, reclama, pregunta, quiere que se le confirme o dice algo más, no; tampoco la de quien no se sabe
  // qué negocio es, porque el negocio al que se escribió sigue sin estar de baja hasta que una persona lo indica.
  const espera = deDatos || reclama || pideConfirmacion(c) || primerasFrases(c.texto).some((f) => f.includes('?')) || (tipo === 'baja' && diceAlgoMas(c.texto));
  const cerrada = tipo === 'automatica' || (tipo === 'baja' && !espera && slug !== null);
  const nuevas = negocioRun(
    'INSERT OR IGNORE INTO captacion_respuestas (id, uso, jmap_id, slug, tipo, recibida_at, atendida_at, created_at, ia_estado, ia_motivo, aviso_at, solicitud_id, cuentas) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId('crp'),
    uso,
    c.id,
    slug,
    tipo,
    c.recibidaAt,
    cerrada ? Date.now() : null,
    Date.now(),
    deDatos || reclama ? 'a_mano' : null,
    deDatos ? 'datos' : reclama ? 'legal' : null,
    // De una dirección nuestra: queda pendiente y en la campana, pero sin correo.
    // Si el aviso llega a este mismo buzón, avisar de él no acabaría nunca.
    nuestra ? Date.now() : null,
    solicitud,
    de && !nuestra && !c.automatico ? cuentasDe(de) : null,
  );
  if (solicitud && nuevas > 0) anotarFotografias(solicitud, c.imagenes.length);
  if (!cerrada) avisar({ uso, slug, solicitud_id: solicitud, cuentas: de && !nuestra && !c.automatico ? cuentasDe(de) : null });
}

/** Un aviso interno de Skyway o una devolución reconocida nacen atendidos: sin alerta, sin mirar si piden datos y sin IA. */
function apuntarAtendido(uso: UsoBuzon, c: Correo, reconocer: () => boolean): boolean {
  return transaction(() => {
    if (!reconocer()) return false;
    const ahora = Date.now();
    negocioRun(
      "INSERT INTO captacion_respuestas (id, uso, jmap_id, slug, tipo, recibida_at, atendida_at, created_at, aviso_at) VALUES (?, ?, ?, NULL, 'automatica', ?, ?, ?, ?)",
      newId('crp'),
      uso,
      c.id,
      c.recibidaAt,
      ahora,
      ahora,
      ahora,
    );
    return true;
  });
}

const claveAnteriores = (uso: UsoBuzon) => `captacion.avisos_anteriores.${uso}`;

/** Una sola vez por buzón: cierra los avisos internos que quedaron pendientes antes de reconocerlos, y apunta cuáles. */
async function cerrarAvisosAnteriores(uso: UsoBuzon): Promise<void> {
  if (getSetting(claveAnteriores(uso))) return;
  const filas = negocioAll<FilaRespuesta>('SELECT * FROM captacion_respuestas WHERE uso = ? AND atendida_at IS NULL ORDER BY recibida_at ASC LIMIT 400', uso);
  for (const [id, c] of await correosDe(uso, filas)) {
    if (c.remitente === 'fallido' || !esRemitentePropio(c.de)) continue;
    if (!esAvisoAnterior({ asunto: c.asunto, texto: c.crudo.texto, messageId: c.messageId })) continue;
    atenderRespuesta(id);
    auditSystem('captacion_aviso_propio', c.asunto.slice(0, 200), { type: 'captacion_respuesta', id });
  }
  setSetting(claveAnteriores(uso), String(Date.now()));
}

// La 2: la primera pasada solo miraba lo pendiente y solo las direcciones exactas.
const claveDeCasa = (uso: UsoBuzon) => `captacion.correos_de_casa2.${uso}`;

/** Una sola vez por buzón: cierra los correos nuestros y las suplantaciones que ya estaban pendientes. No borra ni contesta nada. */
async function cerrarCorreosDeCasa(uso: UsoBuzon): Promise<void> {
  if (getSetting(claveDeCasa(uso))) return;
  const filas = negocioAll<FilaRespuesta>(
    // También lo ya cerrado que sigue marcado como reservado: se le quita la marca.
    `SELECT * FROM captacion_respuestas WHERE uso = ? AND enviada_at IS NULL
       AND (atendida_at IS NULL OR ia_motivo IN ('datos', 'legal', 'delicada') OR categoria = 'datos')
     ORDER BY recibida_at DESC LIMIT 400`,
    uso,
  );
  let cerrados = 0;
  for (const [id, c] of await correosDe(uso, filas)) {
    if (filas.find((f) => f.id === id)?.atendida_at == null && esSuplantacion(uso, c)) {
      negocioRun("UPDATE captacion_respuestas SET categoria = 'spam', resumen = ?, ia_estado = NULL, ia_motivo = NULL WHERE id = ?", RESUMEN_SUPLANTACION, id);
      atenderRespuesta(id);
      continue;
    }
    if (!correoDeLaCasa(c)) continue;
    negocioRun("UPDATE captacion_respuestas SET tipo = 'automatica', ia_estado = NULL, ia_motivo = NULL, categoria = NULL, resumen = NULL WHERE id = ?", id);
    atenderRespuesta(id);
    cerrados++;
  }
  setSetting(claveDeCasa(uso), String(Date.now()));
  if (cerrados > 0) auditSystem('captacion_correos_propios', `${cerrados} cerrados en el buzón de ${uso}`, { type: 'captacion_respuesta', id: uso });
}

const claveApartados = (uso: UsoBuzon) => `captacion.automaticos_apartados.${uso}`;

/**
 * Una sola vez por buzón: aparta de los pendientes lo automático que ya estaba
 * guardado. No borra ni contesta nada, y deja cuántos eran en la actividad.
 */
async function apartarAutomaticos(uso: UsoBuzon): Promise<void> {
  if (getSetting(claveApartados(uso))) return;
  const filas = negocioAll<FilaRespuesta>(
    "SELECT * FROM captacion_respuestas WHERE uso = ? AND atendida_at IS NULL AND enviada_at IS NULL AND tipo IN ('respuesta', 'sin_identificar', 'soporte') ORDER BY recibida_at ASC LIMIT 400",
    uso,
  );
  let apartados = 0;
  for (const [id, c] of await correosDe(uso, filas)) {
    const f = filas.find((x) => x.id === id)!;
    // Lo que ya se reservó (datos, reclamación…) de alguien que escribe él mismo no se toca.
    if (f.ia_motivo && !c.automatico && !c.masivo) continue;
    if (!vaAAutomaticas(uso, c, f.slug, f.solicitud_id)) continue;
    negocioRun("UPDATE captacion_respuestas SET tipo = 'automatica', ia_estado = NULL, ia_motivo = NULL, categoria = NULL, resumen = NULL WHERE id = ?", id);
    atenderRespuesta(id);
    apartados++;
  }
  setSetting(claveApartados(uso), String(Date.now()));
  if (apartados === 0) return;
  const titulo = apartados === 1 ? '1 correo automático apartado de Respuestas' : `${apartados} correos automáticos apartados de Respuestas`;
  auditSystem('captacion_automaticos_apartados', `${titulo} (buzón de ${uso})`, { type: 'captacion_respuesta', id: uso });
  insertAlert({
    severity: 'info',
    type: 'captacion_automaticos',
    title: titulo,
    message:
      apartados === 1
        ? 'Sigue en el panel de Nubimio, en Captación → Respuestas, en «Automáticas». No se ha eliminado ni contestado.'
        : 'Siguen en el panel de Nubimio, en Captación → Respuestas, en «Automáticas». No se ha eliminado ni contestado ninguno.',
    dedupe_key: `captacion:automaticos:${uso}`,
  });
}

let lecturaEnCurso: Promise<void> | null = null;
let lecturaSiguiente: Promise<void> | null = null;

/**
 * Lee lo nuevo de los buzones. Nunca lanza ni se solapa. Quien la pide mientras
 * hay otra en marcha espera y lee de nuevo: necesita lo que ha llegado hasta ahora.
 */
export function respuestasCaptacionTick(now?: number): Promise<void> {
  if (!lecturaEnCurso) return (lecturaEnCurso = leerBuzones(now ?? Date.now()).finally(() => (lecturaEnCurso = null)));
  return (lecturaSiguiente ??= lecturaEnCurso.then(() => {
    lecturaSiguiente = null;
    return respuestasCaptacionTick(now);
  }));
}

async function leerBuzones(now: number): Promise<void> {
  try {
    // Captación va la primera en `USOS_BUZON`: al llegar al general ya se sabe qué ha entrado allí.
    const enCaptacion = new Map<string, string>();
    for (const uso of USOS_BUZON) {
      const a = ajuste(uso);
      if (!a) continue;
      try {
        await cerrarAvisosAnteriores(uso);
        await cerrarCorreosDeCasa(uso);
        await apartarAutomaticos(uso);
        const correos = await correosDesde(a, a.hasta ? a.hasta - SOLAPE_MS : now - PRIMERA_LECTURA_MS);
        for (const c of correos) {
          await atenderYTratar(uso, c, enCaptacion);
          if (!c.messageId) continue;
          if (uso === 'captacion') enCaptacion.set(c.messageId, c.id);
          // El mismo mensaje está en el general, donde lo lee una persona: no se avisa de él. Se comprueba que haya
          // llegado, no a quién iba dirigido: si el alias deja de entregarlo allí, el aviso sale.
          if (uso === 'soporte' && enCaptacion.has(c.messageId)) {
            negocioRun("UPDATE captacion_respuestas SET aviso_at = ? WHERE uso = 'captacion' AND jmap_id = ? AND aviso_at IS NULL", Date.now(), enCaptacion.get(c.messageId));
          }
        }
        anotarLectura(uso, a.appPasswordId, { hasta: correos.at(-1)?.recibidaAt ?? a.hasta, leidoAt: now, error: null, errorDesde: null });
        resolveAlertsByDedupe(claveSinLeer(uso));
        // Aparte: si falla la carpeta de spam, la bandeja de entrada se ha leído bien. La próxima pasada lo repite desde el mismo punto.
        await leerSpam(uso, a, now, enCaptacion).then(
          () => {
            setSetting(claveSpamError(uso), null);
            resolveAlertsByDedupe(claveSpamSinLeer(uso));
          },
          (err) => spamSinLeer(uso, now, err),
        );
      } catch (err) {
        const errorDesde = a.errorDesde ?? now;
        anotarLectura(uso, a.appPasswordId, { error: ((err as Error)?.message || 'Error desconocido.').slice(0, 300), errorDesde });
        if (now - errorDesde >= SIN_LEER_MS) avisarSinLeer(uso);
      }
    }
    // Con la IA disponible se avisa cuando los ha leído (`respuestasIaTick`), para decir qué quiere cada uno.
    if (!estadoIaInterna().disponible) await avisarNuevas(now);
  } catch (err) {
    console.warn(`[captación] no se ha podido avisar de las respuestas: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * ¿Hay que esperar antes de dar por no respondida una propuesta presentada en
 * `desde`? Sí si el buzón no se lee o si hay un correo posterior sin
 * identificar: podría ser suyo.
 */
export function esperaCierre(desde: number, now: number): boolean {
  const a = ajuste('captacion');
  if (!a?.leidoAt || a.error || now - a.leidoAt > LECTURA_FRESCA_MS) return true;
  return !!negocioGet(
    "SELECT 1 AS n FROM captacion_respuestas WHERE uso = 'captacion' AND tipo = 'sin_identificar' AND atendida_at IS NULL AND recibida_at >= ?",
    desde,
  );
}

// ---------- lo que se ve ----------

/** Sin datos personales: lo que ve la herramienta y, con ella, un hilo. */
export interface VistaSegura {
  id: string;
  uso: UsoBuzon;
  slug: string | null;
  tipo: TipoRespuesta;
  recibidaAt: number;
  atendidaAt: number | null;
  enviadaAt: number | null;
  /** `pendiente`: la IA aún no la ha leído. `a_mano`: la lee una persona, no pasa por la IA. */
  lectura: 'hecha' | 'a_mano' | 'pendiente';
  /** Por qué se lee a mano: solicitud sobre sus datos, delicada, legal o la IA no pudo. */
  motivo: string | null;
  categoria: string | null;
  resumen: string | null;
}

export function vistaSegura(f: FilaRespuesta): VistaSegura {
  return {
    id: f.id,
    uso: f.uso,
    slug: f.slug,
    tipo: f.tipo,
    recibidaAt: f.recibida_at,
    atendidaAt: f.atendida_at,
    enviadaAt: f.enviada_at,
    lectura: f.ia_estado === 'hecha' || f.ia_estado === 'a_mano' ? f.ia_estado : 'pendiente',
    motivo: f.ia_estado === 'a_mano' ? f.ia_motivo : null,
    categoria: f.categoria,
    resumen: f.resumen,
  };
}

/** Las pendientes o, si no, las de los últimos 30 días, de la más antigua a la más reciente. No lee el buzón. */
export function filasRespuestas(filtro: { pendientes: boolean; slug?: string }): FilaRespuesta[] {
  return negocioAll<FilaRespuesta>(
    `SELECT * FROM captacion_respuestas WHERE ${filtro.pendientes ? 'atendida_at IS NULL' : 'recibida_at >= ?'} ORDER BY recibida_at ASC LIMIT 200`,
    ...(filtro.pendientes ? [] : [Date.now() - DIAS_VISIBLES * DIA_MS]),
  ).filter((f) => !filtro.slug || f.slug === filtro.slug);
}

export const filaRespuesta = (id: string): FilaRespuesta | undefined => negocioGet<FilaRespuesta>('SELECT * FROM captacion_respuestas WHERE id = ?', id);

/** Las solicitudes sobre datos personales sin atender, por correo o por formulario, y la fecha en la que hay que haber contestado a la más antigua. */
export function solicitudesDeDatos(): { n: number; limite: number | null } {
  const llegadas = [
    ...negocioAll<{ at: number }>("SELECT recibida_at AS at FROM captacion_respuestas WHERE atendida_at IS NULL AND ia_motivo = 'datos'").map((f) => f.at),
    ...negocioAll<{ at: number; subject: string | null; message: string | null }>("SELECT created_at AS at, subject, message FROM requests WHERE status IN ('new', 'in_progress')")
      .filter((s) => pideDerechosDeDatos({ asunto: s.subject ?? '', texto: s.message ?? '', para: [] }))
      .map((s) => s.at),
  ];
  // Un mes desde que llega (art. 12.3 RGPD).
  return { n: llegadas.length, limite: llegadas.length > 0 ? sumarMeses(Math.min(...llegadas), 1) : null };
}

/** Los correos de esas filas, leídos ahora del buzón. El que falta ya no está en él. */
export async function correosDe(uso: UsoBuzon, filas: readonly FilaRespuesta[]): Promise<Map<string, Correo>> {
  const a = ajuste(uso);
  const suyas = filas.filter((f) => f.uso === uso);
  if (!a || suyas.length === 0) return new Map();
  const c = credencialesDe(a);
  const r = await leer(c, [pedirCorreos({ ids: suyas.map((f) => f.jmap_id) })]);
  const lista = r.find((m) => m[0] === 'Email/get')?.[1]?.list;
  const porJmap = new Map((Array.isArray(lista) ? lista.map((e) => correoDeJmap(e, c.sessionUrl)) : []).map((x) => [x.id, x]));
  return new Map(suyas.flatMap((f) => (porJmap.has(f.jmap_id) ? [[f.id, porJmap.get(f.jmap_id)!] as const] : [])));
}

/** Un archivo de un correo de ese buzón; null si pasa de `max` bytes. */
export async function descargarAdjunto(uso: UsoBuzon, blobId: string, max: number, recortar = false): Promise<Buffer | null> {
  const a = ajuste(uso);
  if (!a) throw new Error('El buzón ya no está conectado.');
  return descargarJmap(credencialesDe(a), blobId, max, recortar);
}

/** Quién escribe cada una de esas filas, leído ahora del buzón y sin pedir el mensaje. La que falta ya no está en él. */
export async function remitentesDe(uso: UsoBuzon, filas: readonly FilaRespuesta[]): Promise<Map<string, string>> {
  const a = ajuste(uso);
  const suyas = filas.filter((f) => f.uso === uso);
  if (!a || suyas.length === 0) return new Map();
  const r = await leer(credencialesDe(a), [['Email/get', { ids: suyas.map((f) => f.jmap_id), properties: ['id', 'from'] }, 'g']]);
  const lista = r.find((m) => m[0] === 'Email/get')?.[1]?.list;
  const porJmap = new Map((Array.isArray(lista) ? lista : []).map((e) => [e?.id, direccionDe(e).slice(0, 254)]));
  return new Map(suyas.flatMap((f) => (porJmap.get(f.jmap_id) ? [[f.id, porJmap.get(f.jmap_id)!] as const] : [])));
}

/**
 * Marca una respuesta como atendida y cierra su aviso si no queda otra. Con
 * `slug`, además dice de qué negocio era una sin identificar. El borrador, que
 * puede llevar datos personales, se borra.
 */
export function atenderRespuesta(respuestaId: string, slug?: string): FilaRespuesta | null {
  const f = negocioGet<FilaRespuesta>('SELECT * FROM captacion_respuestas WHERE id = ?', respuestaId);
  if (!f) return null;
  negocioRun('UPDATE captacion_respuestas SET atendida_at = COALESCE(atendida_at, ?), borrador = NULL WHERE id = ?', Date.now(), f.id);
  if (slug && f.uso === 'captacion' && !f.slug) {
    negocioRun("UPDATE captacion_respuestas SET slug = ?, tipo = 'respuesta' WHERE id = ?", slug, f.id);
    marcarCaptacionRespondio(slug, f.recibida_at);
  }
  const otra = negocioGet('SELECT 1 AS n FROM captacion_respuestas WHERE uso = ? AND slug IS ? AND solicitud_id IS ? AND atendida_at IS NULL', f.uso, f.slug, f.solicitud_id);
  if (!otra) resolveAlertsByDedupe(claveAviso(f));
  return negocioGet<FilaRespuesta>('SELECT * FROM captacion_respuestas WHERE id = ?', f.id)!;
}

/**
 * Una persona indica de qué negocio es una respuesta sin identificar. No la da por atendida, salvo que
 * fuera una baja: entonces se registra para el negocio y ya no queda nada que hacer con ella.
 */
export function asignarNegocio(respuestaId: string, slug: string): FilaRespuesta | null {
  const f = filaRespuesta(respuestaId);
  if (!f || f.uso !== 'captacion' || f.slug) return null;
  negocioRun("UPDATE captacion_respuestas SET slug = ?, tipo = CASE tipo WHEN 'baja' THEN 'baja' ELSE 'respuesta' END WHERE id = ?", slug, f.id);
  if (f.tipo === 'baja') {
    registrarBajaDe(slug, null);
    if (f.ia_motivo !== 'datos') atenderRespuesta(f.id);
  } else marcarCaptacionRespondio(slug, f.recibida_at);
  if (!negocioGet("SELECT 1 AS n FROM captacion_respuestas WHERE uso = 'captacion' AND slug IS NULL AND atendida_at IS NULL AND id <> ?", f.id)) {
    resolveAlertsByDedupe(claveAviso({ uso: 'captacion', slug: null }));
  }
  return filaRespuesta(f.id)!;
}

/** Con esto el «no» no es rotundo: pregunta algo o le interesa otra cosa. Lo lee una persona. */
const NO_ES_ROTUNDO = /\?|(?<!\bno )\b(?:me|nos) interesa|\bmas adelante\b/;
const noEsRotundo = (c: Correo): boolean => NO_ES_ROTUNDO.test(enFrases(`${c.asunto}\n${c.texto}`).filter((f) => !sobreLaBaja(f)).join(' . '));

/**
 * La IA ha leído un «no» que `pideBaja` no reconoce: se corta igual, sin esperar a una persona
 * (Eduardo, 22-12-2026: un «no» lo corta todo automáticamente). Nunca a un cliente, ni a mitad de una
 * conversación, ni si la IA se contradice con el texto. Sin saber de qué negocio es, queda de baja la dirección y el mensaje sigue
 * pendiente, como en `tratar`. Devuelve si se ha registrado.
 */
export function bajaLeidaPorIa(f: FilaRespuesta, c: Correo): boolean {
  // Mientras respondía la IA ha podido atenderla una persona: manda lo que haya decidido.
  if (filaRespuesta(f.id)?.atendida_at !== null || noEsRotundo(c)) return false;
  const de = normalizarCorreo(c.de);
  const slug = f.slug ?? (de ? oportunidadDe(de) : null);
  // A soporte también escriben clientes con otra dirección: sin un negocio con propuesta, no se toca.
  if (!de || esCliente(slug, de) || enConversacion(slug) || (f.uso !== 'captacion' && !slug)) return false;
  // La que ya se registró al llegar esperaba solo a saber si era una queja.
  if (f.tipo !== 'baja' || !f.slug) {
    registrarBajaDe(slug, de);
    auditSystem('captacion_baja', `rechazo leído por la IA${c.autenticado ? '' : ' (remitente sin comprobar)'}`, { type: 'captacion_baja', id: slug ?? '-' });
  }
  // Antes de cambiar el negocio: el aviso se cierra con el que tenía.
  if (slug && !pideConfirmacion(c)) atenderRespuesta(f.id);
  negocioRun("UPDATE captacion_respuestas SET slug = ?, tipo = CASE uso WHEN 'captacion' THEN 'baja' ELSE tipo END WHERE id = ?", slug, f.id);
  return true;
}

/** Una persona ha visto que pedía la baja: queda como tal. */
export function marcarRespuestaBaja(respuestaId: string): void {
  negocioRun("UPDATE captacion_respuestas SET tipo = 'baja' WHERE id = ? AND uso = 'captacion'", respuestaId);
  atenderRespuesta(respuestaId);
}
