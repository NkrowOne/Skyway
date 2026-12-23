/**
 * Lo que el bot de WhatsApp consulta y ofrece además de la ficha: los servicios
 * que se pueden pedir, los PDF de la cuenta, las visitas de sus webs y los
 * últimos mensajes de la conversación.
 *
 * - Todo recibe la cuenta ya resuelta por el número verificado
 *   (`whatsapp.ts`); aquí nunca llega un id de cuenta de una petición.
 * - Los precios salen siempre del catálogo. Un servicio sin alguno de sus
 *   productos activos no se ofrece: nunca se escribe una cifra a mano.
 * - Lo que no es de la cuenta devuelve null, y quien llama responde
 *   `no_encontrado` sin decir por qué.
 */
import { buzonesContratados, ofertaBuzonAdicional } from './buzonescontratados';
import { getBillingProfile } from './company';
import { getInvoice, listProducts, listSubscriptions, listWorkspaceProjects, negocioAll, negocioGet } from './db';
import { getPortalQuoteForWorkspace, quotePdf, quotePublicUrl } from './quotes';
import { invoiceFilename, invoicePdf } from './routes/billing';
import { accountCurrency, quotableProduct } from './routes/launch';
import { ProductRow, WorkspaceRow } from './types';
import { detalleDeWeb, registroDeVisitasActivo, websQueMiden } from './visitas';

const DIA = 86_400_000;

// ---------- servicios que se pueden pedir ----------

interface ServicioChat {
  clave: string;
  /** Título de la fila: 24 caracteres como mucho (límite de WhatsApp). */
  titulo: string;
  /** Descripción de la fila: 72 caracteres como mucho. */
  descripcion: string;
  /** Lo que se cobra una vez y lo que se cobra cada periodo, por su `slug` del catálogo. */
  alta?: string;
  cuota?: string;
  /** Otra forma de pago de la misma cuota. */
  alternativa?: string;
  /** La primera cuota llega a los 12 meses: el alta cubre el primer año. */
  desdeSegundoAno?: boolean;
  /** Con dominio, que se paga aparte. */
  dominioAparte?: boolean;
  /** A quién se ofrece: quien ya es cliente, quien todavía no, o ambos. */
  para: 'cliente' | 'nuevo' | 'todos';
}

/** El buzón adicional de cada cuenta lo decide `ofertaBuzonAdicional`, no una lista. */
const CLAVE_BUZON = 'buzon-adicional';

/**
 * Orden de la lista del chat. Como mucho ocho para clientes (con el buzón
 * adicional y «Hablar con una persona», las diez filas que admite WhatsApp).
 */
export const SERVICIOS_CHAT: readonly ServicioChat[] = [
  { clave: 'web-una-pagina', titulo: 'Web de una página', descripcion: 'Tu negocio en internet, en una sola página', alta: 'pack-arranque', cuota: 'renovacion-pack-arranque', desdeSegundoAno: true, dominioAparte: true, para: 'nuevo' },
  { clave: 'web-esencial', titulo: 'Web Esencial', descripcion: 'Página web con cuota mensual o anual', alta: 'web-esencial-alta', cuota: 'web-esencial-cuota', alternativa: 'web-esencial-cuota-anual', para: 'nuevo' },
  { clave: 'web-profesional', titulo: 'Web Profesional', descripcion: 'Página web más completa, con cuota mensual o anual', alta: 'web-profesional-alta', cuota: 'web-profesional-cuota', alternativa: 'web-profesional-cuota-anual', para: 'todos' },
  { clave: 'asistente', titulo: 'Asistente con IA', descripcion: 'Atiende en tu web las preguntas de tus clientes', alta: 'asistente-con-ia-alta', cuota: 'asistente-con-ia-cuota', para: 'todos' },
  { clave: 'reservas', titulo: 'Reserva de citas', descripcion: 'Tus clientes reservan desde la página web', alta: 'reserva-de-citas-alta', cuota: 'reserva-de-citas-cuota', para: 'todos' },
  { clave: 'correo', titulo: 'Correo profesional', descripcion: 'Direcciones de correo con el dominio de tu negocio', alta: 'solo-correo-alta', cuota: 'solo-correo-buzon-al-ano', dominioAparte: true, para: 'todos' },
  { clave: 'idiomas', titulo: 'Web en dos idiomas', descripcion: 'La página web, también en otro idioma', alta: 'dos-idiomas-alta', cuota: 'dos-idiomas-cuota', para: 'cliente' },
  { clave: 'blog', titulo: 'Blog', descripcion: 'Un apartado de artículos en tu página web', alta: 'blog-alta', para: 'cliente' },
  { clave: 'pagina', titulo: 'Página adicional', descripcion: 'Una página más en tu web', alta: 'pagina-adicional', para: 'cliente' },
  { clave: 'bono', titulo: 'Bono de 5 horas', descripcion: 'Horas de cambios en tu web, válidas durante 6 meses', alta: 'bono-de-5-horas', para: 'cliente' },
];

export interface ServicioOfrecido {
  clave: string;
  titulo: string;
  descripcion: string;
  /** «190,00 € de alta y 10,00 € al mes, más IVA». */
  precio: string;
}

interface ServicioConProductos extends ServicioOfrecido {
  productos: ProductRow[];
}

function euros(cents: number): string {
  return `${new Intl.NumberFormat('es-ES', { minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 }).format(cents / 100)}\u00a0€`;
}

function porPeriodo(p: ProductRow): string {
  return `${euros(p.price_cents)} al ${p.interval === 'yearly' ? 'año' : 'mes'}${p.unit ? ` por ${p.unit}` : ''}`;
}

function textoPrecio(alta?: ProductRow, cuota?: ProductRow, alternativa?: ProductRow, s: Pick<ServicioChat, 'desdeSegundoAno' | 'dominioAparte'> = {}): string {
  const partes: string[] = [];
  if (alta) partes.push(cuota && !s.desdeSegundoAno ? `${euros(alta.price_cents)} de alta` : euros(alta.price_cents));
  if (cuota) partes.push(`${porPeriodo(cuota)}${s.desdeSegundoAno ? ' a partir del segundo año' : ''}${alternativa ? ` (o ${porPeriodo(alternativa)})` : ''}`);
  const exento = [alta, cuota, alternativa].every((p) => !p || p.tax_exempt);
  return `${partes.join(' y ')}${exento ? '' : ', más IVA'}${s.dominioAparte ? '. El dominio se paga aparte' : ''}`;
}

/** Los servicios que se ofrecen a esta cuenta o, sin cuenta, a quien todavía no es cliente. */
function serviciosPara(ws: WorkspaceRow | null): ServicioConProductos[] {
  const moneda = (ws ? accountCurrency(ws) : getBillingProfile().currency).toUpperCase();
  const vendibles = listProducts(false).filter((p) => quotableProduct(p) && p.currency.toUpperCase() === moneda);
  const porSlug = new Map(vendibles.map((p) => [p.slug, p]));
  const contratados = new Set(ws ? listSubscriptions(ws.id).filter((s) => s.status !== 'cancelled').map((s) => s.product_id) : []);
  const salida: ServicioConProductos[] = [];

  const buzon = ws ? ofertaBuzonAdicional(ws.id, moneda) : null;
  if (buzon) {
    salida.push({
      clave: CLAVE_BUZON,
      titulo: 'Buzón adicional',
      descripcion: 'Una dirección de correo más para tu cuenta',
      precio: textoPrecio(undefined, { ...buzon.product, unit: '' }),
      productos: [buzon.product],
    });
  }
  for (const s of SERVICIOS_CHAT) {
    if (s.para !== 'todos' && s.para !== (ws ? 'cliente' : 'nuevo')) continue;
    const alta = s.alta ? porSlug.get(s.alta) : undefined;
    const cuota = s.cuota ? porSlug.get(s.cuota) : undefined;
    // Sin alguno de sus productos no se sabe el precio completo: no se ofrece.
    if ((s.alta && !alta) || (s.cuota && !cuota)) continue;
    const alternativa = s.alternativa ? porSlug.get(s.alternativa) : undefined;
    if ([cuota, alternativa].some((p) => p && contratados.has(p.id))) continue;
    if (s.clave === 'correo' && ws && buzonesContratados(ws.id) !== null) continue;
    salida.push({
      clave: s.clave,
      titulo: s.titulo,
      descripcion: s.descripcion,
      precio: textoPrecio(alta, cuota, alternativa, s),
      productos: [alta, cuota].filter((p): p is ProductRow => !!p),
    });
  }
  return salida;
}

export function serviciosOfrecidos(ws: WorkspaceRow | null): ServicioOfrecido[] {
  return serviciosPara(ws).map(({ productos: _productos, ...s }) => s);
}

/** Un servicio de los que se ofrecen ahora a la cuenta, con sus productos; null si no es uno de ellos. */
export function servicioOfrecido(ws: WorkspaceRow, clave: string): ServicioConProductos | null {
  return serviciosPara(ws).find((s) => s.clave === clave) ?? null;
}

// ---------- documentos en PDF ----------

export interface DocumentoChat {
  nombre: string;
  /** PDF en base64. */
  contenido: string;
  texto: string;
  /** Página del presupuesto, donde se acepta. */
  url?: string;
}

/** Una factura emitida o un presupuesto enviado de la cuenta; null si no es suyo o no existe para el cliente. */
export async function documentoDeCuenta(ws: WorkspaceRow, tipo: 'factura' | 'presupuesto', id: string): Promise<DocumentoChat | null> {
  if (tipo === 'factura') {
    const inv = getInvoice(id);
    if (!inv || inv.workspace_id !== ws.id || inv.status === 'draft') return null;
    return { nombre: invoiceFilename(inv), contenido: (await invoicePdf(inv)).toString('base64'), texto: `Factura ${inv.number ?? ''}`.trim() };
  }
  const q = getPortalQuoteForWorkspace(ws.id, id);
  if (!q) return null;
  const url = quotePublicUrl(q);
  return {
    nombre: `presupuesto-${q.number.replace(/[^A-Za-z0-9._-]/g, '-')}.pdf`,
    contenido: (await quotePdf(q)).toString('base64'),
    texto: `Presupuesto ${q.number}`,
    ...(url ? { url } : {}),
  };
}

// ---------- visitas ----------

export const DIAS_VISITAS = 30;

/** Visitas de los últimos 30 días de las webs de la cuenta, solo totales. `midiendo: false` = los ceros no significan nada. */
export function visitasDeCuenta(ws: WorkspaceRow) {
  const midiendo = registroDeVisitasActivo();
  return {
    dias: DIAS_VISITAS,
    midiendo,
    webs: websQueMiden(listWorkspaceProjects(ws.id))
      .slice(0, 5)
      .map((s) => {
        const d = detalleDeWeb(s, DIAS_VISITAS);
        return {
          dominio: d.domain ?? d.name,
          desde: d.since,
          visitas: d.total.visits,
          paginas: d.total.pageviews,
          anteriores: d.previous?.visits ?? null,
          movil: d.mobileVisits,
          masVistas: d.pages.flatMap((p) => (p.path === null ? [] : [{ pagina: p.path, vistas: p.pageviews }])).slice(0, 3),
        };
      }),
  };
}

// ---------- historial para la IA ----------

const MAX_HISTORIAL = 10;
const MAX_TEXTO_HISTORIAL = 600;
/** Un código de verificación o un PIN: nunca vuelve a salir. */
const SOLO_CIFRAS = /^\D{0,6}\d(?:[\s-]?\d){3,11}\D{0,3}$/;

/**
 * Los últimos mensajes de la conversación, para que la IA entienda «sí, esa».
 * Solo los de las últimas 24 horas y posteriores a la vinculación del número:
 * lo que se dijo antes de verificarse, o con el número en otra cuenta, no sale.
 */
export function historialDe(waId: string, wamid: string, ahora = Date.now()): { autor: 'cliente' | 'bot' | 'persona'; texto: string }[] {
  const numero = negocioGet<{ verified_at: number }>('SELECT verified_at FROM whatsapp_numbers WHERE wa_id = ?', waId);
  if (!numero) return [];
  return negocioAll<{ autor: 'cliente' | 'bot' | 'persona'; texto: string }>(
    `SELECT autor, texto FROM whatsapp_messages
      WHERE wa_id = ? AND created_at >= ? AND autor IN ('cliente', 'bot', 'persona') AND texto <> '' AND (wamid IS NULL OR wamid <> ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    waId,
    Math.max(ahora - DIA, numero.verified_at),
    wamid,
    MAX_HISTORIAL,
  )
    .reverse()
    .filter((m) => !SOLO_CIFRAS.test(m.texto))
    .map((m) => ({ autor: m.autor, texto: m.texto.slice(0, MAX_TEXTO_HISTORIAL) }));
}
