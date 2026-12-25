import { coincide } from '../../busqueda';
import { Columna } from '../../orden';
import { CorreoAjustes } from '../../plataforma';
import { AccountingInvoice, AccountingSummary, AccountingTotals, BillingProfileResponse, InvoiceStatus, InvoiceType } from '../../types';
import { Tone } from '../../utils';

/*
 * Lógica de «Contabilidad» sin interfaz: pestañas y anclas de la URL, estado
 * visible de una factura, filtros, orden de los cobros y la lista «Para hacer».
 * Vive aparte de los componentes para poder probarla sin navegador
 * (`web/test/contabilidad.test.ts`).
 */

// ---------- Datos que añade la API de contabilidad ----------

/** Factura del listado de contabilidad, con el vencimiento ya calculado por el servidor. */
export interface FacturaContable extends AccountingInvoice {
  /** Nombre congelado al emitir: lo que queda si la cuenta ya no existe. */
  client_name?: string | null;
  due_at?: number | null;
  /** Vencimiento que cuenta (también en facturas anteriores a `due_at`); null en un borrador. */
  effective_due_at?: number | null;
  /** Emitida, sin cobrar, con importe a cobrar y fuera de plazo. */
  overdue?: boolean;
  /** Lo que queda por cobrar tras sus rectificativas. */
  pending_cents?: number;
  created_at?: number;
}

/**
 * Lo que puede haber pagado el cliente de una factura emitida. Rectificada, hay dos
 * importes: lo pendiente, que es lo que se le pide y se propone, y el total, si pagó
 * antes de la corrección. Sin nada pendiente, solo cabe el total.
 */
export function importesDeCobro(inv: { invoice_type: InvoiceType; total_cents: number; pending_cents?: number }): number[] {
  const { total_cents: total, pending_cents: pendiente } = inv;
  if (pendiente === undefined || pendiente === total || inv.invoice_type === 'rectificativa') return [total];
  return pendiente > 0 ? [pendiente, total] : [total];
}

export interface TotalesContables extends AccountingTotals {
  draftCount?: number;
  pendingCount?: number;
  overdue?: number;
  overdueCount?: number;
  /** Abonos emitidos de facturas ya pagadas: por devolver al cliente. */
  refund?: number;
  refundCount?: number;
  /** Expedido y cobrado en el mes natural en curso. */
  monthInvoiced?: number;
  monthPaid?: number;
}

export interface ClienteContable {
  workspaceId: string;
  name: string;
  currency: string;
  invoiced: number;
  paid: number;
  pending?: number;
  overdue?: number;
  count?: number;
}

export interface ResumenContable extends Omit<AccountingSummary, 'totals' | 'byCurrency' | 'byClient'> {
  totals: TotalesContables;
  byCurrency?: (TotalesContables & { currency: string })[];
  byClient: ClienteContable[];
  monthStart?: number;
}

// ---------- Pestañas y anclas ----------

export const PESTANAS = [
  { key: 'resumen', label: 'Resumen' },
  { key: 'facturas', label: 'Facturas' },
  { key: 'cobros', label: 'Cobros' },
  { key: 'clientes', label: 'Clientes' },
  { key: 'ia', label: 'IA' },
  { key: 'ajustes', label: 'Ajustes' },
] as const;

export type Pestana = (typeof PESTANAS)[number]['key'];

const ES_PESTANA = new Set<string>(PESTANAS.map((p) => p.key));

/** Secciones de «Ajustes», en el orden en que se pintan. El `id` es el ancla. */
export const SECCIONES_AJUSTES = [
  { id: 'empresa', label: 'Datos de la empresa' },
  { id: 'impuestos', label: 'Numeración e impuestos' },
  { id: 'actividad', label: 'Actividad' },
  { id: 'calendario', label: 'Calendario fiscal' },
  { id: 'banco', label: 'Cobro por transferencia' },
  { id: 'qonto', label: 'Transferencias con Qonto' },
  { id: 'stripe', label: 'Cobro con tarjeta' },
  { id: 'automatizacion', label: 'Facturación automática' },
  { id: 'impago', label: 'Vencimiento e impago' },
  { id: 'correo', label: 'Servidor SMTP' },
] as const;

/** Secciones de «IA». */
export const SECCIONES_IA = [
  { id: 'gateway', label: 'IA de los clientes' },
  { id: 'cambios-modelo', label: 'Cambios de modelo' },
  { id: 'ia-interna', label: 'IA interna' },
  { id: 'margen', label: 'Beneficio por modelo' },
  { id: 'proveedores', label: 'Proveedores y cobro' },
] as const;

/**
 * Ancla → pestaña y sección. Además de los ids reales se aceptan los nombres
 * con los que el resto del panel cita estas secciones («Contabilidad → Correo
 * saliente») y los anteriores («Gateway de IA»), para que un enlace escrito a
 * mano o desde otra pantalla llegue a su sitio aunque no lleve `?tab=`.
 */
const ANCLAS: Record<string, { tab: Pestana; id: string }> = {
  empresa: { tab: 'ajustes', id: 'empresa' },
  'datos-empresa': { tab: 'ajustes', id: 'empresa' },
  'datos-de-la-empresa': { tab: 'ajustes', id: 'empresa' },
  impuestos: { tab: 'ajustes', id: 'impuestos' },
  actividad: { tab: 'ajustes', id: 'actividad' },
  calendario: { tab: 'ajustes', id: 'calendario' },
  serie: { tab: 'ajustes', id: 'impuestos' },
  iva: { tab: 'ajustes', id: 'impuestos' },
  banco: { tab: 'ajustes', id: 'banco' },
  iban: { tab: 'ajustes', id: 'banco' },
  transferencia: { tab: 'ajustes', id: 'banco' },
  stripe: { tab: 'ajustes', id: 'stripe' },
  qonto: { tab: 'ajustes', id: 'qonto' },
  automatizacion: { tab: 'ajustes', id: 'automatizacion' },
  impago: { tab: 'ajustes', id: 'impago' },
  vencimiento: { tab: 'ajustes', id: 'impago' },
  correo: { tab: 'ajustes', id: 'correo' },
  'correo-saliente': { tab: 'ajustes', id: 'correo' },
  smtp: { tab: 'ajustes', id: 'correo' },
  gateway: { tab: 'ia', id: 'gateway' },
  'gateway-ia': { tab: 'ia', id: 'gateway' },
  'gateway-de-ia': { tab: 'ia', id: 'gateway' },
  'cambios-modelo': { tab: 'ia', id: 'cambios-modelo' },
  'ia-interna': { tab: 'ia', id: 'ia-interna' },
  margen: { tab: 'ia', id: 'margen' },
  modelos: { tab: 'ia', id: 'margen' },
  proveedores: { tab: 'ia', id: 'proveedores' },
  precios: { tab: 'ia', id: 'proveedores' },
};

/** Sección a la que apunta un ancla (`#correo-saliente` → `correo`), si es una de las conocidas. */
export function destinoAncla(hash: string): { tab: Pestana; id: string } | null {
  const clave = decodeURIComponent(hash.replace(/^#/, '')).trim().toLowerCase();
  return ANCLAS[clave] ?? null;
}

/**
 * Pestaña que corresponde a una URL. Manda `?tab=`; sin él, el ancla decide
 * (`/accounting#correo` abre «Ajustes»), y sin ninguno, «Resumen».
 */
export function pestanaDe(tab: string | null, hash = ''): Pestana {
  const t = (tab ?? '').trim().toLowerCase();
  if (ES_PESTANA.has(t)) return t as Pestana;
  // Un ancla que coincide con una pestaña (`#facturas`) también vale.
  const h = hash.replace(/^#/, '').trim().toLowerCase();
  if (ES_PESTANA.has(h)) return h as Pestana;
  return destinoAncla(hash)?.tab ?? 'resumen';
}

/** Ruta de una pestaña, con sus filtros y su ancla. */
export function rutaContabilidad(tab: Pestana, opciones: { params?: Record<string, string>; ancla?: string } = {}): string {
  const qs = new URLSearchParams();
  if (tab !== 'resumen') qs.set('tab', tab);
  for (const [k, v] of Object.entries(opciones.params ?? {})) if (v) qs.set(k, v);
  const q = qs.toString();
  return `/accounting${q ? `?${q}` : ''}${opciones.ancla ? `#${opciones.ancla}` : ''}`;
}

// ---------- Estado visible de una factura ----------

/** Estado tal y como se lee en la lista: «vencida» es una emitida fuera de plazo. */
export type EstadoFactura = InvoiceStatus | 'overdue';

export const ESTADO_LABEL: Record<EstadoFactura, string> = {
  draft: 'Borrador',
  issued: 'Emitida',
  overdue: 'Vencida',
  paid: 'Cobrada',
  void: 'Anulada',
};

export const ESTADO_TONE: Record<EstadoFactura, Tone> = {
  draft: 'neutral',
  issued: 'info',
  overdue: 'err',
  paid: 'ok',
  void: 'neutral',
};

export function estadoFactura(inv: Pick<FacturaContable, 'status' | 'overdue'>): EstadoFactura {
  return inv.status === 'issued' && inv.overdue ? 'overdue' : inv.status;
}

export const METODO_LABEL: Record<string, string> = {
  bank_transfer: 'Transferencia',
  stripe: 'Stripe',
  card: 'Tarjeta',
  cash: 'Efectivo',
  other: 'Otro',
};

/** Nombre del cliente de una factura: la cuenta viva o, si ya no existe, el congelado al emitir. */
export function clienteDe(inv: Pick<FacturaContable, 'workspace_name' | 'client_name'>): string {
  return inv.workspace_name?.trim() || inv.client_name?.trim() || 'Sin cuenta';
}

// ---------- Filtros ----------

export type FiltroEstado = '' | EstadoFactura;

export const FILTROS_ESTADO: { key: FiltroEstado; label: string }[] = [
  { key: '', label: 'Todas' },
  { key: 'draft', label: 'Borradores' },
  { key: 'issued', label: 'Emitidas' },
  { key: 'overdue', label: 'Vencidas' },
  { key: 'paid', label: 'Cobradas' },
  { key: 'void', label: 'Anuladas' },
];

const ES_FILTRO = new Set<string>(FILTROS_ESTADO.map((f) => f.key));

/** Filtro de estado de la URL (`?estado=`); cualquier otro valor es «Todas». */
export function filtroDe(valor: string | null): FiltroEstado {
  return valor && ES_FILTRO.has(valor) ? (valor as FiltroEstado) : '';
}

function coincideEstado(inv: FacturaContable, estado: FiltroEstado): boolean {
  if (!estado) return true;
  // «Emitidas» son todas las pendientes de cobro, vencidas incluidas: una
  // vencida sigue siendo una factura emitida.
  if (estado === 'issued') return inv.status === 'issued';
  return estadoFactura(inv) === estado;
}

function coincideTexto(inv: FacturaContable, texto: string): boolean {
  return coincide([inv.number, clienteDe(inv), inv.client_tax_id], texto);
}

/** Facturas que pasan el filtro de estado y la búsqueda por número, cliente o NIF. */
export function filtrarFacturas<T extends FacturaContable>(facturas: T[], filtro: { estado?: FiltroEstado; texto?: string }): T[] {
  return facturas.filter((inv) => coincideEstado(inv, filtro.estado ?? '') && coincideTexto(inv, filtro.texto ?? ''));
}

/** Fecha con la que se lista una factura: la de emisión o, en un borrador, la de creación. */
export const fechaDe = (inv: FacturaContable): number => inv.issued_at ?? inv.created_at ?? inv.period_start;

/** Columnas por las que se ordena la lista de facturas; la primera, la más reciente arriba, es la inicial. */
export const COLUMNAS_FACTURAS: readonly Columna<FacturaContable>[] = [
  { clave: 'fecha', texto: 'Fecha', tipo: 'fecha', valor: fechaDe },
  { clave: 'cliente', texto: 'Cliente', tipo: 'texto', valor: clienteDe },
  { clave: 'importe', texto: 'Importe', tipo: 'numero', valor: (inv) => inv.total_cents },
];

/** Cuántas facturas hay en cada filtro de estado, para los contadores de los chips. */
export function contarPorEstado(facturas: FacturaContable[]): Record<FiltroEstado, number> {
  const n: Record<FiltroEstado, number> = { '': facturas.length, draft: 0, issued: 0, overdue: 0, paid: 0, void: 0 };
  for (const inv of facturas) {
    n[inv.status] += 1;
    if (estadoFactura(inv) === 'overdue') n.overdue += 1;
  }
  return n;
}

/** Suma de importes si todas las facturas están en la misma moneda; si no, null (no se suman divisas). */
export function totalDe(facturas: FacturaContable[]): { cents: number; currency: string } | null {
  if (facturas.length === 0) return null;
  const currency = facturas[0].currency.toUpperCase();
  let cents = 0;
  for (const inv of facturas) {
    if (inv.currency.toUpperCase() !== currency) return null;
    cents += inv.total_cents;
  }
  return { cents, currency };
}

// ---------- Cobros ----------

/**
 * Lo pendiente de cobro, por urgencia: primero lo vencido (lo más antiguo
 * arriba) y después lo que vence antes. Sin vencimiento conocido, al final.
 */
export function ordenarCobros<T extends FacturaContable>(facturas: T[]): T[] {
  const lejos = Number.MAX_SAFE_INTEGER;
  return facturas
    .filter((inv) => inv.status === 'issued' && (inv.pending_cents ?? inv.total_cents) > 0)
    .sort((a, b) => (a.effective_due_at ?? lejos) - (b.effective_due_at ?? lejos) || (a.number ?? '').localeCompare(b.number ?? ''));
}

const DIA_MS = 86_400_000;

/**
 * Días de calendario entre hoy y una fecha (negativo si ya pasó). Se cuentan
 * días naturales, no bloques de 24 horas: lo que vence mañana a primera hora
 * «vence mañana», no «vence hoy».
 */
export function diasDeCalendario(ts: number, ahora = Date.now()): number {
  const dia = (ms: number) => {
    const d = new Date(ms);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  };
  return Math.round((dia(ts) - dia(ahora)) / DIA_MS);
}

/** Emitida que vence en una semana o menos: conviene mirarla. */
export function venceEnBreve(venceEl: number | null | undefined, ahora = Date.now()): boolean {
  return venceEl != null && diasDeCalendario(venceEl, ahora) <= 7;
}

/** «Venció hace 12 días», «Vence hoy», «Vence en 5 días». */
export function textoVencimiento(inv: Pick<FacturaContable, 'effective_due_at' | 'overdue'>, ahora = Date.now()): string {
  if (inv.effective_due_at == null) return 'Sin vencimiento';
  const dias = diasDeCalendario(inv.effective_due_at, ahora);
  if (inv.overdue) {
    const n = Math.max(0, -dias);
    return n === 0 ? 'Venció hoy' : n === 1 ? 'Venció ayer' : `Venció hace ${n} días`;
  }
  if (dias <= 0) return 'Vence hoy';
  return dias === 1 ? 'Vence mañana' : `Vence en ${dias} días`;
}

// ---------- Para hacer ----------

export interface Tarea {
  key: string;
  /** `err`: hay dinero en riesgo; `warn`: bloquea algo; `info`: trabajo pendiente normal. */
  tone: 'err' | 'warn' | 'info';
  titulo: string;
  detalle: string;
  accion: string;
  to: string;
}

const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`;

/**
 * Lo que hay que hacer hoy, de más a menos urgente: cobrar lo vencido, emitir
 * los borradores y completar lo que impide facturar o cobrar. Los contadores
 * suman todas las monedas (son facturas, no importes); el importe que acompaña
 * es el de la moneda de la empresa.
 */
export function paraHacer(datos: {
  resumen?: ResumenContable;
  perfil?: BillingProfileResponse;
  correo?: CorreoAjustes;
  dinero: (cents: number) => string;
}): Tarea[] {
  const { resumen, perfil, correo, dinero } = datos;
  const tareas: Tarea[] = [];
  const monedas = resumen?.byCurrency?.length ? resumen.byCurrency : resumen ? [resumen.totals] : [];
  const suma = (campo: 'overdueCount' | 'draftCount') => monedas.reduce((n, t) => n + (t[campo] ?? 0), 0);

  const vencidas = suma('overdueCount');
  if (vencidas > 0) {
    const importe = resumen?.totals.overdue ?? 0;
    tareas.push({
      key: 'vencidas',
      tone: 'err',
      titulo: `${plural(vencidas, 'factura vencida', 'facturas vencidas')} sin cobrar`,
      detalle: importe > 0 ? `${dinero(importe)} fuera de plazo. Reclama el pago o márcalas como cobradas.` : 'Reclama el pago o márcalas como cobradas.',
      accion: 'Ver cobros',
      to: rutaContabilidad('cobros'),
    });
  }

  const borradores = suma('draftCount');
  if (borradores > 0) {
    const importe = resumen?.totals.draft ?? 0;
    tareas.push({
      key: 'borradores',
      tone: 'info',
      titulo: `${plural(borradores, 'borrador', 'borradores')} por emitir`,
      detalle: importe !== 0 ? `${dinero(importe)} sin facturar todavía. Revísalos y emítelos para poder cobrarlos.` : 'Revísalos y emítelos para poder cobrarlos.',
      accion: 'Revisar borradores',
      to: rutaContabilidad('facturas', { params: { estado: 'draft' } }),
    });
  }

  const p = perfil?.profile;
  if (p && (!p.companyName.trim() || !p.taxId.trim())) {
    tareas.push({
      key: 'fiscal',
      tone: 'warn',
      titulo: 'Faltan los datos fiscales de la empresa',
      detalle: 'Sin razón social y NIF no se puede emitir ninguna factura.',
      accion: 'Completar datos',
      to: rutaContabilidad('ajustes', { ancla: 'empresa' }),
    });
  }
  if (p && !p.iban.trim()) {
    tareas.push({
      key: 'iban',
      tone: 'warn',
      titulo: 'Falta el IBAN para cobrar por transferencia',
      detalle: 'El cliente lo ve en la factura y al aceptar un presupuesto.',
      accion: 'Añadir IBAN',
      to: rutaContabilidad('ajustes', { ancla: 'banco' }),
    });
  }
  if (correo && !correo.ready) {
    // Con Mailway elegido, lo que falta se arregla en Ajustes del panel; el
    // servidor SMTP es lo único del correo que vive en Contabilidad.
    const porMailway = correo.transport === 'mailway';
    tareas.push({
      key: 'correo',
      tone: 'warn',
      titulo: 'Falta el correo saliente',
      detalle: 'Sin él no se envían facturas, presupuestos ni accesos.',
      accion: 'Configurar',
      to: porMailway ? '/settings#correo' : rutaContabilidad('ajustes', { ancla: 'correo' }),
    });
  }
  return tareas;
}

// ---------- Ajustes ----------

/** IBAN sin espacios y en mayúsculas, como se compara y se valida. */
export function limpiarIban(valor: string): string {
  return valor.replace(/\s+/g, '').toUpperCase();
}

/**
 * Comprueba la forma y el dígito de control de un IBAN (ISO 13616, módulo 97).
 * Un IBAN con una cifra bailada es dinero que el cliente envía a otra cuenta:
 * se detecta aquí, antes de que salga impreso en una factura.
 */
export function ibanValido(valor: string): boolean {
  const iban = limpiarIban(valor);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  if (iban.startsWith('ES') && iban.length !== 24) return false;
  const reordenado = iban.slice(4) + iban.slice(0, 4);
  let resto = 0;
  for (const ch of reordenado) {
    // Las letras valen 10…35; se reduce cifra a cifra para no desbordar el entero.
    const cifras = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const c of cifras) resto = (resto * 10 + Number(c)) % 97;
  }
  return resto === 1;
}

/** IBAN en grupos de cuatro, como viene impreso: «ES91 2100 0418 …». */
export function formatearIban(valor: string): string {
  return limpiarIban(valor).replace(/(.{4})/g, '$1 ').trim();
}

export interface HitoImpago {
  /** Días desde la emisión de la factura. */
  dia: number;
  titulo: string;
  detalle: string;
  tone: 'neutral' | 'warn' | 'err';
}

/**
 * Lo que le pasa a una factura que no se cobra, en días desde su emisión. La
 * suspensión y la cancelación se cuentan desde el vencimiento, pero quien lo
 * configura piensa en «a los cuántos días de enviarla», así que se suman.
 */
export function hitosImpago(plazo: number, suspender: number, cancelar: number, avisar = false): HitoImpago[] {
  // Con el aviso activado, el cliente recibe un correo en cada paso.
  const correo = avisar ? ' Se notifica al cliente por correo.' : '';
  // El servidor no corta sin el aviso anterior enviado y al menos 7 días de margen.
  const condicion = avisar ? 'Al menos 7 días después de enviar el aviso anterior. ' : 'No se aplica mientras el aviso al cliente esté desactivado. ';
  return [
    { dia: 0, titulo: 'Se emite la factura', detalle: 'Empieza a contar el plazo de pago.', tone: 'neutral' },
    { dia: plazo, titulo: 'Vence', detalle: `Pasa a «Vencida» y se crea un aviso en la cuenta.${correo}`, tone: 'warn' },
    {
      dia: plazo + suspender,
      titulo: 'Se suspende el servicio',
      detalle: `${condicion}Se detienen la web y el acceso al correo (el correo que llega se sigue recibiendo), se suspenden las claves de IA y se pausan las cuotas. Se reactiva al cobrar.${correo}`,
      tone: 'warn',
    },
    {
      dia: plazo + cancelar,
      titulo: 'Se cancela la cuenta',
      detalle: `${condicion}Se revocan las claves y se cancelan las cuotas; la web y el correo siguen suspendidos. Al cobrar se reactivan la web y el correo; el resto requiere un alta manual.${correo}`,
      tone: 'err',
    },
  ];
}
