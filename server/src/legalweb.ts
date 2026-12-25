/**
 * La versión vigente de los documentos legales se lee de la web de Nubimio,
 * que es quien publica el texto: nadie la copia a mano.
 *
 * - Se lee `/publicado.json` (versión de cada documento) y la página del texto,
 *   en la dirección que un administrador guardó con su sesión. La respuesta no
 *   puede cambiar a dónde se pregunta, y no se siguen redirecciones.
 * - Solo se adopta una versión mayor, con formato N o N.N, sin saltar más de
 *   una versión mayor (un 999.0 por error dejaría fuera todas las siguientes) y
 *   si la página del texto enseña esa misma versión.
 * - De cada versión se guarda el texto y su SHA-256 en `textos_legales`: es lo
 *   que el cliente aceptó, aunque la web cambie después.
 * - Una versión publicada no cambia de cláusulas. La web da la huella de cada
 *   texto y aquí se calcula otra vez desde la página: si las cláusulas o los
 *   subencargados cambian sin subir la versión, no se acepta nada hasta que se
 *   corrija. Si solo cambian los datos de Nubimio, se guarda otra copia.
 * - La aceptación trae la huella de lo que vio el cliente (`comprobarHuellasVistas`).
 * - Antes de cada aceptación se vuelve a preguntar. Si la web no contesta, no se
 *   acepta: nadie firma una versión que no se ha podido confirmar. Hasta la
 *   primera lectura buena (una web que aún no publica `/publicado.json`) manda
 *   la versión puesta a mano, como antes.
 * - Una versión nueva vale para quien la acepta. Los demás clientes siguen con
 *   la suya hasta el aviso de 30 días, que se envía desde el panel.
 */
import crypto from 'crypto';
import { z } from 'zod';
import { auditSystem } from './audit';
import { getPortalSettings, notifyAdmin } from './brandmail';
import { alertaAbierta, getSetting, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, setSetting, transaction } from './db';
import { cuandoActivo, siActivo } from './esperavigia';
import { DocumentoLegal, DocumentoLegalId, ID_DOCUMENTOS, LegalError, documentosExigibles, esOpcional, getDocumentosLegales, guardarDocumentoLegal } from './legal';
import { HuellasLegales, cuerpoDePagina, huellasDePagina, sha256, textoDePagina } from './legaltexto';
import { safeParse } from './util';

const AJUSTE = 'legal_web';
const PLAZO_MS = 5_000;
const REPASO_MS = 15 * 60_000;
/** Una aceptación la puede provocar cualquiera con un enlace: no se pregunta a la web más de una vez por minuto. */
const VIGENCIA_MS = 60_000;
/** Con la web sin leer este tiempo, los clientes no pueden aceptar: se avisa una vez al día. */
const AVISO_SIN_LEER_MS = 60 * 60_000;
/** Lo que una alerta que no pide nada sigue a la vista. */
const NOTICIA_MS = 24 * 3_600_000;
const MAX_JSON = 100_000;
const MAX_PAGINA = 1_000_000;

interface Guardado {
  /** Apagado: la versión se pone a mano. Encendido si no se dice otra cosa. */
  activo?: boolean;
  /** Primera lectura buena: desde entonces una aceptación exige confirmar la versión. */
  enlazada?: boolean;
  /** Última lectura buena. */
  leidaAt?: number;
  error?: string;
  /** Las huellas de la última lectura buena. Vacío si la web todavía no las publica. */
  huellas?: Partial<Record<DocumentoLegalId, HuellasLegales>>;
  /** Los subencargados del contrato en la última lectura buena. */
  subencargados?: string[];
}

export interface EstadoLegalWeb {
  activo: boolean;
  enlazada: boolean;
  leidaAt: number | null;
  error: string | null;
}

function leerAjuste(): Guardado {
  const raw = safeParse<unknown>(getSetting(AJUSTE), {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Guardado) : {};
}

function guardarAjuste(cambios: Guardado): void {
  setSetting(AJUSTE, JSON.stringify({ ...leerAjuste(), ...cambios }));
}

const SIN_DIRECCIONES = 'Falta la dirección de la web o la de algún documento';
const faltanDirecciones = () => !getPortalSettings().publicUrl || documentosExigibles().some((d) => !d.version || !d.url);

export function estadoLegalWeb(): EstadoLegalWeb {
  const g = leerAjuste();
  // Lo que faltaba puede estar ya escrito: no se sigue pidiendo hasta la lectura siguiente.
  const error = g.error === SIN_DIRECCIONES && !faltanDirecciones() ? '' : g.error;
  return { activo: g.activo !== false, enlazada: g.enlazada === true, leidaAt: g.leidaAt ?? null, error: error || null };
}

export function activarLegalWeb(activo: boolean): EstadoLegalWeb {
  guardarAjuste({ activo });
  ultima = null;
  return estadoLegalWeb();
}

// ---------- leer la web ----------

const huellaSchema = z.string().regex(/^[0-9a-f]{64}$/);
const publicadoSchema = z.object({
  documentos: z
    .array(
      z.object({
        id: z.string().max(40),
        version: z.string().max(40),
        ruta: z.string().max(200),
        huella: huellaSchema.optional(),
        huellaPartes: huellaSchema.optional(),
        // Los del anexo II, uno a uno: el texto guardado no conserva los saltos de línea.
        subencargados: z.array(z.string().trim().min(3).max(500)).max(30).optional(),
      }),
    )
    .max(20),
});

/** Un fallo que no es de red: algo no cuadra y lo tiene que mirar una persona. */
class Incoherencia extends Error {}

const sinWww = (host: string): string => host.replace(/^www\./, '');

/**
 * La página de un documento en la dirección pública de la web. La guardada
 * puede ir sin «www», que solo redirige: se pregunta a la definitiva, siempre
 * que sea el mismo dominio.
 */
function paginaDe(doc: DocumentoLegal, origen: URL): URL {
  const guardada = new URL(doc.url);
  if (sinWww(guardada.host) !== sinWww(origen.host)) {
    throw new Incoherencia(`La dirección de «${doc.titulo}» no es del dominio de la web (${origen.host}).`);
  }
  return new URL(guardada.pathname, origen.origin);
}

async function descargar(url: URL, tope: number): Promise<string> {
  try {
    return await leerPagina(url, tope);
  } catch (err) {
    // El error de Node es una frase en inglés, y esta la lee una persona.
    if (err instanceof Error && err.name === 'TimeoutError') throw new Error('La web no ha respondido a tiempo');
    if (err instanceof TypeError) throw new Error('No se ha podido conectar con la web');
    throw err;
  }
}

async function leerPagina(url: URL, tope: number): Promise<string> {
  const res = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(PLAZO_MS),
    headers: { 'user-agent': 'Skyway (documentos legales)' },
  });
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`${url.pathname} responde ${res.status}`);
  }
  const trozos: Uint8Array[] = [];
  let total = 0;
  const lector = res.body.getReader();
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    total += value.byteLength;
    if (total > tope) {
      await lector.cancel().catch(() => undefined);
      throw new Error(`${url.pathname} ocupa demasiado`);
    }
    trozos.push(value);
  }
  return Buffer.concat(trozos).toString('utf8');
}

const partes = (version: string): [number, number] | null => {
  const m = /^(\d{1,3})(?:\.(\d{1,3}))?$/.exec(version);
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
};

/** <0 si `a` es anterior a `b`; null si alguna no tiene el formato N o N.N. */
export function compararVersiones(a: string, b: string): number | null {
  const x = partes(a);
  const y = partes(b);
  return x && y ? x[0] - y[0] || x[1] - y[1] : null;
}

interface Leido {
  doc: DocumentoLegal;
  version: string;
  texto: string;
  huella: string;
  /** null si la web todavía no marca el texto. */
  huellas: HuellasLegales | null;
  /** El texto marcado con sus párrafos; vacío si la web no lo marca. */
  cuerpo: string;
  nueva: boolean;
  /** Se ha comprobado que las cláusulas son las de la primera lectura de esa versión. */
  mismasClausulas: boolean;
}

async function leerDocumento(doc: DocumentoLegal, origen: URL, publicados: z.infer<typeof publicadoSchema>['documentos']): Promise<Leido> {
  const pagina = paginaDe(doc, origen);
  const publicado = publicados.find((p) => p.id === doc.id);
  if (!publicado) throw new Incoherencia(`La web no publica «${doc.titulo}».`);
  if (publicado.ruta !== pagina.pathname) throw new Incoherencia(`La web publica «${doc.titulo}» en otra dirección (${publicado.ruta}).`);
  const { version } = publicado;
  // Sin versión todavía (un documento opcional que se adopta ahora), la primera que publique la web vale.
  const primera = doc.version === '';
  const orden = primera ? (partes(version) ? 1 : null) : compararVersiones(version, doc.version);
  if (orden === null) throw new Incoherencia(`La versión de «${doc.titulo}» no se puede comparar: la web dice ${version} y Skyway, ${doc.version || '(ninguna)'}.`);
  if (orden < 0) throw new Incoherencia(`La web publica la versión ${version} de «${doc.titulo}», anterior a la vigente (${doc.version}).`);
  if (!primera && partes(version)![0] - partes(doc.version)![0] > 1) {
    throw new Incoherencia(`La web publica la versión ${version} de «${doc.titulo}» y la vigente es la ${doc.version}: es un salto demasiado grande.`);
  }
  const html = await descargar(pagina, MAX_PAGINA);
  const texto = textoDePagina(html);
  // La página y /publicado.json pueden ser de dos despliegues distintos durante unos segundos.
  if (!new RegExp(`versión:? ${version.replace('.', '\\.')}(?![0-9.]*[0-9])`, 'i').test(texto)) {
    throw new Error(`${pagina.pathname} no enseña la versión ${version}`);
  }
  const huellas = huellasDePagina(html);
  if (huellas?.texto !== publicado.huella || huellas?.partes !== publicado.huellaPartes) {
    throw new Error(`${pagina.pathname} no enseña el texto que dice /publicado.json`);
  }
  const clausulas = huellaClausulas(doc.id, version);
  if (huellas && clausulas && clausulas !== huellas.texto) {
    throw new Incoherencia(
      `Las cláusulas o los subencargados de «${doc.titulo}» han cambiado sin subir la versión ${version}. Hay que publicar una versión nueva o recuperar el texto anterior.`,
    );
  }
  return { doc, version, texto, huella: sha256(texto), huellas, cuerpo: cuerpoDePagina(html), nueva: orden > 0, mismasClausulas: huellas !== null && clausulas !== '' };
}

// ---------- guardar lo leído ----------

/** La huella de las cláusulas con las que se publicó esa versión; vacía si se leyó antes de que la web las marcara. */
function huellaClausulas(documento: DocumentoLegalId, version: string): string {
  return (
    negocioGet<{ huella_texto: string }>(
      "SELECT huella_texto FROM textos_legales WHERE documento = ? AND version = ? AND huella_texto <> '' ORDER BY at LIMIT 1",
      documento,
      version,
    )?.huella_texto ?? ''
  );
}

/** La huella del último texto leído de esa versión; vacía si no se ha leído ninguno. */
export function huellaVigente(documento: DocumentoLegalId, version: string): string {
  return (
    negocioGet<{ huella: string }>(
      'SELECT huella FROM textos_legales WHERE documento = ? AND version = ? ORDER BY at DESC, rowid DESC LIMIT 1',
      documento,
      version,
    )?.huella ?? ''
  );
}

/** Los subencargados que publica la web, uno por elemento. Vacío si no los publica: quien los use los compara con el texto (`mismosSubencargados`). */
export const subencargadosPublicados = (): string[] => leerAjuste().subencargados ?? [];

/** El último texto leído de una versión; vacío si no se ha leído ninguno. */
export function textoVigente(documento: DocumentoLegalId, version: string): string {
  return textoLegal(huellaVigente(documento, version))?.texto ?? '';
}

/** La copia con sus párrafos del texto de una huella; vacía si no se guardó. */
export function copiaLegal(huella: string): string {
  return negocioGet<{ cuerpo: string }>("SELECT cuerpo FROM textos_legales WHERE huella = ? AND cuerpo <> '' LIMIT 1", huella)?.cuerpo ?? '';
}

export function textoLegal(huella: string): { documento: DocumentoLegalId; version: string; texto: string; at: number } | undefined {
  return negocioGet('SELECT documento, version, texto, at FROM textos_legales WHERE huella = ? ORDER BY at DESC LIMIT 1', huella);
}

/** Cuentas cuya última aceptación del documento es de otra versión: siguen con ella hasta el aviso de 30 días. */
function cuentasConOtraVersion(documento: DocumentoLegalId, version: string): number {
  return negocioAll(
    `SELECT workspace_id FROM aceptaciones_legales WHERE documento = ?
      GROUP BY workspace_id HAVING SUM(version = ?) = 0`,
    documento,
    version,
  ).length;
}

function guardarLeido(leidos: Leido[]): { nuevas: Leido[]; cambiadas: Leido[] } {
  const nuevas: Leido[] = [];
  const cambiadas: Leido[] = [];
  transaction(() => {
    for (const l of leidos) {
      const antes = huellaVigente(l.doc.id, l.version);
      if (antes !== l.huella) {
        // Vuelve un texto que ya se guardó: pasa a ser el último, sin otra copia.
        negocioRun(
          `INSERT INTO textos_legales (documento, version, huella, texto, url, at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (documento, version, huella) DO UPDATE SET at = excluded.at`,
          l.doc.id,
          l.version,
          l.huella,
          l.texto,
          l.doc.url,
          Date.now(),
        );
        if (antes && !l.nueva) cambiadas.push(l);
      }
      // También en una copia guardada antes de que la web marcara sus cláusulas o de que se guardara con sus párrafos.
      if (l.cuerpo) {
        negocioRun("UPDATE textos_legales SET cuerpo = ? WHERE documento = ? AND version = ? AND huella = ? AND cuerpo = ''", l.cuerpo, l.doc.id, l.version, l.huella);
      }
      if (l.huellas) {
        negocioRun(
          "UPDATE textos_legales SET huella_texto = ? WHERE documento = ? AND version = ? AND huella = ? AND huella_texto = ''",
          l.huellas.texto,
          l.doc.id,
          l.version,
          l.huella,
        );
      }
      if (l.nueva) {
        guardarDocumentoLegal(l.doc.id, { version: l.version, url: l.doc.url });
        nuevas.push(l);
      }
    }
  });
  return { nuevas, cambiadas };
}

const claveVersion = (l: Leido): string => `legal:${l.doc.id}:${l.version}`;
const claveTexto = (l: Leido): string => `${claveVersion(l)}:${l.huella}`;

function avisar({ nuevas, cambiadas }: { nuevas: Leido[]; cambiadas: Leido[] }): void {
  for (const l of nuevas) {
    auditSystem('legal_version_adoptada', `${l.doc.titulo} · versión ${l.doc.version} → ${l.version} · leída de la web`, { type: 'legal', id: l.doc.id });
    const pendientes = cuentasConOtraVersion(l.doc.id, l.version);
    void notifyAdmin({
      type: 'legal_version',
      dedupeKey: claveVersion(l),
      subject: `«${l.doc.titulo}»: vigente la versión ${l.version}`,
      soloSkyway: true,
      heading: `Vigente la versión ${l.version} de «${l.doc.titulo}»`,
      paragraphs: [
        'Skyway la ha leído de la web y es la que aceptan los clientes desde ahora.',
        ...(pendientes
          ? ['Los clientes que aceptaron otra versión siguen con la suya hasta 30 días después del aviso, que se envía desde el Área de clientes de Skyway.']
          : []),
      ],
      details: [{ label: 'Clientes con otra versión', value: String(pendientes) }],
    });
  }
  for (const l of cambiadas) {
    auditSystem('legal_texto_cambiado', `${l.doc.titulo} · versión ${l.version} · ${l.huella.slice(0, 12)}`, { type: 'legal', id: l.doc.id });
    void notifyAdmin({
      type: 'legal_version',
      dedupeKey: claveTexto(l),
      subject: `«${l.doc.titulo}» ha cambiado sin subir la versión`,
      soloSkyway: true,
      heading: `«${l.doc.titulo}» ha cambiado sin subir la versión`,
      paragraphs: [
        `La página ya no dice lo mismo que cuando se publicó la versión ${l.version}. Se ha guardado la copia nueva.`,
        l.mismasClausulas
          ? 'Las cláusulas y los subencargados son los mismos: solo han cambiado los datos de Nubimio o la presentación, y la versión sigue siendo válida.'
          : 'Si han cambiado las cláusulas o los subencargados, hay que publicar una versión nueva.',
      ],
    });
  }
}

/**
 * Tras una lectura buena solo queda abierto lo que la web dice ahora. Lo de una
 * versión o un texto anteriores y lo de una lectura que falló ya no es verdad.
 * Una versión nueva sin clientes que avisar no pide nada: a las 24 horas pasa al historial.
 */
function cerrarSuperados(leidos: Leido[]): void {
  const vigentes = new Set(leidos.flatMap((l) => [claveVersion(l), claveTexto(l)]));
  const sinNadaQueHacer = new Set(leidos.filter((l) => cuentasConOtraVersion(l.doc.id, l.version) === 0).map(claveVersion));
  const abiertas = negocioAll<{ dedupe_key: string; ts: number }>(
    "SELECT dedupe_key, ts FROM alerts WHERE resolved_at IS NULL AND type = 'legal_version' AND dedupe_key LIKE 'legal:%'",
  );
  for (const a of abiertas) {
    const noticia = sinNadaQueHacer.has(a.dedupe_key) && Date.now() - a.ts > NOTICIA_MS;
    if (noticia || !vigentes.has(a.dedupe_key)) resolveAlertsByDedupe(a.dedupe_key);
  }
}

// ---------- sincronizar ----------

let ultima: { at: number; ok: boolean } | null = null;
let enCurso: Promise<boolean> | null = null;

/** La lectura se repite cada pocos minutos y falla igual: el correo sale una vez, no en cada una. La alerta la cierra la primera que salga bien. */
function avisarFallo(clave: string, titulo: string, parrafos: string[]): void {
  if (alertaAbierta(clave)) return;
  void notifyAdmin({ type: 'legal_version', dedupeKey: clave, subject: titulo, soloSkyway: true, heading: titulo, paragraphs: parrafos });
}

/** Un corte de la web se arregla en la siguiente lectura. Si dura, los clientes no pueden aceptar y nadie lo sabría. */
function avisarSiLlevaRato(error: string): void {
  const { enlazada, leidaAt } = estadoLegalWeb();
  if (!enlazada || !leidaAt || Date.now() - leidaAt < AVISO_SIN_LEER_MS) return;
  avisarFallo(`legal:sin-leer:${new Date().toISOString().slice(0, 10)}`, 'No se pueden leer los documentos legales de la web', [
    `${error.replace(/\.$/, '')}.`,
    'La última lectura correcta fue hace más de una hora. Hasta la próxima, los clientes no pueden aceptar presupuestos.',
  ]);
}

async function leerYGuardar(): Promise<boolean> {
  try {
    const base = getPortalSettings().publicUrl;
    const docs = getDocumentosLegales();
    if (faltanDirecciones()) throw new Error(SIN_DIRECCIONES);
    const origen = new URL(base);
    if (origen.protocol !== 'https:') throw new Error('La dirección de la web no es https');
    const { documentos } = publicadoSchema.parse(JSON.parse(await descargar(new URL('/publicado.json', origen.origin), MAX_JSON)));
    // Un documento opcional que la web ya publica se adopta la primera vez: su dirección es la que dice la web.
    const pedidos = docs.flatMap((d) => {
      if (!esOpcional(d.id) || (d.version && d.url)) return [d];
      const p = documentos.find((x) => x.id === d.id);
      return p ? [{ ...d, url: new URL(p.ruta, origen.origin).href }] : [];
    });
    // Todos o ninguno: el cliente los acepta juntos.
    const leidos = await Promise.all(pedidos.map((d) => leerDocumento(d, origen, documentos)));
    avisar(guardarLeido(leidos));
    cerrarSuperados(leidos);
    const huellas: Guardado['huellas'] = {};
    for (const l of leidos) if (l.huellas) huellas[l.doc.id] = l.huellas;
    guardarAjuste({ enlazada: true, leidaAt: Date.now(), error: '', huellas, subencargados: documentos.find((d) => d.id === 'encargo')?.subencargados ?? [] });
    return true;
  } catch (err) {
    const error = err instanceof z.ZodError || err instanceof SyntaxError ? '/publicado.json no tiene el formato esperado' : err instanceof Error ? err.message : String(err);
    guardarAjuste({ error: error.replace(/\.$/, '').slice(0, 300) });
    if (err instanceof Incoherencia) {
      avisarFallo(`legal:incoherencia:${crypto.createHash('sha256').update(error).digest('hex').slice(0, 16)}`, 'Los documentos legales de la web no cuadran con Skyway', [
        `${error.replace(/\.$/, '')}.`,
        'Mientras no se corrija, los clientes no pueden aceptar presupuestos.',
      ]);
    } else {
      avisarSiLlevaRato(error);
    }
    return false;
  }
}

/** Lee la web y adopta lo que toque. Una lectura a la vez; quien llega mientras tanto espera a la misma. */
export function sincronizarLegalWeb(vigenciaMs = 0): Promise<boolean> {
  if (!estadoLegalWeb().activo) return Promise.resolve(false);
  if (enCurso) return enCurso;
  if (ultima && Date.now() - ultima.at < vigenciaMs) return Promise.resolve(ultima.ok);
  enCurso = leerYGuardar()
    .then((ok) => {
      ultima = { at: Date.now(), ok };
      return ok;
    })
    .finally(() => {
      enCurso = null;
    });
  return enCurso;
}

/**
 * Antes de una aceptación: la versión vigente es la que publica la web en este
 * momento. Va delante de `comprobarVersionesVistas`, que compara con ella lo
 * que ha visto el cliente.
 */
export async function confirmarLegalConLaWeb(): Promise<void> {
  const { activo, enlazada } = estadoLegalWeb();
  if (!activo || !enlazada) return;
  if (await sincronizarLegalWeb(VIGENCIA_MS)) return;
  throw new LegalError(503, 'legal_unavailable', 'No se han podido comprobar las condiciones vigentes. Inténtalo de nuevo en unos minutos.');
}

/**
 * Después de `confirmarLegalConLaWeb`: el texto que ha visto el cliente es el
 * que enseña la web, no solo su versión. Solo cuando la web publica las huellas.
 */
export function comprobarHuellasVistas(vistas: Partial<Record<DocumentoLegalId, HuellasLegales>> | undefined, ids: readonly DocumentoLegalId[] = ID_DOCUMENTOS): void {
  const { activo, enlazada, huellas } = { ...estadoLegalWeb(), huellas: leerAjuste().huellas ?? {} };
  if (!activo || !enlazada) return;
  for (const d of getDocumentosLegales().filter((x) => ids.includes(x.id))) {
    const vigente = huellas[d.id];
    if (!vigente) continue;
    const vista = vistas?.[d.id];
    if (vista?.texto !== vigente.texto || vista.partes !== vigente.partes) {
      throw new LegalError(409, 'legal_changed', `Ha cambiado el texto de «${d.titulo}». Vuelve a cargar la página y revísalo antes de aceptar.`);
    }
  }
}

export function iniciarLegalWeb(): void {
  cuandoActivo(sincronizarLegalWeb);
  setInterval(() => void siActivo(sincronizarLegalWeb), REPASO_MS).unref();
}
