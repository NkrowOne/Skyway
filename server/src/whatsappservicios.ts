/**
 * Lo que el bot de WhatsApp consulta y ofrece además de la ficha: los servicios
 * que se pueden pedir, las facturas y presupuestos de la cuenta, las visitas de sus webs y los
 * últimos mensajes de la conversación.
 *
 * - Todo recibe la cuenta ya resuelta por el número verificado
 *   (`whatsapp.ts`); aquí nunca llega un id de cuenta de una petición.
 * - Los precios salen siempre del catálogo. Un servicio sin alguno de sus
 *   productos activos no se ofrece: nunca se escribe una cifra a mano.
 * - Lo que no es de la cuenta devuelve null, y quien llama responde
 *   `no_encontrado` sin decir por qué.
 */
import { portalPublicUrl } from './brandmail';
import { buzonesContratados, ofertaBuzonAdicional } from './buzonescontratados';
import { getBillingProfile } from './company';
import { getInvoice, getProduct, listProducts, listSubscriptions, listWorkspaceProjects, negocioAll, negocioGet } from './db';
import { getPortalQuoteForWorkspace, quotePublicUrl, reenviarPresupuesto } from './quotes';
import { sendInvoiceEmail } from './routes/billing';
import { accountCurrency, quotableProduct } from './routes/launch';
import { ProductRow, WorkspaceRow } from './types';
import { detalleDeWeb, registroDeVisitasActivo, websQueMiden } from './visitas';
import { WhatsappError, contarIntentos, correoEnmascarado, cuentaDeNumero, registrarIntento } from './whatsapp';
import { motivoReservado, retirarDatos } from './whatsappprivacidad';
import { mensaje } from './whatsappformato';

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
  /** Se vende suelto: a quien no tiene web se le dice que no la necesita. */
  sinWeb?: boolean;
  /** Con alguno de estos ya contratado (por su `slug`), no tiene sentido ofrecerlo. */
  salvoCon?: readonly string[];
  /** A quién se ofrece: a quien ya tiene una web en Nubimio, a quien no la tiene (sea cliente o no), o a todos. */
  para: 'con_web' | 'sin_web' | 'todos';
}

/** El buzón adicional de cada cuenta lo decide `ofertaBuzonAdicional`, no una lista. */
const CLAVE_BUZON = 'buzon-adicional';

const CUOTAS_TIENDA = ['tienda-online-cuota', 'modulo-de-tienda-cuota'] as const;

/**
 * Orden de la lista del chat: primero la web y la tienda, que son lo principal, y
 * después los extras (Eduardo, 27-12-2026). Como mucho ocho para cada uno (con el buzón
 * adicional y «Hablar con una persona», las diez filas que admite WhatsApp).
 */
export const SERVICIOS_CHAT: readonly ServicioChat[] = [
  { clave: 'web-una-pagina', titulo: 'Web de una página', descripcion: 'Tu negocio en internet, en una sola página', alta: 'pack-arranque', cuota: 'renovacion-pack-arranque', desdeSegundoAno: true, dominioAparte: true, para: 'sin_web' },
  { clave: 'tienda', titulo: 'Tienda online', descripcion: 'Solo la tienda: catálogo, cesta y pedidos', alta: 'tienda-online-alta', cuota: 'tienda-online-cuota', desdeSegundoAno: true, para: 'sin_web' },
  { clave: 'modulo-tienda', titulo: 'Módulo de tienda', descripcion: 'Catálogo, cesta y pedidos en tu página web', alta: 'modulo-de-tienda-alta', cuota: 'modulo-de-tienda-cuota', salvoCon: CUOTAS_TIENDA, para: 'con_web' },
  { clave: 'web-esencial', titulo: 'Web Esencial', descripcion: 'Página web con cuota mensual o anual', alta: 'web-esencial-alta', cuota: 'web-esencial-cuota', alternativa: 'web-esencial-cuota-anual', para: 'sin_web' },
  { clave: 'web-profesional', titulo: 'Web Profesional', descripcion: 'Página web más completa, con cuota mensual o anual', alta: 'web-profesional-alta', cuota: 'web-profesional-cuota', alternativa: 'web-profesional-cuota-anual', para: 'todos' },
  { clave: 'correo', titulo: 'Correo profesional', descripcion: 'Direcciones de correo con el dominio de tu negocio', alta: 'solo-correo-alta', cuota: 'solo-correo-buzon-al-ano', dominioAparte: true, sinWeb: true, para: 'todos' },
  { clave: 'asistente', titulo: 'Asistente con IA', descripcion: 'Atiende en tu web las preguntas de tus clientes', alta: 'asistente-con-ia-alta', cuota: 'asistente-con-ia-cuota', para: 'todos' },
  { clave: 'reservas', titulo: 'Reserva de citas', descripcion: 'Tus clientes reservan desde la página web', alta: 'reserva-de-citas-alta', cuota: 'reserva-de-citas-cuota', para: 'todos' },
  { clave: 'idiomas', titulo: 'Web en dos idiomas', descripcion: 'Tu página web, también en otro idioma', alta: 'dos-idiomas-alta', cuota: 'dos-idiomas-cuota', para: 'con_web' },
  // Con la Tienda online no se venden: es solo la tienda, sin otras páginas ni blog (Eduardo, 25-12-2026).
  { clave: 'blog', titulo: 'Blog', descripcion: 'Un apartado de artículos en tu página web', alta: 'blog-alta', salvoCon: ['tienda-online-cuota'], para: 'con_web' },
  { clave: 'pagina', titulo: 'Página adicional', descripcion: 'Una página más en tu web', alta: 'pagina-adicional', salvoCon: ['tienda-online-cuota'], para: 'con_web' },
];
/** Las cuotas de una web: quien paga una ya la tiene, aunque todavía no esté publicada. */
const CUOTA_DE_WEB = /^(?:web-|renovacion-pack-arranque|tienda-online)/;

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

/** La cuota que empieza en el segundo año, como en la web: la anual, por meses (Eduardo, 25-12-2026). El total va en el presupuesto. */
function desdeElSegundo(p: ProductRow): string {
  return p.interval === 'yearly' && p.price_cents % 12 === 0 ? `${euros(p.price_cents / 12)} al mes desde el segundo, facturado anualmente` : `${porPeriodo(p)} desde el segundo`;
}

function textoPrecio(alta?: ProductRow, cuota?: ProductRow, alternativa?: ProductRow, s: Pick<ServicioChat, 'desdeSegundoAno' | 'dominioAparte'> = {}): string {
  const partes: string[] = [];
  if (alta) partes.push(`${euros(alta.price_cents)}${!cuota ? '' : s.desdeSegundoAno ? ' el primer año' : ' de alta'}`);
  if (cuota) partes.push(s.desdeSegundoAno ? desdeElSegundo(cuota) : `${porPeriodo(cuota)}${alternativa ? ` (o ${porPeriodo(alternativa)})` : ''}`);
  const exento = [alta, cuota, alternativa].every((p) => !p || p.tax_exempt);
  return `${partes.join(' y ')}${exento ? '' : ', más IVA'}${s.dominioAparte ? '. El dominio se paga aparte' : ''}`;
}

/** Los servicios que se ofrecen a esta cuenta o, sin cuenta, a quien todavía no es cliente. Un cliente sin web ve las mismas webs que quien no lo es. */
function serviciosPara(ws: WorkspaceRow | null): ServicioConProductos[] {
  const moneda = (ws ? accountCurrency(ws) : getBillingProfile().currency).toUpperCase();
  const vendibles = listProducts(false).filter((p) => quotableProduct(p) && p.currency.toUpperCase() === moneda);
  const porSlug = new Map(vendibles.map((p) => [p.slug, p]));
  const contratados = new Set(ws ? listSubscriptions(ws.id).filter((s) => s.status !== 'cancelled').map((s) => s.product_id) : []);
  const slugsContratados = [...contratados].flatMap((id) => (id ? (getProduct(id)?.slug ?? []) : []));
  const conWeb = !!ws && (slugsContratados.some((slug) => CUOTA_DE_WEB.test(slug)) || websQueMiden(listWorkspaceProjects(ws.id)).length > 0);
  const salida: ServicioConProductos[] = [];

  const buzon = ws ? ofertaBuzonAdicional(ws.id, moneda) : null;
  for (const s of SERVICIOS_CHAT) {
    // Detrás de las webs y la tienda, y el primero de los extras.
    if (s.clave === 'correo' && buzon) {
      salida.push({
        clave: CLAVE_BUZON,
        titulo: 'Buzón adicional',
        descripcion: 'Una dirección de correo más para tu cuenta',
        precio: textoPrecio(undefined, { ...buzon.product, unit: '' }),
        productos: [buzon.product],
      });
    }
    if (s.para !== 'todos' && s.para !== (conWeb ? 'con_web' : 'sin_web')) continue;
    if (s.salvoCon?.some((slug) => slugsContratados.includes(slug))) continue;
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
      precio: `${textoPrecio(alta, cuota, alternativa, s)}${s.sinWeb && !conWeb ? '. No es necesario tener una web' : ''}`,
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

// ---------- facturas y presupuestos ----------

/** Correos con un documento que una cuenta puede pedir por WhatsApp en un día. */
export const DOCUMENTOS_POR_CUENTA_Y_DIA = 10;

export interface DocumentoChat {
  texto: string;
  url?: string;
  /** Título del botón que abre `url` (20 caracteres como mucho). */
  boton?: string;
}

/**
 * Una factura emitida o un presupuesto enviado de la cuenta: su página o el PDF
 * por correo. Nunca el PDF en el chat: lleva el NIF y el IBAN completos, y la
 * norma de Meta no los admite (Legal, 23-12-2026). El correo va siempre a la
 * dirección de la cuenta o del presupuesto, nunca a una escrita en el chat.
 */
export async function documentoDeCuenta(ws: WorkspaceRow, tipo: 'factura' | 'presupuesto', id: string, como: 'correo' | 'enlace'): Promise<DocumentoChat | null> {
  const inv = tipo === 'factura' ? getInvoice(id) : undefined;
  const q = tipo === 'presupuesto' ? getPortalQuoteForWorkspace(ws.id, id) : undefined;
  if (inv ? inv.workspace_id !== ws.id || inv.status === 'draft' : !q) return null;
  const nombre = inv ? `Factura ${inv.number ?? ''}`.trim() : `Presupuesto ${q!.number}`;
  if (como === 'enlace') {
    const base = portalPublicUrl();
    const url = inv ? (base ? `${base}/clientes/facturas` : null) : quotePublicUrl(q!);
    if (!url) throw new WhatsappError(409, 'sin_enlace', 'Disculpa, en este momento no puedo abrir esa página. Vuelve a intentarlo más tarde.');
    if (inv) return { texto: mensaje(`*${nombre}*`, [], 'Puedes verla en tu Área de clientes, en «Facturas»:'), url, boton: 'Ver factura' };
    return { texto: mensaje(`📄 *${nombre}*`, [], q!.status === 'sent' ? 'Puedes revisarlo y aceptarlo aquí:' : 'Puedes verlo aquí:'), url, boton: 'Ver presupuesto' };
  }
  const destino = (inv ? ws.billing_email : q!.email)?.trim();
  if (!destino) throw new WhatsappError(409, 'sin_correo', 'Tu cuenta no tiene un correo al que enviar el documento. Puedes verlo en tu Área de clientes.');
  if (contarIntentos('documento', ws.id, Date.now() - DIA) >= DOCUMENTOS_POR_CUENTA_Y_DIA) {
    throw new WhatsappError(409, 'tope_documentos', 'Hoy ya te he enviado varios documentos por correo. Puedes verlos todos en tu Área de clientes.');
  }
  registrarIntento('documento', ws.id);
  const r = inv ? await sendInvoiceEmail(inv, { manual: true }) : await reenviarPresupuesto(q!);
  if (!r.ok) throw new WhatsappError(409, 'correo_no_enviado', 'Disculpa, no he podido enviarte el correo. Puedes ver el documento en tu Área de clientes.');
  return { texto: mensaje(`📧 *${nombre}*`, [], `Te he enviado el PDF a ${correoEnmascarado(destino)}.`) };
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
          porDia: d.days.map((x) => ({ dia: x.day, visitas: x.visits })),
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
 * lo que se dijo antes de verificarse, o con el número en otra cuenta, no sale. Sin
 * cuenta, los posteriores a la última que tuvo: puede leerlos otra persona.
 * Tampoco lo reservado que escribió una persona del equipo. `escrito`: lo escribió
 * el cliente (un mensaje o el formulario, que llega como `otro` con texto), no es
 * el título de un botón. `enteros`: sin cortarlos, para buscar en ellos lo reservado.
 */
export function historialDe(waId: string, wamid: string, ahora = Date.now(), enteros = false): { autor: 'cliente' | 'bot' | 'persona'; texto: string; escrito: boolean }[] {
  const numero = negocioGet<{ verified_at: number }>('SELECT verified_at FROM whatsapp_numbers WHERE wa_id = ?', waId);
  // Un vínculo que ha dejado de valer y aún no se ha retirado: nada.
  if (numero && !cuentaDeNumero(waId)) return [];
  const desde = numero?.verified_at ?? negocioGet<{ desde: number | null }>('SELECT historial_desde AS desde FROM whatsapp_conversations WHERE wa_id = ?', waId)?.desde ?? 0;
  return negocioAll<{ autor: 'cliente' | 'bot' | 'persona'; tipo: string; texto: string }>(
    `SELECT autor, tipo, texto FROM whatsapp_messages
      WHERE wa_id = ? AND created_at >= ? AND autor IN ('cliente', 'bot', 'persona') AND texto <> '' AND (wamid IS NULL OR wamid <> ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    waId,
    Math.max(ahora - DIA, desde),
    wamid,
    MAX_HISTORIAL,
  )
    .reverse()
    .filter((m) => !SOLO_CIFRAS.test(m.texto) && !(m.autor === 'persona' && motivoReservado(m.texto, undefined)))
    .map((m) => ({ autor: m.autor, texto: enteros ? retirarDatos(m.texto) : retirarDatos(m.texto).slice(0, MAX_TEXTO_HISTORIAL), escrito: m.autor === 'cliente' && (m.tipo === 'texto' || m.tipo === 'otro') }));
}
