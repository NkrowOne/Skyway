/**
 * Acciones sin secretos que admiten el token `sky_` de un administrador y no
 * solo la sesión del navegador: tarifas de IA, dirección del webhook de la
 * GitHub App, logotipo de los correos y lectura de Qonto. Un cliente, la clave
 * de gestión `skg_` y las demás claves siguen fuera, y las dos que consultan un
 * servicio de fuera llevan límite.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ webhook: null as string | null, tarifas: 0, lecturas: 0 }));
vi.mock('../src/github/app', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/github/app')>()),
  setAppWebhookUrl: vi.fn(async (url: string) => (m.webhook = url)),
}));
vi.mock('../src/aiprices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/aiprices')>()),
  syncAiModelPrices: vi.fn(async () => ({ ok: true, source: `prueba ${++m.tarifas}` })),
}));
vi.mock('../src/transferencias', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/transferencias')>()),
  sincronizarQonto: vi.fn(async () => ({ leidos: ++m.lecturas, cobradas: 0 })),
}));

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createUser, getActiveGestionKeyByHash, initDb, insertApiToken, insertGestionKey, listAudit, setSetting } from '../src/db';
import { crearSesionGestion, generateGestionKey, hashGestion, RUTAS_GESTION } from '../src/gestionauth';
import { guardarClaveQonto } from '../src/qonto';
import { hashPassword, randomToken } from '../src/util';

type Metodo = 'POST' | 'PUT' | 'DELETE';
const RUTAS: [Metodo, string][] = [
  ['POST', '/api/ai/gateway/prices/sync'],
  ['POST', '/api/github/app/webhook-url'],
  ['PUT', '/api/portal-admin/logo'],
  ['DELETE', '/api/portal-admin/logo'],
  ['POST', '/api/billing/qonto/leer'],
];

let app: FastifyInstance;
let gestion: Record<string, string>;
let serie = 0;

/** Token de una persona nueva: cada prueba tiene su propio límite. */
function token(role: 'admin' | 'member'): Record<string, string> {
  const user = createUser(`persona${++serie}@example.com`, hashPassword('contraseña-de-prueba-1'), role);
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secreto}` };
}
const llamar = (method: Metodo, url: string, headers: Record<string, string>, payload?: object) =>
  app.inject({ method, url, headers, ...(payload ? { payload } : {}) });

beforeAll(async () => {
  initDb();
  const admin = createUser('gestion@example.com', hashPassword('contraseña-de-prueba-1'), 'admin');
  const clave = generateGestionKey();
  insertGestionKey({ name: 'panel', key_hash: hashGestion(clave), prefix: clave.slice(0, 12), created_by: admin.id });
  gestion = { authorization: `Bearer ${clave}`, 'x-gestion-session': crearSesionGestion(getActiveGestionKeyByHash(hashGestion(clave))!, admin).session };
  setSetting('githubAppId', '123');
  setSetting('githubAppSlug', 'skyway-prueba');
  setSetting('githubAppPrivateKey', 'clave');
  setSetting('qontoLogin', 'prueba-1234');
  setSetting('qontoBankAccountId', 'cta-1');
  guardarClaveQonto('clave-de-prueba');
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});
afterEach(() => {
  delete process.env.SKYWAY_DOMAIN;
});

describe('quién entra', () => {
  it.each(RUTAS)('%s %s: ni sin sesión, ni un cliente, ni otras claves', async (metodo, url) => {
    const antes = { ...m };
    expect((await llamar(metodo, url, {})).statusCode).toBe(401);
    expect((await llamar(metodo, url, token('member'))).statusCode).toBe(403);
    expect([401, 403]).toContain((await llamar(metodo, url, gestion)).statusCode);
    for (const prefijo of ['skp_', 'skc_', 'skw_']) {
      expect([401, 403], prefijo).toContain((await llamar(metodo, url, { authorization: `Bearer ${prefijo}${'a'.repeat(48)}` })).statusCode);
    }
    expect(m).toEqual(antes);
    expect([...RUTAS_GESTION]).not.toContain(`${metodo} ${url}`);
  });

  it('aunque alguien añada la ruta a la lista de gestión, la clave `skg_` no entra', async () => {
    const lista = RUTAS_GESTION as unknown as Set<string>;
    for (const [metodo, url] of RUTAS) {
      lista.add(`${metodo} ${url}`);
      const r = await llamar(metodo, url, gestion);
      lista.delete(`${metodo} ${url}`);
      expect([r.statusCode, r.json().code], url).toEqual([403, 'gestion_session_required']);
    }
  });
});

describe('con el token de un administrador', () => {
  it('actualiza las tarifas y lee Qonto, con límite y auditoría', async () => {
    for (const [url, accion] of [
      ['/api/ai/gateway/prices/sync', 'ai_prices_sync'],
      ['/api/billing/qonto/leer', 'billing_qonto_read'],
    ]) {
      const admin = token('admin');
      for (let i = 0; i < 6; i++) expect((await llamar('POST', url, admin)).statusCode).toBe(200);
      const r = await llamar('POST', url, admin);
      expect([r.statusCode, r.json().code]).toEqual([429, 'rate_limited']);
      expect(listAudit({ action: accion })).toHaveLength(6);
    }
  });

  it('la dirección del webhook sale de SKYWAY_DOMAIN, nunca del Host de quien llama', async () => {
    const admin = { ...token('admin'), host: 'intruso.example' };
    const sin = await llamar('POST', '/api/github/app/webhook-url', admin);
    expect([sin.statusCode, sin.json().code]).toEqual([400, 'panel_not_public']);
    expect(m.webhook).toBeNull();
    process.env.SKYWAY_DOMAIN = 'panel.acme.es';
    expect((await llamar('POST', '/api/github/app/webhook-url', admin)).statusCode).toBe(200);
    expect(m.webhook).toBe('https://panel.acme.es/api/webhooks/github/app');
    expect(listAudit({ action: 'github_app_webhook_updated' })).toHaveLength(1);
  });

  it('el logotipo se comprueba igual y se puede quitar', async () => {
    const admin = token('admin');
    const malo = await llamar('PUT', '/api/portal-admin/logo', admin, { png: Buffer.from('GIF89a').toString('base64') });
    expect([malo.statusCode, malo.json().code]).toEqual([400, 'invalid_logo']);
    expect((await llamar('DELETE', '/api/portal-admin/logo', admin)).statusCode).toBe(200);
    expect(listAudit({ action: 'brand_logo_removed' })).toHaveLength(1);
  });
});
