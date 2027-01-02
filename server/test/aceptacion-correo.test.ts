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
    action?: { label: string; url: string };
    enlace?: { label: string; url: string };
  }[],
  falla: false,
  avisos: [] as string[],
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
    notifyAdmin: async (n: { type?: string; workspaceId?: string | null }) => void correo.avisos.push(`${n.type}:${n.workspaceId}`),
  };
});

vi.mock('../src/correo', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/correo')>()), mailReady: () => true }));

import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { setBillingAutomation } from '../src/billingsettings';
import { closeDb, getInvoice, initDb, insertAlert, insertPortalKey, negocioGet, negocioRun, updateWorkspace } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { QuoteRow, createQuote, getQuote, quotePublicUrl, quotesTick, saveQuoteSettings, sendQuote } from '../src/quotes';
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
        { label: 'Contrato de protección de datos', value: 'Versión 1 · https://nubimio.test/legal/contrato-encargo' },
        { label: 'Condiciones de dominios', value: 'Versión 1 · https://nubimio.test/legal/condiciones-dominios' },
      ]),
    );
    expect(m.paragraphs.join(' ')).toMatch(/adjuntamos el presupuesto aceptado en PDF/);
    expect(m.paragraphs.join(' ')).toMatch(/versiones de los documentos/);
    // Sin texto guardado (versión puesta a mano) no hay copia que adjuntar.
    expect(m.paragraphs.join(' ')).not.toMatch(/copia en PDF/);
  });

  it('con anticipo, dice cuánto falta, cuándo se paga y cuándo empiezan las cuotas', async () => {
    const enviar = async (email: string, recurringStart: 'manual' | 'on_accept', depositPct: number) => {
      const q = createQuote(
        {
          customerName: 'Cliente SL', email, title: 'Web', depositPct, recurringStart,
          lines: [
            { label: 'Web', qty: 1, unitCents: 12000, taxRate: 21, period: 'once' },
            { label: 'Cuota', qty: 1, unitCents: 1000, taxRate: 21, period: 'monthly' },
          ],
        },
        'admin@test.local',
      );
      await aceptar((await sendQuote(q, { sendEmail: false }, 'admin@test.local')).quote);
      const m = await esperarCorreo(email);
      const falta = m.details?.filter((d) => d.label === 'Al publicar' || d.label === 'Al terminar') ?? [];
      return { falta: falta.map((d) => `${d.label}: ${d.value.replace(/\s/g, ' ')}`), texto: m.paragraphs.join(' ') };
    };

    const web = await enviar('mitades@cliente.test', 'manual', 50);
    expect(web.falta).toEqual(['Al publicar: 72,60 € (resto del pago único)']);
    expect(web.texto).toMatch(/Las cuotas empiezan el día de la publicación\./);

    const otro = await enviar('terminar@cliente.test', 'on_accept', 50);
    expect(otro.falta).toEqual(['Al terminar: 72,60 € (resto del pago único)']);
    expect(otro.texto).not.toMatch(/día de la publicación/);

    const entero = await enviar('entero@cliente.test', 'manual', 100);
    expect(entero.falta).toEqual([]);
    expect(entero.texto).not.toMatch(/día de la publicación/);
  });

  it('con el texto de la web guardado, adjunta una copia de lo aceptado', async () => {
    negocioRun(
      "INSERT INTO textos_legales (documento, version, huella, texto, url, at, cuerpo) VALUES ('encargo', '1', ?, 't', 'u', 0, ?)",
      'a'.repeat(64),
      '## 1. Objeto\n\nNubimio trata los datos por cuenta del Cliente.\n\n- Correo\n- Web',
    );
    const q = await presupuestoEnviado('copia@cliente.test');
    await aceptar(q);
    const m = await esperarCorreo('copia@cliente.test');
    const copia = m.attachments?.find((a) => a.filename === `condiciones-aceptadas-${q.number}.pdf`);
    expect(copia, 'la copia de las condiciones va adjunta').toBeTruthy();
    expect(copia!.content.subarray(0, 5).toString()).toBe('%PDF-');
    expect(m.paragraphs.join(' ')).toMatch(/Te adjuntamos una copia en PDF/);
    negocioRun('DELETE FROM textos_legales');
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
      expect(m.details!.map((d) => d.label)).toEqual(expect.arrayContaining(['IBAN', 'Concepto']));
      // Hay un pago pendiente: el botón lleva a pagar, y el acceso va debajo.
      expect(m.action?.label).toBe('Realizar el pago');
      expect(m.action?.url).toMatch(/\/presupuesto\/[\w-]{43}#pago$/);
      expect(m.choices).toBeUndefined();
      expect(m.enlace).toEqual({ label: 'Acceder al Área de clientes', url: 'https://www.nubimio.test/clientes/entrar' });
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

  describe('lo que queda a medias se repite', () => {
    const MIN = 60_000;
    const para = (to: string, kind: string) => correo.enviados.filter((e) => e.to === to && e.kind === kind);
    const fila = (id: string) => negocioGet<{ intentos: number; proximo_at: number }>('SELECT * FROM aceptaciones_por_confirmar WHERE quote_id = ?', id);
    const vacia = async (id: string) => {
      for (let i = 0; i < 100 && fila(id); i += 1) await new Promise((r) => setTimeout(r, 20));
      return !fila(id);
    };

    it('al terminar no queda nada apuntado y no se repite ningún correo', async () => {
      const q = await presupuestoEnviado('limpio@cliente.test');
      await aceptar(q);
      expect(await vacia(q.id)).toBe(true);
      await quotesTick(Date.now() + 30 * MIN);
      expect(para('limpio@cliente.test', 'quote_accepted')).toHaveLength(1);
    });

    it('con el correo caído, el cliente recibe su confirmación cuando vuelve, sin repetir la factura ni el acceso', async () => {
      correo.falla = true;
      const q = await presupuestoEnviado('caido@cliente.test');
      try {
        await aceptar(q);
        await esperarCorreo('caido@cliente.test');
        for (let i = 0; i < 100 && !correo.avisos.includes(`quote_accepted:${getQuote(q.id)!.workspace_id}`); i += 1) await new Promise((r) => setTimeout(r, 20));
        // Antes de su hora no se repite.
        await quotesTick(Date.now() + 5 * MIN);
        expect(para('caido@cliente.test', 'quote_accepted')).toHaveLength(1);
      } finally {
        correo.falla = false;
      }
      await quotesTick(Date.now() + 11 * MIN);
      expect(para('caido@cliente.test', 'quote_accepted')).toHaveLength(2);
      expect(para('caido@cliente.test', 'invoice')).toHaveLength(1);
      expect(para('caido@cliente.test', 'welcome')).toHaveLength(1);
      expect(fila(q.id)).toBeUndefined();
      expect(correo.avisos.filter((a) => a === `quote_accepted:${getQuote(q.id)!.workspace_id}`)).toHaveLength(1);
    });

    it('un corte justo después de aceptar no deja la factura sin emitir ni al cliente sin confirmación', async () => {
      const q = await presupuestoEnviado('corte@cliente.test');
      await aceptar(q);
      expect(await vacia(q.id)).toBe(true);
      // Como queda la base si el proceso muere al confirmar la transacción: factura en borrador y todo por hacer.
      const { deposit_invoice_id: factura, workspace_id: ws } = getQuote(q.id)!;
      const otro = await presupuestoEnviado('corte2@cliente.test');
      negocioRun("UPDATE workspace_invoices SET emailed_at = NULL WHERE id = ?", factura);
      negocioRun("UPDATE quotes SET status = 'accepted', accepted_at = ?, acceptance = ?, workspace_id = ?, deposit_invoice_id = ? WHERE id = ?", Date.now(), getQuote(q.id)!.acceptance, ws, factura, otro.id);
      negocioRun("INSERT INTO aceptaciones_por_confirmar (quote_id, emitir, avisos, proximo_at, created_at) VALUES (?, 1, '[]', ?, ?)", otro.id, Date.now(), Date.now());
      await quotesTick(Date.now() + MIN);
      expect(getInvoice(factura!)!.status).toBe('issued');
      expect(para('corte2@cliente.test', 'quote_accepted')).toHaveLength(1);
      expect(fila(otro.id)).toBeUndefined();
    });

    it('a las 6 horas avisa a una persona, una vez, y a los tres días deja de intentarlo', async () => {
      correo.falla = true;
      try {
        const q = await presupuestoEnviado('nunca@cliente.test');
        await aceptar(q);
        await esperarCorreo('nunca@cliente.test');
        const inicio = Date.now();
        const clave = () => correo.avisos.filter((a) => a === `quote_confirmation_failed:${getQuote(q.id)!.workspace_id}`).length;
        await quotesTick(inicio + 60 * MIN);
        expect(clave()).toBe(0);
        for (let h = 7; h <= 71; h += 4) await quotesTick(inicio + h * 60 * MIN);
        expect(clave()).toBe(1);
        expect(fila(q.id)).toBeTruthy();
        await quotesTick(inicio + 75 * 60 * MIN);
        expect(fila(q.id)).toBeUndefined();
      } finally {
        correo.falla = false;
      }
    });

    it('si después sale, el aviso se cierra', async () => {
      correo.falla = true;
      const q = await presupuestoEnviado('tarde@cliente.test');
      const abierto = () => negocioGet('SELECT 1 FROM alerts WHERE dedupe_key = ? AND resolved_at IS NULL', `quote:${q.id}:confirmation_failed`);
      try {
        await aceptar(q);
        await esperarCorreo('tarde@cliente.test');
        // Las alertas son un doble en este fichero: se pone la que deja `avisarSinConfirmar`.
        insertAlert({ severity: 'info', type: 'quote_confirmation_failed', title: 'Confirmación sin enviar', message: '', dedupe_key: `quote:${q.id}:confirmation_failed` });
        await quotesTick(Date.now() + 7 * 60 * MIN);
        expect(abierto()).toBeTruthy();
      } finally {
        correo.falla = false;
      }
      await quotesTick(Date.now() + 12 * 60 * MIN);
      expect(fila(q.id)).toBeUndefined();
      expect(abierto()).toBeUndefined();
    });
  });
});
