/**
 * Presupuestos: los totales cuadran al céntimo con las facturas que generan
 * (pago único al 100 %, anticipo al 50 % + factura del resto, cuotas y IRPF),
 * la aceptación es única e idempotente, el enlace público solo se guarda como
 * hash (y cifrado para volver a copiarlo) y sin SMTP nada se rompe.
 */
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as brandmail from '../src/brandmail';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createUser, getInvoice, initDb, insertApiToken, listSubscriptions, negocioAll, negocioGet, negocioRun, guardarCaptacionOportunidad, marcarCaptacionNoContactar } from '../src/db';
import { savePortalSettings } from '../src/brandmail';
import { generateCycleDraft } from '../src/routes/billing';
import { getWorkspace } from '../src/db';
import { QuoteActor, QuoteError, acceptQuote, commentQuote, contentHash, createQuote, getQuote, quoteContent, getQuoteByPublicToken, registrarEnvio, quotesTick, updateQuote } from '../src/quotes';
import { hashPassword, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';
import { textoPdf } from './textopdf';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let headers: Record<string, string>;

async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, json };
}

const cliente: QuoteActor = { via: 'client_link', ip: '203.0.113.5', ua: 'pruebas' };
const datosAceptacion = (version: number) => ({
  version,
  name: 'Ana García',
  taxId: 'B12345674',
  companyName: 'Cliente SL',
  address: 'Calle Mayor 1, 28001 Madrid',
  country: 'ES',
  acceptTerms: true as const, ...ACEPTA_LEGAL,
});

async function crearYEnviar(body: Record<string, unknown>): Promise<Json> {
  let r = await call('POST', '/api/quotes', { customerName: 'Cliente SL', title: 'Web corporativa', ...body });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const id = r.json.quote.id;
  r = await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.quote;
}

let emailN = 0;
const nuevoEmail = () => `cliente${++emailN}@cliente.test`;

beforeAll(async () => {
  initDb();
  configurarLegal();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${secret}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21 });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('totales y vista previa', () => {
  it('calcula en servidor con IVA redondeado una vez por tipo y el descuento en la base', async () => {
    const r = await call('POST', '/api/quotes/preview', {
      lines: [
        { label: 'A', qty: 3, unitCents: 3333, taxRate: 21 },
        { label: 'B', qty: 1, unitCents: 1001, taxRate: 10 },
        { label: 'Hosting', qty: 1, unitCents: 1999, taxRate: 21, period: 'monthly' },
      ],
      discountPct: 10,
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const t = r.json.totals;
    expect(t.once.subtotalCents).toBe(9999 + 1001);
    // Descuento por grupo de IVA: 999,9 → 1000 y 100,1 → 100.
    expect(t.once.discountCents).toBe(1100);
    expect(t.once.baseCents).toBe(9900);
    // 8999 × 21 % = 1889,79 → 1890; 901 × 10 % = 90,1 → 90.
    expect(t.once.taxCents).toBe(1890 + 90);
    expect(t.once.totalCents).toBe(9900 + 1980);
    // Cuota: unitario descontado y redondeado (1999 × 0,9 = 1799,1 → 1799).
    expect(t.monthly.baseCents).toBe(1799);
    expect(t.monthly.taxCents).toBe(378);
    expect(t.monthly.totalCents).toBe(2177);
  });

  it('rechaza líneas inválidas con { error, code, errors }', async () => {
    const r = await call('POST', '/api/quotes/preview', { lines: [{ label: '', qty: 0, unitCents: -1 }] });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
    expect(r.json.errors['lines.0.label']).toBeTruthy();
    expect(r.json.errors['lines.0.unitCents']).toBeTruthy();
  });

  it('devuelve las líneas con su id y en el mismo orden', async () => {
    const r = await call('POST', '/api/quotes/preview', { lines: [{ id: 'l2', label: 'B', qty: 1, unitCents: 1 }, { id: 'l1', label: 'A', qty: 1, unitCents: 2 }] });
    expect(r.json.lines.map((l: Json) => l.id)).toEqual(['l2', 'l1']);
  });
});

describe('ciclo de vida y aceptación', () => {
  it('pago único al 100 %: la factura cuadra al céntimo con el presupuesto', async () => {
    const email = nuevoEmail();
    const q = await crearYEnviar({
      email,
      discountPct: 7.5,
      lines: [
        { label: 'Diseño', qty: 1, unitCents: 123456, taxRate: 21 },
        { label: 'Textos', qty: 2.5, unitCents: 3333, taxRate: 21 },
        { label: 'Libro', qty: 1, unitCents: 1999, taxRate: 4 },
      ],
    });
    expect(q.status).toBe('sent');
    expect(q.version).toBe(1);
    const r = acceptQuote(getQuote(q.id)!, datosAceptacion(1), cliente);
    expect(r.quote.status).toBe('accepted');
    expect(r.account.created).toBe(true);
    const inv = getInvoice(r.quote.deposit_invoice_id!)!;
    expect(inv.status).toBe('draft'); // onAccept por defecto: borrador
    const det = await call('GET', `/api/quotes/${q.id}`);
    expect(inv.total_cents).toBe(det.json.quote.totals.once.totalCents);
    expect(inv.total_cents).toBe(det.json.quote.totals.dueOnAccept.totalCents);
    expect(inv.tax_cents).toBe(det.json.quote.totals.once.taxCents);
    expect(inv.subtotal_cents).toBe(det.json.quote.totals.once.baseCents);
    // Sin resto: no hay factura del resto.
    const b = await call('POST', `/api/quotes/${q.id}/balance-invoice`);
    expect(b.status).toBe(409);
    expect(b.json.code).toBe('quote_no_balance');
  });

  it('anticipo al 50 % + factura del resto: suman exactamente el pago único', async () => {
    const q = await crearYEnviar({
      email: nuevoEmail(),
      depositPct: 50,
      discountPct: 10,
      lines: [
        { label: 'Desarrollo', qty: 1, unitCents: 100001, taxRate: 21 },
        { label: 'Formación', qty: 3, unitCents: 3333, taxRate: 10 },
      ],
    });
    const r = acceptQuote(getQuote(q.id)!, datosAceptacion(1), cliente);
    const det = await call('GET', `/api/quotes/${q.id}`);
    const t = det.json.quote.totals;
    const anticipo = getInvoice(r.quote.deposit_invoice_id!)!;
    expect(anticipo.total_cents).toBe(t.dueOnAccept.totalCents);
    let p = await call('POST', `/api/quotes/${q.id}/paid`);
    expect(p.status, JSON.stringify(p.json)).toBe(200);
    expect(p.json.quote.paidAt).toBeTruthy();
    expect(getInvoice(anticipo.id)!.status).toBe('draft'); // un borrador no se marca pagado solo
    let b: { status: number; json: Json };
    b = await call('POST', `/api/quotes/${q.id}/balance-invoice`);
    expect(b.status, JSON.stringify(b.json)).toBe(200);
    expect(b.json.created).toBe(true);
    const resto = getInvoice(b.json.invoiceId)!;
    expect(resto.subtotal_cents + anticipo.subtotal_cents).toBe(t.once.baseCents);
    // El IVA se redondea por factura: la suma puede diferir de un céntimo por tipo como mucho.
    expect(Math.abs(resto.tax_cents + anticipo.tax_cents - t.once.taxCents)).toBeLessThanOrEqual(2);
    expect(resto.total_cents).toBe(resto.subtotal_cents + resto.tax_cents - resto.irpf_cents);
    // Reintentos idempotentes.
    const b2 = await call('POST', `/api/quotes/${q.id}/balance-invoice`);
    expect(b2.json.created).toBe(false);
    expect(b2.json.invoiceId).toBe(resto.id);
    p = await call('POST', `/api/quotes/${q.id}/paid`);
    expect(p.status).toBe(200);
  });

  it('cuotas: la suscripción lleva el unitario descontado y la factura del ciclo cuadra', async () => {
    const q = await crearYEnviar({
      email: nuevoEmail(),
      discountPct: 10,
      recurringStart: 'manual',
      lines: [
        { label: 'Alta', qty: 1, unitCents: 5000, taxRate: 21 },
        { label: 'Mantenimiento', qty: 3, unitCents: 1999, taxRate: 21, period: 'monthly' },
      ],
    });
    const r = acceptQuote(getQuote(q.id)!, datosAceptacion(1), cliente);
    const wsId = r.quote.workspace_id!;
    expect(listSubscriptions(wsId)).toHaveLength(0); // inicio manual
    let a = await call('POST', `/api/quotes/${q.id}/activate-recurring`);
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    expect(a.json.activated).toBe(true);
    a = await call('POST', `/api/quotes/${q.id}/activate-recurring`);
    expect(a.json.activated).toBe(false);
    const subs = listSubscriptions(wsId);
    expect(subs).toHaveLength(1);
    expect(subs[0].unit_cents).toBe(1799);
    expect(subs[0].qty).toBe(3);
    // Ciclo completo: alta anterior al inicio del ciclo para que no se prorratee.
    negocioRun('UPDATE workspace_subscriptions SET started_at = 0, status_changed_at = NULL WHERE workspace_id = ?', wsId);
    // Un mes completo anclado al día de facturación de la cuenta.
    const ws = getWorkspace(wsId)!;
    const cycle = { start: new Date(2026, 0, ws.billing_day).getTime(), end: new Date(2026, 1, ws.billing_day).getTime() };
    const draft = generateCycleDraft(ws, cycle);
    expect(draft).toBeTruthy();
    const det = await call('GET', `/api/quotes/${q.id}`);
    expect(draft!.total_cents).toBe(det.json.quote.totals.monthly.totalCents);
  });

  it('muestra el IRPF como en las facturas', async () => {
    setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', vatRate: 21, defaultIrpfRate: 15 });
    try {
      const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Consultoría', qty: 1, unitCents: 100000, taxRate: 21 }] });
      expect(q.totals.once.irpfCents).toBe(15000);
      expect(q.totals.once.totalCents).toBe(100000 + 21000 - 15000);
      const r = acceptQuote(getQuote(q.id)!, datosAceptacion(1), cliente);
      const inv = getInvoice(r.quote.deposit_invoice_id!)!;
      expect(inv.irpf_cents).toBe(15000);
      expect(inv.total_cents).toBe(q.totals.once.totalCents);
    } finally {
      setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', vatRate: 21 });
    }
  });

  it('solo se acepta una vez y exige la versión vigente', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 50000 }] });
    // Cambio tras el envío y reenvío: la versión 1 ya no vale.
    updateQuote(getQuote(q.id)!, { lines: [{ label: 'Web', qty: 1, unitCents: 60000 }] }, 'admin');
    const s = await call('POST', `/api/quotes/${q.id}/send`, { sendEmail: false });
    expect(s.json.quote.version).toBe(2);
    expect(() => acceptQuote(getQuote(q.id)!, datosAceptacion(1), cliente)).toThrow(QuoteError);
    try {
      acceptQuote(getQuote(q.id)!, datosAceptacion(1), cliente);
    } catch (e) {
      expect((e as QuoteError).code).toBe('quote_changed');
    }
    const fila = getQuote(q.id)!;
    acceptQuote(fila, datosAceptacion(2), cliente);
    // Segunda aceptación con la fila antigua: la comprobación va dentro de la transacción.
    let code = '';
    try {
      acceptQuote(fila, datosAceptacion(2), cliente);
    } catch (e) {
      code = (e as QuoteError).code;
    }
    expect(code).toBe('quote_not_open');
    const invs = negocioAll<{ id: string }>("SELECT id FROM workspace_invoices WHERE workspace_id = ?", getQuote(q.id)!.workspace_id);
    expect(invs).toHaveLength(1);
    // Un presupuesto aceptado no se edita.
    const p = await call('PATCH', `/api/quotes/${q.id}`, { title: 'Otro' });
    expect(p.status).toBe(409);
    expect(p.json.code).toBe('quote_locked');
  });

  it('limita los comentarios a 10 por hora y pasa a cambios pedidos', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 1000 }] });
    let fila = getQuote(q.id)!;
    for (let i = 0; i < 10; i++) fila = commentQuote(fila, `Comentario número ${i}`, cliente);
    // Un doble clic: el mismo texto otra vez no es otro comentario ni gasta el límite.
    fila = commentQuote(fila, 'Comentario número 9', cliente);
    expect(negocioAll("SELECT 1 FROM quote_events WHERE quote_id = ? AND type = 'comment'", fila.id)).toHaveLength(10);
    expect(fila.status).toBe('changes_requested');
    let code = '';
    try {
      commentQuote(fila, 'Uno más de la cuenta', cliente);
    } catch (e) {
      code = (e as QuoteError).code;
    }
    expect(code).toBe('rate_limited');
  });

  it('caduca los vencidos en la tarea programada', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 1000 }] });
    negocioRun('UPDATE quotes SET valid_until = ? WHERE id = ?', Date.now() - 1000, q.id);
    await quotesTick();
    expect(getQuote(q.id)!.status).toBe('expired');
  });
});

describe('enlace público y correo', () => {
  it('guarda solo el hash (y el cifrado) y el administrador puede volver a copiar el enlace', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 1000 }] });
    const det = await call('GET', `/api/quotes/${q.id}`);
    const url: string = det.json.url;
    expect(url).toMatch(/^https:\/\/www\.nubimio\.test\/presupuesto\/[A-Za-z0-9_-]{43}$/);
    const token = url.split('/presupuesto/')[1];
    const fila = negocioGet<{ public_token_hash: string; public_token_enc: string }>('SELECT public_token_hash, public_token_enc FROM quotes WHERE id = ?', q.id)!;
    expect(fila.public_token_hash).toBe(crypto.createHash('sha256').update(token).digest('hex'));
    expect(fila.public_token_enc).not.toContain(token);
    expect(getQuoteByPublicToken(token)?.id).toBe(q.id);
    // Nunca en la auditoría.
    const audit = negocioAll<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE detail LIKE ?", `%${token}%`);
    expect(audit[0].n).toBe(0);
  });

  it('sin SMTP el envío funciona y lo indica', async () => {
    let r = await call('POST', '/api/quotes', { customerName: 'X', title: 'Y', email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 1000 }] });
    r = await call('POST', `/api/quotes/${r.json.quote.id}/send`, { sendEmail: true });
    expect(r.status).toBe(200);
    expect(r.json.emailed).toBe(false);
    expect(typeof r.json.emailError).toBe('string');
  });

  it('el PDF deja claro que es un presupuesto', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 1000 }] });
    const r = await app.inject({ method: 'GET', url: `/api/quotes/${q.id}/pdf`, headers });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('application/pdf');
    expect(r.headers['content-disposition']).toContain(q.number);
  });

  it('aceptado, el PDF dice quién aceptó, cuándo y dónde; lo que registra la administración no es del cliente', async () => {
    const pdf = async (id: string) => textoPdf((await app.inject({ method: 'GET', url: `/api/quotes/${id}/pdf`, headers })).rawPayload);
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 1000 }] });
    expect(await pdf(q.id)).toContain('(Importante)');
    acceptQuote(getQuote(q.id)!, datosAceptacion(1), cliente);
    const hecho = (await pdf(q.id)).replace(/\) Tj[\s\S]*?Td \(/g, ' ');
    expect(hecho).toContain('Presupuesto aceptado');
    expect(hecho).toContain('Ana Garc');
    expect(hecho).toContain('en nombre de Cliente SL');
    expect(hecho).toContain('en el enlace del presupuesto');
    expect(hecho).toContain('los datos indicados al aceptar');
    expect(hecho).not.toContain(`NIF ${datosAceptacion(1).taxId}`);
    expect(hecho).not.toContain('(Importante)');

    const b = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 1000 }] });
    acceptQuote(getQuote(b.id)!, datosAceptacion(1), { via: 'admin', userId: null } as QuoteActor);
    const delAdmin = await pdf(b.id);
    expect(delAdmin).toContain('Nubimio registr');
    expect(delAdmin).not.toContain('en el enlace del presupuesto');
  });

  it('numera PRE-<año>-<nnnn> y solo deja borrar borradores', async () => {
    const r = await call('POST', '/api/quotes', { customerName: 'X', title: 'Y' });
    expect(r.json.quote.number).toMatch(new RegExp(`^PRE-${new Date().getFullYear()}-\\d{4}$`));
    expect((await call('DELETE', `/api/quotes/${r.json.quote.id}`)).status).toBe(200);
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 1000 }] });
    const d = await call('DELETE', `/api/quotes/${q.id}`);
    expect(d.status).toBe(409);
    expect(d.json.code).toBe('quote_not_deletable');
  });

  it('registrar el cobro con su fecha: guarda la indicada y rechaza una futura o anterior a la aceptación', async () => {
    const DIA = 24 * 60 * 60 * 1000;
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 100000 }] });
    const ac = acceptQuote(getQuote(q.id)!, datosAceptacion(1), cliente);
    const aceptado = ac.quote.accepted_at!;

    let r = await call('POST', `/api/quotes/${q.id}/paid`, { paidAt: Date.now() + 3 * DIA });
    expect(r.status, 'futura').toBe(400);
    expect(r.json.error).toMatch(/futura/);
    r = await call('POST', `/api/quotes/${q.id}/paid`, { paidAt: aceptado - 10 * DIA });
    expect(r.status, 'anterior a la aceptación').toBe(400);
    expect(getQuote(q.id)!.paid_at, 'los rechazos no lo cobran').toBeNull();

    const cobro = aceptado - DIA / 2;
    r = await call('POST', `/api/quotes/${q.id}/paid`, { paidAt: cobro });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(getQuote(q.id)!.paid_at).toBe(cobro);
    // Repetir la llamada (reintenta un inicio pendiente) no mueve la fecha.
    r = await call('POST', `/api/quotes/${q.id}/paid`, { paidAt: Date.now() });
    expect(r.status).toBe(200);
    expect(getQuote(q.id)!.paid_at).toBe(cobro);
  });

  it('registrar el cobro sin fecha sigue siendo de hoy', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Web', qty: 1, unitCents: 100000 }] });
    acceptQuote(getQuote(q.id)!, datosAceptacion(1), cliente);
    const antes = Date.now();
    const r = await call('POST', `/api/quotes/${q.id}/paid`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(getQuote(q.id)!.paid_at).toBeGreaterThanOrEqual(antes);
  });

  it('exige administrador', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/quotes' });
    expect(r.statusCode).toBe(401);
  });
});


describe('recordatorios de propuestas', () => {
  it('las propuestas retiradas no reciben recordatorio mientras que un presupuesto ordinario sigue su flujo', async () => {
    const slug = 'ciclo-recordatorio';
    guardarCaptacionOportunidad({ slug, id_fuente: null, nombre: 'Prueba', estado: 'presentada', datos: '{}' });
    const base = { customerName: 'Prueba', title: 'Prueba', lines: [{ label: 'Prueba', qty: 1, unitCents: 1000, taxRate: 21 }] };
    const retirada = createQuote({ ...base, email: 'retirada@example.test', propuestaSlug: slug }, 'prueba');
    const normal = createQuote({ ...base, email: 'normal@example.test' }, 'prueba');
    for (const q of [retirada, normal]) {
      registrarEnvio(q, {}, 'prueba');
      negocioRun('UPDATE quotes SET sent_at = ?, valid_until = ?, reminder_sent_at = NULL WHERE id = ?', Date.now() - 2 * 86_400_000, Date.now() + 60 * 60_000, q.id);
    }
    marcarCaptacionNoContactar(slug);
    const salida = vi.spyOn(brandmail, 'sendBrandMail').mockResolvedValue({ ok: true });
    const disponible = vi.spyOn(brandmail, 'canSendMail').mockReturnValue(true);
    try {
      await quotesTick();
      const destinatarios = salida.mock.calls.map(([m]) => m.to);
      expect(destinatarios).not.toContain('retirada@example.test');
      expect(destinatarios).toContain('normal@example.test');
      expect(getQuote(retirada.id)!.reminder_sent_at).toBeNull();
      expect(getQuote(normal.id)!.reminder_sent_at).not.toBeNull();
    } finally {
      salida.mockRestore();
      disponible.mockRestore();
    }
  });
});

describe('la web de una página y su renovación', () => {
  const web = { label: 'Web de una página, con alojamiento y correo', qty: 1, unitCents: 19900, period: 'once' };
  let renovacion: string;

  beforeAll(async () => {
    const p = await call('POST', '/api/products', { name: 'Renovación de la web de una página', billingModel: 'subscription', interval: 'yearly', priceCents: 9480, firstChargeMonths: 12 });
    expect(p.status, JSON.stringify(p.json)).toBe(201);
    renovacion = p.json.product.id;
  });

  it('no se envía sin su renovación desde el segundo año', async () => {
    const r = await call('POST', '/api/quotes', { customerName: 'Cliente SL', title: 'Web', email: nuevoEmail(), lines: [web] });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const enviado = await call('POST', `/api/quotes/${r.json.quote.id}/send`, { sendEmail: false });
    expect(enviado.status).toBe(409);
    expect(enviado.json.code).toBe('falta_renovacion');
    expect(getQuote(r.json.quote.id)!.status).toBe('draft');
    // Una línea anual con el mismo nombre que se paga ya no es la renovación.
    const yaPagada = await call('PATCH', `/api/quotes/${r.json.quote.id}`, { lines: [web, { label: 'Renovación de la web de una página', qty: 1, unitCents: 9480, period: 'yearly' }] });
    expect(yaPagada.status, JSON.stringify(yaPagada.json)).toBe(200);
    expect((await call('POST', `/api/quotes/${r.json.quote.id}/send`, { sendEmail: false })).json.code).toBe('falta_renovacion');
  });

  it('con la renovación del catálogo, aplazada 12 meses, sí se envía', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [web, { productId: renovacion, label: 'Renovación de la web de una página', qty: 1, unitCents: 9480, period: 'yearly' }] });
    expect(q.status).toBe('sent');
  });
});

describe('un solo alta automática de web por presupuesto', () => {
  let estandar: string;
  let renovacion: string;
  let aMedida: string;
  let otra: string;
  beforeAll(async () => {
    const crearProducto = async (datos: Record<string, unknown>) => {
      const p = await call('POST', '/api/products', datos);
      expect(p.status, JSON.stringify(p.json)).toBe(201);
      return p.json.product.id as string;
    };
    estandar = await crearProducto({ name: 'Web de una página', category: 'web', priceCents: 19900, provision: { kind: 'web' } });
    renovacion = await crearProducto({ name: 'Renovación de la web de una página', category: 'web', billingModel: 'subscription', interval: 'yearly', priceCents: 9480, firstChargeMonths: 12 });
    aMedida = await crearProducto({ name: 'Web automática personalizada A', category: 'web', priceCents: 56000, provision: { kind: 'web' } });
    otra = await crearProducto({ name: 'Web automática personalizada B', category: 'web', priceCents: 58000, provision: { kind: 'web' } });
  });
  const web = (productId: string, qty = 1) => ({ productId, label: 'Desarrollo web', qty, unitCents: 19900, period: 'once' });
  const cuota = () => ({ productId: renovacion, label: 'Renovación', qty: 1, unitCents: 9480, period: 'yearly' });
  async function crear(lines: unknown[]) {
    const r = await call('POST', '/api/quotes', { customerName: 'Cliente SL', title: 'Web', email: nuevoEmail(), lines });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.quote.id as string;
  }
  async function noEnviar(lines: unknown[]) {
    const id = await crear(lines);
    const r = await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
    expect(r.status, JSON.stringify(r.json)).toBe(409);
    expect(r.json.code).toBe('quote_web_multiple');
    expect(getQuote(id)!.status).toBe('draft');
    expect(getQuote(id)!.version).toBe(0);
  }
  it('rechaza un alta estándar correcta junto a otra web automática', async () => {
    await noEnviar([web(estandar), cuota(), web(aMedida)]);
  });
  it('rechaza dos webs automáticas personalizadas distintas', async () => {
    await noEnviar([web(aMedida), web(otra)]);
  });
  it.each([2, 1.5, 0.5])('rechaza un único producto de alta automática con cantidad %s', async (qty) => {
    await noEnviar([web(aMedida, qty)]);
  });
  it('respeta una versión histórica ya ofrecida y no la reescribe al reenviar o aceptar', async () => {
    const id = await crear([web(aMedida), web(otra)]);
    // Simula un envío del comportamiento anterior. No modifica contratos reales.
    const c = quoteContent(getQuote(id)!);
    const ahora = Date.now();
    const hash = contentHash(c);
    negocioRun('INSERT INTO quote_versions (quote_id, version, content, hash, sent_at) VALUES (?, 1, ?, ?, ?)', id, JSON.stringify(c), hash, ahora);
    negocioRun("UPDATE quotes SET status = 'sent', version = 1, sent_at = ?, valid_until = ? WHERE id = ?", ahora, ahora + 86_400_000, id);
    const anterior = await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
    expect(anterior.status).toBe(200);
    expect(anterior.json.quote.version).toBe(1);
    const aceptado = acceptQuote(getQuote(id)!, datosAceptacion(1), cliente);
    expect(aceptado.quote.status).toBe('accepted');
    expect(negocioAll<{ hash: string }>('SELECT hash FROM quote_versions WHERE quote_id = ?', id)).toEqual([{ hash }]);
  });
  it('rechaza una edición que añade otra web automática y conserva la versión ya ofrecida', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [web(aMedida)] });
    const v = negocioGet<{ hash: string }>('SELECT hash FROM quote_versions WHERE quote_id = ? AND version = 1', q.id)!;
    expect((await call('PATCH', `/api/quotes/${q.id}`, { lines: [web(aMedida), web(otra)] })).status).toBe(200);
    const r = await call('POST', `/api/quotes/${q.id}/send`, { sendEmail: false });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('quote_web_multiple');
    expect(getQuote(q.id)!.version).toBe(1);
    expect(negocioAll<{ hash: string }>('SELECT hash FROM quote_versions WHERE quote_id = ?', q.id)).toEqual([v]);
  });
  it('admite una sola web automática con extras manuales y otra web en presupuesto separado', async () => {
    const p = await call('POST', '/api/products', { name: 'Diseño manual adicional', category: 'web', priceCents: 40000, provision: { kind: 'none' } });
    expect(p.status).toBe(201);
    const q1 = await crearYEnviar({ email: nuevoEmail(), lines: [web(estandar), cuota(), { productId: p.json.product.id, label: 'Desarrollo manual adicional', qty: 2, unitCents: 40000 }, { label: 'Textos manuales', qty: 3, unitCents: 1500 }] });
    const q2 = await crearYEnviar({ email: nuevoEmail(), lines: [web(aMedida)] });
    expect(q1.status).toBe('sent');
    expect(q2.status).toBe('sent');
  });
});

describe('la oferta estándar usa exactamente su renovación a los 12 meses', () => {
  let alta: string;
  let renovacion: string;
  beforeAll(async () => {
    const a = await call('POST', '/api/products', { name: 'Pack Arranque', category: 'web', serviceGroup: 'Web de una página', priceCents: 19900, provision: { kind: 'web' } });
    const r = await call('POST', '/api/products', { name: 'Renovación Pack Arranque', category: 'web', serviceGroup: 'Web de una página', billingModel: 'subscription', interval: 'yearly', priceCents: 9480, firstChargeMonths: 12 });
    expect(a.status).toBe(201);
    expect(r.status).toBe(201);
    alta = a.json.product.id;
    renovacion = r.json.product.id;
  });

  const web = () => ({ productId: alta, label: 'Web para el negocio', qty: 1, unitCents: 19900, period: 'once' });
  const cuota = (cents: number) => ({ productId: renovacion, label: 'Renovación', qty: 1, unitCents: cents, period: 'yearly' });
  async function crear(lines: unknown[]) {
    const r = await call('POST', '/api/quotes', { customerName: 'Cliente SL', title: 'Web', email: nuevoEmail(), lines });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.quote.id as string;
  }
  async function comprobarBloqueo(id: string) {
    const r = await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
    expect(r.status, JSON.stringify(r.json)).toBe(409);
    expect(r.json.code).toBe('falta_renovacion');
    expect(getQuote(id)!.status).toBe('draft');
    expect(getQuote(id)!.version).toBe(0);
  }

  it('no envía una renovación a 0 €, aunque esté aplazada 12 meses', async () => {
    await comprobarBloqueo(await crear([web(), cuota(0)]));
  });

  it.each([0, 6])('no envía una renovación configurada a %i meses en lugar de 12', async (meses) => {
    expect((await call('PATCH', `/api/products/${renovacion}`, { firstChargeMonths: meses })).status).toBe(200);
    try {
      await comprobarBloqueo(await crear([web(), cuota(9480)]));
    } finally {
      expect((await call('PATCH', `/api/products/${renovacion}`, { firstChargeMonths: 12 })).status).toBe(200);
    }
  });

  it('no envía el alta estándar sin renovación aunque falte la configuración del catálogo', async () => {
    expect((await call('PATCH', `/api/products/${renovacion}`, { active: false })).status).toBe(200);
    try {
      await comprobarBloqueo(await crear([web()]));
    } finally {
      expect((await call('PATCH', `/api/products/${renovacion}`, { active: true })).status).toBe(200);
    }
  });

  it('respeta una versión histórica ya enviada con seis meses y no la reescribe al reenviar o aceptar', async () => {
    expect((await call('PATCH', `/api/products/${renovacion}`, { firstChargeMonths: 6 })).status).toBe(200);
    try {
      const id = await crear([web(), cuota(9480)]);
      // Simula una versión congelada por el comportamiento anterior: el contrato ya fue ofrecido.
      const c = quoteContent(getQuote(id)!);
      const ahora = Date.now();
      negocioRun('INSERT INTO quote_versions (quote_id, version, content, hash, sent_at) VALUES (?, 1, ?, ?, ?)', id, JSON.stringify(c), contentHash(c), ahora);
      negocioRun("UPDATE quotes SET status = 'sent', version = 1, sent_at = ?, valid_until = ? WHERE id = ?", ahora, ahora + 86_400_000, id);
      const reenviado = await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
      expect(reenviado.status, JSON.stringify(reenviado.json)).toBe(200);
      expect(reenviado.json.quote.version).toBe(1);
      expect(reenviado.json.quote.lines[1].firstChargeMonths).toBe(6);
      const aceptado = acceptQuote(getQuote(id)!, datosAceptacion(1), cliente);
      expect(aceptado.quote.status).toBe('accepted');
      expect(aceptado.quote.version).toBe(1);
    } finally {
      expect((await call('PATCH', `/api/products/${renovacion}`, { firstChargeMonths: 12 })).status).toBe(200);
    }
  });

  it.each([[2, 1], [1, 2], [1.5, 1.5]])('no envía %s altas con %s renovaciones', async (altas, cuotas) => {
    await comprobarBloqueo(await crear([{ ...web(), qty: altas }, { ...cuota(9480), qty: cuotas }]));
  });

  it('no envía dos altas y dos renovaciones: el circuito solo entrega una web por presupuesto', async () => {
    for (const lines of [[{ ...web(), qty: 2 }, { ...cuota(9480), qty: 2 }], [web(), web(), cuota(9480), cuota(9480)]]) {
      await comprobarBloqueo(await crear(lines));
    }
  });

  it('no envía una renovación sin importe efectivo por el descuento global', async () => {
    const id = await crear([web(), cuota(9480)]);
    expect((await call('PATCH', `/api/quotes/${id}`, { discountPct: 100 })).status).toBe(200);
    await comprobarBloqueo(id);
  });

  it('no confunde el pago único con una cuota', async () => {
    await comprobarBloqueo(await crear([{ ...web(), period: 'monthly' }, cuota(9480)]));
  });

  it('no omite la renovación en una promoción de alta gratuita', async () => {
    await comprobarBloqueo(await crear([{ ...web(), unitCents: 0 }]));
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ ...web(), unitCents: 0 }, cuota(9480)] });
    expect(q.status).toBe('sent');
  });

  it('no envía una nueva versión con un producto seleccionado que ya no existe; sí permite una línea libre', async () => {
    const p = await call('POST', '/api/products', { name: 'Web de una página', category: 'web', serviceGroup: 'Web de una página', priceCents: 19900 });
    expect(p.status).toBe(201);
    const id = await crear([{ ...web(), productId: p.json.product.id }, cuota(9480)]);
    const borrado = await call('DELETE', `/api/products/${p.json.product.id}`);
    expect(borrado.json.archived).toBe(false);
    const r = await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
    expect(r.status, JSON.stringify(r.json)).toBe(409);
    expect(r.json.code).toBe('quote_product_deleted');
    expect(getQuote(id)!.status).toBe('draft');
    expect(getQuote(id)!.version).toBe(0);
    expect((await call('PATCH', `/api/quotes/${id}`, { lines: [{ label: 'Desarrollo personalizado', qty: 1, unitCents: 19900 }] })).status).toBe(200);
    expect((await call('POST', `/api/quotes/${id}/send`, { sendEmail: false })).status).toBe(200);
  });

  it('conserva una renovación válida del borrador si el producto existe pero está inactivo', async () => {
    const id = await crear([web(), cuota(9480)]);
    expect((await call('PATCH', `/api/products/${renovacion}`, { active: false })).status).toBe(200);
    try {
      const r = await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.quote.lines[1].firstChargeMonths).toBe(12);
    } finally {
      expect((await call('PATCH', `/api/products/${renovacion}`, { active: true })).status).toBe(200);
    }
  });

  it('rechaza una edición incoherente al reenviar y conserva intacta la versión ofrecida', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [web(), cuota(9480)] });
    const v = negocioGet<{ hash: string }>('SELECT hash FROM quote_versions WHERE quote_id = ? AND version = 1', q.id)!;
    expect((await call('PATCH', `/api/quotes/${q.id}`, { discountPct: 100 })).status).toBe(200);
    const r = await call('POST', `/api/quotes/${q.id}/send`, { sendEmail: false });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('falta_renovacion');
    expect(getQuote(q.id)!.version).toBe(1);
    expect(negocioAll<{ hash: string }>('SELECT hash FROM quote_versions WHERE quote_id = ?', q.id)).toEqual([v]);
  });

  it('mantiene una renovación independiente de un cliente existente', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [cuota(9480)] });
    expect(q.status).toBe('sent');
  });

  it('mantiene condiciones históricas de un producto con nombre conocido pero sin grupo comercial explícito', async () => {
    const a = await call('POST', '/api/products', { name: 'Pack Arranque', category: 'web', priceCents: 12000, provision: { kind: 'web' } });
    const r = await call('POST', '/api/products', { name: 'Renovación Pack Arranque', category: 'web', billingModel: 'subscription', interval: 'yearly', firstChargeMonths: 6, priceCents: 3900 });
    expect(a.status).toBe(201);
    expect(r.status).toBe(201);
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [{ ...web(), productId: a.json.product.id, unitCents: 12000 }, { ...cuota(3900), productId: r.json.product.id }] });
    expect(q.status).toBe('sent');
    expect(q.lines[1].firstChargeMonths).toBe(6);
  });

  it('mantiene la identidad reconocida por slug cuando cambia el nombre visible del producto agrupado', async () => {
    expect((await call('PATCH', `/api/products/${alta}`, { name: 'Oferta web renombrada' })).status).toBe(200);
    expect((await call('PATCH', `/api/products/${renovacion}`, { name: 'Renovación renombrada' })).status).toBe(200);
    try {
      await comprobarBloqueo(await crear([web()]));
      const q = await crearYEnviar({ email: nuevoEmail(), lines: [web(), cuota(9480)] });
      expect(q.status).toBe('sent');
    } finally {
      expect((await call('PATCH', `/api/products/${alta}`, { name: 'Pack Arranque' })).status).toBe(200);
      expect((await call('PATCH', `/api/products/${renovacion}`, { name: 'Renovación Pack Arranque' })).status).toBe(200);
    }
  });

  it('no usa una renovación desagrupada como si fuera el producto moderno explícito', async () => {
    const r = await call('POST', '/api/products', { name: 'Renovación Pack Arranque', category: 'web', billingModel: 'subscription', interval: 'yearly', firstChargeMonths: 12, priceCents: 9480 });
    expect(r.status).toBe(201);
    await comprobarBloqueo(await crear([web(), { ...cuota(9480), productId: r.json.product.id }]));
  });

  it('admite importes negociados y no impone 12 meses a un producto personalizado', async () => {
    const q = await crearYEnviar({ email: nuevoEmail(), lines: [web(), cuota(8500)] });
    expect(q.status).toBe('sent');
    const p = await call('POST', '/api/products', { name: 'Cuota personalizada', serviceGroup: 'Web de una página', billingModel: 'subscription', interval: 'yearly', priceCents: 7200, firstChargeMonths: 6 });
    expect(p.status).toBe(201);
    const especial = await crearYEnviar({ email: nuevoEmail(), lines: [{ label: 'Desarrollo personalizado', qty: 1, unitCents: 88000 }, { productId: p.json.product.id, label: 'Cuota personalizada', qty: 1, unitCents: 7200, period: 'yearly' }] });
    expect(especial.status).toBe('sent');
  });
});

describe('webs Esencial, Profesional y a medida: dos pagos y cuotas desde la publicación', () => {
  const alta = (label: string) => ({ label, qty: 1, unitCents: 39900, period: 'once' as const });
  const crear = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
    createQuote({ customerName: 'Cliente SL', title: 'Web', lines: lines as never, ...extra }, 'pruebas');

  it('salen de serie con el 50 % y el inicio manual', () => {
    for (const nombre of ['Web Esencial', 'Web Profesional', 'Web a medida: alta']) {
      const q = crear([alta(nombre)]);
      expect([q.deposit_pct, q.recurring_start], nombre).toEqual([50, 'manual']);
    }
  });

  it('la web de una página, la tienda y una cuota suelta se quedan como estaban', () => {
    for (const lines of [[alta('Web de una página')], [alta('Tienda online')], [{ label: 'Web Esencial, cuota', qty: 1, unitCents: 1990, period: 'monthly' }]]) {
      const q = crear(lines);
      expect([q.deposit_pct, q.recurring_start]).toEqual([100, 'on_payment']);
    }
  });

  it('lo que indica quien lo prepara manda', () => {
    const q = crear([alta('Web Esencial')], { depositPct: 100, recurringStart: 'on_payment' });
    expect([q.deposit_pct, q.recurring_start]).toEqual([100, 'on_payment']);
  });
});
