/**
 * Aviso de impago al cliente: apagado por defecto; con el interruptor activo,
 * cada etapa (vencida, suspendida, cancelada) escribe una sola vez al correo
 * de facturación de la cuenta. Sin el aviso enviado, y sin que se cumpla la
 * fecha que da, no se suspende ni se cancela nada.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { msg: Record<string, unknown> }[], fallar: false }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: Record<string, unknown>, msg: Record<string, unknown>) => {
      if (smtp.fallar) throw new real.MailError('El servidor de correo no responde.');
      smtp.enviados.push({ msg });
    },
  };
});

/** Dominios cuyo correo lleva la propia cuenta: con ella suspendida, sus buzones están cerrados. */
const propios = vi.hoisted(() => new Set<string>());
vi.mock('../src/cuentacorreo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cuentacorreo')>()),
  vistaCorreoCuenta: async () => ({ enabled: true, domains: [...propios].map((domain) => ({ domain })) }),
}));

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { exigibleAlTerminar, textoAvisoImpago } from '../src/avisosimpago';
import { dunningTick, reactivateWorkspaceIfCurrent } from '../src/billingauto';
import { esAvisoInterno, savePortalSettings } from '../src/brandmail';
import { closeDb, createUser, getInvoice, getWorkspace, initDb, insertApiToken, listWorkspaceAlerts, negocioGet, negocioRun, setSetting, updateInvoice } from '../src/db';
import type { InvoiceLine, InvoiceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DAY = 86_400_000;
let app: FastifyInstance;
let headers: Record<string, string>;
let sesion: Record<string, string>;

async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: unknown, h = headers): Promise<{ status: number; json: Json }> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? h : { ...h, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin cuerpo JSON */
  }
  return { status: r.statusCode, json };
}

async function cuenta(nombre: string, billingEmail: string | null): Promise<string> {
  const r = await call('POST', '/api/workspaces', { name: nombre, ...(billingEmail ? { billingEmail } : {}) });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const id = r.json.workspace.id as string;
  // Una factura completa exige el NIF del cliente.
  const p = await call('PATCH', `/api/workspaces/${id}`, { billingTaxId: 'A11111119', billingAddress: 'Calle Mayor 1, 28001 Madrid' });
  expect(p.status, JSON.stringify(p.json)).toBe(200);
  return id;
}

/** Factura emitida de una línea, vencida hace `dias` días. */
async function facturaVencida(wsId: string, cents: number, dias: number): Promise<string> {
  const ahora = Date.now();
  let r = await call('POST', `/api/workspaces/${wsId}/invoices`, {
    lines: [{ label: 'Servicio', qty: 1, unitCents: cents }],
    taxRate: 0,
    periodStart: ahora - 60 * DAY,
    periodEnd: ahora - 30 * DAY,
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const id = r.json.invoice.id as string;
  r = await call('PATCH', `/api/invoices/${id}`, { status: 'issued' });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  updateInvoice(id, { due_at: ahora - dias * DAY });
  return id;
}

/** El aviso sale sin esperar al ciclo: se deja correr la cola de promesas. */
async function asentar(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

const avisosA = (email: string) => smtp.enviados.filter((e) => e.msg.to === email);
const ciclo = async (ms: number): Promise<void> => {
  dunningTick(ms);
  dunningTick(ms);
  await asentar();
};
const dia = (ms: number) => new Date(ms).toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Madrid' });

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@impago.test', hashPassword('secreto123'), 'admin');
  const token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${token}` };
  sesion = { cookie: `skyway_token=${signToken(admin.id)}`, 'sec-fetch-site': 'same-origin' };
  app = buildApp();
  await app.ready();
  let r = await call('PUT', '/api/billing/profile', {
    companyName: 'Nubimio Pruebas',
    taxId: 'B12345674',
    address: 'Calle Mayor 1, 28001 Madrid',
    iban: 'ES9121000418450200051332',
    accountHolder: 'Nubimio Pruebas SL',
    smtpHost: 'smtp.ejemplo.test',
    smtpPort: 587,
    smtpFrom: 'facturas@ejemplo.test',
  }, sesion);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  r = await call('PUT', '/api/billing/automation', { dunningGraceDays: 14, dunningCancelDays: 44 });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  savePortalSettings({ publicUrl: 'https://nubimio.test', supportEmail: 'hola@nubimio.test' });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  smtp.enviados.length = 0;
  smtp.fallar = false;
});

describe('aviso de impago al cliente', () => {
  it('está apagado por defecto: la factura vence y no se escribe a nadie', async () => {
    const auto = await call('GET', '/api/billing/automation');
    expect(auto.json.automation.emailOnOverdue).toBe(false);
    const ws = await cuenta('Apagado', 'apagado@cliente.test');
    await facturaVencida(ws, 12100, 2);
    dunningTick(Date.now());
    await asentar();
    expect(getWorkspace(ws)?.dunning_stage).toBe(1);
    expect(avisosA('apagado@cliente.test')).toHaveLength(0);
  });

  it('activado, avisa una vez al vencer, con el importe y los datos de la transferencia', async () => {
    const r = await call('PUT', '/api/billing/automation', { emailOnOverdue: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.automation.emailOnOverdue).toBe(true);

    const ws = await cuenta('Vencida', 'pagos@vencida.test');
    await facturaVencida(ws, 12100, 2);
    dunningTick(Date.now());
    await asentar();
    const enviados = avisosA('pagos@vencida.test');
    expect(enviados).toHaveLength(1);
    const msg = enviados[0].msg;
    expect(String(msg.subject)).toContain('Factura pendiente de pago');
    const texto = String(msg.text);
    expect(texto).toContain('121,00 €');
    expect(texto).toContain('ES9121000418450200051332');
    expect(texto).toContain('Importe pendiente: 121,00 €');
    // El titular de la cuenta sale solo junto al IBAN; el NIF, nunca.
    expect(texto).toContain('Titular de la cuenta: Nubimio Pruebas');
    expect(`${String(msg.subject)}\n${texto}\n${String(msg.html)}`).not.toMatch(/B12345674/);
    expect(texto).toContain('https://nubimio.test/clientes/facturas');

    // El ciclo vuelve a pasar: la etapa no avanza y no se repite el aviso.
    dunningTick(Date.now());
    await asentar();
    expect(avisosA('pagos@vencida.test')).toHaveLength(1);
  });

  it('si la cuenta puede pagar con tarjeta, el aviso lo dice y el botón lleva a pagar', async () => {
    setSetting('stripeSecretKey', 'sk_live_prueba');
    try {
      const ws = await cuenta('Tarjeta', 'pagos@tarjeta.test');
      await facturaVencida(ws, 12100, 2);
      dunningTick(Date.now());
      await asentar();
      const texto = String(avisosA('pagos@tarjeta.test')[0].msg.text);
      expect(texto).toContain('Puedes pagar con tarjeta desde tu Área de clientes o por transferencia bancaria con los datos del resumen.');
      expect(texto).toContain('Pagar la factura: https://nubimio.test/clientes/facturas');
    } finally {
      setSetting('stripeSecretKey', '');
    }
  });

  it('avisa también de la suspensión y de la cancelación, una vez cada una y nunca antes de la fecha comunicada', async () => {
    const t0 = Date.now();
    const ws = await cuenta('Etapas', 'pagos@etapas.test');
    await facturaVencida(ws, 5000, 0.5);
    const pasar = async (dias: number) => {
      dunningTick(t0 + dias * DAY);
      dunningTick(t0 + dias * DAY);
      await asentar();
      return getWorkspace(ws)?.dunning_stage;
    };
    expect(await pasar(0)).toBe(1);
    expect(await pasar(13)).toBe(1);
    expect(await pasar(14)).toBe(2);
    expect(await pasar(43)).toBe(2);
    expect(await pasar(44)).toBe(3);
    expect(await pasar(60)).toBe(3);
    const asuntos = avisosA('pagos@etapas.test').map((e) => String(e.msg.subject)).filter((a) => !a.startsWith('Recordatorio'));
    expect(asuntos).toHaveLength(3);
    expect(asuntos[0]).toContain('Factura pendiente de pago');
    expect(asuntos[1]).toContain('Servicio suspendido');
    expect(asuntos[2]).toContain('Contrato terminado');
  });

  it('una factura que ya llega muy vencida no corta: primero avisa y da 7 días', async () => {
    const t0 = Date.now();
    const ws = await cuenta('Salto', 'pagos@salto.test');
    // El servidor ha estado parado: el plazo de cancelación ya ha pasado.
    await facturaVencida(ws, 5000, 60);
    dunningTick(t0);
    dunningTick(t0);
    await asentar();
    expect(getWorkspace(ws)?.dunning_stage).toBe(1);
    const limite = new Date(t0 + 7 * DAY).toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Madrid' });
    expect(String(avisosA('pagos@salto.test')[0].msg.text)).toContain(`Suspensión prevista: ${limite}`);
    dunningTick(t0 + 6 * DAY);
    expect(getWorkspace(ws)?.dunning_stage).toBe(1);
    // Se suspende, pero la cancelación espera a su propio aviso y a otros 7 días.
    dunningTick(t0 + 7 * DAY);
    dunningTick(t0 + 7 * DAY);
    await asentar();
    expect(getWorkspace(ws)?.dunning_stage).toBe(2);
    dunningTick(t0 + 13 * DAY);
    expect(getWorkspace(ws)?.dunning_stage).toBe(2);
    dunningTick(t0 + 14 * DAY);
    await asentar();
    expect(getWorkspace(ws)?.dunning_stage).toBe(3);
    expect(avisosA('pagos@salto.test')).toHaveLength(3);
  });

  it('el aviso de una factura ya pagada no vale para cortar por otra', async () => {
    const t0 = Date.now();
    const ws = await cuenta('Dos facturas', 'pagos@dos.test');
    const primera = await facturaVencida(ws, 5000, 13);
    await facturaVencida(ws, 7000, 2);
    dunningTick(t0);
    await asentar();
    updateInvoice(primera, { status: 'paid', paid_at: t0 });
    dunningTick(t0 + 13 * DAY);
    await asentar();
    expect(getWorkspace(ws)?.dunning_stage).toBe(1);
    expect(avisosA('pagos@dos.test')).toHaveLength(2);
    dunningTick(t0 + 20 * DAY);
    expect(getWorkspace(ws)?.dunning_stage).toBe(2);
  });

  it('una cuenta exenta de impago no recibe nada', async () => {
    const ws = await cuenta('Exenta', 'pagos@exenta.test');
    const r = await call('PATCH', `/api/workspaces/${ws}`, { dunningExempt: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    await facturaVencida(ws, 5000, 20);
    dunningTick(Date.now());
    await asentar();
    expect(avisosA('pagos@exenta.test')).toHaveLength(0);
  });

  describe('segundo aviso, 7 días antes de la suspensión', () => {
    const recordatorios = (email: string) => avisosA(email).filter((e) => String(e.msg.subject).startsWith('Recordatorio'));

    it('sale el día 7, una vez y con la fecha del primero', async () => {
      const t0 = Date.now();
      const ws = await cuenta('Segundo', 'pagos@segundo.test');
      const id = await facturaVencida(ws, 5000, 0);
      const vence = getInvoice(id)!.due_at!;
      await ciclo(t0 + 1000);
      await ciclo(vence + 7 * DAY - 1);
      expect(recordatorios('pagos@segundo.test')).toHaveLength(0);
      await ciclo(vence + 7 * DAY);
      await ciclo(vence + 8 * DAY);
      const [uno, ...resto] = recordatorios('pagos@segundo.test');
      expect(resto).toHaveLength(0);
      expect(uno.msg.subject).toBe('Recordatorio: factura pendiente de pago · Nubimio');
      const texto = String(uno.msg.text);
      expect(texto).toContain(`Suspensión prevista: ${dia(vence + 14 * DAY)}`);
      expect(texto).toContain('ES9121000418450200051332');
      expect(texto).toMatch(/escríbenos a \S+@\S+ antes de esa fecha/);
      await ciclo(vence + 14 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);
      expect(recordatorios('pagos@segundo.test')).toHaveLength(1);
    });

    it('si el primero salió tarde y el corte queda a 7 días, el segundo espera 3', async () => {
      const t0 = Date.now();
      const ws = await cuenta('Tarde', 'pagos@tarde.test');
      await facturaVencida(ws, 5000, 30);
      await ciclo(t0);
      await ciclo(t0 + 2 * DAY);
      expect(recordatorios('pagos@tarde.test')).toHaveLength(0);
      await ciclo(t0 + 3 * DAY);
      expect(recordatorios('pagos@tarde.test')).toHaveLength(1);
      expect(String(recordatorios('pagos@tarde.test')[0].msg.text)).toContain(`Suspensión prevista: ${dia(t0 + 7 * DAY)}`);
    });

    it('sin el primero enviado no sale el segundo', async () => {
      const t0 = Date.now();
      const ws = await cuenta('Sin primero', 'pagos@sinprimero.test');
      await facturaVencida(ws, 5000, 0);
      smtp.fallar = true;
      await ciclo(t0 + 1000);
      await ciclo(t0 + 8 * DAY);
      smtp.fallar = false;
      await ciclo(t0 + 9 * DAY);
      expect(avisosA('pagos@sinprimero.test').map((e) => String(e.msg.subject))).toEqual(['Factura pendiente de pago · Nubimio']);
    });

    it('si paga antes no sale, y otro impago empieza de cero', async () => {
      const t0 = Date.now();
      const ws = await cuenta('Paga', 'pagos@paga.test');
      const id = await facturaVencida(ws, 5000, 0);
      await ciclo(t0 + 1000);
      updateInvoice(id, { status: 'paid', paid_at: t0 + 6 * DAY });
      reactivateWorkspaceIfCurrent(ws);
      await ciclo(t0 + 8 * DAY);
      expect(recordatorios('pagos@paga.test')).toHaveLength(0);
      const otra = await facturaVencida(ws, 5000, 0);
      updateInvoice(otra, { due_at: t0 + 10 * DAY });
      await ciclo(t0 + 10 * DAY + 1000);
      await ciclo(t0 + 17 * DAY);
      expect(avisosA('pagos@paga.test')).toHaveLength(3);
      expect(recordatorios('pagos@paga.test')).toHaveLength(1);
    });

    it('si falla, alerta y reintenta, y el corte sigue en su fecha', async () => {
      const t0 = Date.now();
      const ws = await cuenta('Falla', 'pagos@falla.test');
      await facturaVencida(ws, 5000, 0);
      const fallos = () => listWorkspaceAlerts(ws, false).filter((a) => a.type === 'overdue_notice_failed' && !a.resolved_at);
      await ciclo(t0 + 1000);
      smtp.fallar = true;
      await ciclo(t0 + 8 * DAY);
      expect(fallos()).toHaveLength(1);
      expect(fallos()[0].title).toContain('segundo aviso');
      await ciclo(t0 + 13.5 * DAY);
      smtp.fallar = false;
      await ciclo(t0 + 14 * DAY + 1000);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);
      expect(recordatorios('pagos@falla.test')).toHaveLength(0);
      expect(fallos()).toHaveLength(0);
    });

    it('mientras está exenta no recibe nada, y al quitar la exención tiene 7 días más', async () => {
      const ws = await cuenta('Discute', 'pagos@discute.test');
      const id = await facturaVencida(ws, 5000, 0);
      const t0 = Date.now();
      await ciclo(t0);
      expect((await call('PATCH', `/api/workspaces/${ws}`, { dunningExempt: true })).status).toBe(200);
      await ciclo(t0 + 40 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(1);
      expect(avisosA('pagos@discute.test')).toHaveLength(1);
      // Han pasado 20 días: la fecha comunicada ya se cumplió y, sin el aplazamiento, el corte sería inmediato.
      updateInvoice(id, { due_at: t0 - 20 * DAY });
      negocioRun('UPDATE avisos_impago SET enviado_en = ?, limite_en = ? WHERE workspace_id = ?', t0 - 20 * DAY, t0 - 6 * DAY, ws);
      negocioRun('INSERT INTO recordatorios_impago (workspace_id, invoice_id, intento_en, enviado_en) VALUES (?, ?, ?, ?)', ws, id, t0 - 13 * DAY, t0 - 13 * DAY);
      expect((await call('PATCH', `/api/workspaces/${ws}`, { dunningExempt: false })).status).toBe(200);
      const quitada = Date.now();
      await ciclo(quitada);
      expect(getWorkspace(ws)?.dunning_stage).toBe(1);
      expect(String(recordatorios('pagos@discute.test')[0].msg.text)).toContain(`Suspensión prevista: ${dia(quitada + 7 * DAY)}`);
      await ciclo(t0 + 7 * DAY - 1);
      expect(getWorkspace(ws)?.dunning_stage).toBe(1);
      await ciclo(quitada + 7 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);
      expect(recordatorios('pagos@discute.test')).toHaveLength(1);
    });
  });

  describe('aviso devuelto por el correo del cliente', () => {
    /** Lo que hace `correosdevueltos.ts` al leer la devolución del último aviso. */
    const devolver = (ws: string): number =>
      negocioRun(
        "UPDATE mail_log SET status = 'failed', devuelto_at = ? WHERE id = (SELECT id FROM mail_log WHERE workspace_id = ? AND kind = 'invoice_overdue' ORDER BY rowid DESC LIMIT 1)",
        Date.now(),
        ws,
      );
    const abierta = (ws: string) => listWorkspaceAlerts(ws, true).find((a) => a.type === 'overdue_held');
    const ficha = async (ws: string): Promise<string | null> => (await call('GET', `/api/workspaces/${ws}`)).json.workspace.overdue_notice_issue;
    const confirmar = async (ws: string, h: Record<string, string>): Promise<number> =>
      (await app.inject({ method: 'POST', url: `/api/workspaces/${ws}/overdue-notice/confirm`, headers: h })).statusCode;

    it('la suspensión espera, no insiste a la misma dirección y sale a la nueva con 7 días', async () => {
      const ws = await cuenta('Devuelto', 'pagos@devuelto.test');
      await facturaVencida(ws, 5000, 0);
      const t0 = Date.now();
      await ciclo(t0);
      expect(await ficha(ws)).toBeNull();
      expect(devolver(ws)).toBe(1);
      expect(await ficha(ws)).toBe('devuelto');
      // Ni el segundo aviso ni el primero vuelven a una dirección que no recibe.
      await ciclo(t0 + 8 * DAY);
      await ciclo(t0 + 20 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(1);
      expect(avisosA('pagos@devuelto.test')).toHaveLength(1);
      expect(abierta(ws)?.explanation).toContain('ha devuelto el aviso');

      expect((await call('PATCH', `/api/workspaces/${ws}`, { billingEmail: 'nuevo@devuelto.test' })).status).toBe(200);
      await ciclo(t0 + 21 * DAY);
      expect(avisosA('nuevo@devuelto.test')).toHaveLength(1);
      expect(String(avisosA('nuevo@devuelto.test')[0].msg.text)).toContain(`Suspensión prevista: ${dia(t0 + 28 * DAY)}`);
      expect(await ficha(ws)).toBeNull();
      await ciclo(t0 + 28 * DAY - 1);
      expect(getWorkspace(ws)?.dunning_stage).toBe(1);
      await ciclo(t0 + 28 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);
      expect(abierta(ws)).toBeUndefined();
    });

    it('si el aviso nuevo no sale, sigue esperando y lo reintenta', async () => {
      const ws = await cuenta('Devuelto y caído', 'pagos@devcaido.test');
      await facturaVencida(ws, 5000, 0);
      const t0 = Date.now();
      await ciclo(t0);
      devolver(ws);
      expect((await call('PATCH', `/api/workspaces/${ws}`, { billingEmail: 'nuevo@devcaido.test' })).status).toBe(200);
      smtp.fallar = true;
      await ciclo(t0 + 15 * DAY);
      smtp.fallar = false;
      await ciclo(t0 + 15 * DAY + 1000);
      expect(avisosA('nuevo@devcaido.test')).toHaveLength(0);
      expect(await ficha(ws)).toBe('devuelto');
      await ciclo(t0 + 16 * DAY);
      expect(avisosA('nuevo@devcaido.test')).toHaveLength(1);
      expect(getWorkspace(ws)?.dunning_stage).toBe(1);
    });

    it('si su correo es uno de los buzones suspendidos, no se envía ahí: espera a otra dirección o a una persona', async () => {
      const ws = await cuenta('Buzón propio', 'hola@buzonpropio.test');
      propios.add('buzonpropio.test');
      await facturaVencida(ws, 5000, 0);
      const t0 = Date.now();
      await ciclo(t0);
      // Con la web y el correo activos, su propio buzón vale.
      expect(avisosA('hola@buzonpropio.test')).toHaveLength(1);
      await ciclo(t0 + 14 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);
      const antes = avisosA('hola@buzonpropio.test').length;
      expect(await ficha(ws)).toBe('buzon_cerrado');
      // La administración lo sabe ese mismo día, no al cumplirse el plazo.
      expect(listWorkspaceAlerts(ws, true).find((a) => a.type === 'overdue_notice_failed')?.explanation).toMatch(/^Los buzones de la cuenta están cerrados/);
      await ciclo(t0 + 70 * DAY);
      expect(abierta(ws)?.explanation).toMatch(/buzones de su cuenta/);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);
      expect(avisosA('hola@buzonpropio.test')).toHaveLength(antes);

      expect((await call('PATCH', `/api/workspaces/${ws}`, { billingEmail: 'personal@otro.test' })).status).toBe(200);
      await ciclo(t0 + 71 * DAY);
      expect(avisosA('personal@otro.test')).toHaveLength(1);
      expect(await ficha(ws)).toBeNull();
      await ciclo(t0 + 101 * DAY - 1);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);
      await ciclo(t0 + 101 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(3);
    });

    it('avisado por otra vía con el buzón cerrado: se confirma y cuentan 30 días', async () => {
      const ws = await cuenta('Buzón propio y teléfono', 'hola@buzontel.test');
      propios.add('buzontel.test');
      await facturaVencida(ws, 5000, 0);
      const t0 = Date.now();
      await ciclo(t0);
      await ciclo(t0 + 14 * DAY);
      expect(await ficha(ws)).toBe('buzon_cerrado');
      const ahora = Date.now();
      expect(await confirmar(ws, sesion)).toBe(200);
      expect(await ficha(ws)).toBeNull();
      const fila = negocioGet<{ limite_en: number }>('SELECT limite_en FROM avisos_impago WHERE workspace_id = ? AND etapa = 2', ws)!;
      expect(fila.limite_en).toBeGreaterThanOrEqual(ahora + 30 * DAY);
      await ciclo(Math.max(fila.limite_en, t0 + 44 * DAY));
      expect(getWorkspace(ws)?.dunning_stage).toBe(3);
      // El aviso de la cancelación tampoco llega: una persona lo ve y lo confirma.
      expect(await ficha(ws)).toBe('buzon_cerrado');
      expect(await confirmar(ws, sesion)).toBe(200);
      expect(await ficha(ws)).toBeNull();
    });

    it('el fin del contrato también espera, y una persona lo confirma con 30 días por delante', async () => {
      const ws = await cuenta('Devuelto suspendida', 'pagos@devsusp.test');
      await facturaVencida(ws, 5000, 0);
      const t0 = Date.now();
      await ciclo(t0);
      await ciclo(t0 + 14 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);
      expect(avisosA('pagos@devsusp.test').length).toBeGreaterThan(1);
      devolver(ws);
      await ciclo(t0 + 60 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);

      // La fecha comunicada ya se ha cumplido: sin el margen, el contrato terminaría al confirmar.
      negocioRun('UPDATE avisos_impago SET limite_en = ? WHERE workspace_id = ? AND etapa = 2', t0 - DAY, ws);
      // Ningún token pone fecha a un corte: solo la sesión del navegador.
      expect(await confirmar(ws, headers)).toBe(403);
      const ahora = Date.now();
      expect(await confirmar(ws, sesion)).toBe(200);
      expect(await ficha(ws)).toBeNull();
      expect(await confirmar(ws, sesion)).toBe(409);
      const fila = negocioGet<{ limite_en: number }>('SELECT limite_en FROM avisos_impago WHERE workspace_id = ? AND etapa = 2', ws)!;
      expect(fila.limite_en).toBeGreaterThanOrEqual(ahora + 30 * DAY);
      await ciclo(fila.limite_en - 1);
      expect(getWorkspace(ws)?.dunning_stage).toBe(2);
      await ciclo(t0 + 44 * DAY);
      expect(getWorkspace(ws)?.dunning_stage).toBe(3);
    });
  });

  it('sin correo de facturación o con el correo caído no se corta: se alerta y se reintenta', async () => {
    const t0 = Date.now();
    const abierta = (ws: string, tipo: string) => listWorkspaceAlerts(ws, true).some((a) => a.type === tipo);
    const sin = await cuenta('Sin correo', null);
    await facturaVencida(sin, 5000, 50);
    dunningTick(t0);
    await asentar();
    dunningTick(t0 + 30 * DAY);
    await asentar();
    expect(getWorkspace(sin)?.dunning_stage).toBe(1);
    expect(abierta(sin, 'overdue_notice_failed')).toBe(true);
    expect(abierta(sin, 'overdue_held')).toBe(true);

    smtp.fallar = true;
    const caido = await cuenta('Correo caído', 'pagos@caido.test');
    await facturaVencida(caido, 5000, 20);
    dunningTick(t0);
    await asentar();
    expect(abierta(caido, 'overdue_notice_failed')).toBe(true);
    smtp.fallar = false;
    // Antes de 6 horas no insiste; después, sale y empieza a contar el margen.
    dunningTick(t0 + DAY / 24);
    await asentar();
    expect(avisosA('pagos@caido.test')).toHaveLength(0);
    dunningTick(t0 + DAY);
    await asentar();
    expect(avisosA('pagos@caido.test')).toHaveLength(1);
    expect(abierta(caido, 'overdue_notice_failed')).toBe(false);
    dunningTick(t0 + 7 * DAY);
    expect(getWorkspace(caido)?.dunning_stage).toBe(1);
    dunningTick(t0 + 8 * DAY);
    expect(getWorkspace(caido)?.dunning_stage).toBe(2);
    expect(abierta(caido, 'overdue_held')).toBe(false);
    // El cliente nunca ve esas alertas: son un fallo nuestro.
    expect(esAvisoInterno('overdue_notice_failed')).toBe(true);
    expect(esAvisoInterno('overdue_held')).toBe(true);
  });

  it('con el aviso apagado no se suspende solo, y se avisa a la administración', async () => {
    await call('PUT', '/api/billing/automation', { emailOnOverdue: false });
    const ws = await cuenta('Sin avisos', 'pagos@sinavisos.test');
    await facturaVencida(ws, 5000, 60);
    dunningTick(Date.now());
    dunningTick(Date.now() + 30 * DAY);
    await asentar();
    expect(getWorkspace(ws)?.dunning_stage).toBe(1);
    expect(listWorkspaceAlerts(ws, true).some((a) => a.type === 'overdue_held')).toBe(true);
    expect(avisosA('pagos@sinavisos.test')).toHaveLength(0);
    await call('PUT', '/api/billing/automation', { emailOnOverdue: true });
  });

  it('no se puede activar sin correo saliente, y quitar el correo lo apaga', async () => {
    let r = await call('PUT', '/api/billing/profile', { smtpHost: '' }, sesion);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    r = await call('GET', '/api/billing/automation');
    expect(r.json.automation.emailOnOverdue).toBe(false);
    r = await call('PUT', '/api/billing/automation', { emailOnOverdue: true });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('correo saliente');
  });
});

describe('texto del aviso', () => {
  const factura = (number: string): InvoiceRow => ({ id: number, number, currency: 'EUR', total_cents: 10000 }) as InvoiceRow;
  const vencio = Date.UTC(2026, 11, 1);
  const base = { workspaceId: 'w', vencioMs: vencio, intentoMs: vencio };

  it('dice cuándo se suspende y solo promete lo que ocurre', () => {
    const t = textoAvisoImpago({ ...base, limiteMs: Date.UTC(2026, 11, 15), etapa: 1, vencidas: [factura('F-1')], saldoCents: 10000 }, 'Nubimio');
    expect(t.details).toEqual(
      expect.arrayContaining([
        { label: 'Factura', value: 'F-1' },
        { label: 'Vencimiento', value: '1 de diciembre de 2026' },
        { label: 'Importe pendiente', value: '100,00 €' },
      ]),
    );
    expect(t.paragraphs.join(' ')).toContain('antes del **15 de diciembre de 2026**');
    expect(t.paragraphs.join(' ')).toContain('la web, el acceso al correo y los demás servicios');
  });

  it('con varias facturas habla en plural y con el saldo neto', () => {
    const t = textoAvisoImpago({ ...base, limiteMs: Date.UTC(2027, 0, 14), etapa: 2, vencidas: [factura('F-1'), factura('F-2')], saldoCents: 15000 }, 'Nubimio');
    expect(t.paragraphs.join(' ')).toContain('Las facturas indicadas en el resumen han vencido');
    expect(t.details).toEqual(expect.arrayContaining([{ label: 'Facturas', value: 'F-1, F-2' }, { label: 'Importe pendiente', value: '150,00 €' }]));
    expect(t.paragraphs.join(' ')).toContain('antes del **14 de enero de 2027**, el contrato terminará. Después tendrás al menos 30 días');
    expect(t.details).toContainEqual({ label: 'Fin del contrato previsto', value: '14 de enero de 2027' });
  });

  const conLineas = (total: number, lineas: Partial<InvoiceLine>[]): InvoiceRow =>
    ({ ...factura('F-1'), total_cents: total, tax_cents: 1, tax_rate: 21, irpf_rate: 0, lines: JSON.stringify(lineas) }) as InvoiceRow;
  const anual = { kind: 'subscription' as const, label: 'Web', amountCents: 3900, taxRate: 21, annualFee: { subscriptionId: 's', dueAt: vencio } };
  const mensual = { kind: 'subscription' as const, label: 'IA', amountCents: 1000, taxRate: 21 };

  it('fin del contrato por una renovación: 30 días para los datos y no se reclama el año', () => {
    const t = textoAvisoImpago({ ...base, limiteMs: null, etapa: 3, vencidas: [conLineas(4719, [anual])], saldoCents: 4719 }, 'Nubimio');
    const texto = t.paragraphs.join(' ');
    expect(t.subject).toContain('Contrato terminado por falta de pago');
    expect(texto).toContain('la factura indicada sigue pendiente de pago');
    // 30 días desde el aviso, no desde el vencimiento de la factura.
    expect(texto).toContain('al menos hasta el **31 de diciembre de 2026**');
    expect(texto).not.toMatch(/pendientes de pago|claves de IA/);
    expect(t.details.map((d) => d.label)).not.toContain('Importe pendiente');
    expect(t.pago).toBe(false);
    // No se pide ningún pago, pero una transferencia puede haberse cruzado con el aviso.
    expect(t.footnote).toContain('Si pagaste la renovación antes de recibir este correo');
  });

  it('fin del contrato con cuotas mensuales o trabajos: pide solo ese importe', () => {
    const t = textoAvisoImpago({ ...base, limiteMs: null, etapa: 3, vencidas: [conLineas(5929, [anual, mensual])], saldoCents: 5929 }, 'Nubimio');
    expect(t.paragraphs.join(' ')).toContain('los trabajos entregados siguen pendientes de pago: **12,10 €**');
    expect(t.details).toContainEqual({ label: 'Importe pendiente', value: '12,10 €' });
    expect(t.pago).toBe(true);
  });

  it('lo exigible: líneas anuales antiguas, abonos y facturas sin IVA', () => {
    expect(exigibleAlTerminar([conLineas(4719, [{ ...anual, annualFee: undefined, label: 'Web (anual)' }])], 4719)).toBe(0);
    expect(exigibleAlTerminar([conLineas(4719, [anual]), conLineas(1210, [mensual])], 5929)).toBe(1210);
    expect(exigibleAlTerminar([conLineas(4719, [anual]), conLineas(1210, [mensual])], 5429)).toBe(710);
    expect(exigibleAlTerminar([{ ...conLineas(4900, [anual, mensual]), tax_cents: 0 }], 4900)).toBe(1000);
  });
});
