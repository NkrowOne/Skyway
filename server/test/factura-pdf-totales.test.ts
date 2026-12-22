/**
 * Cierre de la factura en PDF: el recuadro del total no tapa la cuota del IVA y
 * los datos bancarios traen titular y concepto, como el correo.
 */
import { describe, expect, it } from 'vitest';
import { InvoicePdfData, renderInvoicePdf } from '../src/invoicepdf';
import { LOGO_CURSOR } from '../src/marcapdf';
import { textoPdf } from './textopdf';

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
    // Línea base de la fila del IVA (texto de 9,5 puntos; sus trazos bajan unos 2).
    const iva = /([\d.]+) Td \(IVA 21/.exec(t);
    expect(iva).not.toBeNull();
    // Recuadros de 34 puntos de alto: solo el del total.
    const caja = /([\d.]+) ([\d.]+) ([\d.]+) 34 re f/.exec(t);
    expect(caja).not.toBeNull();
    expect(Number(caja![2]) + 34).toBeLessThanOrEqual(Number(iva![1]) - 3);
  });

  it('los datos bancarios llevan titular, IBAN y concepto', async () => {
    const t = textoPdf(await renderInvoicePdf(base));
    expect(t).toContain('(Titular de la cuenta: Ana Ejemplo)');
    expect(t).toContain('(IBAN: ES9121000418450200051332)');
    expect(t).toContain('(Concepto de la transferencia: FRA20260001)');
  });

  it('un concepto largo se parte en líneas: en la factura no se recorta', async () => {
    const label = 'Desarrollo de una aplicación de reservas para el negocio, con calendario y avisos por correo';
    const t = textoPdf(await renderInvoicePdf({ ...base, lines: [{ ...base.lines[0], label }] }));
    expect(t).toContain('(Desarrollo de una aplicaci\\363n de reservas para');
    expect(t).toContain('avisos por correo)');
    expect(t).not.toContain('\\205'); // «…» en WinAnsi
  });

  it('el logotipo sale solo con la marca Nubimio; con otro nombre, el nombre escrito', async () => {
    const con = textoPdf(await renderInvoicePdf({ ...base, issuer: { ...base.issuer, tradeName: 'Nubimio' } }));
    expect(con).toContain(`${LOGO_CURSOR} re f`);
    expect(con).toContain('(Titular: Ana Ejemplo ');
    const sin = textoPdf(await renderInvoicePdf(base));
    expect(sin).not.toContain(`${LOGO_CURSOR} re f`);
    expect(sin).toContain('(Ana Ejemplo)');
  });

  it('la fecha junto al cliente no repite la de expedición', async () => {
    const igual = textoPdf(await renderInvoicePdf(base));
    expect(igual).not.toContain('(Fecha)');
    expect(igual).toContain('(Fecha de expedici\\363n: 01/12/2026)');
    const dia = Date.UTC(2026, 10, 28);
    const otra = textoPdf(await renderInvoicePdf({ ...base, periodStart: dia, periodEnd: dia }));
    expect(otra).toContain('(Fecha)');
    expect(otra).toContain('(28/11/2026)');
  });

  it('una rectificativa lleva su título, los importes en negativo y la factura original', async () => {
    const t = textoPdf(await renderInvoicePdf({
      ...base,
      number: 'R-2026-0001',
      invoiceType: 'rectificativa',
      lines: [{ ...base.lines[0], unitCents: -1000, amountCents: -1000 }],
      subtotalCents: -1000,
      taxBreakdown: [{ rate: 21, base_cents: -1000, quota_cents: -210 }],
      taxCents: -210,
      totalCents: -1210,
      legalMentions: 'Rectifica la factura FRA-2026-0001. Motivo: servicio no prestado',
      bank: { iban: '', bic: '', bankName: '' },
    }));
    expect(t).toContain('(Factura rectificativa)');
    expect(t).toContain('-12,10');
    expect(t).toContain('Rectifica la factura FRA-2026-0001');
    expect(t).not.toContain('Datos bancarios');
  });
});
