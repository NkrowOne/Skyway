/**
 * «Ver como el cliente»: quién entra, que mirar no cambia nada y que solo sale lo
 * que ve esa cuenta. Condiciones de Ciberseguridad (27-12-2026).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const captura = vi.hoisted(() => ({ conexiones: [] as any[], salidas: [] as string[], correos: 0 }));
vi.mock('better-sqlite3', async (original) => {
  const Real = ((await original()) as any).default;
  function Conexion(...args: unknown[]) {
    const c = new Real(...args);
    captura.conexiones.push(c);
    return c;
  }
  return { default: Conexion };
});
vi.mock('../src/brandmail', async (o) => ({ ...(await o<object>()), sendBrandMail: async () => (captura.correos++, { ok: true }) }));

import { TODAS_LAS_RUTAS } from '../src/agentesauth';
import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { closeDb, createProject, createUser, createWorkspaceRow, initDb, insertApiToken } from '../src/db';
import { RUTAS_GESTION } from '../src/gestionauth';
import { workspaceTimeline } from '../src/timeline';
import { hashPassword } from '../src/util';

type Cabeceras = Record<string, string>;
const MISMO_SITIO = { 'sec-fetch-site': 'same-origin' };
/** Va en todo lo que la vista no debe enseñar. */
const SECRETO = 'dato-reservado';
const T = Date.now();

let app: FastifyInstance;
let db: any;
const rutas: { m: string; url: string }[] = [];
const cuentas: Record<string, { ws: { id: string }; owner: { id: string } }> = {};
const quienes: Record<string, Cabeceras> = {};
let admin: Cabeceras;

/** Una fila con lo indicado; lo obligatorio que falte se rellena con el dato reservado. */
function insertar(tabla: string, valores: Record<string, unknown>): void {
  const fila = { ...valores };
  for (const c of db.pragma(`table_info(${tabla})`) as any[]) {
    if (c.name in fila || c.dflt_value !== null) continue;
    if (c.type === 'TEXT' && !/_(id|enc)$|^id$/.test(c.name) && c.notnull) fila[c.name] = SECRETO;
    else if (c.notnull) fila[c.name] = T;
  }
  const k = Object.keys(fila);
  db.prepare(`INSERT INTO ${tabla} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...Object.values(fila));
}

/** Toda la base menos la auditoría, que es lo único que anota la apertura. */
function copia(): string {
  const tablas = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'audit_log'").all();
  return JSON.stringify(tablas.map(({ name }: { name: string }) => [name, db.prepare(`SELECT * FROM ${name}`).all()]));
}

const pedir = (m: string, url: string, headers: Cabeceras) => app.inject({ method: m as 'GET', url, headers });
const de = (url: string, p: string) => url.replace(':ws', cuentas[p]!.ws.id);

beforeAll(async () => {
  initDb();
  db = captura.conexiones[0];
  const jefe = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  for (const p of ['alfa7', 'beta7']) {
    const ws = createWorkspaceRow(`${p} SL`);
    const owner = createUser(`owner@${p}.test`, hashPassword('secreto123'), 'owner', ws.id);
    cuentas[p] = { ws, owner };
    db.prepare('UPDATE workspaces SET contact_phone = ?, stripe_customer_id = ? WHERE id = ?').run(`${SECRETO}-telefono`, `${SECRETO}-stripe`, ws.id);
    const proyecto = createProject(`${p}-proyecto`, `${p}-proyecto`);
    db.prepare('UPDATE projects SET workspace_id = ? WHERE id = ?').run(ws.id, proyecto.id);
    insertar('services', { id: `${p}_srv`, project_id: proyecto.id, name: `${p}-web`, slug: `${p}-web`, type: 'git', config: JSON.stringify({ repoUrl: `https://x:${SECRETO}@github.com/a/b`, domains: [`${p}.test`] }) });
    insertar('quotes', {
      id: `${p}_pre`, number: `PRE-${p}`, status: 'sent', workspace_id: ws.id, title: `${p}-presupuesto`, version: 1, sent_at: T, valid_until: T + 9e8,
      currency: 'EUR', lines: JSON.stringify([{ id: 'l', label: 'Web', qty: 1, unitCents: 1000, taxRate: 21, interval: 'one_off', kind: 'custom' }]),
    });
    insertar('workspace_invoices', {
      id: `${p}_fac`, workspace_id: ws.id, number: `FRA-${p}`, status: 'issued', invoice_type: 'normal', currency: 'EUR', total_cents: 1210, subtotal_cents: 1000, tax_cents: 210, tax_rate: 21,
      issued_at: T, lines: JSON.stringify([{ label: `${p}-concepto`, qty: 1, unitCents: 1000, amountCents: 1000 }]), stripe_url: `https://pagar.test/${SECRETO}`,
    });
    insertar('workspace_invoices', { id: `${p}_bor`, workspace_id: ws.id, number: null, status: 'draft', invoice_type: 'normal', currency: 'EUR', total_cents: 1, subtotal_cents: 1, tax_cents: 0, tax_rate: 0, lines: JSON.stringify([{ label: `${SECRETO}-borrador`, qty: 1, unitCents: 1, amountCents: 1 }]) });
    insertar('requests', { id: `${p}_sol`, external_id: `${p}-externo`, kind: 'support', status: 'new', source: 'portal', workspace_id: ws.id, subject: `${p}-asunto`, message: `${SECRETO}-mensaje`, meta: '{}', created_at: T });
    insertar('alerts', { id: `${p}_avi`, ts: T, severity: 'warning', type: 'deploy_failed', title: `${SECRETO}-aviso-interno`, message: SECRETO, workspace_id: ws.id, resolved_at: null });
  }
  vi.stubGlobal('fetch', async (entrada: any) => {
    captura.salidas.push(String(entrada?.url ?? entrada));
    return new Response('{}', { status: 404 });
  });
  app = buildApp();
  app.addHook('onRoute', (r) => {
    for (const m of [r.method].flat()) if (r.url.startsWith('/api/admin/vista')) rutas.push({ m, url: r.url });
  });
  await app.ready();
  const entrar = async (email: string): Promise<Cabeceras> => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: MISMO_SITIO, payload: { email, password: 'secreto123' } });
    return { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0]!, ...MISMO_SITIO };
  };
  admin = await entrar('admin@test.local');
  const token = `sky_${'1'.repeat(48)}`;
  insertApiToken({ user_id: jefe.id, name: 't', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  const clave = (await app.inject({ method: 'POST', url: '/api/portal-admin/keys', headers: admin, payload: { name: 'web' } })).json().key;
  const gestion = (await app.inject({ method: 'POST', url: '/api/gestion-admin/keys', headers: admin, payload: { name: 'panel' } })).json();
  const claveGestion = gestion.secret;
  expect(clave).toMatch(/^skp_/);
  expect(claveGestion).toMatch(/^skg_/);
  Object.assign(quienes, {
    anonimo: MISMO_SITIO,
    cliente: await entrar('owner@alfa7.test'),
    'token sky_ de administrador': { authorization: `Bearer ${token}` },
    'clave skp_': { authorization: `Bearer ${clave}`, 'x-portal-user': cuentas.alfa7!.owner.id },
    'clave skg_': { authorization: `Bearer ${claveGestion}` },
  });
}, 60_000);

afterAll(async () => {
  await app.close();
  closeDb();
  vi.unstubAllGlobals();
});

it('solo hay rutas GET, y ninguna está en una lista cerrada de claves', () => {
  expect(rutas.length).toBeGreaterThanOrEqual(2);
  expect(rutas.filter((r) => r.m !== 'GET' && r.m !== 'HEAD')).toEqual([]);
  const abiertas = [...RUTAS_GESTION, ...Object.keys(TODAS_LAS_RUTAS)].filter((r) => r.includes('/api/admin/vista'));
  expect(abiertas).toEqual([]);
});

it('otro método no existe, ni para la administración', async () => {
  for (const { url } of rutas) {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await pedir(m, de(url, 'alfa7'), admin)).statusCode, `${m} ${url}`).toBe(404);
  }
});

it('no entran un cliente, un token ni una clave', async () => {
  for (const { url } of rutas.filter((r) => r.m === 'GET')) {
    for (const [quien, cabeceras] of Object.entries(quienes)) {
      const r = await pedir('GET', de(url, 'alfa7'), cabeceras);
      expect([401, 403], `${quien} en ${url}`).toContain(r.statusCode);
      expect(r.body, quien).not.toContain('alfa7');
    }
  }
});

it('mirar no cambia nada, no escribe a nadie y solo enseña lo de esa cuenta', async () => {
  const antes = copia();
  for (const { url } of rutas.filter((r) => r.m === 'GET')) {
    const r = await pedir('GET', de(url, 'alfa7'), admin);
    expect(r.statusCode, url).toBe(200);
    expect(r.headers['cache-control']).toBe('private, no-store');
    expect(r.body, url).not.toContain('beta7');
    expect(r.body, url).not.toContain(SECRETO);
    expect(r.body, url).not.toMatch(/https?:\/\//);
  }
  expect(copia()).toBe(antes);
  expect(captura.correos).toBe(0);
  expect(captura.salidas).toEqual([]);
});

it('enseña lo que ve el cliente, sin borradores', async () => {
  const v = (await pedir('GET', de('/api/admin/vista/:ws/resumen', 'alfa7'), admin)).json();
  expect(v.cuenta).toMatchObject({ nombre: 'alfa7 SL', situacion: 'activa' });
  expect(v.porPagar).toMatchObject({ cents: 1210, vencidoCents: 0 });
  expect(v.proyectos[0].servicios[0]).toMatchObject({ nombre: 'alfa7-web', dominios: ['alfa7.test'] });
  expect(v.facturas.map((f: any) => f.numero)).toEqual(['FRA-alfa7']);
  expect(v.presupuestos.map((q: any) => [q.numero, q.estado])).toEqual([['PRE-alfa7', 'sent']]);
  expect(v.solicitudes.map((s: any) => s.asunto)).toEqual(['alfa7-asunto']);
});

it('cada apertura queda en la auditoría interna y no en la Actividad del cliente', async () => {
  const cuantas = () => db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'vista_cliente'").get().n;
  const antes = cuantas();
  await pedir('GET', de('/api/admin/vista/:ws/resumen', 'alfa7'), admin);
  expect(cuantas()).toBe(antes + 1);
  const actividad = (await pedir('GET', de('/api/admin/vista/:ws/actividad', 'alfa7'), admin)).body;
  expect(actividad).not.toContain('como la ve el cliente');
  expect(cuantas()).toBe(antes + 2);
  await pedir('GET', de(`/api/admin/vista/:ws/actividad?before=${T}`, 'alfa7'), admin);
  expect((await pedir('GET', '/api/admin/vista/no-existe/resumen', admin)).statusCode).toBe(404);
  expect(cuantas()).toBe(antes + 2);
});

it('la Actividad cuenta qué ha pasado, sin buzones, personas, asuntos, claves ni comentarios', async () => {
  const { ws, owner } = cuentas.alfa7!;
  const anotar = (id: string, action: string, detail: string | null, target_id: string | null = null) =>
    insertar('audit_log', { id, ts: T, actor: owner.id, action, target_type: target_id ? 'user' : null, target_id, detail, ip: null, workspace_id: ws.id });
  anotar('a1', 'portal_mailbox_created', 'reservado@alfa7.test (nota)');
  anotar('a2', 'workspace_member_updated', null, owner.id);
  anotar('a3', 'portal_ai_key_created', 'clave-reservada');
  anotar('a4', 'subscription_created', 'cuota-visible');
  insertar('quote_events', { id: 'e1', ts: T, quote_id: 'alfa7_pre', type: 'comment', actor: 'cliente', message: 'comentario-reservado' });
  insertar('mail_log', { id: 'm1', ts: T, workspace_id: ws.id, kind: 'invoice', to_addr: 'reservado@alfa7.test', subject: 'asunto-reservado', status: 'sent', error: null });
  // El propietario sí lo ve en su Área: aquí se comprueba que es la vista quien lo retira.
  const suya = JSON.stringify(workspaceTimeline(ws.id, { audience: 'client' }));
  for (const d of ['reservado@alfa7.test', 'owner@alfa7.test', 'clave-reservada', 'comentario-reservado', 'asunto-reservado']) expect(suya).toContain(d);
  const r = await pedir('GET', de('/api/admin/vista/:ws/actividad', 'alfa7'), admin);
  expect(r.body).not.toMatch(/reservad|@/);
  const titulos = r.json().items.map((i: any) => i.title);
  expect(titulos).toEqual(expect.arrayContaining(['Buzón creado', 'Clave de IA creada', 'Comentario en el presupuesto PRE-alfa7', 'Te hemos enviado un correo']));
  expect(r.json().items.find((i: any) => i.title === 'Cuota añadida').detail).toBe('cuota-visible');
});
