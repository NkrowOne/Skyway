/**
 * Aviso de buzón casi lleno: un correo al 80 % y otro al 95 %, una vez cada
 * uno, solo con el ajuste activado y con el precio que marca el catálogo.
 * Mailway y el correo saliente son dobles.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as Record<string, unknown>[], fallar: false }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: Record<string, unknown>) => {
      if (smtp.fallar) throw new real.MailError('El servidor no responde.');
      smtp.enviados.push(msg);
    },
  };
});
const correo = vi.hoisted(() => ({ vistas: new Map<string, unknown>() }));
vi.mock('../src/cuentacorreo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cuentacorreo')>()),
  vistaCorreoCuenta: async (id: string) => {
    const v = correo.vistas.get(id);
    if (v === 'caido') throw new Error('Mailway no responde');
    return v ?? { enabled: false };
  },
}));

import { avisosBuzonTick, olvidarRevisionBuzones, precioBuzonAdicional, textoBuzonCasiLleno } from '../src/avisosbuzon';
import { setBillingAutomation } from '../src/billingsettings';
import { setSmtpSettings } from '../src/company';
import type { CuentaCorreoBuzon } from '../src/cuentacorreo';
import { closeDb, createProduct, createSubscription, createWorkspaceRow, initDb, listWorkspaceAlerts, negocioAll, setSetting, updateProduct, updateWorkspace } from '../src/db';
import { MAILWAY_SETTING } from '../src/mailway';
import { MW_BASE, MW_TOKEN } from './mailwayfake';

const HORA = 3_600_000;
const GB = 1024 ** 3;
let reloj = Date.UTC(2027, 0, 10, 9);

const buzon = (id: string, pct: number | null, extra: Partial<CuentaCorreoBuzon> = {}): CuentaCorreoBuzon => ({
  id,
  email: `${id}@cliente.test`,
  displayName: '',
  usedBytes: pct === null ? null : Math.ceil(2 * GB * (pct / 100)),
  quotaMb: 2048,
  status: 'active',
  ...extra,
});
const poner = (ws: string, mailboxes: CuentaCorreoBuzon[], canManage = true) => correo.vistas.set(ws, { enabled: true, canManage, mailboxes });
const cuenta = (nombre: string) => createWorkspaceRow(nombre, { billing_email: `${nombre.toLowerCase()}@cliente.test` });
const correosDe = (nombre: string) => smtp.enviados.filter((m) => m.to === `${nombre.toLowerCase()}@cliente.test`);
/** Una revisión, con 6 horas entre una y otra. */
async function revisar(): Promise<void> {
  reloj += 6 * HORA;
  await avisosBuzonTick(reloj);
}
function contratar(workspaceId: string, producto: Parameters<typeof createProduct>[0]): string {
  const p = createProduct({ currency: 'EUR', tax_rate: 21, billing_model: 'subscription', interval: 'yearly', ...producto });
  createSubscription({
    workspace_id: workspaceId, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR',
    interval: 'yearly', status: 'active', anchor_day: 1, started_at: Date.now(), cancelled_at: null,
  });
  return p.id;
}

beforeAll(() => {
  initDb();
  setSmtpSettings({ host: 'smtp.ejemplo.test', port: 587, from: 'hola@ejemplo.test' });
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  createProduct({ name: 'Buzón adicional de 2 GB, año', billing_model: 'subscription', interval: 'yearly', price_cents: 600, tax_rate: 21, currency: 'EUR' });
});
afterAll(() => closeDb());
beforeEach(() => {
  smtp.enviados.length = 0;
  smtp.fallar = false;
  correo.vistas.clear();
  olvidarRevisionBuzones();
  setBillingAutomation({ emailOnMailboxFull: true });
});

describe('aviso de buzón casi lleno', () => {
  it('apagado, no envía nada', async () => {
    setBillingAutomation({ emailOnMailboxFull: false });
    poner(cuenta('Apagada').id, [buzon('a', 99)]);
    await revisar();
    expect(smtp.enviados).toHaveLength(0);
  });

  it('avisa al 80 % y al 95 %, una vez cada uno, y se rearma al bajar del 70 %', async () => {
    const ws = cuenta('Niveles');
    const con = async (pct: number) => {
      poner(ws.id, [buzon('info', pct)]);
      await revisar();
      return correosDe('Niveles').length;
    };
    expect(await con(79.9)).toBe(0);
    expect(await con(80)).toBe(1);
    expect(await con(90)).toBe(1);
    expect(await con(78)).toBe(1);
    expect(await con(81)).toBe(1);
    expect(await con(95)).toBe(2);
    expect(await con(82)).toBe(2);
    expect(await con(100)).toBe(2);
    expect(await con(60)).toBe(2);
    expect(await con(85)).toBe(3);
  });

  it('no repite la revisión antes de 6 horas', async () => {
    const ws = cuenta('Horas');
    poner(ws.id, [buzon('info', 50)]);
    await revisar();
    poner(ws.id, [buzon('info', 85)]);
    await avisosBuzonTick(reloj + 5 * HORA);
    expect(correosDe('Horas')).toHaveLength(0);
    await revisar();
    expect(correosDe('Horas')).toHaveLength(1);
  });

  it('junta en un correo los buzones de la cuenta y deja fuera los suspendidos y los que no tienen medida', async () => {
    const ws = cuenta('Varios');
    poner(ws.id, [buzon('uno', 82), buzon('dos', 97), buzon('tres', null), buzon('cuatro', 99, { status: 'suspended' }), buzon('cinco', 10)]);
    await revisar();
    const [m, ...resto] = correosDe('Varios');
    expect(resto).toHaveLength(0);
    expect(m.subject).toBe('2 buzones casi llenos');
    expect(String(m.text)).toContain('dos@cliente.test');
    expect(String(m.text)).toContain('uno@cliente.test');
    expect(String(m.text)).not.toMatch(/tres@|cuatro@|cinco@/);
  });

  it('una cuenta suspendida, o con el correo suspendido, no recibe el aviso', async () => {
    const a = cuenta('Suspendida');
    updateWorkspace(a.id, { status: 'suspended' });
    poner(a.id, [buzon('info', 90)]);
    poner(cuenta('Correoparado').id, [buzon('info', 90)], false);
    await revisar();
    expect(smtp.enviados).toHaveLength(0);
  });

  it('si el correo no sale, lo dice a la administración y lo reintenta; una cuenta sin respuesta no frena a las demás', async () => {
    correo.vistas.set(cuenta('Acaida').id, 'caido');
    const ws = cuenta('Fallo');
    poner(ws.id, [buzon('info', 85)]);
    smtp.fallar = true;
    await revisar();
    const abiertas = () => listWorkspaceAlerts(ws.id).filter((a) => !a.resolved_at);
    expect(abiertas()).toHaveLength(1);
    expect(negocioAll('SELECT * FROM avisos_buzon WHERE workspace_id = ?', ws.id)).toHaveLength(0);
    smtp.fallar = false;
    await revisar();
    expect(correosDe('Fallo')).toHaveLength(1);
    expect(abiertas()).toHaveLength(0);
  });

  it('olvida un buzón eliminado y no guarda su dirección', async () => {
    const ws = cuenta('Borrado');
    poner(ws.id, [buzon('info', 85)]);
    await revisar();
    const filas = negocioAll('SELECT * FROM avisos_buzon WHERE workspace_id = ?', ws.id);
    expect(filas).toHaveLength(1);
    expect(JSON.stringify(filas)).not.toContain('@');
    poner(ws.id, []);
    await revisar();
    expect(negocioAll('SELECT * FROM avisos_buzon WHERE workspace_id = ?', ws.id)).toHaveLength(0);
  });
});

describe('precio del buzón adicional', () => {
  it('sale del catálogo: con web, el adicional de su tamaño; con «Solo correo», el de su buzón', () => {
    const web = cuenta('Conweb');
    expect(precioBuzonAdicional(web.id, 2048)).toBeNull();
    contratar(web.id, { name: 'Renovación de prueba', category: 'web', price_cents: 3900 });
    expect(precioBuzonAdicional(web.id, 2048)).toEqual({ gb: 2, cents: 600 });
    // Sin un producto de ese tamaño no se inventa un importe.
    expect(precioBuzonAdicional(web.id, 5120)).toBeNull();
    expect(precioBuzonAdicional(web.id, 1500)).toBeNull();

    const solo = cuenta('Solocorreo');
    const id = contratar(solo.id, { name: 'Solo correo de prueba', price_cents: 1500 });
    updateProduct(id, { provision: JSON.stringify({ kind: 'mailboxes' }) });
    expect(precioBuzonAdicional(solo.id, 2048)).toEqual({ gb: 2, cents: 1500 });
  });
});

describe('texto', () => {
  const b = (id: string, pct: number) => ({ id, email: `${id}@cliente.test`, usedBytes: Math.ceil(2 * GB * (pct / 100)), quotaMb: 2048, nivel: (pct >= 95 ? 95 : 80) as 80 | 95 });

  it('un buzón: dirección, ocupación y precio, con IVA indicado', () => {
    const t = textoBuzonCasiLleno([b('info', 82)], { gb: 2, cents: 600 });
    expect(t.subject).toBe('Buzón casi lleno: info@cliente.test');
    expect(t.details).toEqual([{ label: 'info@cliente.test', value: '82\u00a0% (1,6\u00a0GB de 2\u00a0GB)' }]);
    expect(t.paragraphs.join('\n')).toContain('6\u00a0€ + IVA al año');
    expect(t.paragraphs.join('\n')).toContain('sin ampliar el espacio del buzón actual');
  });

  it('sin precio en el catálogo no cita ningún importe, y lleno dice que no queda espacio', () => {
    const t = textoBuzonCasiLleno([b('info', 100)], null);
    expect(t.heading).toBe('Buzón sin espacio');
    expect(JSON.stringify(t)).not.toContain('€');
  });
});
