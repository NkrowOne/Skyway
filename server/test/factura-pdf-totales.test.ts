/**
 * Cierre de la factura en PDF: el recuadro del total no tapa la cuota del IVA y
 * los datos bancarios traen titular y concepto, como el correo.
 */
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { InvoicePdfData, renderInvoicePdf } from '../src/invoicepdf';

/** Texto de los flujos de contenido del PDF, descomprimidos. */
function textoPdf(pdf: Buffer): string {
  const bruto = pdf.toString('latin1');
  const partes: string[] = [];
  const re = /stream\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(bruto))) {
    const inicio = m.index + m[0].length;
    const fin = bruto.indexOf('\nendstream', inicio);
    if (fin < 0) break;
    try {
      partes.push(inflateSync(pdf.subarray(inicio, fin)).toString('latin1'));
    } catch {
      /* un flujo que no es de contenido */
    }
    re.lastIndex = fin;
  }
  return partes.join('\n');
}

const base: InvoicePdfData = {
  number: 'FRA-2026-0001',
  invoiceType: 'normal',
  status: 'issued',
  issuedAt: Date.UTC(2026, 11, 1),
  operationDate: null,
  periodStart: Date.UTC(2026, 11, 1),
  periodEnd: Date.UTC(2026, 11, 1),
  dueAt: null,
  currency: 'EUR',
  issuer: { companyName: 'Ana Ejemplo', taxId: '00000000T', address: 'Calle Ejemplo 1', email: '', phone: '' },
  client: { name: 'Cliente Ejemplo', taxId: null, address: null },
  lines: [{ label: 'Servicio', qty: 1, unitCents: 1000, amountCents: 1000, taxRate: 21 }],
  subtotalCents: 1000,
  taxBreakdown: [{ rate: 21, base_cents: 1000, quota_cents: 210 }],
  taxCents: 210,
  irpfRate: 0,
  irpfCents: 0,
  totalCents: 1210,
  legalMentions: null,
  notes: null,
  paymentMethod: null,
  bank: { iban: 'ES9121000418450200051332', bic: '', bankName: '', holder: 'Ana Ejemplo', concept: 'FRA20260001' },
  footer: '',
};

describe('cierre de la factura en PDF', () => {
  it('el recuadro del total queda por debajo de la cuota del IVA', async () => {
    const t = textoPdf(await renderInvoicePdf(base));
    // Línea base de la fila del IVA (texto de 9 puntos; sus trazos bajan unos 2).
    const iva = /([\d.]+) Td \(IVA 21/.exec(t);
    expect(iva).not.toBeNull();
    // Recuadros grises de 24 puntos de alto: solo el del total.
    const caja = /([\d.]+) ([\d.]+) ([\d.]+) 24 re f/.exec(t);
    expect(caja).not.toBeNull();
    expect(Number(caja![2]) + 24).toBeLessThanOrEqual(Number(iva![1]) - 3);
  });

  it('los datos bancarios llevan titular, IBAN y concepto', async () => {
    const t = textoPdf(await renderInvoicePdf(base));
    expect(t).toContain('(Titular de la cuenta: Ana Ejemplo)');
    expect(t).toContain('(IBAN: ES9121000418450200051332)');
    expect(t).toContain('(Concepto de la transferencia: FRA20260001)');
  });
});
