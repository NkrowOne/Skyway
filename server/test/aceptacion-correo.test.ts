/**
 * Confirmación de la contratación por correo (LSSI art. 28; encargo de Legal,
 * docs/legal/circuito.md de Nubimio): al aceptar un presupuesto, el correo al
 * cliente lleva el presupuesto en PDF y la versión aceptada de cada documento
 * legal, con su enlace.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({
  enviados: [] as {
    to: string;
    kind?: string;
    paragraphs: string[];
    details?: { label: string; value: string }[];
    attachments?: { filename: string; content: Buffer; contentType: string }[];
    choices?: { label: string; url: string }[];
  }[],
  falla: false,
}));
vi.mock('../src/brandmail', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/brandmail')>();
  return {
    ...real,
    canSendMail: () => true,
    sendBrandMail: async (m: (typeof correo.enviados)[number]) => {
      correo.enviados.push(m);
      if (correo.falla && m.kind === 'quote_accepted') return { ok: false as const, error: 'sin servicio' };
      return { ok: true as const };
    },
    notifyAdmin: async () => undefined,
  };
});

vi.mock('../src/correo', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/correo')>()), mailReady: () => true }));

import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { setBillingAutomation } from '../src/billingsettings';
import { closeDb, getInvoice, initDb, insertPortalKey, updateWorkspace } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { QuoteRow, createQuote, getQuote, quotePublicUrl, saveQuoteSettings, sendQuote } from '../src/quotes';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

let app: FastifyInstance;
let portalKey = '';

async function presupuestoEnviado(email: string): Promise<QuoteRow> {
  const q = createQuote(
    { customerName: 'Cliente SL', email, title: 'Web', lines: [{ label: 'Web', qty: 1, unitCents: 12000, taxRate: 21, period: 'once' }] },
    'admin@test.local',
  );
  return (await sendQuote(q, { sendEmail: false }, 'admin@test.local')).quote;
}

const tokenDe = (q: QuoteRow) => quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1];

async function aceptar(q: QuoteRow): Promise<void> {
  const r = await app.inject({
    method: 'POST',
    url: `/api/portal/quotes/by-token/${tokenDe(q)}/accept`,
    headers: { authorization: `Bearer ${portalKey}`, 'x-portal-client-ip': '203.0.113.7', 'content-type': 'application/json' },
    payload: JSON.stringify({
      version: 1,
      name: 'Ana García',
      taxId: 'B12345674',
      address: 'Calle Mayor 1, 28001 Madrid',
      country: 'ES',
      acceptTerms: true,
      ...ACEPTA_LEGAL,
    }),
  });
  expect(r.statusCode, r.body).toBe(200);
}

async function esperarCorreo(to: string) {
  for (let i = 0; i < 100; i += 1) {
    const m = correo.enviados.find((e) => e.kind === 'quote_accepted' && e.to === to);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`No ha llegado el correo de aceptación a ${to}`);
}

beforeAll(async () => {
  initDb();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  configurarLegal();
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('correo de aceptación', () => {
  it('lleva el PDF del presupuesto y la versión aceptada de cada documento, con su enlace', async () => {
    const q = await presupuestoEnviado('confirma@cliente.test');
    await aceptar(q);

    const m = await esperarCorreo('confirma@cliente.test');
    const pdf = m.attachments?.find((a) => a.contentType === 'application/pdf');
    expect(pdf, 'el PDF del presupuesto va adjunto').toBeTruthy();
    expect(pdf!.content.subarray(0, 5).toString()).toBe('%PDF-');
    expect(m.details).toEqual(
      expect.arrayContaining([
        { label: 'Contrato de encargo del tratamiento', value: 'Versión 1 · https://nubimio.test/legal/contrato-encargo' },
        { label: 'Condiciones de dominios', value: 'Versión 1 · https://nubimio.test/legal/condiciones-dominios' },
      ]),
    );
    expect(m.paragraphs.join(' ')).toMatch(/adjuntamos el presupuesto aceptado en PDF/);
    expect(m.paragraphs.join(' ')).toMatch(/versiones de los documentos/);
  });

  describe('un solo correo', () => {
    const para = (to: string) => correo.enviados.filter((e) => e.to === to);
    /** Los envíos por separado salen después del principal: se les da tiempo. */
    const reposo = () => new Promise((r) => setTimeout(r, 300));

    beforeAll(() => {
      saveQuoteSettings({ onAccept: 'issue' });
      setBillingAutomation({ emailOnIssue: true });
    });

    it('junta la confirmación, la factura y el acceso al Área de clientes', async () => {
      const q = await presupuestoEnviado('uno@cliente.test');
      await aceptar(q);
      const m = await esperarCorreo('uno@cliente.test');
      await reposo();
      expect(para('uno@cliente.test')).toHaveLength(1);
      const factura = getInvoice(getQuote(q.id)!.deposit_invoice_id!)!;
      expect(factura.status).toBe('issued');
      expect(m.attachments).toHaveLength(2);
      expect(m.attachments![1].filename).toMatch(/^factura-/);
      expect(m.details).toEqual(expect.arrayContaining([{ label: 'Factura nº', value: factura.number }]));
      expect(m.details!.map((d) => d.label)).toEqual(expect.arrayContaining(['IBAN', 'Concepto de la transferencia']));
      expect(m.choices).toEqual([{ label: 'Acceder al Área de clientes', url: 'https://www.nubimio.test/clientes/entrar' }]);
      // Consta como enviada: la ficha no la da por pendiente.
      expect(factura.emailed_at).toBeTruthy();
    });

    it('la factura va aparte si la cuenta la recibe en otra dirección', async () => {
      const primero = await presupuestoEnviado('dos@cliente.test');
      await aceptar(primero);
      await esperarCorreo('dos@cliente.test');
      const cuenta = getQuote(primero.id)!.workspace_id!;
      updateWorkspace(cuenta, { billing_email: 'gestoria@cliente.test' });
      correo.enviados.length = 0;
      const q = createQuote(
        { workspaceId: cuenta, customerName: 'Cliente SL', email: 'dos@cliente.test', title: 'Más web', lines: [{ label: 'Web', qty: 1, unitCents: 5000, taxRate: 21, period: 'once' }] },
        'admin@test.local',
      );
      await aceptar((await sendQuote(q, { sendEmail: false }, 'admin@test.local')).quote);
      const m = await esperarCorreo('dos@cliente.test');
      await reposo();
      expect(m.attachments).toHaveLength(1);
      expect(m.choices).toBeUndefined();
      expect(para('dos@cliente.test')).toHaveLength(1);
      expect(para('gestoria@cliente.test').map((e) => e.kind)).toEqual(['invoice']);
    });

    it('si el correo único falla, la factura y el acceso salen por separado', async () => {
      correo.falla = true;
      try {
        const q = await presupuestoEnviado('tres@cliente.test');
        await aceptar(q);
        await esperarCorreo('tres@cliente.test');
        await reposo();
        expect(para('tres@cliente.test').map((e) => e.kind).sort()).toEqual(['invoice', 'quote_accepted', 'welcome']);
      } finally {
        correo.falla = false;
      }
    });
  });
});
