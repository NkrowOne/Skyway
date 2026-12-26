/**
 * PDF de una factura o de un presupuesto, con la marca de Nubimio: el logotipo,
 * Figtree y los colores de los contratos (`pdfbase.ts`). Escrito a mano, sin
 * ninguna librería.
 *
 * `renderInvoicePdf` es pura y reentrante: todo el estado de maquetación vive
 * dentro de la llamada, no toca disco ni lee configuración global, y el
 * documento resultante depende únicamente de los datos recibidos (por eso las
 * fechas son siempre las de Madrid y no hay marca de tiempo de generación).
 */
import { diaMadrid } from './fechamadrid';
import { ALTO_PAGINA, ANCHO_PAGINA, POZO, RAYA, TINTA, TINTA_2, altoLogo, ancho, cadena, fuenteDe, legible, n, opsLogo, serializarPdf } from './pdfbase';

export interface InvoicePdfData {
  number: string;
  invoiceType: 'normal' | 'simplificada' | 'rectificativa';
  /** Estado de la factura: una ANULADA se rotula como tal, o el duplicado engaña. */
  status?: 'draft' | 'issued' | 'paid' | 'void';
  issuedAt: number | null;      // ms epoch
  operationDate: number | null; // ms epoch
  periodStart: number;
  periodEnd: number;
  dueAt: number | null;
  currency: string;             // 'EUR'
  /**
   * `tradeName` (opcional): nombre comercial. Si lo hay y no es la razón social,
   * encabeza el documento y debajo, en pequeño, va «Titular: nombre · NIF ·
   * dirección», partido en líneas en lugar de recortado (la factura lo exige).
   */
  issuer: { tradeName?: string; companyName: string; taxId: string; address: string; email: string; phone: string };
  /** `country` ya viene resuelto a nombre legible («España»), no como código ISO. */
  client: { name: string; taxId: string | null; address: string | null; country?: string | null };
  /** `description` (presupuestos): texto en gris bajo el concepto, hasta 3 líneas. */
  lines: { label: string; qty: number; unitCents: number; amountCents: number; taxRate?: number; description?: string }[];
  subtotalCents: number;
  taxBreakdown: { rate: number; base_cents: number; quota_cents: number }[];
  taxCents: number;
  irpfRate: number;
  /** La factura mezcla varios tipos de retención: no se imprime ningún porcentaje. */
  irpfMixed?: boolean;
  irpfCents: number;
  totalCents: number;
  legalMentions: string | null;
  notes: string | null;
  paymentMethod: string | null;
  /** `holder` y `concept`: titular de la cuenta y concepto de la transferencia, los mismos que van en el correo. */
  bank: { iban: string; bic: string; bankName: string; holder?: string; concept?: string };
  footer: string;
  // --- Presupuestos: el mismo documento con otros rótulos (todo opcional) ---
  /** Título del documento en lugar de «Factura…» (p. ej. «Presupuesto»). */
  title?: string;
  /** Líneas bajo el número, en lugar de las fechas de expedición, operación y vencimiento. */
  headerLines?: string[];
  /** Rótulo del destinatario en lugar de «Facturar a». */
  clientHeading?: string;
  /** Rótulo y texto de la esquina derecha en lugar del periodo facturado (texto vacío = no se pinta). */
  periodHeading?: string;
  periodText?: string;
  /** Rótulo del recuadro del total en lugar de «Total». */
  totalLabel?: string;
  /** Bloques de texto que van antes de las menciones legales. */
  extraBlocks?: { rotulo: string; texto: string }[];
}

/** Ancho en puntos de lo que se va a pintar: con las letras que Figtree no trae ya sustituidas. */
function anchoTexto(texto: string, tam: number, negrita: boolean): number {
  return ancho(legible(texto), tam, fuenteDe(negrita));
}

/** Recorta el texto al ancho disponible añadiendo «…» (nunca desborda la columna). */
function truncar(texto: string, max: number, tam: number, negrita: boolean): string {
  if (anchoTexto(texto, tam, negrita) <= max) return texto;
  // Sin hueco no cabe ni la elipsis: devolver «…» aquí la pintaría igualmente y
  // se solaparía con el texto de al lado, que es justo lo que se quería evitar.
  if (max <= 0) return '';
  const chars = Array.from(texto);
  while (chars.length > 0 && anchoTexto(`${chars.join('')}…`, tam, negrita) > max) chars.pop();
  return `${chars.join('').trimEnd()}…`;
}

/** Parte el texto en líneas que caben en `max` puntos, respetando los saltos existentes. */
function envolver(texto: string, max: number, tam: number, negrita: boolean): string[] {
  const lineas: string[] = [];
  for (const parrafo of texto.split(/\r?\n/)) {
    const palabras = parrafo.split(/\s+/).filter(Boolean);
    if (palabras.length === 0) {
      lineas.push('');
      continue;
    }
    let actual = '';
    for (const palabra of palabras) {
      const tentativa = actual ? `${actual} ${palabra}` : palabra;
      if (anchoTexto(tentativa, tam, negrita) <= max) {
        actual = tentativa;
        continue;
      }
      if (actual) lineas.push(actual);
      actual = palabra;
      // Una «palabra» más ancha que la caja (un IBAN o una URL sin espacios) hay
      // que partirla a lo bruto o se saldría del papel.
      while (anchoTexto(actual, tam, negrita) > max) {
        let corte = 1;
        while (corte < actual.length && anchoTexto(actual.slice(0, corte + 1), tam, negrita) <= max) corte++;
        lineas.push(actual.slice(0, corte));
        actual = actual.slice(corte);
      }
    }
    if (actual) lineas.push(actual);
  }
  return lineas;
}

/** Separador de millares con punto: 1234567 → «1.234.567». */
function conMillares(entero: string): string {
  return entero.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/** Céntimos → «1.234,56» (con signo si es negativo). */
function fmtCentimos(cents: number): string {
  const n = Math.round(Number.isFinite(cents) ? cents : 0);
  const abs = Math.abs(n);
  return `${n < 0 ? '-' : ''}${conMillares(String(Math.floor(abs / 100)))},${String(abs % 100).padStart(2, '0')}`;
}

/** Céntimos → «1.234,56 €» (o el código ISO si la moneda no es el euro). */
function fmtImporte(cents: number, moneda: string): string {
  return `${fmtCentimos(cents)} ${moneda === 'EUR' ? '€' : moneda}`;
}

/** Cantidades de línea: entera si lo es, con dos decimales y coma si no. */
function fmtCantidad(qty: number): string {
  if (!Number.isFinite(qty)) return '0';
  const redondeada = Math.round(qty * 100) / 100;
  return Number.isInteger(redondeada) ? String(redondeada) : redondeada.toFixed(2).replace('.', ',');
}

/** Tipos impositivos: «21», «10», «4», «21,5». */
function fmtTipo(rate: number): string {
  if (!Number.isFinite(rate)) return '0';
  const redondeado = Math.round(rate * 100) / 100;
  return Number.isInteger(redondeado) ? String(redondeado) : String(redondeado).replace('.', ',');
}

/**
 * Fecha dd/mm/aaaa en Madrid, sea cual sea la zona del servidor: el mismo día que
 * decide el número, el libro registro y los correos. Emitida el 1 de enero a las
 * 00:30, en UTC saldría con fecha del 31 de diciembre y el número del año nuevo.
 */
function fmtFecha(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || Number.isNaN(new Date(ms).getTime())) return '';
  return diaMadrid(ms).split('-').reverse().join('/');
}

const MARGEN = 56;
const X_DERECHA = ANCHO_PAGINA - MARGEN;
const ANCHO_UTIL = X_DERECHA - MARGEN;
const Y_INICIO = ALTO_PAGINA - 60;
const Y_MINIMO = 82; // por debajo empieza la zona reservada al pie
const ANCHO_LOGO = 118;
const BLANCO = '1 1 1';

// Bordes derechos de cada columna de la tabla (el concepto ocupa lo que sobra).
const COL_CONCEPTO_FIN = 300;
const COL_CANT_FIN = 336;
const COL_PRECIO_FIN = 412;
const COL_IVA_FIN = 462;
const COL_IMPORTE_FIN = X_DERECHA;

const X_TOTALES = 300;
/** Aire lateral del recuadro del total: sus importes y los de encima quedan alineados. */
const AIRE_TOTAL = 12;
const ALTO_TOTAL = 34;
const FILA_TOTALES = 16;
/** Aire interior del recuadro de los datos bancarios. */
const AIRE_CAJA = 14;

// La cabecera (emisor y destinatario) es el único bloque que no pagina, así que
// una dirección con decenas de saltos de línea imprimiría texto fuera del papel:
// se recorta a las líneas que caben de sobra en cualquier dirección postal real.
const MAX_LINEAS_DIRECCION = 6;
/** Líneas como máximo de un concepto: se parte en lugar de cortarse con «…». */
const MAX_LINEAS_CONCEPTO = 3;

const TITULOS: Record<InvoicePdfData['invoiceType'], string> = {
  normal: 'Factura',
  simplificada: 'Factura simplificada',
  rectificativa: 'Factura rectificativa',
};

/** Documento PDF de la factura, listo para descargar o adjuntar a un correo. */
export async function renderInvoicePdf(data: InvoicePdfData): Promise<Buffer> {
  const moneda = (data.currency || 'EUR').toUpperCase();
  // Una factura ANULADA lleva la marca en el propio título: sin ella su duplicado
  // era indistinguible de una viva (mismo número, misma fecha, mismo total) y el
  // cliente no tenía forma de saber que ya no vale. Texto y no banda diagonal: el
  // generador es manual y así la marca se extrae también al copiar el PDF.
  const titulo = data.title ?? `${TITULOS[data.invoiceType] ?? TITULOS.normal}${data.status === 'void' ? ' anulada' : ''}`;

  // --- estado de maquetación (local: la función es reentrante) ---
  const paginas: string[][] = [];
  let ops: string[] = [];
  let y = Y_INICIO; // línea base del siguiente texto

  const texto = (x: number, base: number, t: string, tam: number, negrita = false, color = TINTA): void => {
    if (t) ops.push(`BT /${negrita ? 'F2' : 'F1'} ${n(tam)} Tf ${color} rg ${n(x)} ${n(base)} Td ${cadena(legible(t))} Tj ET`);
  };
  const textoDer = (derecha: number, base: number, t: string, tam: number, negrita = false, color = TINTA): void => {
    texto(derecha - anchoTexto(t, tam, negrita), base, t, tam, negrita, color);
  };
  const raya = (x1: number, x2: number, base: number, color = RAYA, grosor = 0.75): void => {
    ops.push(`q ${color} RG ${n(grosor)} w ${n(x1)} ${n(base)} m ${n(x2)} ${n(base)} l S Q`);
  };
  const caja = (x: number, base: number, anchoCaja: number, alto: number, color: string): void => {
    ops.push(`q ${color} rg ${n(x)} ${n(base)} ${n(anchoCaja)} ${n(alto)} re f Q`);
  };

  const nuevaPagina = (): void => {
    ops = [];
    paginas.push(ops);
    y = Y_INICIO;
  };

  // Nombre comercial: encabeza el documento solo si dice algo distinto de la razón social.
  const marca = (data.issuer.tradeName ?? '').trim();
  const conMarca = marca !== '' && marca !== data.issuer.companyName.trim();
  const cabeceraEmisor = conMarca ? marca : data.issuer.companyName;
  // El logotipo es de Nubimio: con cualquier otro nombre, el nombre escrito.
  const conLogo = cabeceraEmisor.trim().toLowerCase() === 'nubimio';

  /** Cabecera reducida de las páginas de continuación. */
  const cabeceraContinuacion = (): void => {
    if (conLogo) ops.push(opsLogo(MARGEN, y, 56));
    else texto(MARGEN, y, truncar(cabeceraEmisor, 220, 9, true), 9, true);
    textoDer(X_DERECHA, y + 2, truncar([titulo, data.number, fmtFecha(data.issuedAt)].filter(Boolean).join('  ·  '), 250, 8, false), 8, false, TINTA_2);
    raya(MARGEN, X_DERECHA, y - 12);
    y -= 38;
  };

  const cabeceraTabla = (): void => {
    texto(MARGEN, y, 'Concepto', 8.5, false, TINTA_2);
    textoDer(COL_CANT_FIN, y, 'Cant.', 8.5, false, TINTA_2);
    textoDer(COL_PRECIO_FIN, y, 'Precio', 8.5, false, TINTA_2);
    textoDer(COL_IVA_FIN, y, 'IVA', 8.5, false, TINTA_2);
    textoDer(COL_IMPORTE_FIN, y, 'Importe', 8.5, false, TINTA_2);
    raya(MARGEN, X_DERECHA, y - 8, TINTA, 1);
    y -= 25;
  };

  /**
   * Reserva `alto` puntos: si no caben, salta de página. `repiteTabla` vuelve a
   * pintar la cabecera de columnas, obligatorio cuando el salto ocurre en mitad
   * del detalle de líneas.
   */
  const asegura = (alto: number, repiteTabla = false): void => {
    if (y - alto >= Y_MINIMO) return;
    nuevaPagina();
    cabeceraContinuacion();
    if (repiteTabla) cabeceraTabla();
  };

  // --- primera página: emisor, título y datos de la factura ---
  nuevaPagina();
  if (conLogo) ops.push(opsLogo(MARGEN, y - 2, ANCHO_LOGO));
  let yIzq = y - (conLogo ? altoLogo(ANCHO_LOGO) : 0);
  if (!conLogo) {
    // La razón social identifica a quien factura: se parte, no se recorta.
    for (const l of envolver(cabeceraEmisor, 230, 14, true).slice(0, 3)) {
      texto(MARGEN, yIzq, l, 14, true);
      yIzq -= 18;
    }
  }
  const datosEmisor: string[] = [];
  if (conMarca) {
    // Bajo la marca, el titular en una línea pequeña (partida si no cabe): en la
    // factura el nombre, el NIF y la dirección son obligatorios (art. 6 del RD
    // 1619/2012) y en el presupuesto identifican a la parte del contrato.
    const titular = [
      data.issuer.companyName.trim() && `Titular: ${data.issuer.companyName.trim()}`,
      data.issuer.taxId.trim() && `NIF ${data.issuer.taxId.trim()}`,
      data.issuer.address.trim().replace(/\s*\r?\n\s*/g, ', '),
    ].filter(Boolean).join(' · ');
    for (const l of envolver(titular, 262, 7.75, false).slice(0, MAX_LINEAS_DIRECCION)) {
      texto(MARGEN, yIzq, l, 7.75, false, TINTA_2);
      yIzq -= 11;
    }
  } else {
    if (data.issuer.taxId) datosEmisor.push(`NIF: ${data.issuer.taxId}`);
    const dirEmisor = data.issuer.address ? envolver(data.issuer.address, 250, 8.5, false) : [];
    datosEmisor.push(...dirEmisor.slice(0, MAX_LINEAS_DIRECCION));
  }
  if (data.issuer.email) datosEmisor.push(data.issuer.email);
  if (data.issuer.phone) datosEmisor.push(`Tel.: ${data.issuer.phone}`);
  for (const l of datosEmisor) {
    texto(MARGEN, yIzq, truncar(l, 250, 8.5, false), 8.5, false, TINTA_2);
    yIzq -= 12;
  }

  textoDer(X_DERECHA, y, titulo, anchoTexto(titulo, 24, true) > 270 ? 16 : 24, true);
  let yDer = y - 22;
  textoDer(X_DERECHA, yDer, truncar(`Nº ${data.number}`, 220, 11, true), 11, true);
  yDer -= 16;
  const fechas: string[] = data.headerLines ? [...data.headerLines] : [];
  const expedicion = fmtFecha(data.issuedAt);
  if (!data.headerLines) {
    if (expedicion) fechas.push(`Fecha de expedición: ${expedicion}`);
    const operacion = fmtFecha(data.operationDate);
    if (operacion) fechas.push(`Fecha de operación: ${operacion}`);
    const vencimiento = fmtFecha(data.dueAt);
    if (vencimiento) fechas.push(`Vencimiento: ${vencimiento}`);
  }
  for (const l of fechas) {
    textoDer(X_DERECHA, yDer, truncar(l, 220, 8.5, false), 8.5, false, TINTA_2);
    yDer -= 12;
  }

  y = Math.min(yIzq, yDer) - 10;
  raya(MARGEN, X_DERECHA, y);
  y -= 24;

  // --- destinatario y periodo facturado ---
  texto(MARGEN, y, data.clientHeading ?? 'Facturar a', 8.5, false, TINTA_2);
  // Una factura puntual (un trabajo, un pago único) no tiene periodo: se imprime
  // su fecha, no «01/12/2026 – 01/12/2026».
  const puntual = data.periodEnd <= data.periodStart;
  const periodo = data.periodText ?? (puntual ? fmtFecha(data.periodStart) : `${fmtFecha(data.periodStart)} – ${fmtFecha(data.periodEnd)}`);
  // La fecha de expedición ya está en la cabecera: no se repite aquí.
  const conPeriodo = data.periodText !== undefined || !puntual || periodo !== expedicion;
  if (conPeriodo) textoDer(X_DERECHA, y, data.periodHeading ?? (puntual ? 'Fecha' : 'Periodo facturado'), 8.5, false, TINTA_2);
  yIzq = y - 17;
  yDer = y - 17;

  for (const l of envolver(data.client.name || '—', 300, 13, true).slice(0, 4)) {
    texto(MARGEN, yIzq, l, 13, true);
    yIzq -= 16;
  }
  const datosCliente = [
    ...(data.client.taxId ? [`NIF: ${data.client.taxId}`] : []),
    ...(data.client.address ? envolver(data.client.address, 300, 9.5, false).slice(0, MAX_LINEAS_DIRECCION) : []),
    // El país cierra el domicilio del destinatario, como en cualquier factura.
    ...(data.client.country ? [data.client.country] : []),
  ];
  for (const l of datosCliente) {
    texto(MARGEN, yIzq, truncar(l, 300, 9.5, false), 9.5, false, TINTA_2);
    yIzq -= 13;
  }

  if (conPeriodo) textoDer(X_DERECHA, yDer, truncar(periodo, 165, 9.5, false), 9.5);
  yDer -= 13;

  y = Math.min(yIzq, yDer) - 24;

  // --- tabla de líneas ---
  asegura(70);
  cabeceraTabla();
  const anchoConcepto = COL_CONCEPTO_FIN - MARGEN;
  // Un importe absurdo (o una cantidad con muchos dígitos) no puede invadir la
  // columna vecina: se recorta al ancho de su celda menos el aire lateral.
  const celda = (t: string, anchoColumna: number, negrita = false): string => truncar(t, anchoColumna - 8, 9.5, negrita);
  for (const linea of data.lines) {
    const partido = envolver(linea.label || '', anchoConcepto, 9.5, true);
    const concepto = partido.slice(0, MAX_LINEAS_CONCEPTO);
    if (partido.length > concepto.length) concepto[concepto.length - 1] = truncar(partido.slice(concepto.length - 1).join(' '), anchoConcepto, 9.5, true);
    asegura(concepto.length * 13 + 6, true);
    textoDer(COL_CANT_FIN, y, celda(fmtCantidad(linea.qty), COL_CANT_FIN - COL_CONCEPTO_FIN), 9.5);
    textoDer(COL_PRECIO_FIN, y, celda(fmtImporte(linea.unitCents, moneda), COL_PRECIO_FIN - COL_CANT_FIN), 9.5);
    textoDer(COL_IVA_FIN, y, celda(linea.taxRate == null ? '—' : `${fmtTipo(linea.taxRate)} %`, COL_IVA_FIN - COL_PRECIO_FIN), 9.5);
    textoDer(COL_IMPORTE_FIN, y, celda(fmtImporte(linea.amountCents, moneda), COL_IMPORTE_FIN - COL_IVA_FIN, true), 9.5, true);
    concepto.forEach((l, i) => {
      if (i > 0) y -= 13;
      texto(MARGEN, y, l, 9.5, true);
    });
    if (linea.description) {
      // La descripción va en gris bajo el concepto, sin ocupar las columnas de importes.
      for (const l of envolver(linea.description, anchoConcepto, 8.5, false).slice(0, 3)) {
        y -= 12;
        asegura(8, true);
        texto(MARGEN, y, l, 8.5, false, TINTA_2);
      }
    }
    raya(MARGEN, X_DERECHA, y - 9, RAYA, 0.5);
    y -= 25;
  }

  // --- totales (siempre juntos y en la última página) ---
  const filasTotales: { etiqueta: string; importe: number }[] = [
    { etiqueta: 'Base imponible', importe: data.subtotalCents },
  ];
  if (data.taxBreakdown.length > 0) {
    for (const t of data.taxBreakdown) {
      filasTotales.push({
        etiqueta: `IVA ${fmtTipo(t.rate)} % sobre ${fmtImporte(t.base_cents, moneda)}`,
        importe: t.quota_cents,
      });
    }
  } else if (data.taxCents !== 0) {
    filasTotales.push({ etiqueta: 'IVA', importe: data.taxCents });
  }
  // El IRPF retenido resta del total, así que se imprime con el signo cambiado.
  if (data.irpfCents !== 0) {
    // Con varios tipos de retención en la misma factura, el «tipo» de cabecera es
    // solo el efectivo redondeado y no reproduce el importe: mejor no imprimirlo
    // que imprimir un porcentaje que no cuadra al recalcularlo.
    filasTotales.push({
      etiqueta: data.irpfMixed ? 'Retención IRPF' : `Retención IRPF ${fmtTipo(data.irpfRate)} %`,
      importe: -data.irpfCents,
    });
  }

  // --- bloques finales de texto libre ---
  const banco: string[] = [];
  // Los datos bancarios se envuelven igual que el resto de bloques: un nombre de
  // banco largo, o un IBAN tecleado sin espacios, se salía del papel por la derecha.
  const anadeBanco = (texto: string): void => {
    for (const l of envolver(texto, ANCHO_UTIL - AIRE_CAJA * 2, 9.5, true)) banco.push(l);
  };
  if (data.bank.holder) anadeBanco(`Titular de la cuenta: ${data.bank.holder}`);
  if (data.bank.bankName) anadeBanco(`Banco: ${data.bank.bankName}`);
  if (data.bank.iban) anadeBanco(`IBAN: ${data.bank.iban}`);
  if (data.bank.bic) anadeBanco(`BIC/SWIFT: ${data.bank.bic}`);
  if (data.bank.concept) anadeBanco(`Concepto de la transferencia: ${data.bank.concept}`);
  const bloques: { rotulo: string; lineas: string[] }[] = [
    ...(data.extraBlocks ?? []).map((b) => ({ rotulo: b.rotulo, lineas: envolver(b.texto, ANCHO_UTIL, 9, false) })),
    { rotulo: 'Menciones legales', lineas: data.legalMentions ? envolver(data.legalMentions, ANCHO_UTIL, 9, false) : [] },
    { rotulo: 'Observaciones', lineas: data.notes ? envolver(data.notes, ANCHO_UTIL, 9, false) : [] },
    { rotulo: 'Forma de pago', lineas: data.paymentMethod ? envolver(data.paymentMethod, ANCHO_UTIL, 9, false) : [] },
  ].filter((b) => b.lineas.length > 0);

  // Tienen que coincidir EXACTAMENTE con lo que cada bloque baja el cursor: si
  // se quedan cortos, la reserva no alcanza y las menciones legales se van solas
  // a una página siguiente dejando los totales huérfanos en la anterior.
  const altoTotales = 8 + filasTotales.length * FILA_TOTALES + ALTO_TOTAL + 28;
  const altoBanco = banco.length > 0 ? AIRE_CAJA * 2 + 16 + banco.length * 14 + 22 : 0;
  const altoBloques = altoBanco + bloques.reduce((suma, b) => suma + 24 + b.lineas.length * 13, 0);
  // Los totales tienen que quedar en la última página, así que el cierre entero
  // (totales + menciones) salta de página junto si no cabe donde acabó el detalle.
  // Sólo si ni en una hoja completa cabe se deja fluir bloque a bloque.
  const cabeEnUnaHoja = altoTotales + altoBloques <= Y_INICIO - 38 - Y_MINIMO;
  asegura(cabeEnUnaHoja ? altoTotales + altoBloques : altoTotales);

  y -= 8;
  for (const fila of filasTotales) {
    // El importe manda: se recorta la etiqueta (el desglose lleva la base dentro)
    // con lo que sobre, nunca la cifra.
    const izquierda = X_TOTALES + AIRE_TOTAL;
    const derecha = X_DERECHA - AIRE_TOTAL;
    const importe = truncar(fmtImporte(fila.importe, moneda), derecha - izquierda, 9.5, false);
    const hueco = derecha - izquierda - anchoTexto(importe, 9.5, false) - 10;
    texto(izquierda, y, truncar(fila.etiqueta, hueco, 9.5, false), 9.5, false, TINTA_2);
    textoDer(derecha, y, importe, 9.5);
    y -= FILA_TOTALES;
  }
  // El recuadro empieza por debajo de la última fila: nunca tapa la cuota del IVA.
  y -= ALTO_TOTAL - 8;
  caja(X_TOTALES, y, X_DERECHA - X_TOTALES, ALTO_TOTAL, TINTA);
  texto(X_TOTALES + AIRE_TOTAL, y + 12, truncar(data.totalLabel ?? 'Total', 100, 12, true), 12, true, BLANCO);
  textoDer(X_DERECHA - AIRE_TOTAL, y + 11.5, truncar(fmtImporte(data.totalCents, moneda), 130, 15, true), 15, true, BLANCO);
  y -= 36;

  for (const b of bloques) {
    asegura(24 + Math.min(b.lineas.length, 3) * 13);
    texto(MARGEN, y, b.rotulo, 9.5, true);
    y -= 14;
    b.lineas.forEach((l, i) => {
      // Las tres últimas líneas pasan juntas: una sola no abre una página.
      const quedan = b.lineas.length - i;
      asegura(quedan <= 3 ? 13 * quedan : 13);
      texto(MARGEN, y, l, 9, false, TINTA_2);
      y -= 13;
    });
    y -= 10;
  }

  // Los datos para pagar cierran la factura en su propio recuadro.
  if (banco.length > 0) {
    const alto = altoBanco - 22;
    asegura(alto);
    y += 8;
    caja(MARGEN, y - alto, ANCHO_UTIL, alto, POZO);
    let cy = y - AIRE_CAJA - 8;
    texto(MARGEN + AIRE_CAJA, cy, 'Datos bancarios', 8.5, false, TINTA_2);
    cy -= 16;
    for (const l of banco) {
      texto(MARGEN + AIRE_CAJA, cy, l, 9.5, l.startsWith('IBAN: '));
      cy -= 14;
    }
    y -= alto + 14;
  }

  // --- pie de página (al final: hasta ahora no se sabía el total de páginas) ---
  paginas.forEach((p, i) => {
    ops = p;
    const paginado = `Página ${i + 1} de ${paginas.length}`;
    raya(MARGEN, X_DERECHA, 58);
    texto(MARGEN, 44, truncar(data.footer || '', ANCHO_UTIL - anchoTexto(paginado, 7.5, false) - 20, 7.5, false), 7.5, false, TINTA_2);
    textoDer(X_DERECHA, 44, paginado, 7.5, false, TINTA_2);
  });

  return serializarPdf(paginas, { titulo: `${titulo} ${data.number}`, autor: cabeceraEmisor, creado: data.issuedAt });
}
