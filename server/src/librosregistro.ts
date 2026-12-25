/**
 * Libros registro de facturas emitidas y recibidas, en el Excel oficial de la
 * Agencia Tributaria (encargo de Finanzas n.º 4). El asesor lo importa en los
 * modelos 303 y 130.
 *
 * - Libro unificado de IVA e IRPF (tipo «T»): hojas EXPEDIDAS_INGRESOS y
 *   RECIBIDAS_GASTOS, con las tres filas de cabecera de la plantilla oficial de 2026.
 * - Siempre desde el 1 de enero hasta el final del trimestre: la Agencia no admite
 *   un trimestre suelto.
 * - Los números de validación («val.») son los del diseño oficial (LSI.xlsx).
 * - Solo lee. No corrige nada: lo que hay que mirar sale en `comprobaciones`.
 *
 * El fichero lleva los datos fiscales del titular y de los clientes: solo viaja en
 * la descarga y en el paquete anual de seis años, nunca en un registro ni en la auditoría.
 */
import { getBillingProfile } from './company';
import { normalizeCountry, PREFIJO_NIF_IVA } from './countries';
import { getInvoice, getSetting, negocioAll, setSetting } from './db';
import { anioMadrid, diaMadrid, finDeTrimestre, inicioDiaMadrid, Trimestre, trimestreDe } from './fechamadrid';
import { CategoriaGasto, GastoRow, GastoVista, gastosApuntados } from './gastos';
import { FacturaDelLibro, facturasDelLibro } from './libroregistro';
import { normalizarNif } from './nif';
import { InvoiceRow, RectifyCause, TaxBreakdownEntry, VatRegime } from './types';
import { Celda, columna, escribirXlsx, HojaXlsx } from './xlsx';

// ---------- actividad ----------

/** Actividad a la que se imputa cada asiento (val. 16). Vacía hasta que la confirme el asesor. */
export interface Actividad {
  codigo: string;
  tipo: string;
  epigrafe: string;
}
const AJUSTE_ACTIVIDAD = 'billing.actividad';

export function getActividad(): Actividad {
  try {
    const v = JSON.parse(getSetting(AJUSTE_ACTIVIDAD) ?? '{}') as Partial<Actividad>;
    return { codigo: v.codigo ?? '', tipo: v.tipo ?? '', epigrafe: v.epigrafe ?? '' };
  } catch {
    return { codigo: '', tipo: '', epigrafe: '' };
  }
}

export const setActividad = (a: Actividad): void => setSetting(AJUSTE_ACTIVIDAD, a.codigo ? JSON.stringify(a) : null);

// ---------- tipos ----------

export interface Sumas {
  baseCents: number;
  ivaCents: number;
  retencionCents: number;
  totalCents: number;
}

export type ClaveComprobacion =
  | 'actividad'
  | 'nif_cliente'
  | 'nif_proveedor'
  | 'numero_anulado'
  | 'numero_sin_factura'
  | 'moneda'
  | 'exento_otros'
  | 'tipo_iva'
  | 'cuota'
  | 'sin_pdf'
  | 'trimestre_anterior'
  | 'sumas';

export interface Comprobacion {
  clave: ClaveComprobacion;
  detalle: string;
  /** El caso concreto, para enlazarlo. Null si es de todo el libro. */
  factura: { id: string; workspaceId: string } | null;
  gasto: string | null;
}

interface Fila {
  trimestre: Trimestre;
  celdas: Celda[];
  sumas: Sumas;
}

export interface LibrosRegistro {
  anio: number;
  trimestre: Trimestre;
  emitidas: Fila[];
  recibidas: Fila[];
  comprobaciones: Comprobacion[];
}

// ---------- piezas comunes ----------

const importe = (cents: number): Celda => ({ importe: cents / 100 });
const porcentaje = (n: number): Celda => ({ importe: n });
const redondeo = (n: number): number => Math.sign(n) * Math.round(Math.abs(n)) || 0;
const cuotaDe = (base: number, tipo: number): number => redondeo((base * tipo) / 100);
const eur = (cents: number): string => `${(cents / 100).toFixed(2).replace('.', ',')} €`;

/**
 * Identificación de la otra parte (val. 2): tipo, país y número. `intracomunitaria`:
 * la operación exige NIF-IVA, así que al número se le pone su prefijo si falta.
 */
function identificacion(nif: string | null, pais: string | null, intracomunitaria: boolean): [string, string, string] {
  const p = normalizeCountry(pais);
  const n = normalizarNif(nif ?? '');
  if (!n) return ['', '', ''];
  if (p === 'ES') return ['', '', n.slice(0, 20)];
  const prefijo = PREFIJO_NIF_IVA[p];
  if (prefijo && (n.startsWith(prefijo) || intracomunitaria)) return ['02', '', (n.startsWith(prefijo) ? n : prefijo + n).slice(0, 20)];
  return ['04', p, n.slice(0, 20)];
}

const celdasActividad = (a: Actividad): Celda[] => [a.codigo, a.tipo, a.epigrafe];
const vacias = (n: number): Celda[] => Array.from({ length: n }, () => null);

const sumar = (filas: Fila[]): Sumas =>
  filas.reduce(
    (t, { sumas: s }) => ({
      baseCents: t.baseCents + s.baseCents,
      ivaCents: t.ivaCents + s.ivaCents,
      retencionCents: t.retencionCents + s.retencionCents,
      totalCents: t.totalCents + s.totalCents,
    }),
    { baseCents: 0, ivaCents: 0, retencionCents: 0, totalCents: 0 },
  );

// ---------- emitidas ----------

/** Calificación y exención de cada régimen (val. 19 y 20). */
const REGIMEN: Record<VatRegime, { calificacion: string; exencion: string }> = {
  general: { calificacion: 'S1', exencion: '' },
  recargo_equivalencia: { calificacion: 'S1', exencion: '' },
  inversion_sujeto_pasivo: { calificacion: 'S2', exencion: '' },
  no_sujeto: { calificacion: 'N2', exencion: '' },
  exento_export_art21: { calificacion: '', exencion: 'E2' },
  exento_intracom_art25: { calificacion: '', exencion: 'E5' },
  exento_otros: { calificacion: '', exencion: 'E6' },
};
/** Tipos de IVA que admite el libro en una operación sujeta y no exenta (val. 39). */
const TIPOS_IVA = new Set([4, 10, 21]);

const diaDeOperacion = (f: InvoiceRow): string => diaMadrid(f.operation_date ?? f.issued_at!);
/**
 * Día que decide el ejercicio y el periodo: el de la operación o, si falta, el de
 * expedición (val. 11). Una rectificativa va al periodo en que se rectifica (art.
 * 89.cinco de la Ley del IVA), nunca al de la factura que corrige: ese trimestre
 * puede estar ya declarado.
 */
export const diaDeImputacion = (f: InvoiceRow): string => (f.invoice_type === 'rectificativa' ? diaMadrid(f.issued_at!) : diaDeOperacion(f));

export function tipoDeRectificativa(f: InvoiceRow): RectifyCause | 'R5' {
  const original = f.rectifies_invoice_id ? getInvoice(f.rectifies_invoice_id) : undefined;
  return original?.invoice_type === 'simplificada' ? 'R5' : (f.rectify_cause ?? 'R1');
}

const tipoDeFactura = (f: InvoiceRow): string => (f.invoice_type === 'rectificativa' ? tipoDeRectificativa(f) : f.invoice_type === 'simplificada' ? 'F2' : 'F1');

/** Un tipo de IVA por fila. Sin desglose guardado (facturas antiguas), una con los totales. */
function desglose(f: InvoiceRow): TaxBreakdownEntry[] {
  try {
    const v = JSON.parse(f.tax_breakdown) as TaxBreakdownEntry[];
    if (Array.isArray(v) && v.length > 0) return v;
  } catch {
    /* desglose ilegible: valen los totales */
  }
  return [{ rate: f.tax_cents === 0 ? 0 : f.tax_rate, base_cents: f.subtotal_cents, quota_cents: f.tax_cents }];
}

/** Serie y número (20 caracteres cada uno): entero en «Número» y, si no cabe, partido por el último guion. */
function serieYNumero(numero: string): [string, string] {
  if (numero.length <= 20) return ['', numero];
  const corte = numero.lastIndexOf('-');
  return [numero.slice(0, corte).slice(0, 20), numero.slice(corte + 1).slice(0, 20)];
}

function filasDeFactura(f: FacturaDelLibro, actividad: Actividad): Fila[] {
  const operacion = diaDeOperacion(f);
  const imputacion = diaDeImputacion(f);
  const expedicion = diaMadrid(f.issued_at!);
  const trimestre = trimestreDe(imputacion);
  const tipo = tipoDeFactura(f);
  const { calificacion, exencion } = REGIMEN[f.vat_regime] ?? REGIMEN.general;
  const [tipoId, pais, id] = identificacion(f.client_tax_id, f.client_country, exencion === 'E5');
  const sinDestinatario = !id && (tipo === 'F2' || tipo === 'R5');
  return desglose(f).map((d, i) => {
    const recargo = d.re_cents ?? 0;
    const total = d.base_cents + d.quota_cents + recargo;
    const retencion = i === 0 ? f.irpf_cents : 0;
    return {
      trimestre,
      sumas: { baseCents: d.base_cents, ivaCents: d.quota_cents + recargo, retencionCents: retencion, totalCents: total },
      celdas: [
        { n: Number(imputacion.slice(0, 4)) },
        `${trimestre}T`,
        ...celdasActividad(actividad),
        tipo,
        'I01',
        importe(d.base_cents),
        { dia: expedicion },
        operacion === expedicion ? null : { dia: operacion },
        ...serieYNumero(f.number ?? ''),
        null,
        tipoId,
        pais,
        id,
        sinDestinatario ? 'VENTAS A CONSUMIDOR FINAL' : (f.client_name ?? f.workspace_name ?? '').trim().slice(0, 40),
        exencion === 'E2' ? '02' : '01',
        calificacion,
        exencion,
        importe(total),
        importe(d.base_cents),
        porcentaje(d.rate),
        importe(d.quota_cents),
        d.re_rate === undefined ? null : porcentaje(d.re_rate),
        d.re_rate === undefined ? null : importe(recargo),
        ...vacias(4),
        retencion === 0 ? null : porcentaje(f.irpf_rate),
        retencion === 0 ? null : importe(retencion),
        ...vacias(3),
        f.id.slice(0, 40),
      ],
    };
  });
}

// ---------- recibidas ----------

/** Concepto de gasto de cada categoría (val. 11). El alquiler de un local va por su retención. */
const CONCEPTO: Record<CategoriaGasto, string> = {
  dominio: 'G22',
  correo: 'G22',
  alojamiento: 'G22',
  alojamiento_maquetas: 'G22',
  ia: 'G22',
  whatsapp: 'G22',
  captacion: 'G22',
  otros: 'G22',
  cobro: 'G24',
  autonomos: 'G45',
  asesoria: 'G19',
};
/** Tipo con el que se autoliquida la inversión del sujeto pasivo de un servicio. */
const TIPO_INVERSION = 21;

/** Día de recepción: cuando se apunta, nunca antes de la expedición (val. 19). */
function diaDeRecepcion(g: GastoRow): string {
  const apuntado = diaMadrid(g.apuntado_at);
  return apuntado < g.fecha ? g.fecha : apuntado;
}
const trimestreCompleto = (dia: string): string => `${dia.slice(0, 4)}-${trimestreDe(dia)}`;

/** Los del año que constan: un gasto y su anulación en el mismo trimestre se quitan los dos. */
function gastosQueConstan(anio: number, fin: string): GastoVista[] {
  const filas = gastosApuntados(inicioDiaMadrid(anio, 1, 1), inicioDiaMadrid(anio + 1, 1, 1));
  const porId = new Map(filas.map((g) => [g.id, g]));
  const seCompensa = (g: GastoVista): boolean => {
    const otra = porId.get(g.anula_id ?? g.anulado_por ?? '');
    return !!otra && trimestreCompleto(diaDeRecepcion(otra)) === trimestreCompleto(diaDeRecepcion(g));
  };
  return filas.filter((g) => {
    const dia = diaDeRecepcion(g);
    return dia.startsWith(`${anio}-`) && dia <= fin && !seCompensa(g);
  });
}

interface IvaGasto {
  tipo: number;
  cuotaCents: number;
  clave: string;
  inversion: boolean;
}

/** IVA del asiento: en la inversión del sujeto pasivo se calcula aquí, porque la factura llega sin él. */
function ivaDelGasto(g: GastoRow): IvaGasto {
  if (g.clase !== 'inversion_sujeto_pasivo') return { tipo: g.tipo_iva, cuotaCents: g.cuota_iva_cents, clave: '01', inversion: false };
  const intracomunitario = !!PREFIJO_NIF_IVA[normalizeCountry(g.pais)];
  return { tipo: TIPO_INVERSION, cuotaCents: cuotaDe(g.base_cents, TIPO_INVERSION), clave: intracomunitario ? '09' : '01', inversion: !intracomunitario };
}

function filaDeGasto(g: GastoVista, numero: string, actividad: Actividad): Fila {
  const recepcion = diaDeRecepcion(g);
  const trimestre = trimestreDe(recepcion);
  // La cuota de autónomos no lleva factura: es un justificante contable (F6). «SF» no vale: el
  // servicio de validación de la Agencia lo reserva, en el libro unificado, para el ajuste de la prorrata.
  const justificante = g.categoria === 'autonomos';
  const iva = ivaDelGasto(g);
  const [tipoId, pais, id] = identificacion(g.nif, g.pais, iva.clave === '09');
  const total = g.clase === 'inversion_sujeto_pasivo' ? g.base_cents : g.base_cents + iva.cuotaCents;
  const deducible = g.clase !== 'no_deducible';
  return {
    trimestre,
    sumas: { baseCents: g.base_cents, ivaCents: iva.cuotaCents, retencionCents: g.retencion_cents, totalCents: total },
    celdas: [
      { n: Number(recepcion.slice(0, 4)) },
      `${trimestre}T`,
      ...celdasActividad(actividad),
      justificante ? 'F6' : g.base_cents < 0 ? 'R4' : 'F1',
      deducible ? (g.retencion_clase === 'alquiler' ? 'G12' : CONCEPTO[g.categoria]) : null,
      deducible ? importe(g.base_cents) : null,
      { dia: g.fecha },
      null,
      g.numero_factura.slice(0, 40),
      null,
      { dia: recepcion },
      numero,
      null,
      tipoId,
      pais,
      id,
      g.proveedor.slice(0, 40),
      iva.clave,
      'N',
      iva.inversion ? 'S' : 'N',
      'N',
      null,
      null,
      importe(total),
      importe(g.base_cents),
      ...(justificante ? vacias(3) : [porcentaje(iva.tipo), importe(iva.cuotaCents), importe(redondeo((iva.cuotaCents * g.deducible_pct) / 100))]),
      ...vacias(6),
      g.retencion_cents === 0 ? null : porcentaje(g.retencion_pct),
      g.retencion_cents === 0 ? null : importe(g.retencion_cents),
      ...vacias(3),
      g.id.slice(0, 40),
    ],
  };
}

/**
 * Número de recepción: correlativo por año y por orden de apunte. Las filas de una
 * misma factura (una por tipo de IVA o por cliente) llevan el mismo.
 */
function numerosDeRecepcion(gastos: GastoVista[]): Map<string, string> {
  const numeros = new Map<string, string>();
  const facturas = new Map<string, string>();
  let recibidas = 0;
  for (const g of gastos) {
    const factura = g.numero_factura ? JSON.stringify([g.nif || g.proveedor, g.numero_factura, g.fecha, g.anula_id !== null, trimestreCompleto(diaDeRecepcion(g))]) : g.id;
    let numero = facturas.get(factura);
    if (!numero) facturas.set(factura, (numero = String(++recibidas)));
    numeros.set(g.id, numero);
  }
  return numeros;
}

// ---------- comprobaciones ----------

const deFactura = (clave: ClaveComprobacion, f: InvoiceRow, detalle: string): Comprobacion => ({ clave, detalle, factura: { id: f.id, workspaceId: f.workspace_id }, gasto: null });
const deGasto = (clave: ClaveComprobacion, g: GastoRow, detalle: string): Comprobacion => ({ clave, detalle, factura: null, gasto: g.id });
const nombreGasto = (g: GastoRow): string => `${g.proveedor}${g.numero_factura ? `, factura ${g.numero_factura}` : ''}`;

function comprobarFactura(f: FacturaDelLibro): Comprobacion[] {
  const r: Comprobacion[] = [];
  const numero = f.number ?? f.id;
  if (!f.client_tax_id?.trim() && tipoDeFactura(f) !== 'F2' && tipoDeFactura(f) !== 'R5') r.push(deFactura('nif_cliente', f, `Falta el NIF del cliente en la factura ${numero}.`));
  if (f.vat_regime === 'exento_otros') r.push(deFactura('exento_otros', f, `La factura ${numero} está exenta por «otros motivos». Confirma la causa con el asesor.`));
  const sujeta = REGIMEN[f.vat_regime]?.calificacion === 'S1';
  for (const d of desglose(f)) {
    if (sujeta && !TIPOS_IVA.has(d.rate)) r.push(deFactura('tipo_iva', f, `La factura ${numero} lleva un IVA del ${d.rate} %, que el libro no admite en el régimen general.`));
    if (Math.abs(d.quota_cents - cuotaDe(d.base_cents, d.rate)) > 1) {
      r.push(deFactura('cuota', f, `En la factura ${numero}, el ${d.rate} % de ${eur(d.base_cents)} no da ${eur(d.quota_cents)}.`));
    }
  }
  return r;
}

function comprobarGasto(g: GastoVista): Comprobacion[] {
  const r: Comprobacion[] = [];
  const nombre = nombreGasto(g);
  const iva = ivaDelGasto(g);
  if (!g.nif && iva.cuotaCents !== 0 && g.deducible_pct > 0) r.push(deGasto('nif_proveedor', g, `Falta el NIF del proveedor (${nombre}) y el gasto tiene IVA deducible.`));
  if (Math.abs(iva.cuotaCents - cuotaDe(g.base_cents, iva.tipo)) > 1) {
    r.push(deGasto('cuota', g, `En ${nombre}, el ${iva.tipo} % de ${eur(g.base_cents)} no da ${eur(iva.cuotaCents)}.`));
  }
  if (!g.pdf_sha256 && !g.anula_id && !g.anulado_por) r.push(deGasto('sin_pdf', g, `Falta el PDF de ${nombre}.`));
  if (!g.anula_id && trimestreCompleto(g.fecha) !== trimestreCompleto(diaDeRecepcion(g))) {
    r.push(deGasto('trimestre_anterior', g, `${nombre} es de un trimestre anterior y se registró en el ${trimestreDe(diaDeRecepcion(g))}T.`));
  }
  return r;
}

/** Números que faltan en las series del año, y las anuladas que explican el suyo. */
function comprobarNumeracion(expedidas: FacturaDelLibro[], anio: number, fin: string): Comprobacion[] {
  const r: Comprobacion[] = [];
  const delAnio = expedidas.filter((f) => f.number && anioMadrid(f.issued_at!) === anio && diaMadrid(f.issued_at!) <= fin);
  const series = new Map<string, Set<number>>();
  for (const f of delAnio) {
    const m = /^(.*?)(\d+)$/.exec(f.number!)!;
    const serie = series.get(m[1]) ?? new Set<number>();
    series.set(m[1], serie.add(Number(m[2])));
    if (f.status === 'void') r.push(deFactura('numero_anulado', f, `La factura ${f.number} está anulada: no suma y explica el hueco de su número.`));
  }
  for (const [prefijo, numeros] of series) {
    const ancho = delAnio.find((f) => f.number!.startsWith(prefijo))!.number!.length - prefijo.length;
    const ultimo = Math.max(...numeros);
    for (let n = 1; n < ultimo; n++) {
      if (!numeros.has(n)) r.push({ clave: 'numero_sin_factura', detalle: `No consta ninguna factura con el número ${prefijo}${String(n).padStart(ancho, '0')}.`, factura: null, gasto: null });
    }
  }
  return r;
}

// ---------- libro ----------

const enEuros = (f: InvoiceRow): boolean => f.currency.toUpperCase() === 'EUR';

/** El libro del año hasta el final del trimestre, con lo que conviene revisar antes de descargarlo. */
export function librosRegistro(anio: number, trimestre: Trimestre): LibrosRegistro {
  const fin = finDeTrimestre(anio, trimestre);
  const actividad = getActividad();
  const expedidas = facturasDelLibro();
  const delPeriodo = expedidas.filter((f) => {
    const dia = diaDeImputacion(f);
    return f.status !== 'void' && dia.startsWith(`${anio}-`) && dia <= fin;
  });
  const facturas = delPeriodo.filter(enEuros);
  const gastos = gastosQueConstan(anio, fin);
  const numeros = numerosDeRecepcion(gastos);
  const emitidas = facturas.flatMap((f) => filasDeFactura(f, actividad));
  const recibidas = gastos.map((g) => filaDeGasto(g, numeros.get(g.id)!, actividad));

  const comprobaciones: Comprobacion[] = [];
  if (!actividad.codigo) comprobaciones.push({ clave: 'actividad', detalle: 'Falta la actividad (código, tipo y epígrafe). Indícala en Skyway, en Contabilidad → Ajustes.', factura: null, gasto: null });
  comprobaciones.push(
    ...comprobarNumeracion(expedidas, anio, fin),
    ...delPeriodo.filter((f) => !enEuros(f)).map((f) => deFactura('moneda', f, `La factura ${f.number ?? f.id} está en ${f.currency.toUpperCase()} y no entra en el libro.`)),
    ...facturas.flatMap(comprobarFactura),
    ...gastos.flatMap(comprobarGasto),
  );
  // Las filas deben sumar lo mismo que las facturas y los gastos de los que salen (el resumen de Contabilidad).
  const cuadra = (filas: Fila[], base: number, aPagar: number): boolean => {
    const s = sumar(filas);
    return s.baseCents === base && s.totalCents - s.retencionCents === aPagar;
  };
  const total = <T>(lista: T[], valor: (x: T) => number): number => lista.reduce((t, x) => t + valor(x), 0);
  if (!cuadra(emitidas, total(facturas, (f) => f.subtotal_cents), total(facturas, (f) => f.total_cents))) {
    comprobaciones.push({ clave: 'sumas', detalle: 'La hoja de emitidas no suma lo mismo que las facturas de Contabilidad.', factura: null, gasto: null });
  }
  if (!cuadra(recibidas, total(gastos, (g) => g.base_cents), total(gastos, (g) => g.base_cents + g.cuota_iva_cents - g.retencion_cents))) {
    comprobaciones.push({ clave: 'sumas', detalle: 'La hoja de recibidas no suma lo mismo que los gastos registrados.', factura: null, gasto: null });
  }
  return { anio, trimestre, emitidas, recibidas, comprobaciones };
}

/** Sumas de cada hoja: por trimestre y en total. */
export function sumasDelLibro(filas: Fila[], hasta: Trimestre): { filas: number; total: Sumas; trimestres: ({ trimestre: number } & Sumas)[] } {
  return {
    filas: filas.length,
    total: sumar(filas),
    trimestres: Array.from({ length: hasta }, (_, i) => ({ trimestre: i + 1, ...sumar(filas.filter((f) => f.trimestre === i + 1)) })),
  };
}

// ---------- Excel ----------

/** Cabecera de la plantilla oficial: título, subtítulos (si es un grupo) y formato de cada columna. */
type Grupo = [titulo: string, columnas: [subtitulo: string, formato: string][]];
const T = (n: number): string => `Alfanumérico (${n})`;
const FECHA = 'Fecha(dd/mm/yyyy)';
const IMPORTE = 'Decimal(12,2)';
const TIPO = 'Decimal(4,2)';
const suelta = (titulo: string, formato: string): Grupo => [titulo, [['', formato]]];
const AUTOLIQUIDACION: Grupo = ['Autoliquidación', [['Ejercicio', 'Decimal (4,0)'], ['Periodo', T(2)]]];
const ACTIVIDAD: Grupo = ['Actividad', [['Código', T(1)], ['Tipo', T(2)], ['Grupo o Epígrafe del IAE', T(4)]]];
const IDENTIFICACION: Grupo[1] = [['Tipo', T(2)], ['Código País', T(2)], ['Identificación', T(20)]];
const CAJA: Grupo[1] = [['Fecha', FECHA], ['Importe', IMPORTE], ['Medio Utilizado', T(2)], ['Identificación Medio Utilizado', T(34)]];
const CAJA_TITULO = '(Operación Criterio de Caja de IVA y/o artículo 7.2.1º de Reglamento del IRPF)';
const FINAL: Grupo[] = [
  suelta('Tipo Retención\ndel IRPF', TIPO),
  suelta('Importe Retenido\ndel IRPF', IMPORTE),
  suelta('Registro Acuerdo Facturación', T(15)),
  ['Inmueble', [['Situación', T(1)], ['Referencia Catastral', T(20)]]],
  suelta('Referencia Externa', T(40)),
];

const COLUMNAS_EMITIDAS: Grupo[] = [
  AUTOLIQUIDACION,
  ACTIVIDAD,
  suelta('Tipo de Factura', T(2)),
  suelta('Concepto de\nIngreso', T(3)),
  suelta('Ingreso Computable', IMPORTE),
  suelta('Fecha\nExpedición', FECHA),
  suelta('Fecha\nOperación', FECHA),
  ['Identificación de la Factura', [['Serie', T(20)], ['Número', T(20)], ['Número-Final', T(20)]]],
  ['NIF Destinatario', IDENTIFICACION],
  suelta('Nombre\nDestinatario', T(40)),
  suelta('Clave de Operación', T(2)),
  suelta('Calificación de la Operación', T(2)),
  suelta('Operación\nExenta', T(2)),
  suelta('Total\nFactura', IMPORTE),
  suelta('Base\nImponible', IMPORTE),
  suelta('Tipo\nde IVA', TIPO),
  suelta('Cuota IVA\nRepercutida', IMPORTE),
  suelta('Tipo de\nRecargo Eq.', TIPO),
  suelta('Cuota Recargo Eq.', IMPORTE),
  [`Cobro ${CAJA_TITULO}`, CAJA],
  ...FINAL,
];

const COLUMNAS_RECIBIDAS: Grupo[] = [
  AUTOLIQUIDACION,
  ACTIVIDAD,
  suelta('Tipo de Factura', T(2)),
  suelta('Concepto de\nGasto', T(3)),
  suelta('Gasto Deducible', IMPORTE),
  suelta('Fecha\nExpedición', FECHA),
  suelta('Fecha\nOperación', FECHA),
  ['Identificación Factura del Expedidor', [['(Serie-Número)', T(40)], ['Número-Final', T(20)]]],
  suelta('Fecha\nRecepción', FECHA),
  suelta('Número\nRecepción', T(20)),
  suelta('Número\nRecepción Final', T(20)),
  ['NIF Expedidor', IDENTIFICACION],
  suelta('Nombre\nExpedidor', T(40)),
  suelta('Clave de\nOperación', T(2)),
  suelta('Bien de Inversión', T(1)),
  suelta('Inversión del Sujeto Pasivo', T(1)),
  suelta('Deducible en Periodo Posterior', T(1)),
  ['Periodo Deducción', [['Ejercicio', 'Decimal (4,0)'], ['Periodo', T(2)]]],
  suelta('Total\nFactura', IMPORTE),
  suelta('Base\nImponible', IMPORTE),
  suelta('Tipo\nde IVA', TIPO),
  suelta('Cuota IVA\nSoportado', IMPORTE),
  suelta('Cuota Deducible', IMPORTE),
  suelta('Tipo de\nRecargo Eq.', TIPO),
  suelta('Cuota\nRecargo Eq.', IMPORTE),
  [`Pago ${CAJA_TITULO}`, CAJA],
  ...FINAL,
];

function hoja(nombre: string, grupos: Grupo[], filas: Fila[]): HojaXlsx {
  const cabecera: [Celda[], Celda[], Celda[]] = [[], [], []];
  const combinadas: string[] = [];
  for (const [titulo, columnas] of grupos) {
    const desde = cabecera[0].length;
    for (const [subtitulo, formato] of columnas) {
      cabecera[0].push(cabecera[0].length === desde ? titulo : null);
      cabecera[1].push(subtitulo);
      cabecera[2].push(formato);
    }
    combinadas.push(columnas.length > 1 ? `${columna(desde)}1:${columna(desde + columnas.length - 1)}1` : `${columna(desde)}1:${columna(desde)}2`);
  }
  return { nombre, cabecera: 3, combinadas, filas: [...cabecera, ...filas.map((f) => f.celdas)] };
}

export const libroXlsx = (l: LibrosRegistro): Promise<Buffer> =>
  escribirXlsx([hoja('EXPEDIDAS_INGRESOS', COLUMNAS_EMITIDAS, l.emitidas), hoja('RECIBIDAS_GASTOS', COLUMNAS_RECIBIDAS, l.recibidas)]);

/** Nombre que pide la Agencia: ejercicio, NIF, «T» (libros unificados) y nombre. */
export function nombreDelLibro(anio: number): string {
  const p = getBillingProfile();
  const nombre = p.companyName.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${anio}${normalizarNif(p.taxId)}T${nombre}.xlsx`;
}
