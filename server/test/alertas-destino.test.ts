/**
 * Cada alerta tiene su nombre (`alertasnombre.ts`) y lleva a la pantalla donde se
 * arregla (`alertasdestino.ts`): un tipo nuevo tiene que decir los dos y ninguna
 * puede llevar a una pantalla que no existe.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { destinoDeAlerta } from '../src/alertasdestino';
import { NOMBRE_DE_ALERTA } from '../src/alertasnombre';
import { buildApp } from '../src/app';
import { signToken } from '../src/auth';
import { closeDb, createProject, createService, createUser, createWorkspaceRow, initDb, insertAlert, negocioRun } from '../src/db';
import { hashPassword } from '../src/util';

const TIPOS = Object.keys(NOMBRE_DE_ALERTA);
const web = (fichero: string) => readFileSync(resolve(__dirname, '../../web/src', fichero), 'utf8');
/** Las que `App.tsx` escribe tal cual y las de los saltos de la cuenta Nubimio, que toma de sus constantes. */
const RUTAS = [
  ...[...web('App.tsx').matchAll(/<Route path="(\/[^"*]*)"/g)].map((x) => x[1]),
  ...[...web('cuentanubimio.ts').matchAll(/^export const RUTA_SALTO_\w+ = '([^']+)'/gm)].map((x) => x[1]),
].map((ruta) => new RegExp(`^${ruta.replace(/:[a-zA-Z]+/g, '[^/]+')}$`));

/** Los tipos que crea el servidor: cada `type: '…'` que tiene cerca la gravedad o la clave de una alerta. */
function tiposCreados(): string[] {
  const raiz = resolve(__dirname, '../src');
  const vistos = new Set<string>();
  for (const f of readdirSync(raiz, { recursive: true, encoding: 'utf8' })) {
    if (!f.endsWith('.ts')) continue;
    const codigo = readFileSync(resolve(raiz, f), 'utf8');
    // También los escritos en la misma línea que la llamada: `fireAlert({ severity, type: 'x', …`.
    for (const m of codigo.matchAll(/\b(?:fireAlert|fireWorkspaceAlert|notifyAdmin)\(\{[^}]*?\btype:\s*'([a-z_]+)'/g)) vistos.add(m[1]);
    const lineas = codigo.split('\n');
    lineas.forEach((linea, i) => {
      // Fuera los validadores de zod: enumeran lo que llega en una petición, no lo que se crea.
      const valores = /^\s*type: (?!z\.)(.*)/.exec(linea)?.[1].match(/(?<!\[|=== )'[a-z_]+'/g) ?? [];
      if (valores.length && /\b(dedupeKey|severity)\b/.test(lineas.slice(Math.max(0, i - 14), i + 14).join('\n'))) for (const v of valores) vistos.add(v.slice(1, -1));
    });
  }
  return [...vistos].sort();
}

/** Siempre con su servicio, su cuenta o la clave de su ficha: el enlace sale de ahí. */
const CON_FICHA = [
  'service_down', 'crash_loop', 'cpu_high', 'mem_high', 'deploy_failed', 'deploy_interrupted', 'autodeploy_failing', 'backup_failed', 'disk_quota', 'disk_quota_soon',
  'env_imported', 'mail_password_renewed', 'mail_password_renewal_failed', 'mail_login_deploy_failed', 'red_borde',
  'quote_accepted', 'quote_confirmation_failed', 'quote_rejected', 'quote_changes_requested', 'quote_transfer_notified', 'quote_paid', 'quote_provision_failed',
  'quote_start_failed', 'quote_paid_invoice_mismatch', 'quote_alta_extra_tardio', 'quote_unpaid_cancelled', 'trabajo_pagado', 'recomendacion_anulada', 'request_new', 'encargo_web_bloqueado', 'encargo_web_factura',
  'alta_web', 'alta_contenidos', 'portal_invoice_transfer_notified', 'portal_document_review', 'portal_document_rejected', 'portal_document_link_blocked', 'portal_document_copy_failed', 'portal_recuperacion', 'portal_assistant_notice_failed',
  'internal_document_expiring', 'invoice_auto_issued', 'invoice_email_failed', 'ws_invoice_overdue', 'ws_ai_suspended', 'ws_cancelled', 'ws_cancelled_paid', 'ws_reactivated',
  'overdue_held', 'overdue_notice_failed', 'overdue_unconfirmed', 'dunning_cut_failed', 'billing_plan_currency_mixed',
  // Los avisos sueltos de un cliente o de un precio.
  'negocio',
];
/** Se arreglan en el servidor: la alerta ya dice cómo. */
const SIN_PANTALLA = ['proxy_no_reconocido', 'medidor', 'escudo_sin_proteccion', 'accesos_servidor'];

const alerta = (type: string, extra: Partial<Parameters<typeof destinoDeAlerta>[0]> = {}) => destinoDeAlerta({ type, dedupe_key: null, service_id: null, project_id: null, ...extra });
const existe = (enlace: string) => RUTAS.some((r) => r.test(enlace.split(/[?#]/)[0]));

let app: FastifyInstance;
let admin: Record<string, string>;
let miembro: Record<string, string>;

beforeAll(async () => {
  initDb();
  const sesion = (correo: string, rol: 'admin' | 'member') => ({ cookie: `skyway_token=${signToken(createUser(correo, hashPassword('secreto123'), rol).id)}`, 'sec-fetch-site': 'same-origin' });
  admin = sesion('admin@test.local', 'admin');
  miembro = sesion('miembro@test.local', 'member');
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('el nombre de cada tipo', () => {
  it('lo tienen todos los que crea el servidor', () => {
    const creados = tiposCreados();
    expect(creados).toContain('overdue_held');
    expect(creados.filter((t) => !TIPOS.includes(t))).toEqual([]);
  });
});

describe('el texto de cada alerta', () => {
  /** Lo que el código escribe para sí: el disparador de un despliegue, una opción de Docker, una palabra en inglés. «Backups» es el nombre de una pestaña. */
  const INTERNO = /(?<![«/])\bbackups?\b|\bpush\b|\brestart:|\bn\/a\b|\$\{\w+\.trigger\}/i;
  const alertasDe = (codigo: string) => codigo.match(/\b(?:fireAlert|fireWorkspaceAlert|notifyAdmin)\(\{[\s\S]*?\n\s*\}\)/g) ?? [];
  const textosDe = (bloque: string) => (bloque.replace(/^\s*\/\/.*$/gm, '').match(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []).filter((t) => t.includes(' '));

  it('no lleva palabras internas ni en inglés', () => {
    const raiz = resolve(__dirname, '../src');
    const textos = readdirSync(raiz, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts'))
      .flatMap((f) => alertasDe(readFileSync(resolve(raiz, f), 'utf8')).flatMap(textosDe).map((t) => `${f}: ${t}`));
    expect(textos.length).toBeGreaterThan(200);
    expect(textos.filter((t) => INTERNO.test(t))).toEqual([]);
  });
});

describe('la pantalla de cada tipo', () => {
  it('encuentra los tipos y las pantallas', () => {
    expect(TIPOS.length).toBeGreaterThan(90);
    expect(RUTAS.length).toBeGreaterThan(20);
    expect(CON_FICHA.filter((t) => !TIPOS.includes(t))).toEqual([]);
  });

  it.each(TIPOS.filter((t) => !CON_FICHA.includes(t)))('%s', (type) => {
    const enlace = alerta(type);
    if (SIN_PANTALLA.includes(type)) return void expect(enlace).toBeNull();
    expect(enlace, 'sin pantalla: apúntala en alertasdestino.ts').not.toBeNull();
    expect(existe(enlace!), enlace!).toBe(true);
  });
});

describe('la ficha de la que habla', () => {
  it.each([
    ['deploy_failed', { project_id: 'p1', service_id: 's1' }, '/projects/p1?s=s1'],
    ['env_imported', { project_id: 'p1', service_id: 's1', dedupe_key: 'env_imported:s1' }, '/projects/p1?s=s1&tab=variables'],
    ['red_borde', { project_id: 'p1' }, '/projects/p1'],
    ['conexion', { dedupe_key: 'conexion:github' }, '/settings#github'],
    ['conexion', { dedupe_key: 'conexion:de_antes' }, '/connections'],
    // El presupuesto manda sobre la cuenta: es lo que hay que mirar.
    ['quote_paid', { dedupe_key: 'quote:q1:paid', workspace_id: 'w1' }, '/quotes/q1'],
    ['recomendacion_anulada', { dedupe_key: 'recomendacion_anulada:q2', workspace_id: 'w1' }, '/quotes/q2'],
    ['request_new', { dedupe_key: 'request:r1', workspace_id: 'w1' }, '/requests?id=r1'],
    ['encargo_web_bloqueado', { dedupe_key: 'encargo_web:e1:1766448000000' }, '/custom-webs?id=e1'],
    ['ws_invoice_overdue', { dedupe_key: 'ws:w1:overdue', workspace_id: 'w1' }, '/workspaces/w1?tab=facturacion'],
    ['stripe_disputa', { dedupe_key: 'stripe:disputa:evt_1', workspace_id: 'w1' }, '/workspaces/w1?tab=facturacion'],
    ['stripe_disputa', { dedupe_key: 'stripe:disputa:evt_1' }, '/accounting?tab=ajustes#stripe'],
    ['quote_provision_failed', { dedupe_key: 'provision:j1:failed', workspace_id: 'w1' }, '/workspaces/w1?tab=actividad'],
    ['portal_document_review', { dedupe_key: 'documento:d1:revisar', workspace_id: 'w1' }, '/workspaces/w1'],
    ['negocio', { dedupe_key: 'precios:aud_1' }, '/catalog'],
    ['pendiente_disco', { dedupe_key: 'pendiente:disco' }, '/'],
    ['pendiente_disco', { dedupe_key: 'pendiente:disco', resolved_at: 1 }, null],
  ])('%s %j → %s', (type, extra, enlace) => {
    expect(alerta(type, extra)).toBe(enlace);
    if (enlace) expect(existe(enlace), enlace).toBe(true);
  });

  it('los contenidos de un alta, su cuenta', () => {
    const ws = createWorkspaceRow('Panadería Ruiz');
    negocioRun("INSERT INTO altas_web (id, workspace_id, quote_id, negocio, token_hash, created_at, updated_at) VALUES ('alta1', ?, 'q1', 'Panadería Ruiz', 'huella', 0, 0)", ws.id);
    expect(alerta('alta_contenidos', { dedupe_key: 'alta:contenidos:alta1' })).toBe(`/workspaces/${ws.id}?tab=actividad`);
    expect(alerta('alta_contenidos', { dedupe_key: 'alta:contenidos:borrada' })).toBeNull();
  });
});

describe('GET /api/alerts', () => {
  it('trae el nombre y el enlace, y un miembro solo recibe las de sus proyectos', async () => {
    const proyecto = createProject('Tienda', 'tienda');
    const servicio = createService(proyecto.id, 'web', 'web', 'image', {} as never);
    insertAlert({ severity: 'critical', type: 'service_down', project_id: proyecto.id, service_id: servicio.id, title: 'Servicio interrumpido: web', message: 'Se detuvo.' });
    insertAlert({ severity: 'warning', type: 'dondominio_saldo', title: 'Queda poco saldo en Dondominio', message: 'Quedan 4 €.' });
    // Uno sin apuntar: null, y nunca su nombre interno.
    insertAlert({ severity: 'info', type: 'algo_nuevo', title: 'Aviso suelto', message: 'Sin más.' });
    const pedir = async (headers: Record<string, string>) => (await app.inject({ method: 'GET', url: '/api/alerts', headers })).json().alerts as { type: string; nombre: string | null; enlace: string | null }[];
    expect(Object.fromEntries((await pedir(admin)).map((a) => [a.type, [a.nombre, a.enlace]]))).toEqual({
      service_down: ['Servicio interrumpido', `/projects/${proyecto.id}?s=${servicio.id}&tab=logs`],
      dondominio_saldo: ['Saldo de Dondominio', '/settings#dominios'],
      algo_nuevo: [null, null],
    });
    expect(await pedir(miembro)).toEqual([]);
  });
});
