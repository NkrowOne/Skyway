import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createUser, createWorkspaceRow, getWorkspace, initDb, insertApiToken, listAudit, updateWorkspace } from '../src/db';
import { anotarSinOfertas, estadoOfertas, sinOfertasDesde } from '../src/ofertas';
import { QuoteActor, acceptQuote, createQuote, getQuote, sendQuote } from '../src/quotes';
import { hashPassword } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

let app: FastifyInstance;
let sesion: Record<string, string>;
let token: Record<string, string>;
const cookie = (id: string) => ({ cookie: `skyway_token=${signToken(id)}`, 'sec-fetch-site': 'same-origin' });

const pedir = async (method: 'GET' | 'PUT' | 'PATCH', url: string, headers: Record<string, string>, payload?: unknown) => {
  const r = await app.inject({ method, url, headers, ...(payload ? { payload: payload as object } : {}) });
  return { status: r.statusCode, json: r.json() };
};
const desde = (id: string) => sinOfertasDesde(getWorkspace(id)!);

beforeAll(async () => {
  initDb();
  configurarLegal();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  sesion = cookie(admin.id);
  const sky = `${API_TOKEN_PREFIX}ofertas-prueba`;
  insertApiToken({ user_id: admin.id, name: 'agente', token_hash: hashApiToken(sky), prefix: sky.slice(0, 12), expires_at: null });
  token = { authorization: `Bearer ${sky}` };
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

/** Acepta un presupuesto y devuelve su cuenta. */
async function aceptar(via: QuoteActor['via'], offersNotice?: string, workspaceId?: string): Promise<string> {
  const n = Math.random().toString(36).slice(2, 8);
  const q = createQuote(
    { customerName: `Empresa ${n} SL`, email: `ana@${n}.test`, ...(workspaceId ? { workspaceId } : {}), title: 'Web', lines: [{ label: 'Diseño', qty: 1, unitCents: 10000, taxRate: 21, period: 'once' }] },
    'admin@test.local',
  );
  const { quote } = await sendQuote(q, { sendEmail: false }, 'admin@test.local');
  acceptQuote(quote, { version: quote.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1', acceptTerms: true, ...ACEPTA_LEGAL, ...(offersNotice ? { offersNotice } : {}) }, { via, ip: '203.0.113.9', ua: 'prueba' });
  return getQuote(q.id)!.workspace_id!;
}

describe('nota sobre recomendaciones al aceptar', () => {
  const estado = (id: string) => estadoOfertas(getWorkspace(id)!).state;

  it('informado si la vio el cliente; sin informar si no se mostró o aceptó la administración', async () => {
    expect(estado(await aceptar('client_link', '2026-12-22'))).toBe('informado');
    expect(estado(await aceptar('client_link'))).toBe('sin_informar');
    expect(estado(await aceptar('admin', '2026-12-22'))).toBe('sin_informar');
  });

  it('otro presupuesto no retira «sin ofertas»', async () => {
    const id = await aceptar('client_link', '2026-12-22');
    anotarSinOfertas(id);
    await aceptar('client_portal', '2026-12-22', id);
    expect(estado(id)).toBe('sin_ofertas');
  });
});

describe('etiqueta «sin ofertas»', () => {
  it('añadirla anota la petición; editar las demás no la quita ni ocupa una de las diez', async () => {
    const { id } = createWorkspaceRow('Panadería SL');
    const url = `/api/workspaces/${id}`;
    const diez = Array.from({ length: 10 }, (_, i) => `Etiqueta ${i}`);
    expect((await pedir('GET', url, sesion)).json.workspace.offers).toEqual({ state: 'sin_informar', at: null });
    let r = await pedir('PATCH', url, token, { tags: ['Sin Ofertas', ...diez] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.workspace.tags).toEqual(['sin ofertas', ...diez]);
    const fecha = desde(id);
    expect(fecha).toBeTypeOf('number');
    expect(listAudit({ limit: 50 }).some((a) => a.action === 'workspace_offers_changed')).toBe(true);
    r = await pedir('PATCH', url, token, { tags: [] });
    expect(r.json.workspace.tags).toEqual(['sin ofertas']);
    expect(desde(id)).toBe(fecha);
  });

  it('la que ya estaba puesta a mano pasa a la columna al arrancar', () => {
    const { id } = createWorkspaceRow('Anterior SL');
    updateWorkspace(id, { tags: JSON.stringify(['VIP', 'Sin ofertas']) });
    initDb();
    expect(desde(id)).toBeTypeOf('number');
  });
});

describe('retirarla', () => {
  it('solo con la sesión del navegador y diciendo cómo lo pidió el cliente', async () => {
    const { id } = createWorkspaceRow('Taller SL');
    anotarSinOfertas(id);
    const url = `/api/workspaces/${id}/offers`;
    const cuerpo = { rejected: false, request: 'Correo del 5 de enero' };
    expect((await pedir('PUT', url, token, cuerpo)).status).toBe(403);
    expect((await pedir('PUT', url, sesion, { rejected: false })).status).toBe(400);
    expect(desde(id)).not.toBeNull();
    expect((await pedir('PUT', url, sesion, cuerpo)).json.offers.state).toBe('informado');
    expect(desde(id)).toBeNull();
    expect((await pedir('GET', `/api/workspaces/${id}`, sesion)).json.workspace.tags).toEqual([]);
  });

  it('el propietario de la cuenta no la ve ni la cambia', async () => {
    const { id } = createWorkspaceRow('Clínica SL');
    anotarSinOfertas(id);
    const suya = cookie(createUser('dueno@ofertas.test', hashPassword('secreto123'), 'owner', id).id);
    expect((await pedir('GET', `/api/workspaces/${id}`, suya)).json.workspace).not.toHaveProperty('offers');
    expect((await pedir('PUT', `/api/workspaces/${id}/offers`, suya, { rejected: false, request: 'Desde el panel' })).status).toBe(403);
    expect(desde(id)).not.toBeNull();
  });
});
