/**
 * La entrega de una web a medida prepara la factura del resto (en borrador) e
 * inicia las cuotas de inicio manual, sin que nadie tenga que acordarse.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { closeDb, getInvoice, initDb, listSubscriptions, negocioRun } from '../src/db';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { avanzarEncargo, crearEncargo } from '../src/encargosweb';
import { QuoteActor, acceptQuote, createQuote, getQuote, markQuotePaid, registrarEnvio } from '../src/quotes';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

const cliente: QuoteActor = { via: 'client_link', ip: '203.0.113.5', ua: 'pruebas' };
const admin = { nombre: 'admin', admin: true };

beforeAll(() => {
  initDb();
  configurarLegal();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21 });
});

afterAll(() => closeDb());

function preparado(email: string): { quote: string; encargo: string } {
  const creado = createQuote(
    {
      customerName: 'Cliente SL',
      email: email,
      title: 'Web a medida',
      depositPct: 50,
      recurringStart: 'manual',
      lines: [
        { label: 'Web a medida', qty: 1, unitCents: 100000, taxRate: 21 },
        { label: 'Cuota', qty: 1, unitCents: 3000, taxRate: 21, period: 'monthly' },
      ],
    } as never,
    'admin',
  );
  registrarEnvio(creado, {}, 'admin');
  acceptQuote(getQuote(creado.id)!, {
    version: 1, name: 'Ana García', taxId: 'B12345674', companyName: 'Cliente SL',
    address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL,
  }, cliente);
  markQuotePaid(getQuote(creado.id)!, 'admin');
  const e = crearEncargo({ quoteId: creado.id, titulo: 'Web a medida', tipo: 'web', rasgos: [] }, admin);
  negocioRun(
    `UPDATE encargos_web SET etapa = 'publicacion', commit_sha = 'c', conformidad_commit = 'c', aprobacion_commit = 'c' WHERE id = ?`,
    e.id,
  );
  for (const c of ['pruebas', 'diseno', 'calidad', 'publicada']) {
    negocioRun(
      "INSERT INTO encargos_web_controles (encargo_id, control, commit_sha, superado, actor, created_at) VALUES (?, ?, 'c', 1, 'x', ?)",
      e.id, c, Date.now(),
    );
  }
  return { quote: creado.id, encargo: e.id };
}

it('al entregar: borrador del resto e inicio de las cuotas, una sola vez', () => {
  const { quote, encargo } = preparado('entrega@cliente.test');
  const workspace = getQuote(quote)!.workspace_id!;
  expect(listSubscriptions(workspace)).toHaveLength(0);

  avanzarEncargo(encargo, 'entregado', null, admin);
  const q = getQuote(quote)!;
  expect(getInvoice(q.balance_invoice_id!)!.status).toBe('draft');
  expect(q.recurring_activated_at).toBeTruthy();
  expect(listSubscriptions(workspace)).toHaveLength(1);

  avanzarEncargo(encargo, 'entregado', null, admin);
  expect(getQuote(quote)!.balance_invoice_id).toBe(q.balance_invoice_id);
  expect(listSubscriptions(workspace)).toHaveLength(1);
});

it('con la cuenta suspendida no factura ni inicia cuotas, y avisa', () => {
  const id = preparado('suspendida@cliente.test');
  const q = getQuote(id.quote)!;
  negocioRun("UPDATE workspaces SET status = 'suspended' WHERE id = ?", q.workspace_id);
  avanzarEncargo(id.encargo, 'entregado', null, admin);
  expect(getQuote(id.quote)!.balance_invoice_id).toBeNull();
  expect(getQuote(id.quote)!.recurring_activated_at).toBeNull();
  expect(listSubscriptions(q.workspace_id!)).toHaveLength(0);
});
