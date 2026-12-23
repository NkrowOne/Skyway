/**
 * La ficha del cliente en Stripe al suprimir sus datos (Legal, 22-12-2026): se
 * elimina, salvo que quede deuda o algo abierto en Stripe; entonces espera sin
 * detener lo demás y se repite. El historial de cobros no se toca nunca.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ enviados: [] as { kind?: string; to: string; paragraphs: string[] }[] }));
vi.mock('../src/brandmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/brandmail')>()),
  sendBrandMail: async (m: { to: string; paragraphs: string[] }) => {
    correo.enviados.push(m);
    return { ok: true as const };
  },
  notifyAdmin: async () => undefined,
}));
vi.mock('../src/correo', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/correo')>()), mailReady: () => true }));

import { closeDb, createInvoice, createWorkspaceRow, getWorkspace, initDb, negocioGet, negocioRun, setSetting, updateWorkspace } from '../src/db';
import { eliminarFichaStripe } from '../src/stripeficha';
import { compactarBaseUnaVez } from '../src/borradoreal';
import { SupresionRow, activarEnvioCertificados, aplicarSupresion, importarSupresionesTrasRestaurar, pedirSupresion, supresionesTick, vistaSupresion } from '../src/supresion';
import { terminarContrato } from '../src/fincontrato';
import { config } from '../src/config';
import fs from 'fs';
import path from 'path';

type Json = any;
const HORA = 3_600_000;
const CLAVE = 'sk_test_ficha';

/** Doble de Stripe: una ficha por cliente, con sus movimientos. */
interface Ficha {
  borrada?: boolean;
  saldo?: number;
  pagos?: Json[];
  cargos?: Json[];
  devoluciones?: Json[];
  disputas?: Json[];
}
const st = { fichas: new Map<string, Ficha>(), caido: false, otroModo: false, llamadas: [] as string[] };
const json = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const pagina = (datos: Json[] = [], q: URLSearchParams) => {
  const limite = Number(q.get('limit'));
  const desde = q.get('starting_after') ? datos.findIndex((d) => d.id === q.get('starting_after')) + 1 : 0;
  return json(200, { data: datos.slice(desde, desde + limite), has_more: datos.length > desde + limite });
};

async function stripe(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const metodo = init?.method ?? 'GET';
  if (url.origin !== 'https://api.stripe.com') throw new Error(`Petición inesperada: ${url}`);
  st.llamadas.push(`${metodo} ${url.pathname}`);
  if (st.caido) throw new Error('sin red');
  expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${CLAVE}`);
  const cliente = /^\/v1\/customers\/(\w+)$/.exec(url.pathname)?.[1];
  if (cliente) {
    const f = st.fichas.get(cliente);
    if (!f || st.otroModo) {
      const extra = st.otroModo ? '; a similar object exists in test mode, but a live mode key was used' : '';
      return json(404, { error: { code: 'resource_missing', message: `No such customer: '${cliente}'${extra}` } });
    }
    if (metodo === 'DELETE') f.borrada = true;
    return f.borrada ? json(200, { id: cliente, deleted: true }) : json(200, { id: cliente, cash_balance: { available: f.saldo ? { eur: f.saldo } : null } });
  }
  const q = url.searchParams;
  const f = st.fichas.get(q.get('customer') ?? '');
  if (url.pathname === '/v1/payment_intents') return pagina(f?.pagos, q);
  if (url.pathname === '/v1/charges') return pagina(f?.cargos, q);
  const delCargo = (lista: 'devoluciones' | 'disputas') => [...st.fichas.values()].flatMap((x) => x[lista] ?? []).filter((d) => d.charge === q.get('charge'));
  if (url.pathname === '/v1/refunds') return pagina(delCargo('devoluciones'), q);
  if (url.pathname === '/v1/disputes') return pagina(delCargo('disputas'), q);
  return json(404, { error: { message: 'ruta desconocida' } });
}

let n = 0;
/** Cuenta con ficha en Stripe, el contrato terminado y la supresión pedida y aplicada. */
async function suprimir(ficha: Ficha, factura?: 'paid' | 'issued') {
  const cliente = `cus_${++n}`;
  st.fichas.set(cliente, ficha);
  const ws = createWorkspaceRow(`Cuenta ${n}`);
  updateWorkspace(ws.id, { billing_email: `c${n}@x.test` });
  negocioRun('UPDATE workspaces SET stripe_customer_id = ? WHERE id = ?', cliente, ws.id);
  if (factura) {
    createInvoice({
      workspace_id: ws.id, period_start: 1, period_end: 2, currency: 'EUR', subtotal_cents: 100, tax_cents: 21, tax_rate: 21, total_cents: 121,
      lines: '[]', status: factura, number: `F-${n}`, issued_at: Date.now(), locked: 1,
    });
  }
  await terminarContrato(ws.id);
  await aplicarSupresion(pedirSupresion(ws.id, { via: 'correo_cuenta', renuncia: 'No quiere copia de sus datos.', pedidaPor: 'x' }));
  return { ws, cliente, email: `c${n}@x.test` };
}
const fila = (wsId: string) => negocioGet<SupresionRow>('SELECT * FROM supresiones WHERE workspace_id = ?', wsId)!;
const certificado = (email: string) => correo.enviados.filter((m) => m.kind === 'legal_supresion' && m.to === email).map((m) => m.paragraphs.join(' '));

beforeAll(() => {
  initDb();
  compactarBaseUnaVez();
  vi.stubGlobal('fetch', vi.fn(stripe));
});
beforeEach(() => {
  setSetting('stripeSecretKey', CLAVE);
  activarEnvioCertificados(true);
  st.caido = false;
  st.otroModo = false;
  st.llamadas.length = 0;
});
afterAll(() => closeDb());

describe('al suprimir', () => {
  it('sin nada abierto: elimina la ficha, aunque la cuenta desaparezca, y lo certifica', async () => {
    const cerrado: Ficha = {
      pagos: [{ id: 'pi_1', status: 'succeeded' }, { id: 'pi_2', status: 'canceled' }],
      cargos: [{ id: 'ch_1', status: 'succeeded', disputed: true, amount_refunded: 50, refunds: { data: [{ status: 'succeeded' }], has_more: false } }],
      disputas: [{ id: 'du_1', charge: 'ch_1', status: 'won' }],
    };
    const { ws, cliente, email } = await suprimir(cerrado);
    expect(st.fichas.get(cliente)!.borrada).toBe(true);
    expect(getWorkspace(ws.id)).toBeUndefined();
    expect(fila(ws.id)).toMatchObject({ estado: 'hecha', stripe_cliente: null, stripe_estado: 'eliminada' });
    expect(vistaSupresion(fila(ws.id)).stripe).toEqual({ eliminada: true, motivo: null });
    expect(certificado(email)[0]).toContain('Hemos eliminado tu ficha de cliente en Stripe');
    // Solo se borra la ficha: el historial de cobros no se toca.
    expect(st.llamadas.filter((l) => !l.startsWith('GET'))).toEqual([`DELETE /v1/customers/${cliente}`]);
  });

  it('con deuda no se toca Stripe; al cobrarse, se elimina sin repetir el certificado', async () => {
    const { ws, cliente, email } = await suprimir({}, 'issued');
    expect(st.llamadas).toEqual([]);
    expect(certificado(email)[0]).toContain('Tu ficha de cliente en Stripe se eliminará cuando se resuelvan los pagos pendientes.');
    negocioRun("UPDATE workspace_invoices SET status = 'paid' WHERE workspace_id = ?", ws.id);
    await supresionesTick(Date.now() + 2 * HORA);
    expect(st.fichas.get(cliente)!.borrada).toBe(true);
    expect(getWorkspace(ws.id)!.stripe_customer_id).toBeNull();
    expect(certificado(email)).toHaveLength(1);
  });

  it('una disputa abierta no detiene la supresión: la ficha espera y se reintenta cada hora', async () => {
    const disputa = { id: 'du_2', charge: 'ch_2', status: 'under_review' };
    const { ws, cliente, email } = await suprimir({ cargos: [{ id: 'ch_2', status: 'succeeded', disputed: true, amount_refunded: 0 }], disputas: [disputa] });
    expect(fila(ws.id)).toMatchObject({ estado: 'hecha', stripe_cliente: cliente, stripe_estado: 'espera' });
    expect(certificado(email)[0]).toContain('se eliminará cuando se resuelvan');
    disputa.status = 'lost';
    const antes = st.llamadas.length;
    await supresionesTick(Date.now() + HORA / 2);
    expect(st.llamadas).toHaveLength(antes);
    await supresionesTick(Date.now() + 2 * HORA);
    expect(st.fichas.get(cliente)!.borrada).toBe(true);
    expect(fila(ws.id).stripe_cliente).toBeNull();
  });

  it('si Stripe no responde, el certificado espera un día para no decir que hay pagos pendientes', async () => {
    st.caido = true;
    const [a, b] = [await suprimir({}), await suprimir({})];
    expect(certificado(a.email)).toEqual([]);
    st.fichas.delete(b.cliente); // una persona la elimina a mano en Stripe
    st.caido = false;
    await supresionesTick(Date.now() + 2 * HORA);
    for (const x of [a, b]) expect(certificado(x.email)[0]).toContain('Hemos eliminado tu ficha');

    st.caido = true;
    const c = await suprimir({});
    await supresionesTick(Date.now() + 25 * HORA);
    expect(certificado(c.email)[0]).toContain('se eliminará cuando');
    expect(fila(c.ws.id).certificado_at).not.toBeNull();
  });

  it('una supresión anterior a este paso también elimina su ficha', async () => {
    const { ws } = await suprimir({}, 'paid');
    st.fichas.set('cus_antigua', {});
    negocioRun("UPDATE workspaces SET stripe_customer_id = 'cus_antigua' WHERE id = ?", ws.id);
    negocioRun('UPDATE supresiones SET stripe_cliente = NULL, stripe_estado = NULL, stripe_at = NULL WHERE workspace_id = ?', ws.id);
    await supresionesTick();
    expect(st.fichas.get('cus_antigua')!.borrada).toBe(true);
  });

  it('tras restaurar una copia, la ficha que estaba pendiente se vuelve a importar', async () => {
    st.fichas.set('cus_restaurada', {});
    const filas = [{ id: 'sup_restaurada1', workspace_id: 'ws_fuera', created_at: 1, hecha_at: 2, certificado_at: 3, stripe_cliente: 'cus_restaurada' }];
    fs.writeFileSync(path.join(config.dataDir, 'supresiones-tras-restaurar.json'), JSON.stringify(filas));
    expect(importarSupresionesTrasRestaurar(config.dataDir)).toBe(1);
    await supresionesTick();
    expect(st.fichas.get('cus_restaurada')!.borrada).toBe(true);
  });
});

describe('qué impide eliminarla', () => {
  const probar = (f: Ficha) => {
    st.fichas.set('cus_p', f);
    return eliminarFichaStripe(CLAVE, 'cus_p');
  };
  const cargo = { id: 'ch_p', status: 'succeeded', disputed: false, amount_refunded: 0 };
  const cobrados = Array.from({ length: 100 }, (_, i) => ({ id: `pi_${i}`, status: 'succeeded' }));

  it.each<[string, Ficha]>([
    ['saldo sin aplicar', { saldo: 500 }],
    ['un cobro en curso', { pagos: [{ id: 'pi', status: 'processing' }] }],
    ['un cobro en curso en la segunda página', { pagos: [...cobrados, { id: 'pi_ultimo', status: 'processing' }] }],
    ['un cargo pendiente', { cargos: [{ ...cargo, status: 'pending' }] }],
    ['una devolución pendiente', { cargos: [{ ...cargo, amount_refunded: 10 }], devoluciones: [{ id: 're', charge: 'ch_p', status: 'pending' }] }],
    ['una disputa recurrida', { cargos: [{ ...cargo, disputed: true }], disputas: [{ id: 'du', charge: 'ch_p', status: 'appeal_under_review' }] }],
  ])('%s', async (_t, f) => {
    expect((await probar(f)).estado).toBe('espera');
    expect(f.borrada).toBeUndefined();
  });

  it('sin clave, con una clave del otro modo o con un id raro no se da por eliminada', async () => {
    expect((await eliminarFichaStripe(null, 'cus_p')).estado).toBe('fallo');
    expect((await eliminarFichaStripe(CLAVE, 'cus_p/../x')).estado).toBe('fallo');
    st.otroModo = true;
    expect(await probar({})).toMatchObject({ estado: 'fallo', motivo: expect.stringContaining('otro modo') });
  });
});
