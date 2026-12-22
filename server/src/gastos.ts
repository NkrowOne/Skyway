/**
 * Gastos: las facturas recibidas y las cuotas, con su justificante en PDF
 * (encargo de Finanzas n.º 2). Skyway los guarda y los suma; no presenta
 * impuestos, y la clase fiscal de cada gasto la confirma el asesor.
 *
 * - Una fila por factura y tipo de IVA. Los importes, en céntimos de euro.
 * - Nada se edita ni se borra (`gastosesquema.ts`): un error se anula con una fila
 *   en negativo y su motivo, y se apunta bien.
 * - El PDF se comprueba por su contenido, se guarda cifrado en `DATA_DIR/gastos`
 *   (`gastos.key`) y se descarga siempre como adjunto. Va en las copias diarias y,
 *   con las facturas emitidas, en el paquete anual de seis años (`paquetefacturas.ts`).
 * - Un año se cierra el 1 de febrero siguiente, cuando se hace su paquete: enero
 *   queda para apuntar lo que llega tarde. Después, un gasto de ese año se apunta
 *   con fecha del año en curso y así lo dice su concepto.
 */
import crypto from 'crypto';
import { archivoCifrado, errorPdf } from './archivocifrado';
import { getWorkspace, negocioAll, negocioGet, negocioRun, transaction } from './db';
import { parseCsv } from './dbconsole';
import { sinAcentos } from './documentosesquema';
import { diaMadrid, inicioDiaMadrid } from './fechamadrid';
import { csvEscape } from './libroregistro';
import { errorNifCliente, normalizarNif } from './nif';
import { Sentido, ordenSql } from './ordenlista';
import { WorkspaceRow } from './types';

export const CATEGORIAS_GASTO = [
  { id: 'dominio', titulo: 'Dominios' },
  { id: 'correo', titulo: 'Correo' },
  { id: 'alojamiento', titulo: 'Alojamiento' },
  { id: 'alojamiento_maquetas', titulo: 'Alojamiento de maquetas' },
  { id: 'cobro', titulo: 'Comisiones de cobro' },
  { id: 'ia', titulo: 'Inteligencia artificial' },
  { id: 'whatsapp', titulo: 'WhatsApp' },
  { id: 'captacion', titulo: 'Captación' },
  { id: 'autonomos', titulo: 'Cuota de autónomos' },
  { id: 'asesoria', titulo: 'Asesoría' },
  { id: 'otros', titulo: 'Otros' },
] as const;
export type CategoriaGasto = (typeof CATEGORIAS_GASTO)[number]['id'];
export const ID_CATEGORIAS = CATEGORIAS_GASTO.map((c) => c.id) as [CategoriaGasto, ...CategoriaGasto[]];

export const CLASES_GASTO = [
  { id: 'interior', titulo: 'Con IVA español' },
  { id: 'inversion_sujeto_pasivo', titulo: 'Inversión del sujeto pasivo' },
  { id: 'exenta', titulo: 'Exenta o sin IVA' },
  { id: 'no_deducible', titulo: 'No deducible' },
] as const;
export type ClaseGasto = (typeof CLASES_GASTO)[number]['id'];
export const ID_CLASES = CLASES_GASTO.map((c) => c.id) as [ClaseGasto, ...ClaseGasto[]];

/** Por qué se retiene IRPF a un proveedor, y con ello el modelo en el que se ingresa. */
export const CLASES_RETENCION = [
  { id: 'profesional', titulo: 'Profesional (modelo 111)' },
  { id: 'alquiler', titulo: 'Alquiler de un local (modelo 115)' },
] as const;
export type ClaseRetencion = (typeof CLASES_RETENCION)[number]['id'];
export const ID_RETENCIONES = CLASES_RETENCION.map((c) => c.id) as [ClaseRetencion, ...ClaseRetencion[]];

export const PERIODICIDADES = ['unico', 'mensual', 'anual'] as const;
export type Periodicidad = (typeof PERIODICIDADES)[number];

export interface GastoRow {
  id: string;
  fecha: string;
  proveedor: string;
  nif: string;
  pais: string;
  numero_factura: string;
  concepto: string;
  categoria: CategoriaGasto;
  base_cents: number;
  tipo_iva: number;
  cuota_iva_cents: number;
  clase: ClaseGasto;
  deducible_pct: number;
  retencion_pct: number;
  retencion_cents: number;
  retencion_clase: ClaseRetencion | null;
  workspace_id: string | null;
  cliente: string;
  periodicidad: Periodicidad;
  anula_id: string | null;
  motivo: string;
  pdf_nombre: string;
  pdf_sha256: string | null;
  pdf_bytes: number | null;
  apuntado_por: string;
  apuntado_at: number;
}
/** Lo que se paga al proveedor. La retención no reduce el gasto: se ingresa en Hacienda en su nombre. */
export const totalAPagar = (g: GastoRow): number => g.base_cents + g.cuota_iva_cents - g.retencion_cents;
/** Con la fila que lo anula, si la hay. */
export type GastoVista = GastoRow & { anulado_por: string | null };

export interface DatosGasto {
  fecha: string;
  proveedor: string;
  nif: string;
  pais: string;
  numeroFactura: string;
  concepto: string;
  categoria: CategoriaGasto;
  baseCents: number;
  tipoIva: number;
  cuotaIvaCents: number;
  clase: ClaseGasto;
  deduciblePct: number;
  retencionPct: number;
  retencionCents: number;
  retencionClase: ClaseRetencion | null;
  workspaceId: string | null;
  periodicidad: Periodicidad;
}

export class GastoError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const archivo = archivoCifrado({
  carpeta: 'gastos',
  clave: 'gastos.key',
  hayFicheros: () => !!negocioGet('SELECT 1 FROM gastos WHERE pdf_sha256 IS NOT NULL LIMIT 1'),
  errorClave: (motivo) =>
    new GastoError(
      500,
      'expenses_key_missing',
      motivo === 'falta'
        ? 'Falta la clave de los justificantes (gastos.key). Recupérala de una copia de seguridad.'
        : 'No se ha podido crear la clave de los justificantes.',
    ),
});
const contexto = (id: string): string => `gasto:${id}`;

// ---------------------------------------------------------------------------
// Fechas y cierre
// ---------------------------------------------------------------------------

/** El día en Madrid, como el libro registro. */
export const diaDe = diaMadrid;

/** ¿Existe ese día? El 30 de febrero, no. */
export function fechaValida(fecha: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
  const d = new Date(`${fecha}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === fecha;
}

/** Cierre de un año: el 1 de febrero del siguiente. Desde ahí se hace su paquete y no admite más gastos. */
export const cierreDelAnio = (anio: number): number => inicioDiaMadrid(anio + 1, 2, 1);

function exigirFecha(fecha: string, ahora: number): void {
  if (!fechaValida(fecha)) throw new GastoError(400, 'validation', 'La fecha no es válida.');
  if (fecha > diaDe(ahora)) throw new GastoError(400, 'future_date', 'La fecha de la factura no puede ser posterior a hoy.');
  const anio = Number(fecha.slice(0, 4));
  if (ahora >= cierreDelAnio(anio)) {
    throw new GastoError(409, 'year_closed', `El año ${anio} está cerrado. Registra el gasto con fecha de este año e indica en el concepto que corresponde a ${anio}.`);
  }
}

// ---------------------------------------------------------------------------
// Alta
// ---------------------------------------------------------------------------

/** Lo que se admite de diferencia entre la cuota (o la retención) y la base por el tipo: el redondeo de cada línea de la factura. */
const MARGEN_CUOTA_CENTS = 50;

/** Las reglas entre campos. Los formatos sueltos los comprueba la ruta. */
function exigirCoherente(d: DatosGasto): void {
  const mal = (mensaje: string): never => {
    throw new GastoError(400, 'validation', mensaje);
  };
  if (d.baseCents === 0) mal('Indica la base de la factura.');
  // Un abono del proveedor va en negativo, y su IVA también.
  if (d.cuotaIvaCents !== 0 && Math.sign(d.cuotaIvaCents) !== Math.sign(d.baseCents)) mal('La base y la cuota de IVA deben llevar el mismo signo.');
  if ((d.clase === 'exenta' || d.clase === 'inversion_sujeto_pasivo') && d.cuotaIvaCents !== 0) {
    mal('Una factura exenta o con inversión del sujeto pasivo no lleva cuota de IVA.');
  }
  if (d.clase === 'exenta' && d.tipoIva !== 0) mal('Una factura exenta lleva el tipo de IVA al 0 %.');
  if (d.clase === 'no_deducible' && d.deduciblePct !== 0) mal('Un gasto no deducible lleva el 0 % deducible.');
  if (d.clase !== 'inversion_sujeto_pasivo' && Math.abs(d.cuotaIvaCents - (d.baseCents * d.tipoIva) / 100) > MARGEN_CUOTA_CENTS) {
    mal('La cuota de IVA no coincide con la base y el tipo. Revisa los importes.');
  }
  // La retención se calcula sobre la base, no sobre el total con IVA.
  const conRetencion = d.retencionPct !== 0;
  if (conRetencion !== (d.retencionCents !== 0) || conRetencion !== (d.retencionClase !== null)) {
    mal('Una retención lleva su porcentaje, su importe y su clase.');
  }
  if (conRetencion && (Math.sign(d.retencionCents) !== Math.sign(d.baseCents) || Math.abs(d.retencionCents - (d.baseCents * d.retencionPct) / 100) > MARGEN_CUOTA_CENTS)) {
    mal('La retención no coincide con la base y su porcentaje. Revisa los importes.');
  }
  const nif = errorNifCliente(d.nif, d.pais);
  if (nif) mal(nif);
}

const mismoTexto = (a: string, b: string): boolean => sinAcentos(a).replace(/\s+/g, ' ').trim() === sinAcentos(b).replace(/\s+/g, ' ').trim();

/**
 * La misma factura ya apuntada y sin anular. Una factura puede dar varias filas
 * (un tipo de IVA u otro cliente en cada una): solo es la misma si coincide todo.
 */
function duplicado(d: DatosGasto): GastoRow | undefined {
  if (!d.numeroFactura) return undefined;
  return negocioAll<GastoRow>(
    `SELECT * FROM gastos g WHERE numero_factura = ? AND fecha = ? AND base_cents = ? AND tipo_iva = ? AND workspace_id IS ? AND anula_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM gastos a WHERE a.anula_id = g.id)`,
    d.numeroFactura,
    d.fecha,
    d.baseCents,
    d.tipoIva,
    d.workspaceId,
  ).find((g) => mismoTexto(g.proveedor, d.proveedor));
}

function clienteDe(workspaceId: string | null): WorkspaceRow | null {
  if (!workspaceId) return null;
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new GastoError(400, 'validation', 'El cliente no existe.');
  return ws;
}

const nuevoId = (): string => `gas_${crypto.randomBytes(10).toString('hex')}`;

/** Nombre del fichero que se enseña: sin rutas ni caracteres de control. */
const nombreLimpio = (nombre: string): string =>
  (nombre.split(/[\\/]/).pop() ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f"]+/g, ' ')
    .trim()
    .slice(0, 160);

export interface PdfGasto {
  nombre: string;
  contenido: Buffer;
}

function exigirPdf(pdf: PdfGasto): void {
  const error = errorPdf(pdf.contenido, { adjuntos: true });
  if (error) throw new GastoError(400, 'invalid_pdf', error);
}

function insertar(g: GastoRow): void {
  negocioRun(
    `INSERT INTO gastos (id, fecha, proveedor, nif, pais, numero_factura, concepto, categoria, base_cents, tipo_iva, cuota_iva_cents, clase, deducible_pct,
       retencion_pct, retencion_cents, retencion_clase, workspace_id, cliente, periodicidad, anula_id, motivo, pdf_nombre, pdf_sha256, pdf_bytes, apuntado_por, apuntado_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    g.id, g.fecha, g.proveedor, g.nif, g.pais, g.numero_factura, g.concepto, g.categoria, g.base_cents, g.tipo_iva, g.cuota_iva_cents, g.clase, g.deducible_pct,
    g.retencion_pct, g.retencion_cents, g.retencion_clase, g.workspace_id, g.cliente, g.periodicidad, g.anula_id, g.motivo, g.pdf_nombre, g.pdf_sha256, g.pdf_bytes, g.apuntado_por, g.apuntado_at,
  );
}

/** La fila lista para guardar, con todo comprobado. */
function preparar(d: DatosGasto, quien: string, ahora: number): GastoRow {
  exigirFecha(d.fecha, ahora);
  exigirCoherente(d);
  const ws = clienteDe(d.workspaceId);
  const repetido = duplicado(d);
  if (repetido) throw new GastoError(409, 'duplicate', `La factura ${d.numeroFactura} de ${d.proveedor} ya está registrada con esa fecha y ese importe.`);
  return {
    id: nuevoId(),
    fecha: d.fecha,
    proveedor: d.proveedor,
    nif: d.nif ? normalizarNif(d.nif) : '',
    pais: d.pais,
    numero_factura: d.numeroFactura,
    concepto: d.concepto,
    categoria: d.categoria,
    base_cents: d.baseCents,
    tipo_iva: d.tipoIva,
    cuota_iva_cents: d.cuotaIvaCents,
    clase: d.clase,
    deducible_pct: d.deduciblePct,
    retencion_pct: d.retencionPct,
    retencion_cents: d.retencionCents,
    retencion_clase: d.retencionClase,
    workspace_id: ws?.id ?? null,
    cliente: ws?.client_code ?? '',
    periodicidad: d.periodicidad,
    anula_id: null,
    motivo: '',
    pdf_nombre: '',
    pdf_sha256: null,
    pdf_bytes: null,
    apuntado_por: quien,
    apuntado_at: ahora,
  };
}

export async function crearGasto(d: DatosGasto, pdf: PdfGasto | null, quien: string, ahora = Date.now()): Promise<GastoVista> {
  if (pdf) exigirPdf(pdf);
  const g = preparar(d, quien, ahora);
  if (pdf) {
    const f = await archivo.guardar(g.id, contexto(g.id), pdf.contenido);
    Object.assign(g, { pdf_nombre: nombreLimpio(pdf.nombre) || 'factura.pdf', pdf_sha256: f.sha256, pdf_bytes: f.bytes });
  }
  try {
    transaction(() => {
      // Mientras se guardaba el PDF ha podido entrar la misma factura (dos envíos del formulario).
      if (duplicado(d)) throw new GastoError(409, 'duplicate', `La factura ${d.numeroFactura} de ${d.proveedor} ya está registrada con esa fecha y ese importe.`);
      insertar(g);
    });
  } catch (err) {
    if (pdf) archivo.borrar(g.id);
    throw err;
  }
  return getGasto(g.id);
}

/** Gastos con su justificante guardándose ahora mismo. */
const enCurso = new Set<string>();

/** El justificante que llegó después. Uno ya guardado no se cambia: se anula el gasto y se apunta otro. */
export async function adjuntarPdf(id: string, pdf: PdfGasto): Promise<GastoVista> {
  exigirPdf(pdf);
  const g = getGasto(id);
  if (g.anula_id) throw new GastoError(409, 'is_reversal', 'Una anulación no lleva justificante propio: es el del gasto que anula.');
  const yaTiene = (): GastoError => new GastoError(409, 'pdf_exists', 'Este gasto ya tiene su justificante. Si no es el correcto, anula el gasto y apúntalo de nuevo.');
  if (g.pdf_sha256) throw yaTiene();
  const nombre = nombreLimpio(pdf.nombre) || 'factura.pdf';
  // De dos envíos a la vez solo guarda uno: si no, el fichero de uno quedaría con la huella del otro.
  if (enCurso.has(id)) throw yaTiene();
  enCurso.add(id);
  try {
    const f = await archivo.guardar(id, contexto(id), pdf.contenido);
    negocioRun('UPDATE gastos SET pdf_nombre = ?, pdf_sha256 = ?, pdf_bytes = ? WHERE id = ?', nombre, f.sha256, f.bytes, id);
  } finally {
    enCurso.delete(id);
  }
  return getGasto(id);
}

/**
 * Anula un gasto con otra fila en negativo. Lleva su misma fecha si es de este
 * mes; si no, la de hoy, porque un mes cerrado no se edita.
 */
export function anularGasto(id: string, motivo: string, quien: string, ahora = Date.now()): GastoVista {
  return transaction(() => {
    const g = getGasto(id);
    if (g.anula_id) throw new GastoError(409, 'is_reversal', 'Esta fila ya es una anulación.');
    if (g.anulado_por) throw new GastoError(409, 'already_reversed', 'Este gasto ya está anulado.');
    const hoy = diaDe(ahora);
    const { anulado_por: _anulado, ...fila } = g;
    const nueva: GastoRow = {
      ...fila,
      id: nuevoId(),
      fecha: g.fecha.slice(0, 7) === hoy.slice(0, 7) ? g.fecha : hoy,
      base_cents: -g.base_cents,
      // Sin el «menos cero» de JavaScript cuando no hay cuota o retención.
      cuota_iva_cents: -g.cuota_iva_cents || 0,
      retencion_cents: -g.retencion_cents || 0,
      anula_id: g.id,
      motivo,
      pdf_nombre: '',
      pdf_sha256: null,
      pdf_bytes: null,
      apuntado_por: quien,
      apuntado_at: ahora,
    };
    insertar(nueva);
    return getGasto(nueva.id);
  });
}

// ---------------------------------------------------------------------------
// Lectura
// ---------------------------------------------------------------------------

const VISTA = 'SELECT g.*, (SELECT a.id FROM gastos a WHERE a.anula_id = g.id) AS anulado_por FROM gastos g';

export function getGasto(id: string): GastoVista {
  const g = negocioGet<GastoVista>(`${VISTA} WHERE g.id = ?`, id);
  if (!g) throw new GastoError(404, 'not_found', 'El gasto no existe.');
  return g;
}

export async function leerPdfGasto(g: GastoRow): Promise<Buffer> {
  if (!g.pdf_sha256) throw new GastoError(404, 'no_pdf', 'Este gasto no tiene justificante.');
  const pdf = await archivo.leer(g.id, contexto(g.id), g.pdf_sha256);
  if (!pdf) throw new GastoError(500, 'file_damaged', 'El justificante no se puede leer o no coincide con su huella. Recupéralo de una copia de seguridad.');
  return pdf;
}

/** Nombre con el que se descarga y con el que entra en el paquete anual: se ordena por fecha y no se repite. */
export const ficheroGasto = (g: GastoRow): string =>
  `${[g.fecha, sinAcentos(g.proveedor), sinAcentos(g.numero_factura), g.id.slice(-6)]
    .map((t) => t.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60))
    .filter(Boolean)
    .join('_')}.pdf`;

export interface FiltroGastos {
  /** Días AAAA-MM-DD, los dos incluidos. */
  desde?: string;
  hasta?: string;
  categoria?: CategoriaGasto;
  workspaceId?: string;
  /** Solo los que esperan su justificante. */
  sinPdf?: boolean;
  q?: string;
}

/** Falta el PDF: ni lo tiene ni hace falta ya (una anulación y lo anulado no lo esperan). */
const SIN_PDF = 'g.pdf_sha256 IS NULL AND g.anula_id IS NULL AND NOT EXISTS (SELECT 1 FROM gastos a WHERE a.anula_id = g.id)';

function condicion(f: FiltroGastos): { sql: string; valores: unknown[] } {
  const donde: string[] = [];
  const valores: unknown[] = [];
  const pon = (sql: string, ...v: unknown[]): void => {
    donde.push(sql);
    valores.push(...v);
  };
  if (f.desde) pon('g.fecha >= ?', f.desde);
  if (f.hasta) pon('g.fecha <= ?', f.hasta);
  if (f.categoria) pon('g.categoria = ?', f.categoria);
  if (f.workspaceId) pon('g.workspace_id = ?', f.workspaceId);
  if (f.sinPdf) pon(SIN_PDF);
  for (const palabra of sinAcentos(f.q ?? '').split(/\s+/).filter(Boolean).slice(0, 8)) {
    pon("instr(sin_acentos(g.proveedor || ' ' || g.nif || ' ' || g.numero_factura || ' ' || g.concepto || ' ' || g.cliente || ' ' || g.motivo), ?) > 0", palabra);
  }
  return { sql: donde.length ? ` WHERE ${donde.join(' AND ')}` : '', valores };
}

export interface TotalesGastos {
  filas: number;
  baseCents: number;
  cuotaIvaCents: number;
  retencionCents: number;
  /** Lo que se paga: base más IVA menos retención. */
  totalCents: number;
  sinPdf: number;
}

/** Las columnas por las que se ordena la lista. El libro y el CSV van siempre por fecha. */
export const ORDENES_GASTOS = ['fecha', 'proveedor', 'categoria', 'base', 'total'] as const;
export type OrdenGastos = (typeof ORDENES_GASTOS)[number];
// La categoría se ordena por su nombre, que es lo que se ve: «autonomos» es «Cuota de autónomos».
const puestoCategoria = [...CATEGORIAS_GASTO].sort((a, b) => a.titulo.localeCompare(b.titulo, 'es')).map((c, i) => `WHEN '${c.id}' THEN ${i}`);
const COLUMNA_ORDEN: Record<OrdenGastos, string> = {
  fecha: 'g.fecha',
  proveedor: 'sin_acentos(g.proveedor)',
  categoria: `(CASE g.categoria ${puestoCategoria.join(' ')} END)`,
  base: 'g.base_cents',
  total: '(g.base_cents + g.cuota_iva_cents - g.retencion_cents)',
};

export function buscarGastos(f: FiltroGastos & { orden?: OrdenGastos; sentido?: Sentido; pagina?: number; porPagina?: number }): {
  gastos: GastoVista[];
  totales: TotalesGastos;
  porCategoria: { categoria: CategoriaGasto; baseCents: number; cuotaIvaCents: number }[];
  /** Lo retenido, por clase: con el filtro de un trimestre, lo que se ingresa en cada modelo. */
  porRetencion: { clase: ClaseRetencion; baseCents: number; retencionCents: number }[];
  /** El orden aplicado: la web solo ofrece ordenar si lo recibe. */
  orden: OrdenGastos;
  sentido: Sentido;
  pagina: number;
  paginas: number;
} {
  const { sql, valores } = condicion(f);
  const t = negocioGet<{ filas: number; base: number; cuota: number; retencion: number; sin_pdf: number }>(
    `SELECT COUNT(*) AS filas, COALESCE(SUM(g.base_cents), 0) AS base, COALESCE(SUM(g.cuota_iva_cents), 0) AS cuota,
            COALESCE(SUM(g.retencion_cents), 0) AS retencion,
            COALESCE(SUM(${SIN_PDF}), 0) AS sin_pdf FROM gastos g${sql}`,
    ...valores,
  )!;
  const porPagina = Math.min(100, Math.max(1, f.porPagina ?? 50));
  const paginas = Math.max(1, Math.ceil(t.filas / porPagina));
  const pagina = Math.min(paginas, Math.max(1, f.pagina ?? 1));
  const orden = f.orden ?? 'fecha';
  const sentido = f.sentido ?? (orden === 'proveedor' || orden === 'categoria' ? 'asc' : 'desc');
  return {
    gastos: negocioAll<GastoVista>(`${VISTA}${sql} ORDER BY ${ordenSql(COLUMNA_ORDEN[orden], sentido)}, g.fecha DESC, g.apuntado_at DESC, g.id LIMIT ? OFFSET ?`, ...valores, porPagina, (pagina - 1) * porPagina),
    totales: { filas: t.filas, baseCents: t.base, cuotaIvaCents: t.cuota, retencionCents: t.retencion, totalCents: t.base + t.cuota - t.retencion, sinPdf: t.sin_pdf },
    porCategoria: negocioAll<{ categoria: CategoriaGasto; base: number; cuota: number }>(
      `SELECT g.categoria, SUM(g.base_cents) AS base, SUM(g.cuota_iva_cents) AS cuota FROM gastos g${sql} GROUP BY g.categoria ORDER BY base DESC`,
      ...valores,
    ).map((c) => ({ categoria: c.categoria, baseCents: c.base, cuotaIvaCents: c.cuota })),
    porRetencion: negocioAll<{ clase: ClaseRetencion; base: number; retencion: number }>(
      `SELECT g.retencion_clase AS clase, SUM(g.base_cents) AS base, SUM(g.retencion_cents) AS retencion FROM gastos g${sql}${sql ? ' AND' : ' WHERE'} g.retencion_clase IS NOT NULL
        GROUP BY g.retencion_clase ORDER BY g.retencion_clase DESC`,
      ...valores,
    ).map((r) => ({ clase: r.clase, baseCents: r.base, retencionCents: r.retencion })),
    orden,
    sentido,
    pagina,
    paginas,
  };
}

/** Todos los de un intervalo, en orden de libro: por fecha y, dentro del día, según se apuntaron. */
export function gastosDelLibro(f: FiltroGastos = {}): GastoVista[] {
  const { sql, valores } = condicion(f);
  return negocioAll<GastoVista>(`${VISTA}${sql} ORDER BY g.fecha, g.apuntado_at, g.id`, ...valores);
}

/** Los apuntados en un intervalo (fin excluido), por orden de apunte: el de su número de recepción. */
export function gastosApuntados(desdeMs: number, hastaMs: number): GastoVista[] {
  return negocioAll<GastoVista>(`${VISTA} WHERE g.apuntado_at >= ? AND g.apuntado_at < ? ORDER BY g.apuntado_at, g.rowid`, desdeMs, hastaMs);
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** Las que Finanzas añadió después: una hoja sin ellas es una hoja sin retenciones. */
const COLUMNAS_RETENCION = ['retencion_pct', 'retencion', 'retencion_clase'] as const;
/** Las columnas de la hoja de Finanzas (`gastos-2027.csv`), que también se importa. */
const COLUMNAS_HOJA = [
  'fecha', 'proveedor', 'pais', 'numero_factura', 'concepto', 'categoria', 'base', 'tipo_iva', 'cuota_iva', 'clase', 'deducible_pct', 'cliente', 'periodicidad', 'justificante', 'apuntado_por', 'apuntado_el', ...COLUMNAS_RETENCION,
] as const;
const euros = (cents: number): string => (cents / 100).toFixed(2);

/** Libro de gastos en CSV: las columnas de la hoja y, detrás, lo que solo sabe Skyway. */
export function gastosCsv(filas: readonly GastoVista[]): string {
  const cabecera = [...COLUMNAS_HOJA, 'nif', 'total', 'id', 'anula_a', 'motivo', 'sha256_pdf'];
  return [
    cabecera.join(','),
    ...filas.map((g) =>
      [
        g.fecha, g.proveedor, g.pais, g.numero_factura, g.concepto, g.categoria, euros(g.base_cents), g.tipo_iva, euros(g.cuota_iva_cents), g.clase, g.deducible_pct, g.cliente,
        g.periodicidad, g.pdf_sha256 ? ficheroGasto(g) : '', g.apuntado_por, diaDe(g.apuntado_at),
        g.retencion_pct, euros(g.retencion_cents), g.retencion_clase ?? '', g.nif, euros(totalAPagar(g)), g.id, g.anula_id ?? '', g.motivo, g.pdf_sha256 ?? '',
      ]
        .map(csvEscape)
        .join(','),
    ),
  ].join('\n');
}

/** Tope de filas de una importación: la hoja de un año cabe de sobra. */
const MAX_FILAS_IMPORTAR = 1000;

/**
 * Importa la hoja de Finanzas. O entran todas las filas o ninguna: el error dice
 * la línea. Repetir una importación no duplica nada: se rechaza en la primera
 * factura que ya está. `leer` valida los formatos de una fila (lo pone la ruta).
 */
export function importarGastos(csv: string, leer: (fila: Record<string, string>) => DatosGasto, quien: string, ahora = Date.now()): GastoVista[] {
  const filas = parseCsv(csv.replace(/^\uFEFF/, '')).filter((f) => f.some((v) => v.trim() !== ''));
  const cabecera = (filas.shift() ?? []).map((c) => c.trim());
  const opcionales: readonly string[] = ['justificante', 'apuntado_por', 'apuntado_el', ...COLUMNAS_RETENCION];
  const faltan = COLUMNAS_HOJA.filter((c) => !opcionales.includes(c) && !cabecera.includes(c));
  if (faltan.length) throw new GastoError(400, 'validation', `Faltan columnas en el fichero: ${faltan.join(', ')}.`);
  if (filas.length === 0) throw new GastoError(400, 'validation', 'El fichero no tiene ningún gasto.');
  if (filas.length > MAX_FILAS_IMPORTAR) throw new GastoError(400, 'validation', `El fichero no puede pasar de ${MAX_FILAS_IMPORTAR} gastos.`);
  return transaction(() =>
    filas.map((valores, i) => {
      try {
        const g = preparar(leer(Object.fromEntries(cabecera.map((c, n) => [c, (valores[n] ?? '').trim()]))), quien, ahora);
        insertar(g);
        return getGasto(g.id);
      } catch (err) {
        if (err instanceof GastoError) throw new GastoError(err.status, err.code, `Gasto ${i + 1}: ${err.message}`);
        throw err;
      }
    }),
  );
}
