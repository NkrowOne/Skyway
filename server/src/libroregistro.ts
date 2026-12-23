import { listAllInvoices } from './db';
import { diaMadrid } from './fechamadrid';
import { InvoiceRow } from './types';

/**
 * Libro registro de facturas emitidas en CSV. Lo comparten la exportación de
 * Contabilidad (`GET /api/accounting/export.csv`) y el paquete anual de
 * facturas (`paquetefacturas.ts`): las dos deben decir exactamente lo mismo.
 */

export type FacturaDelLibro = InvoiceRow & { workspace_name: string | null };

export function csvEscape(v: unknown): string {
  let s = v == null ? '' : String(v);
  // Anti-inyección de fórmulas: Excel/Sheets ejecutan como fórmula una celda que
  // empiece por = + @ (o tab/CR) —o por - cuando no es un número—. Se antepone un
  // apóstrofo para neutralizarla, respetando los importes negativos legítimos.
  if (/^[=+@\t\r]/.test(s) || (s[0] === '-' && !/^-\d/.test(s))) s = `'${s}`;
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Facturas que constan en el libro, en orden de expedición. Con `desdeMs` y
 * `hastaMs` (fin excluido), solo las expedidas en ese intervalo.
 */
export function facturasDelLibro(rango: { desdeMs?: number; hastaMs?: number } = {}): FacturaDelLibro[] {
  // El libro registro recoge las facturas EXPEDIDAS: los borradores no lo son
  // (no tienen número ni fecha de expedición) y colarlos descuadra el libro.
  // Las anuladas sí constan, con su número, para justificar el hueco en la serie.
  return (
    listAllInvoices()
      // Expedida = tiene fecha de expedición. Filtrar solo por estado colaba los
      // borradores ANULADOS, que entran sin número ni fecha pero con base e IVA.
      .filter((i) => i.status !== 'draft' && i.issued_at != null)
      .filter((i) => (rango.desdeMs === undefined || i.issued_at! >= rango.desdeMs) && (rango.hastaMs === undefined || i.issued_at! < rango.hastaMs))
      .sort((a, b) => (a.issued_at ?? a.created_at) - (b.issued_at ?? b.created_at) || (a.number ?? '').localeCompare(b.number ?? ''))
  );
}

/** El CSV del libro para esas facturas (cabecera incluida, líneas con `\n`). */
export function libroRegistroCsv(rows: FacturaDelLibro[]): string {
  // Libro registro de facturas emitidas: nº, tipo, NIF del receptor, base, IVA,
  // IRPF y total, según lo que la AEAT espera para la contabilidad.
  const header = ['numero', 'tipo', 'cliente', 'nif_cliente', 'estado', 'fecha_expedicion', 'periodo_inicio', 'periodo_fin', 'base_imponible', 'iva', 'irpf', 'total', 'moneda', 'metodo_pago', 'pagada'];
  const iso = (ms: number | null) => (ms ? diaMadrid(ms) : '');
  const money = (c: number) => (c / 100).toFixed(2);
  const lines = [header.join(',')];
  for (const i of rows) {
    lines.push(
      [
        i.number ?? '',
        i.invoice_type,
        i.workspace_name ?? '',
        i.client_tax_id ?? '',
        i.status,
        iso(i.issued_at),
        iso(i.period_start),
        iso(i.period_end),
        money(i.subtotal_cents),
        money(i.tax_cents),
        money(i.irpf_cents),
        money(i.total_cents),
        i.currency,
        i.payment_method ?? '',
        iso(i.paid_at),
      ]
        .map(csvEscape)
        .join(','),
    );
  }
  return lines.join('\n');
}
