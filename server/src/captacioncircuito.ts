/**
 * De la oportunidad al cliente: el presupuesto que nace de una oportunidad, el
 * embudo y el cierre (encargo de Dirección, 22-12-2026).
 *
 * - El presupuesto de una oportunidad es el que lleva su `slug` en el campo
 *   «Maqueta» (`quotes.propuesta_slug`): un solo dato, sin copia que alinear.
 * - Una oportunidad con el presupuesto aceptado pasa a «aceptada». Cuando el
 *   alta de su web termina, la maqueta ya está copiada en la cuenta del cliente
 *   y se retira.
 * - Presentada hace 60 días y sin respuesta (Eduardo, 23-12-2026: «todas las
 *   propuestas caducan a los 60 días»): pasa a «rechazada» y se retira su maqueta.
 *   Falla cerrado: si el buzón de respuestas no se está leyendo, o hay correos
 *   sin identificar, no se cierra ninguna (podría haber contestado).
 * - De baja: se retira su maqueta en la pasada siguiente. Un presupuesto que
 *   siguiera abierto se cancela, para que no quede nada que le escriba.
 * - Retirar solo borra el servicio `maqueta-<slug>` del proyecto «Maquetas».
 *
 * Nada de esto escribe a nadie.
 */
import { auditSystem } from './audit';
import { AltaRow } from './altaweb';
import { CORREO_COMUN, ContactoOportunidad, contactoDe, dominioDe } from './captacionficha';
import { esperaCierre } from './captacionrespuestas';
import {
  cambiarEstadoCaptacion,
  getCaptacionOportunidad,
  getProject,
  getService,
  listCaptacionOportunidades,
  listProducts,
  listWorkspaces,
  negocioAll,
} from './db';
import { MARGEN_TRASLADO_DIAS, comoEnElTexto } from './condicionescorreo';
import { dockerAvailable } from './docker/client';
import {
  LINEA_TRASLADO,
  NOMBRES_CORREO_ALTA,
  NOMBRES_CORREO_BUZON,
  NOMBRES_RENOVACION,
  NOMBRES_WEB,
  PRODUCTO_CORREO_ALTA,
  PRODUCTO_CORREO_BUZON,
  PRODUCTO_WEB,
  PRODUCTO_WEB_RENOVACION,
} from './nombrescatalogo';
import { ExtensionDominio, parseProvision, periodoDominio, preciosDominio, productoDominio } from './provision';
import { purgeService, purgeSummary, warningsForAudit } from './purge';
import { QuoteError, QuoteLineInput, QuoteRow, cancelQuote, createQuote, getQuoteSettings } from './quotes';
import { ImageConfig, ProductRow, ServiceRow } from './types';

/** Buzones que admite el plan básico de correo. */
export const MAX_BUZONES = 5;
/** Días sin respuesta tras presentar la propuesta: lo que está disponible, con su precio. */
export const DIAS_SIN_RESPUESTA = 60;
const PROYECTO_MAQUETAS = 'maquetas';
const DIA_MS = 86_400_000;

// ---------- presupuesto, alta y maqueta de cada oportunidad ----------

/** Un presupuesto cerrado sin aceptar no cuenta: se puede hacer otro. */
const vivo = (q: QuoteRow) => !['rejected', 'cancelled', 'expired'].includes(q.status);
const peso = (q: QuoteRow) => (q.status === 'accepted' ? 2 : vivo(q) ? 1 : 0);

export function presupuestosPorSlug(slug?: string): Map<string, QuoteRow> {
  const filas = slug
    ? negocioAll<QuoteRow>('SELECT * FROM quotes WHERE propuesta_slug = ? ORDER BY created_at DESC', slug)
    : negocioAll<QuoteRow>('SELECT * FROM quotes WHERE propuesta_slug IS NOT NULL ORDER BY created_at DESC');
  const out = new Map<string, QuoteRow>();
  for (const q of filas) {
    const otro = out.get(q.propuesta_slug!);
    if (!otro || peso(q) > peso(otro)) out.set(q.propuesta_slug!, q);
  }
  return out;
}

function altasPorSlug(): Map<string, AltaRow[]> {
  const out = new Map<string, AltaRow[]>();
  for (const a of negocioAll<AltaRow>('SELECT * FROM altas_web WHERE propuesta_slug IS NOT NULL')) {
    out.set(a.propuesta_slug!, [...(out.get(a.propuesta_slug!) ?? []), a]);
  }
  return out;
}

/** Las maquetas publicadas, por slug: solo webs estáticas `maqueta-<slug>` del proyecto «Maquetas». */
export function maquetas(slug?: string): Map<string, ServiceRow> {
  const out = new Map<string, ServiceRow>();
  const filas = negocioAll<{ id: string; slug: string }>(
    `SELECT s.id, s.slug FROM services s JOIN projects p ON p.id = s.project_id WHERE LOWER(p.name) = ? AND ${slug ? 's.slug = ?' : "s.slug LIKE 'maqueta-%'"}`,
    PROYECTO_MAQUETAS,
    ...(slug ? [`maqueta-${slug}`] : []),
  );
  for (const f of filas) {
    const s = getService(f.id);
    if (s && s.type === 'image' && (s.config as ImageConfig).staticSite) out.set(f.slug.slice('maqueta-'.length), s);
  }
  return out;
}

export function urlMaqueta(s: ServiceRow | null | undefined): string | null {
  const dominio = s ? (s.config as ImageConfig).domains?.[0] : undefined;
  return dominio ? `https://${dominio}` : null;
}

export type Oferta = 'pack' | 'correo';

export interface VistaOportunidad {
  slug: string;
  nombre: string;
  estado: string;
  noContactar: boolean;
  sector: string;
  zona: string;
  correo: string | null;
  telefono: string;
  web: string;
  maquetaUrl: string | null;
  presentadaAt: number | null;
  respondioAt: number | null;
  createdAt: number;
  updatedAt: number;
  quote: { id: string; number: string; status: string } | null;
  alta: { id: string; estado: string } | null;
  /** Qué presupuesto se le propone: el Pack o «Solo correo». */
  ofertaSugerida: Oferta;
}

/** Con maqueta, el Pack. Con web propia y correo gratuito, «Solo correo». */
export function ofertaDe(c: ContactoOportunidad, conMaqueta: boolean): Oferta {
  if (conMaqueta) return 'pack';
  if (c.segmento) return c.segmento === 'A' ? 'correo' : 'pack';
  return c.web && c.correos[0] && CORREO_COMUN.test(dominioDe(c.correos[0])) ? 'correo' : 'pack';
}

export interface Embudo {
  /** Cuántas han llegado a cada paso, aunque después se cerraran. */
  pasos: { id: 'captadas' | 'maqueta' | 'presentadas' | 'respondieron' | 'presupuesto' | 'aceptadas' | 'publicadas'; total: number }[];
  /** Dónde está cada una ahora. */
  estados: Record<string, number>;
  bajas: number;
}

export function embudoCaptacion(): { embudo: Embudo; oportunidades: VistaOportunidad[] } {
  const presupuestos = presupuestosPorSlug();
  const altas = altasPorSlug();
  const publicadas = maquetas();
  const estados: Record<string, number> = {};
  const n = { captadas: 0, maqueta: 0, presentadas: 0, respondieron: 0, presupuesto: 0, aceptadas: 0, publicadas: 0 };
  let bajas = 0;
  const oportunidades = listCaptacionOportunidades().map((o): VistaOportunidad => {
    const c = contactoDe(o);
    const q = presupuestos.get(o.slug);
    const suyas = altas.get(o.slug) ?? [];
    const alta = suyas.find((a) => a.estado === 'hecho') ?? suyas.at(-1);
    estados[o.estado] = (estados[o.estado] ?? 0) + 1;
    if (o.no_contactar) bajas++;
    n.captadas++;
    if (o.maqueta_at) n.maqueta++;
    if (o.presentada_at) n.presentadas++;
    if (o.respondio_at) n.respondieron++;
    if (q) n.presupuesto++;
    if (q?.status === 'accepted' || o.estado === 'aceptada') n.aceptadas++;
    if (alta?.estado === 'hecho') n.publicadas++;
    return {
      slug: o.slug,
      nombre: o.nombre,
      estado: o.estado,
      noContactar: o.no_contactar === 1,
      sector: c.sector,
      zona: c.zona,
      correo: c.correos[0] ?? null,
      telefono: c.telefono,
      web: c.web,
      maquetaUrl: urlMaqueta(publicadas.get(o.slug)),
      presentadaAt: o.presentada_at,
      respondioAt: o.respondio_at,
      createdAt: o.created_at,
      updatedAt: o.updated_at,
      quote: q ? { id: q.id, number: q.number, status: q.status } : null,
      alta: alta ? { id: alta.id, estado: alta.estado } : null,
      ofertaSugerida: ofertaDe(c, publicadas.has(o.slug)),
    };
  });
  const pasos = (Object.keys(n) as (keyof typeof n)[]).map((id) => ({ id, total: n[id] }));
  return { embudo: { pasos, estados, bajas }, oportunidades };
}

// ---------- crear el presupuesto ----------

const catalogoIncompleto = (mensaje: string) => new QuoteError(409, 'catalogo_incompleto', mensaje);

const linea = (p: ProductRow, period: 'once' | 'yearly', qty = 1): QuoteLineInput => ({
  productId: p.id,
  label: p.name,
  ...(p.description ? { description: p.description.slice(0, 600) } : {}),
  qty,
  unitCents: p.price_cents,
  period,
});

/** Alta del Pack, el dominio nuevo si hace falta y la renovación anual. */
export function lineasDelPack(activos: ProductRow[], dominioNuevo: boolean, extension: ExtensionDominio | null): QuoteLineInput[] {
  const pack = activos.find((p) => NOMBRES_WEB.includes(p.name) && p.interval === 'one_off');
  const renovacion = activos.find((p) => NOMBRES_RENOVACION.includes(p.name) && p.interval === 'yearly');
  // Sin la primera cuota aplazada, el cliente pagaría la renovación con el alta.
  if (!pack || !renovacion || !((renovacion.first_charge_months ?? 0) > 0)) {
    throw catalogoIncompleto(`Faltan productos en el catálogo: son necesarios «${PRODUCTO_WEB}» y «${PRODUCTO_WEB_RENOVACION}» (anual y con la primera cuota aplazada).`);
  }
  return [linea(pack, 'once'), ...lineaDominio(activos, dominioNuevo, extension), linea(renovacion, 'yearly')];
}

/** El dominio que compra Nubimio, si hace falta: con el producto anual, su renovación va en la misma línea. */
function lineaDominio(activos: ProductRow[], dominioNuevo: boolean, extension: ExtensionDominio | null): QuoteLineInput[] {
  if (!dominioNuevo) return [];
  const dominio = productoDominio(activos, extension);
  if (!dominio && !extension && preciosDominio(activos).length > 0) {
    throw new QuoteError(400, 'falta_extension', 'Elige si el dominio nuevo termina en .es o en .com: cada uno tiene su precio.');
  }
  if (!dominio) throw catalogoIncompleto('Falta en el catálogo el producto que registra un dominio nuevo.');
  return [linea(dominio, periodoDominio(dominio))];
}

/**
 * El dominio que el cliente traslada a Nubimio paga la misma cuota anual que uno
 * nuevo, con el precio del catálogo pero sin su producto, que compraría otro. Un
 * .com se paga al trasladarlo, porque suma un año; un .es, desde que caduque, salvo
 * que caduque pronto: entonces el traslado también lo renueva.
 */
export function lineaTraslado(activos: ProductRow[], extension: ExtensionDominio | null, conRenovacion = extension === 'com'): QuoteLineInput {
  if (!extension) throw new QuoteError(400, 'falta_extension', 'Elige si el dominio que se traslada termina en .es o en .com: cada uno tiene su precio.');
  const dominio = productoDominio(activos, extension);
  if (!dominio || dominio.interval !== 'yearly') throw catalogoIncompleto(`Falta en el catálogo la cuota anual de los dominios .${extension}.`);
  const anual = `${comoEnElTexto(dominio.price_cents)} + IVA al año`;
  return conRenovacion
    ? { label: `${LINEA_TRASLADO} .${extension}, con un año de renovación`, description: `Después, ${anual}.`, qty: 1, unitCents: dominio.price_cents, taxRate: dominio.tax_rate, period: 'once' }
    : { label: `${LINEA_TRASLADO} .es`, description: `${anual}, a partir de la fecha de caducidad actual del dominio.`, qty: 1, unitCents: 0, taxRate: dominio.tax_rate, period: 'once' };
}

const NOTA_TRASLADO: Record<ExtensionDominio, string> = {
  es: `Traslado de un .es: comprueba su caducidad antes de enviar el presupuesto. Si faltan ${MARGEN_TRASLADO_DIAS} días o menos, se paga ahora con un año de renovación: pon en su línea el precio del año. Si llega sin renovar, renuévalo antes de añadirlo a la cuenta.`,
  com: 'Traslado de un .com: comprueba antes de enviar el presupuesto que hayan pasado 60 días desde su registro o su último traslado.',
};

/** Alta del correo y sus buzones, que se pagan también el primer año. */
function lineasSoloCorreo(activos: ProductRow[], { buzones, dominioNuevo, dominioTrasladado, extension = null }: Omit<OpcionesPresupuesto, 'extension'> & { extension?: ExtensionDominio | null }): QuoteLineInput[] {
  const alta = activos.find((p) => NOMBRES_CORREO_ALTA.includes(p.name) && p.interval === 'one_off');
  const buzon = activos.find((p) => NOMBRES_CORREO_BUZON.includes(p.name) && p.interval === 'yearly');
  if (!alta || !buzon) throw catalogoIncompleto(`Faltan productos en el catálogo: son necesarios «${PRODUCTO_CORREO_ALTA}» y «${PRODUCTO_CORREO_BUZON}» (anual).`);
  if ((buzon.first_charge_months ?? 0) > 0) {
    throw catalogoIncompleto(`«${PRODUCTO_CORREO_BUZON}» tiene la primera cuota aplazada y el primer año no se cobraría: ponla a 0 en el catálogo.`);
  }
  // Sin esa activación, tras el cobro nadie pediría el dominio ni crearía los buzones.
  if (parseProvision(buzon.provision).kind !== 'mailboxes') {
    throw catalogoIncompleto(`«${PRODUCTO_CORREO_BUZON}» no crea los buzones al cobrarse: elige «Buzones de correo» en «Activación en la cuenta» del catálogo.`);
  }
  return [linea(alta, 'once'), linea(buzon, 'yearly', buzones), ...(dominioTrasladado ? [lineaTraslado(activos, extension)] : lineaDominio(activos, dominioNuevo, extension))];
}

export interface OpcionesPresupuesto {
  oferta: Oferta;
  /** Nubimio compra el dominio. */
  dominioNuevo: boolean;
  /** El cliente traslada a Nubimio el que ya tiene. Solo en «Solo correo»: con la web, el traslado va en su propio presupuesto. */
  dominioTrasladado?: boolean;
  /** Terminación del dominio, si cada una tiene su precio. */
  extension?: ExtensionDominio;
  /** Solo en «Solo correo». */
  buzones: number;
}

/**
 * Borrador de presupuesto con los datos de la oportunidad. Repetirlo devuelve
 * el que ya tiene: dos pulsaciones no hacen dos presupuestos. No envía nada.
 */
export function crearPresupuestoDeOportunidad(
  slug: string,
  opciones: OpcionesPresupuesto,
  actor: string,
  createdBy: string | null,
): { quote: QuoteRow; creado: boolean } {
  const o = getCaptacionOportunidad(slug);
  if (!o) throw new QuoteError(404, 'not_found', 'No existe esa oportunidad.');
  const actual = presupuestosPorSlug(slug).get(slug);
  // El contrato ya aceptado y su historial no son una propuesta comercial nueva.
  if (actual?.status === 'accepted') return { quote: actual, creado: false };
  if (o.no_contactar) throw new QuoteError(409, 'baja', 'Ese negocio ha solicitado la baja: no se le prepara ningún presupuesto.');
  if (actual && vivo(actual)) return { quote: actual, creado: false };
  const activos = listProducts(false).filter((p) => p.active);
  const soloCorreo = opciones.oferta === 'correo';
  const traslado = opciones.dominioTrasladado === true;
  if (traslado && opciones.dominioNuevo) throw new QuoteError(400, 'dominio_dudoso', 'Elige una sola opción: registrar un dominio nuevo o trasladar el que ya tiene.');
  if (traslado && !soloCorreo) throw new QuoteError(400, 'traslado_con_web', 'Con la web, prepara el traslado del dominio en otro presupuesto: tiene sus propias condiciones.');
  const c = contactoDe(o);
  const quote = createQuote(
    {
      customerName: o.nombre.slice(0, 160),
      email: c.correos[0] ?? '',
      phone: c.telefono,
      address: c.direccion,
      title: soloCorreo ? 'Correo profesional' : 'Web y correo profesional',
      lines: soloCorreo ? lineasSoloCorreo(activos, opciones) : lineasDelPack(activos, opciones.dominioNuevo, opciones.extension ?? null),
      // Las condiciones por defecto hablan de la web: aquí se sustituyen enteras.
      ...(soloCorreo ? { terms: getQuoteSettings()[traslado ? 'mailTransferTerms' : opciones.dominioNuevo ? 'mailDomainTerms' : 'mailOnlyTerms'] } : {}),
      ...(traslado && opciones.extension ? { notesInternal: NOTA_TRASLADO[opciones.extension] } : {}),
      recurringStart: 'on_payment',
      propuestaSlug: o.slug,
    },
    actor,
    createdBy,
  );
  return { quote, creado: true };
}

// ---------- cierre ----------

const retirando = new Set<string>();

/** Borra la maqueta de una oportunidad cerrada. Sin Docker, se queda para la próxima pasada. */
async function retirarMaqueta(slug: string, servicio: ServiceRow, motivo: string): Promise<void> {
  if (retirando.has(slug)) return;
  const proyecto = getProject(servicio.project_id);
  if (!proyecto || !(await dockerAvailable(true))) return;
  retirando.add(slug);
  try {
    const informe = await purgeService(proyecto, servicio);
    auditSystem('captacion_maqueta_retirada', `${slug}: ${motivo} · ${purgeSummary(informe)}${warningsForAudit(informe.warnings)}`, {
      type: 'captacion_oportunidad',
      id: slug,
    });
  } finally {
    retirando.delete(slug);
  }
}

function anotarCambio(slug: string, estado: string, motivo: string): void {
  auditSystem('captacion_oportunidad_estado', `${estado}: ${motivo}`, { type: 'captacion_oportunidad', id: slug });
}

let cierreEnCurso = false;

/** Cierra lo que toca y retira sus maquetas. Nunca lanza ni se solapa. */
export async function cierreCaptacionTick(now = Date.now()): Promise<void> {
  if (cierreEnCurso) return;
  cierreEnCurso = true;
  try {
    const presupuestos = presupuestosPorSlug();
    const altas = altasPorSlug();
    const publicadas = maquetas();
    const limite = now - DIAS_SIN_RESPUESTA * DIA_MS;
    const conCuenta = new Set(listWorkspaces().map((w) => (w.billing_email ?? '').trim().toLowerCase()));
    for (const o of listCaptacionOportunidades()) {
      try {
        const q = presupuestos.get(o.slug);
        const suyas = altas.get(o.slug) ?? [];
        let motivo: string | null = null;
        if (!o.no_contactar && o.estado !== 'aceptada' && q?.status === 'accepted') {
          if (cambiarEstadoCaptacion(o.slug, o.estado, 'aceptada')) anotarCambio(o.slug, 'aceptada', `presupuesto ${q.number} aceptado`);
        } else if (o.no_contactar && q?.status !== 'accepted' && suyas.length === 0 && !contactoDe(o).correos.some((c) => conCuenta.has(c))) {
          if (q && vivo(q)) {
            cancelQuote(q, 'sistema');
            anotarCambio(o.slug, 'descartada', `presupuesto ${q.number} cancelado por la baja`);
          }
          motivo = 'baja';
        } else if (
          o.estado === 'presentada' &&
          o.presentada_at &&
          o.presentada_at < limite &&
          !o.respondio_at &&
          !(q && (vivo(q) || q.updated_at >= limite)) &&
          suyas.length === 0 &&
          !esperaCierre(o.presentada_at, now) &&
          cambiarEstadoCaptacion(o.slug, 'presentada', 'rechazada', true)
        ) {
          anotarCambio(o.slug, 'rechazada', `${DIAS_SIN_RESPUESTA} días sin respuesta`);
          motivo = 'sin respuesta';
        } else if (o.estado === 'rechazada' && o.cierre_auto_at && !(q && vivo(q)) && suyas.length === 0) {
          // La cerró Skyway y la maqueta sigue: Docker no estaba disponible.
          motivo = 'sin respuesta';
        }
        // La web del cliente es una copia: con el alta terminada la maqueta sobra.
        // Si queda otra alta abierta con ella, todavía hace falta.
        const hecha = suyas.some((a) => a.estado === 'hecho' && a.servicio_id && getService(a.servicio_id));
        if (hecha && suyas.every((a) => a.estado === 'hecho' || a.estado === 'cancelada')) motivo = 'web publicada';
        const servicio = publicadas.get(o.slug);
        if (motivo && servicio) await retirarMaqueta(o.slug, servicio, motivo);
      } catch {
        /* una oportunidad que falla no para las demás; se repite en la próxima pasada */
      }
    }
  } catch {
    /* aislado: el resto del tick sigue */
  } finally {
    cierreEnCurso = false;
  }
}
