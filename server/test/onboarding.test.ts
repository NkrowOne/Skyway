/**
 * Alta de cliente en un paso: cuenta + propietario (sin bienvenida si no hay
 * SMTP), correo sin Mailway configurado como aviso, y la clave de IA solo con
 * sesión de navegador (devuelta una vez, guardada como hash).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { closeDb, createUser, getUserByEmail, getWorkspace, initDb, insertApiToken, listWorkspaceApiKeys, negocioAll } from '../src/db';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let tokenHeaders: Record<string, string>;
let cookieHeaders: Record<string, string>;

async function onboard(h: Record<string, string>, body: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method: 'POST', url: '/api/clients/onboard', headers: { ...h, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  return { status: r.statusCode, json: r.json() };
}

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  tokenHeaders = { authorization: `Bearer ${secret}` };
  cookieHeaders = { cookie: `skyway_token=${signToken(admin.id)}`, 'sec-fetch-site': 'same-origin' };
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('POST /api/clients/onboard', () => {
  it('crea la cuenta con sus datos y el propietario; sin SMTP avisa y sin Mailway también', async () => {
    const r = await onboard(tokenHeaders, {
      account: { name: 'Panadería Sol', taxId: 'B11111119', address: 'Calle Sol 2', country: 'ES', contactName: 'Luis', contactPhone: '600000000', billingDay: 5 },
      owner: { email: 'luis@panaderia.test' },
      mail: {},
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const ws = getWorkspace(r.json.workspace.id)!;
    expect(ws.name).toBe('Panadería Sol');
    expect(ws.contact_name).toBe('Luis');
    expect(ws.contact_phone).toBe('600000000');
    expect(ws.billing_day).toBe(5);
    expect(r.json.owner.created).toBe(true);
    const owner = getUserByEmail('luis@panaderia.test')!;
    expect(owner.role).toBe('owner');
    expect(owner.workspace_id).toBe(ws.id);
    expect(r.json.welcomeSent).toBe(false);
    expect(r.json.mail.ok).toBe(false);
    expect(r.json.aiKey).toBeNull();
    expect(r.json.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('un correo de administrador no se convierte en propietario: cuenta sin usuario y aviso', async () => {
    const r = await onboard(tokenHeaders, { account: { name: 'Otra SL' }, owner: { email: 'admin@test.local' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.owner).toBeNull();
    expect(r.json.warnings.length).toBeGreaterThan(0);
    expect(getUserByEmail('admin@test.local')!.role).toBe('admin');
  });

  it('rechaza un plan inexistente', async () => {
    const r = await onboard(tokenHeaders, { account: { name: 'Plan malo', planId: 'pln_no_existe' } });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
  });

  it('la clave de IA exige sesión de navegador', async () => {
    const r = await onboard(tokenHeaders, { account: { name: 'Con IA' }, ai: { keyName: 'Bot' } });
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('session_required');
  });

  it('con sesión crea la clave de IA, la devuelve una vez y no la audita', async () => {
    const r = await onboard(cookieHeaders, { account: { name: 'Con IA SL' }, ai: { keyName: 'Bot', budgetCentsMonth: 5000, rateLimitRpm: 60 } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const key: string = r.json.aiKey.key;
    expect(key.startsWith('skai_')).toBe(true);
    const keys = listWorkspaceApiKeys(r.json.workspace.id);
    expect(keys).toHaveLength(1);
    expect(keys[0].key_hash).toBe(hashApiToken(key));
    expect(keys[0].budget_cents_month).toBe(5000);
    // La cuenta nace con la IA activada: sin ello el gateway rechazaría la clave.
    expect(getWorkspace(r.json.workspace.id)!.ai_enabled).toBe(1);
    const audit = negocioAll<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE detail LIKE ?', `%${key}%`);
    expect(audit[0].n).toBe(0);
  });

  it('valida el cuerpo y exige administrador', async () => {
    let r = await onboard(tokenHeaders, { account: { name: '' } });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
    const anon = await app.inject({ method: 'POST', url: '/api/clients/onboard', headers: { 'content-type': 'application/json' }, payload: '{}' });
    expect(anon.statusCode).toBe(401);
    r = await onboard(tokenHeaders, { account: { name: 'Salto\nde línea' } });
    expect(r.status).toBe(400);
  });

  it('PATCH de la cuenta guarda el contacto y el perfil fiscal el titular de la cuenta bancaria', async () => {
    const r = await onboard(tokenHeaders, { account: { name: 'Contacto SL' } });
    const id = r.json.workspace.id;
    const p = await app.inject({ method: 'PATCH', url: `/api/workspaces/${id}`, headers: { ...tokenHeaders, 'content-type': 'application/json' }, payload: JSON.stringify({ contactName: 'Marta', contactPhone: '911111111' }) });
    expect(p.statusCode, p.body).toBe(200);
    expect(p.json().workspace.contact_name).toBe('Marta');
    expect(p.json().workspace.contact_phone).toBe('911111111');
    const b = await app.inject({ method: 'PUT', url: '/api/billing/profile', headers: { ...cookieHeaders, 'content-type': 'application/json' }, payload: JSON.stringify({ companyName: 'Emisor SL', accountHolder: 'Emisor Sociedad Limitada' }) });
    expect(b.statusCode, b.body).toBe(200);
    const g = await app.inject({ method: 'GET', url: '/api/billing/profile', headers: tokenHeaders });
    expect(JSON.stringify(g.json())).toContain('Emisor Sociedad Limitada');
  });

  it('las etiquetas clasifican la cuenta: se limpian, no se repiten y solo las ve el operador', async () => {
    const json = { ...tokenHeaders, 'content-type': 'application/json' };
    const patch = (id: string, body: unknown, h = json) => app.inject({ method: 'PATCH', url: `/api/workspaces/${id}`, headers: h, payload: JSON.stringify(body) });

    // En el alta: sin repetidas aunque cambien las mayúsculas o las tildes, y con la primera grafía.
    const r = await onboard(tokenHeaders, { account: { name: 'Etiquetada SL', tags: ['Hostelería', '  hosteleria ', 'Web   a medida'] }, owner: { email: 'dueno@etiquetada.test' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const id = r.json.workspace.id as string;
    expect(JSON.parse(getWorkspace(id)!.tags ?? '[]')).toEqual(['Hostelería', 'Web a medida']);

    // La lista del operador las trae, con la IA de la cuenta; una cuenta sin etiquetas, lista vacía.
    const lista = await app.inject({ method: 'GET', url: '/api/workspaces', headers: tokenHeaders });
    const cuentas = lista.json().workspaces as { id: string; tags: string[]; ai_enabled: number }[];
    expect(cuentas.find((w) => w.id === id)!.tags).toEqual(['Hostelería', 'Web a medida']);
    expect(cuentas.find((w) => w.id === id)!.ai_enabled).toBe(0);
    expect(cuentas.every((w) => Array.isArray(w.tags))).toBe(true);

    // La lista entera sustituye a la anterior; una coma no puede colarse en una etiqueta.
    let p = await patch(id, { tags: ['VIP', 'Mantenimiento, anual'] });
    expect(p.statusCode, p.body).toBe(200);
    expect(p.json().workspace.tags).toEqual(['VIP', 'Mantenimiento anual']);
    // Cambiar otro dato no las toca, y [] las quita.
    p = await patch(id, { contactName: 'Lola' });
    expect(p.json().workspace.tags).toEqual(['VIP', 'Mantenimiento anual']);
    p = await patch(id, { tags: [] });
    expect(p.json().workspace.tags).toEqual([]);

    // Topes: 10 etiquetas de 30 caracteres.
    p = await patch(id, { tags: Array.from({ length: 11 }, (_, i) => `Etiqueta ${i}`) });
    expect(p.statusCode).toBe(400);
    p = await patch(id, { tags: ['x'.repeat(31)] });
    expect(p.statusCode).toBe(400);

    // El propietario ve su cuenta sin las etiquetas ni las notas, y no puede cambiarlas.
    await patch(id, { tags: ['Moroso'] });
    const dueno = getUserByEmail('dueno@etiquetada.test')!;
    const suya = { cookie: `skyway_token=${signToken(dueno.id)}`, 'sec-fetch-site': 'same-origin' };
    const vista = await app.inject({ method: 'GET', url: '/api/workspaces', headers: suya });
    expect(vista.statusCode).toBe(200);
    expect(vista.json().workspaces).toHaveLength(1);
    expect(vista.body).not.toContain('Moroso');
    expect(vista.json().workspaces[0].tags).toBeUndefined();
    const ficha = await app.inject({ method: 'GET', url: `/api/workspaces/${id}`, headers: suya });
    expect(ficha.body).not.toContain('Moroso');
    const intento = await patch(id, { tags: [] }, { ...suya, 'content-type': 'application/json' });
    expect(intento.statusCode).toBe(403);
    expect(JSON.parse(getWorkspace(id)!.tags ?? '[]')).toEqual(['Moroso']);
  });
});
