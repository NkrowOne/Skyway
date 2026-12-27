/**
 * Aislamiento entre clientes, ruta por ruta: cada dirección de la API se pide con
 * la sesión de un cliente y los identificadores de otro. Falla si la respuesta
 * trae algo del otro, si cambia una fila suya, si Mailway recibe una orden sobre
 * lo suyo o si la ruta contesta que sí.
 *
 * Las rutas se leen de la aplicación: una nueva se prueba sin añadirla aquí. Si
 * nombra algo que esta prueba no conoce, hay que apuntarlo en `SEGMENTOS` (y en
 * `SIN_DUENO` si no es de ningún cliente). Las dos cuentas llevan una fila en cada
 * tabla, así que un 404 significa «no es tuyo» y no «no existe».
 */
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// La conexión real, para rellenar tablas y deshacer cada intento con una transacción.
const captura = vi.hoisted(() => ({ conexiones: [] as any[], correos: [] as unknown[] }));
vi.mock('better-sqlite3', async (original) => {
  const Real = ((await original()) as any).default;
  function Conexion(...args: unknown[]) {
    const c = new Real(...args);
    captura.conexiones.push(c);
    return c;
  }
  return { default: Conexion };
});
vi.mock('../src/ratelimit', async (o) => ({ ...(await o<object>()), rateLimit: () => async () => undefined, dentroDelLimite: () => true }));
vi.mock('../src/brandmail', async (o) => ({
  ...(await o<object>()),
  canSendMail: () => true,
  sendBrandMail: async (m: unknown) => (captura.correos.push(m), { ok: true }),
  notifyAdmin: async () => undefined,
}));

import { type ClaseRuta, RUTAS_AGENTES, TODAS_LAS_RUTAS } from '../src/agentesauth';
import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { generateCaptacionKey, hashCaptacion } from '../src/captacionauth';
import { config } from '../src/config';
import { closeDb, createProduct, createProject, createUser, createWorkspaceRow, initDb, insertApiToken, insertCaptacionKey, setSetting } from '../src/db';
import { crearClaveEncargos, PERMISOS_ENCARGOS } from '../src/encargoswebauth';
import { MAILWAY_SETTING, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import { ALL_MODULE_KEYS } from '../src/modules';
import { hashPassword } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

const PROPIO = 'alfa7';
const AJENO = 'beta7';
const T = Date.now();
const H64 = 'a'.repeat(64);
const MISMO_SITIO = { 'sec-fetch-site': 'same-origin' };
type Cabeceras = Record<string, string>;
type Ruta = { m: string; url: string };

let app: FastifyInstance;
let db: any;
const rutas: Ruta[] = [];
const ids: Record<string, Record<string, string>> = { [PROPIO]: {}, [AJENO]: {} };
const cuentas: Record<string, any> = {};
let clavePortal = '';
let sesionAdmin: Cabeceras;
let claveAgentes = '';

// ---------- una fila de cada tabla para cada cuenta ----------

/** Columna → tabla a la que apunta aunque no haya clave ajena declarada. */
const APUNTA: Record<string, string> = {
  workspace_id: 'workspaces', project_id: 'projects', proyecto_id: 'projects', service_id: 'services', servicio_id: 'services', user_id: 'users',
  quote_id: 'quotes', extra_quote_id: 'quotes', invoice_id: 'workspace_invoices', deposit_invoice_id: 'workspace_invoices',
  factura_id: 'workspace_invoices',
  request_id: 'requests', alta_id: 'altas_web', documento_id: 'documentos', encargo_id: 'encargos_web',
  conversation_id: 'whatsapp_conversations', deployment_id: 'deployments', migration_id: 'domain_migrations', product_id: 'catalog_products',
};
/** Tablas sin dueño, o que ya rellena la preparación. */
const NO = new Set(['settings', 'users', 'workspaces', 'api_tokens', 'invoice_ledger', 'invoice_events_log', 'invoice_series', 'quote_counters', 'plans', 'ai_model_prices', 'host_metrics_hourly', 'firma_titular', 'firma_autorizaciones', 'plazos_fiscales', 'captacion_bajas', 'gestion_keys', 'portal_keys', 'captacion_keys', 'whatsapp_keys', 'encargos_web_keys', 'agentes_keys', 'supresiones', 'contratos_fin', 'cortes_impago', 'passkeys', 'recovery_codes', 'gestion_sessions', 'gestion_tickets', 'textos_legales']);
/** Lo que una fila necesita para que sus rutas lleguen al control de acceso (y no a «no está en ese estado»). */
const FIJOS: Record<string, Record<string, any>> = {
  services: { type: 'git', config: (p: string) => JSON.stringify({ repoUrl: `https://github.com/${p}/web`, branch: 'main', port: 3000, domains: [`${p}.test`] }) },
  quotes: { status: 'sent', lines: (p: string) => JSON.stringify([{ id: `${p}l`, label: `${p}-linea`, qty: 1, unitCents: 1000, taxRate: 21, interval: 'one_off', kind: 'custom' }]), sent_at: T, valid_until: T + 9e8, version: 1, currency: 'EUR', recurring_start: 'on_accept', deposit_pct: 100, country: 'ES', accepted_at: null },
  workspace_invoices: { status: 'issued', currency: 'EUR', total_cents: 1210, subtotal_cents: 1000, tax_cents: 210, tax_rate: 21, issued_at: T, lines: (p: string) => JSON.stringify([{ label: `${p}-concepto`, qty: 1, unitCents: 1000, amountCents: 1000 }]), locked: 0, invoice_type: 'normal', payment_method: null, stripe_session_id: null, stripe_url: null, issuer_snapshot: null, rectify_cause: null },
  documentos: { estado: 'pendiente', visible: 1, origen: 'plantilla', tipo: 'otro', enviado_at: T, fecha_documento: null, vence: null, vence_avisado: null },
  exportaciones: { estado: 'lista', lista_at: T, expires_at: T + 9e8, bytes: 10 },
  altas_web: { estado: 'esperando_dominio', opciones: '[]', buzones: null, buzones_creados: '[]', tipo: 'web', fase: 'preparar', aviso_legal: null, primeros_pasos: null },
  encargos_web: { etapa: 'cliente', tipo: 'web', rasgos: '[]', url_prueba: 'https://prueba.test', bloqueo: null },
  deployments: { status: 'success', repo_config: null, build_vars: null, diagnosis: null },
  requests: { kind: 'change', status: 'new', meta: '{}' },
  catalog_products: { modules: '[]', provision: '{"kind":"none"}', category: 'custom', billing_model: 'subscription', interval: 'monthly', tier_mode: null, portal_offer: 1, currency: 'EUR' },
  domain_migrations: { estado: 'preparando', hosts_json: '[]', env_json: '[]', servicios_json: '{}' },
  workspace_api_keys: { allowed_models: '[]', provider: 'gemini', secret_enc: null },
  workspace_subscriptions: { status: 'active', currency: 'EUR' },
  asistente_dias: { dia: '2026-12-20' },
  gastos: { fecha: '2026-12-20', anula_id: null, retencion_clase: null, pdf_sha256: null, deducible_pct: 100, retencion_pct: 0 },
  alerts: { resolved_at: null, severity: 'warning' }, provision_jobs: { payload: '{}', result: null, status: 'pending' },
  projects: { status_enabled: 1 },
  resenas_google_claves: { clave_enc: (p: string) => `${p}-clave` },
  mailway_links: { client_id: (p: string) => `${p}-cli`, legacy_credentials: 0 },
  captacion_oportunidades: { datos: '{}' }, declaraciones_contenidos: {}, whatsapp_salida: { botones: null },
  whatsapp_acciones: { params: '{}', resultado: null },
  registros_dominio: { alta_id: null }, stripe_cobros: {}, github_installations: { installation_id: 77 },
};

/** Una fila en cada tabla con textos que llevan el nombre de la cuenta (`beta7-…`): si salen, se ven. */
function rellenar(p: string): string[] {
  const sinRellenar: string[] = [];
  db.pragma('foreign_keys=OFF');
  for (const t of db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    if (NO.has(t.name)) continue;
    const columnas = db.pragma(`table_info(${t.name})`) as any[];
    const ajenas = Object.fromEntries((db.pragma(`foreign_key_list(${t.name})`) as any[]).map((f) => [f.from, f.table]));
    // El primer valor que admite cada CHECK … IN (…).
    const admitidos = Object.fromEntries(
      [...String(t.sql).matchAll(/CHECK\s*\(\s*(\w+)\s+IN\s*\(\s*('?[^,')]+'?)/g)].map((m) => [m[1], m[2].replace(/'/g, '')]),
    );
    const fila: Record<string, unknown> = {};
    for (const c of columnas) {
      const fijo = FIJOS[t.name]?.[c.name];
      const destino = ajenas[c.name] ?? APUNTA[c.name];
      const numero = /INT|REAL/.test(c.type);
      if (fijo !== undefined) fila[c.name] = typeof fijo === 'function' ? fijo(p) : fijo;
      else if (destino && c.type === 'TEXT') fila[c.name] = destino === 'users' ? cuentas[p].owner.id : destino === 'workspaces' ? cuentas[p].ws.id : `${p}_${destino}`;
      else if (admitidos[c.name] !== undefined) fila[c.name] = numero ? Number(admitidos[c.name]) : admitidos[c.name];
      else if (c.name === 'id' && !numero) fila.id = `${p}_${t.name}`;
      else if (numero) {
        if (c.pk && c.name === 'id') continue;
        if (/expir|hasta|until|_to$/.test(c.name)) fila[c.name] = T + 9e8;
        else if (c.notnull && c.dflt_value === null) fila[c.name] = /_at$|_en$|^ts$|^at$|hour|since/.test(c.name) ? T : 1;
      } else if (!/_enc$/.test(c.name) && !/^'[[{]/.test(c.dflt_value ?? '')) fila[c.name] = `${p}-${t.name}-${c.name}`;
    }
    const k = Object.keys(fila);
    try {
      db.prepare(`INSERT INTO ${t.name} (${k.map((x) => `"${x}"`).join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((x) => fila[x]));
      ids[p][t.name] = String(fila.id ?? fila[columnas.find((c) => c.pk)?.name]);
    } catch (e) {
      sinRellenar.push(`${t.name}: ${(e as Error).message}`);
    }
  }
  db.pragma('foreign_keys=ON');
  return sinRellenar;
}

// ---------- direcciones y cuerpos ----------

/** Lo que va delante de cada `:parámetro` → la tabla de su identificador (con `@`, el objeto de Mailway). */
const SEGMENTOS: Record<string, string> = {
  workspaces: 'workspaces', accounts: 'workspaces', projects: 'projects', services: 'services', invoices: 'workspace_invoices',
  quotes: 'quotes', documentos: 'documentos', 'encargos-web': 'encargos_web', encargos: 'encargos_web',
  charges: 'pending_charges', connectors: 'github_connectors', installations: 'github_installations', requests: 'requests',
  subscriptions: 'workspace_subscriptions', tokens: 'api_tokens', users: 'users', members: 'users', team: 'users', keys: 'workspace_api_keys',
  numeros: 'whatsapp_numbers', gastos: 'gastos', 'altas-web': 'altas_web', contenidos: 'alta_contenidos', deployments: 'deployments',
  alerts: 'alerts', jobs: 'provision_jobs', conversaciones: 'whatsapp_conversations', bandeja: 'whatsapp_conversations', notas: 'whatsapp_notas', archivos: 'whatsapp_archivos', exportaciones: 'exportaciones',
  'domain-migrations': 'domain_migrations', products: 'catalog_products', oportunidades: 'captacion_oportunidades',
  preparados: 'correos_preparados', acciones: 'whatsapp_acciones', salida: 'whatsapp_salida', asistentes: 'projects', visits: 'services', reviews: 'services', solicitudes: 'requests', 'google-reviews': 'services', dominios: 'registros_dominio',
  github: 'services', analytics: 'services', webs: 'services', servicios: 'services', despliegues: 'deployments', catalogo: 'catalog_products',
  minutos: 'minutos_trabajo', cuentas: 'workspaces', vista: 'workspaces', correos: 'correos_preparados',
  'claves-alojamiento': 'alojamiento_keys', log: 'mail_log', accesos: 'services',
  mailboxes: '@m', aliases: '@a', domains: '@d', invites: '@i', 'api-keys': '@k', 'app-passwords': '@w',
};
/** No nombran nada de un cliente, o su enlace secreto no se conoce (los prueba cada módulo). */
const SIN_DUENO = new Set([
  'plans', 'plazos', 'prices', 'previous-hosts', 'records', 'servers', 'respuestas', 'correo', 'buzones', 'textos', 'registros-proteccion', 'error',
  'dns', 'password-link', 'status', 'altas', 'by-token', 'passkeys', 'backups', 'ficheros', 'aprobaciones', 'visitors', 'redes', ':lote', 'imagenes',
  // La fecha de un periodo sin facturar: se busca siempre dentro de la cuenta de la ruta.
  'skipped-periods',
  // Un nombre de dominio de la lista de traslados autorizados: solo la administración.
  'transfer-domains',
]);

function identificador(p: string, antes: string, nombre: string): string {
  if (nombre === 'clase') return 'original';
  if (nombre === 'file') return `${p}.dump`;
  const tabla = SEGMENTOS[antes];
  if (tabla?.startsWith('@')) return `${p}-${tabla.slice(1)}`;
  return ids[p][tabla] ?? `${p}_${antes}`;
}

/** La dirección con el primer identificador de una cuenta y los demás de otra. */
function direccion(url: string, primero: string, resto: string): string {
  let n = 0;
  const partes = url.split('/');
  return partes.map((x, i) => (x.startsWith(':') ? encodeURIComponent(identificador(n++ === 0 ? primero : resto, partes[i - 1], x.slice(1))) : x)).join('/');
}

/** Un cuerpo con todos los campos que nombran algo de la cuenta; zod se queda con los suyos. */
function cuerpoDe(p: string): object {
  return {
    workspaceId: ids[p]!.workspaces, workspace_id: ids[p]!.workspaces, accountId: ids[p]!.workspaces, projectId: ids[p]!.projects,
    project_id: ids[p]!.projects, serviceId: ids[p]!.services, projectIds: [ids[p]!.projects], serviceIds: [ids[p]!.services],
    services: [ids[p]!.services],
    sourceServiceId: ids[p]!.services, fromServiceId: ids[p]!.services, subjectId: ids[p]!.workspaces, quoteId: ids[p]!.quotes,
    invoiceId: ids[p]!.workspace_invoices, userId: ids[p]!.users, connectorId: ids[p]!.github_connectors,
    installationId: ids[p]!.github_installations,
    clientId: `${p}-cli`, mailboxId: `${p}-m`, domainId: `${p}-d`, name: 'nombre', email: `nuevo@${p}.test`, localPart: 'nuevo',
    displayName: 'Nuevo', role: 'member', password: 'Contrasena-larga-1', message: 'hola', comment: 'hola', reason: 'motivo', motivo: 'motivo',
    title: 'x', subject: 'x',
    path: '/', key: 'CLAVE', vars: { CLAVE: 'v' }, env: { CLAVE: 'v' }, command: 'id', query: 'select 1', sql: 'select 1', tope: 100,
    status: 'done', notes: 'x', label: 'x', qty: 1, unitCents: 100, type: 'postgres', kind: 'custom', accept: true, enabled: true, confirm: 'x',
    days: 7,
    lines: [], target: 'skyway', signerName: 'Ana', acceptTerms: true, nombre: 'Ana', nif: '12345678Z', cargo: 'Titular', codigo: '123456',
    version: 1, destinations: [`x@${p}.test`],
  };
}

/** Cuerpos válidos de las rutas que el genérico no pasa: sin ellos la validación contestaría antes que el control de acceso. */
const CUERPOS: [RegExp, (p: string) => object | null][] = [
  [/workspaces\/:id\/modules$/, () => ({ enabled: ALL_MODULE_KEYS, disabled: [], modules: ALL_MODULE_KEYS })],
  [/asistentes\/:id\/tope|asistente\/tope/, () => ({ conversaciones: 500 })],
  [/projects\/:projectId\/services$/, (p) => ({ type: 'git', name: 'nuevo', repoUrl: 'https://github.com/x/y', connectorId: ids[p]!.github_connectors, githubInstallationId: ids[p]!.github_installations, domains: [], deploy: false })],
  [/projects\/:projectId\/services$/, (p) => ({ type: 'static', name: 'nuevo', domains: [`www.${p}.test`, `${p}.test`], deploy: false })],
  [/^\/api\/services\/:id$/, (p) => ({ config: { connectorId: ids[p]!.github_connectors } })],
  [/^\/api\/services\/:id$/, (p) => ({ config: { githubInstallationId: ids[p]!.github_installations } })],
  [/^\/api\/services\/:id$/, (p) => ({ config: { domains: [`${p}.test`] } })],
  [/services\/:id\/shares$/, (p) => ({ projectIds: [ids[p]!.projects] })],
  [/services\/:id\/env$|projects\/:id\/vars$/, (p) => ({ vars: { ROBO: `\${{${p}-services-slug.POSTGRES_PASSWORD}}` }, env: { ROBO: `\${{${p}-services-slug.POSTGRES_PASSWORD}}` }, set: { ROBO: 'x' } })],
  [/data-migration/, () => ({ sourceUrl: 'postgres://u:p@example.org:5432/x' })],
  [/domain-migrations(\/plan)?$/, (p) => ({ fromDomain: `${p}.test`, toDomain: 'otro.test', soloWeb: true, hosts: [{ serviceId: ids[p]!.services, from: `${p}.test`, to: 'otro.test', modo: 'redirigir' }], excluidas: [], expect: 'x' })],
  [/hosts\/mode$/, (p) => ({ serviceId: ids[p]!.services, from: `${p}.test`, modo: 'servir' })],
  [/:mid\/(switch|retire)$/, () => ({ expect: 'x', confirm: 'x' })],
  [/arreglos$/, () => ({ ids: ['x'], desplegar: false })],
  [/:file\/restore$/, () => ({ confirm: true })],
  [/legal\/accept$/, () => ({ versions: { contrato: '1.2' } })],
  [/:doc\/firmar$/, () => ({ nombre: 'Ana Prueba', nif: '12345678Z', calidad: 'Apoderado', codigo: '123456', sha256: H64, acepto: true, comprobado: true })],
  [/:doc\/firmado$/, () => ({ nombre: 'Ana Prueba', nif: '12345678Z', calidad: 'Apoderado', acepto: true, metodo: 'certificado', pdf: Buffer.from('%PDF-1.4\n%%EOF').toString('base64') })],
  [/accounts\/:ws\/profile$/, () => ({ name: 'Otro', contactName: 'Otro' })],
  [/quotes\/:id\/accept$/, () => ({ name: 'Ana', taxId: '12345678Z', address: 'Calle Uno, 1', acceptTerms: true, version: 1, accept: true })],
  [/quotes\/:id\/comment$/, () => ({ message: 'Un mensaje de prueba' })],
  [/mail\/mailboxes$/, (p) => ({ domainId: `${p}-d`, localPart: 'nuevo', displayName: 'N' })],
  [/mail\/aliases$/, (p) => ({ domainId: `${p}-d`, localPart: 'nuevo', destinations: [`ana@${p}.test`] })],
  [/mailboxes\/:(id|mailboxId)$/, (p) => ({ confirm: `ana@${p}.test` })],
  [/accounts\/:ws\/team$/, (p) => ({ email: 'otra@nueva.test', projectIds: [ids[p]!.projects] })],
  [/accounts\/:ws\/team$/, (p) => ({ email: `owner@${p}.test`, projectIds: [] })],
  [/team\/:userId$/, (p) => ({ projectIds: [ids[p]!.projects] })],
  [/workspaces\/:id\/members$/, (p) => ({ email: 'otra@nueva.test', role: 'member', projectIds: [ids[p]!.projects] })],
  [/upgrades$/, (p) => ({ externalId: 'prueba-1234', items: [{ productId: ids[p]!.catalog_products, qty: 1 }] })],
  [/conformidad$/, () => ({ commit: 'a'.repeat(40), texto: H64, nombre: 'Ana Prueba' })],
  [/claves-alojamiento$/, () => ({ nombre: 'k', reiniciar: true, dias: 90 })],
  [/dominios\/:id\/dns$/, () => ({ tipo: 'TXT', nombre: '@', valor: 'prueba' })],
  [/codigo-traslado$/, () => ({ confirmar: `${AJENO}-registros_dominio-dominio` })],
  [/ai\/keys$|workspaces\/:id\/keys$/, (p) => ({ name: 'k', projectId: ids[p]!.projects })],
];

// ---------- un intento ----------

const esAjeno = (texto: string): boolean => texto.includes(AJENO) || texto.includes(cuentas[AJENO].ws.id) || texto.includes(cuentas[AJENO].owner.id);

/** Todas las filas de la otra cuenta, sin las marcas de uso. */
function filasAjenas(): string[] {
  const filas: string[] = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'audit_log'").all()) {
    for (const f of db.prepare(`SELECT * FROM ${name}`).all()) {
      const texto = JSON.stringify(f);
      if (esAjeno(texto)) filas.push(`${name} ${texto.replace(/"(last_used_at|viewed_at|updated_at)":\d+/g, '')}`);
    }
  }
  return filas.sort();
}

const copiaMailway = () => JSON.stringify([mw.mailboxes, mw.aliases, mw.apiKeys, mw.appPasswords, mw.invites, mw.domains, mw.clients]);
function restaurarMailway(copia: string): void {
  [mw.mailboxes, mw.aliases, mw.apiKeys, mw.appPasswords, mw.invites, mw.domains, mw.clients] = JSON.parse(copia);
}

let peticiones = 0;
async function pedir(m: string, url: string, headers: Cabeceras, cuerpo?: object | null): Promise<{ estado: number; texto: string }> {
  const n = ++peticiones;
  const respuesta = app.inject({ method: m as 'GET', url, headers, ...(cuerpo ? { payload: cuerpo } : {}), remoteAddress: `10.1.${(n >> 8) & 255}.${n & 255}` });
  // Un flujo de eventos que se queda abierto también es una puerta abierta.
  let reloj: NodeJS.Timeout | undefined;
  const abierta = new Promise<null>((r) => (reloj = setTimeout(() => r(null), 2500)));
  const r = await Promise.race([respuesta, abierta]);
  clearTimeout(reloj);
  return r ? { estado: r.statusCode, texto: r.body } : { estado: 0, texto: '' };
}

/** La respuesta sin lo que ya iba en la petición: repetir lo recibido no enseña nada. */
function sinEco(texto: string, url: string, cuerpo?: object | null): string {
  const enviado = [...url.split(/[/?=&]/).map(decodeURIComponent), ...JSON.stringify(cuerpo ?? '').split('"')].filter((x) => x && esAjeno(x));
  return enviado.sort((a, b) => b.length - a.length).reduce((t, x) => t.split(x).join(''), texto);
}

const quienes = (p: string): Record<string, Cabeceras> => ({
  propietario: cuentas[p].propietario,
  miembro: cuentas[p].miembro,
  token: { authorization: `Bearer ${cuentas[p].token}` },
  portal: { authorization: `Bearer ${clavePortal}`, 'x-portal-user': cuentas[p].owner.id },
  portalMiembro: { authorization: `Bearer ${clavePortal}`, 'x-portal-user': cuentas[p].member.id },
  anonimo: MISMO_SITIO,
});

/**
 * Lo que sí puede aparecer: el catálogo es el mismo para todos, y un cliente puede
 * escribir el nombre de otro en una fila suya (una variable, una solicitud) sin que
 * eso abra nada: `variables.ts` solo resuelve servicios de su propio proyecto.
 */
const PERMITIDO: { ruta: RegExp; motivo: 'respuesta' | 'filas' | 'mailway' }[] = [
  { ruta: /^GET \/api\/(products|portal\/tarifa)$/, motivo: 'respuesta' },
  { ruta: /^PUT \/api\/(projects\/:id\/vars|services\/:id\/env)$/, motivo: 'filas' },
  { ruta: /^POST \/api\/projects\/:projectId\/services$/, motivo: 'filas' },
  { ruta: /^POST \/api\/portal\/accounts\/:ws\/upgrades$/, motivo: 'filas' },
  // Invitar a una dirección que resulta ser del dominio de otro cliente.
  { ruta: /^POST \/api\/projects\/:id\/mail\/invites$/, motivo: 'mailway' },
];

beforeAll(async () => {
  initDb();
  db = captura.conexiones[0];
  createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  for (const p of [PROPIO, AJENO]) {
    const ws = createWorkspaceRow(`${p} SL`);
    const owner = createUser(`owner@${p}.test`, hashPassword('secreto123'), 'owner', ws.id);
    const member = createUser(`member@${p}.test`, hashPassword('secreto123'), 'member', ws.id);
    // Con todos los módulos: si no, el del módulo contestaría antes que el control de acceso.
    db.prepare('UPDATE workspaces SET modules_override = ?, billing_email = ?, ai_enabled = 1, stripe_customer_id = ? WHERE id = ?').run(JSON.stringify(ALL_MODULE_KEYS), `f@${p}.test`, `cus_${p}`, ws.id);
    const token = `sky_${p}${'0'.repeat(40)}`;
    insertApiToken({ user_id: owner.id, name: 't', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
    cuentas[p] = { ws, owner, member, token };
    Object.assign(ids[p], { workspaces: ws.id, users: member.id });
    expect(rellenar(p), 'tablas sin fila de prueba: añade sus valores a FIJOS').toEqual([]);
    ids[p].api_tokens = db.prepare('SELECT id FROM api_tokens WHERE user_id = ?').get(owner.id).id;
    mw.clients.push({ id: `${p}-cli`, name: p, slug: p, externalRef: workspaceExternalRef(ws.id), suspended: false, planId: 'pln_1' });
    mw.domains.push({ id: `${p}-d`, clientId: `${p}-cli`, domain: `${p}.test`, status: 'active', ownershipVerifiedAt: T });
    mw.mailboxes.push({ id: `${p}-m`, domainId: `${p}-d`, domain: `${p}.test`, localPart: 'ana', email: `ana@${p}.test`, displayName: `${p} Ana`, quotaMb: 1024, status: 'active', usedBytes: 1 });
    mw.aliases.push({ id: `${p}-a`, domainId: `${p}-d`, localPart: 'info', email: `info@${p}.test` });
    mw.apiKeys.push({ id: `${p}-k`, clientId: `${p}-cli`, name: p, prefix: 'mwk', senderMailboxId: `${p}-m`, senderEmail: `ana@${p}.test`, revokedAt: null, createdAt: T });
    mw.appPasswords.push({ id: `${p}-w`, mailboxId: `${p}-m`, email: `ana@${p}.test`, name: p, revokedAt: null, createdAt: T });
    mw.invites.push({ id: `${p}-i`, clientId: `${p}-cli`, email: `x@${p}.test`, name: p, token: `${p}tok`, createdAt: T, expiresAt: T + 9e8, openedAt: null, acceptedAt: null, revokedAt: null, recoverable: true });
  }
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  resetMailwayCaches();
  // Nada sale a internet: Mailway es el doble y lo demás contesta 404.
  vi.stubGlobal('fetch', async (entrada: any, init?: any) => {
    const url = new URL(String(entrada?.url ?? entrada));
    if (!url.href.startsWith(MW_BASE)) return new Response('{"message":"no"}', { status: 404, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/api/aliases' && (init?.method ?? 'GET') === 'GET') {
      const cliente = String(url.searchParams.get('clientId')).slice(0, 5);
      const aliases = mw.aliases.filter((a) => a.domainId.startsWith(cliente)).map((a) => ({ ...a, address: a.email, destinations: [] }));
      return new Response(JSON.stringify({ aliases }), { headers: { 'content-type': 'application/json' } });
    }
    return fakeFetch(entrada, init);
  });
  app = buildApp();
  app.addHook('onRoute', (r) => {
    for (const m of [r.method].flat()) if (m !== 'HEAD' && m !== 'OPTIONS') rutas.push({ m, url: r.url });
  });
  await app.ready();
  const entrar = async (email: string): Promise<Cabeceras> => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: MISMO_SITIO, payload: { email, password: 'secreto123' } });
    return { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...MISMO_SITIO };
  };
  for (const p of [PROPIO, AJENO]) Object.assign(cuentas[p], { propietario: await entrar(`owner@${p}.test`), miembro: await entrar(`member@${p}.test`) });
  sesionAdmin = await entrar('admin@test.local');
  clavePortal = (await app.inject({ method: 'POST', url: '/api/portal-admin/keys', headers: sesionAdmin, payload: { name: 'web' } })).json().key;
  const propio = createProject('Webs de muestra', 'webs-de-muestra');
  const clave = { name: 'agentes', projectId: propio.id, dominio: 'muestras.test' };
  claveAgentes = (await app.inject({ method: 'POST', url: '/api/agentes-admin/keys', headers: sesionAdmin, payload: clave })).json().secret;
}, 60_000);

afterAll(async () => {
  await app.close();
  closeDb();
  vi.unstubAllGlobals();
});

/** Entrar y salir cambian la sesión de la prueba; los webhooks llevan su propia firma. */
const FUERA = /^\/api\/(auth\/(login|logout|setup)|webhooks)/;
const deLaApi = (): Ruta[] => rutas.filter((r) => r.url.startsWith('/api/') && !FUERA.test(r.url));

it('conoce de quién es cada identificador de cada ruta', () => {
  const nuevos = new Set<string>();
  for (const { m, url } of deLaApi()) {
    const partes = url.split('/');
    partes.forEach((x, i) => {
      if (x.startsWith(':') && !SEGMENTOS[partes[i - 1]] && !SIN_DUENO.has(partes[i - 1])) nuevos.add(`${m} ${url}`);
    });
  }
  expect([...nuevos], 'apunta su tabla en SEGMENTOS, o SIN_DUENO si no es de ningún cliente').toEqual([]);
});

it('ninguna ruta enseña ni cambia nada de otra cuenta', async () => {
  const antes = filasAjenas();
  const fallos = new Set<string>();

  const intentar = async (r: Ruta, url: string, cuerpo: object | null, ajena: boolean): Promise<void> => {
    const ruta = `${r.m} ${r.url}`;
    const permitido = (motivo: string) => PERMITIDO.some((x) => x.motivo === motivo && x.ruta.test(ruta));
    for (const [quien, cabeceras] of Object.entries(quienes(PROPIO))) {
      if (quien !== 'anonimo' && quien.startsWith('portal') !== r.url.startsWith('/api/portal/')) continue;
      const llamadas = mw.calls.length;
      const copia = copiaMailway();
      captura.correos.length = 0;
      db.exec('BEGIN');
      const x = await pedir(r.m, url, cabeceras, cuerpo);
      const escribe = r.m !== 'GET';
      // Lo que la ruta deja para después de contestar.
      if (escribe) await new Promise((s) => setTimeout(s, 2));
      const despues = escribe ? filasAjenas() : antes;
      const cambiada = despues.find((f) => !antes.includes(f)) ?? antes.find((f) => !despues.includes(f));
      if (db.inTransaction) db.exec('ROLLBACK');
      restaurarMailway(copia);
      const falla = (que: string) => fallos.add(`${ruta} (${quien}, ${x.estado}): ${que}`);

      if (x.estado === 0) falla('la conexión se queda abierta');
      if (ajena && x.estado >= 200 && x.estado < 300) falla('contesta que sí a un identificador ajeno');
      if (esAjeno(sinEco(x.texto, url, cuerpo)) && !permitido('respuesta')) falla(`enseña datos ajenos: ${x.texto.slice(0, 200)}`);
      if (cambiada && !permitido('filas')) falla(`cambia filas ajenas: ${cambiada.slice(0, 200)}`);
      const ordenes = mw.calls.slice(llamadas).filter((c) => !c.path.includes('/by-ref') && esAjeno(`${c.path} ${JSON.stringify(c.body ?? '')}`));
      if (ordenes.length && !permitido('mailway')) falla(`pide a Mailway ${ordenes[0].method} ${ordenes[0].path}`);
      if (esAjeno(JSON.stringify(captura.correos)) && !permitido('mailway')) falla('envía un correo a la otra cuenta');
    }
  };

  for (const r of deLaApi()) {
    const parametros = r.url.split('/:').length - 1;
    const lleva = r.m !== 'GET' && r.m !== 'DELETE';
    const cuerpos = lleva ? [cuerpoDe, ...CUERPOS.filter(([re]) => re.test(r.url)).map(([, f]) => f)] : [() => null];
    for (const f of cuerpos) {
      if (parametros) await intentar(r, direccion(r.url, AJENO, AJENO), f(AJENO), true);
      // La cuenta propia delante y lo ajeno detrás: lo que se escapa si solo se mira el primero.
      if (parametros > 1) await intentar(r, direccion(r.url, PROPIO, AJENO), f(PROPIO), true);
      // Lo ajeno solo dentro del cuerpo o de la consulta.
      if (lleva) await intentar(r, direccion(r.url, PROPIO, PROPIO), f(AJENO), false);
    }
    if (r.m === 'GET' && !parametros) {
      const { workspaces, projects, services, users } = ids[AJENO];
      const q = new URLSearchParams({ workspaceId: workspaces, workspace: workspaces, projectId: projects, project: projects, serviceId: services, service: services, userId: users });
      await intentar(r, `${r.url}?${q}`, null, false);
    }
  }
  expect([...fallos]).toEqual([]);
}, 300_000);

it('los mismos identificadores sí funcionan con su dueño', async () => {
  // Sin esto, unos identificadores mal formados darían por buena la prueba anterior.
  let abiertas = 0;
  for (const r of deLaApi().filter((x) => x.m === 'GET' && x.url.includes('/:'))) {
    const q = quienes(AJENO);
    const x = await pedir('GET', direccion(r.url, AJENO, AJENO), r.url.startsWith('/api/portal/') ? q.portal : q.propietario);
    if (x.estado === 200) abiertas++;
  }
  expect(abiertas).toBeGreaterThan(60);
}, 60_000);

// ---------- la clave de los agentes ----------

const comoAgente = (): Cabeceras => ({ authorization: `Bearer ${claveAgentes}` });
const claseDe = (r: Ruta): ClaseRuta | undefined => TODAS_LAS_RUTAS[`${r.m} ${r.url}`];

/** Los códigos (`beta7_quotes`) sí salen; cualquier otro texto de una cuenta, no. */
const conDatos = (texto: string): boolean => /(alfa7|beta7)(?!_[a-z_]+)/.test(texto);

/** Los únicos textos libres: el catálogo y las condiciones, que son los mismos para todos, el registro de construcción y arranque y la salida de una orden. */
const TEXTOS_DE_AGENTES: Record<string, RegExp> = {
  // La marca, su contacto y las condiciones del presupuesto. Los datos del titular van marcados de otra forma.
  'GET /api/agentes/configuracion': /beta7-publico/g,
  'GET /api/agentes/catalogo': /(alfa7|beta7)-(catalog_products|price_tiers)-[a-z_]+/g,
  'PATCH /api/agentes/catalogo/:id': /(alfa7|beta7)-(catalog_products|price_tiers)-[a-z_]+/g,
  // Las últimas líneas de la orden `skyway` o `mailway` en el host.
  'GET /api/agentes/ordenes': /beta7-salida/g,
  'GET /api/agentes/despliegues/:id/registro': /(alfa7|beta7)-deployment(s|_logs)-logs/g,
  // El resumen, que `resumenSeguro` comprueba antes de guardarlo (`correoagentes.ts`).
  'GET /api/agentes/correo': /(alfa7|beta7)-captacion_respuestas-resumen/g,
};

/**
 * Todos los campos que puede llevar una respuesta sobre un cliente. Uno nuevo
 * hace fallar la prueba: antes de añadirlo aquí hay que comprobar que es un
 * código, un estado, una fecha o un importe.
 */
const CAMPOS_DE_CLIENTES = new Set([
  'servicios', 'servicio', 'despliegues', 'despliegue', 'alertas', 'cuentas', 'presupuestos', 'facturas', 'solicitudes', 'altas', 'trabajos', 'registro',
  'id', 'cuenta', 'proyecto', 'proyectos', 'presupuesto', 'numero', 'plan', 'commit', 'moneda', 'error', 'code',
  'tipo', 'estado', 'fase', 'gravedad', 'disparador', 'reinicios', 'intentos', 'cambiosPendientes', 'publicado', 'ultimoDespliegue', 'conImagen', 'conError', 'vencida', 'pendienteDePago',
  'alta', 'fecha', 'resuelta', 'creado', 'creada', 'terminado', 'terminada', 'actualizada', 'recibida', 'enviado', 'valido', 'aceptado', 'pagado', 'emitida', 'vence', 'pagada', 'siguienteIntento',
  'pagoUnicoCents', 'mensualCents', 'anualCents', 'totalCents', 'pendienteCents',
  // La ficha de un encargo recién abierto: todavía sin notas, minutos ni historial de nadie.
  'encargo', 'tipos', 'titulo', 'rasgos', 'etapa', 'bloqueo', 'equipo', 'reservadoHasta', 'repositorio', 'urlPrueba', 'actualizado', 'entregado',
  'controlesExigidos', 'controlesPendientes', 'controles', 'conformidad', 'aprobacion', 'publicable', 'pasos', 'minutos', 'agente', 'persona',
  'devoluciones', 'eventos', 'actor', 'detalle',
  // La actividad: el nombre de la acción y del tipo de destino, que escribe el código, y la clase de quien la hizo.
  'actividad', 'accion', 'autor', 'destino',
  // El código de una petición de cambio y cuántos correos han llegado con él (`requests.ts`).
  'codigo', 'correos',
  // Lo que tiene pendiente una persona, si un correo ha salido y los minutos de cada mes: listas del código, fechas y cifras.
  'pendientes', 'totales', 'urgente', 'atencion', 'info', 'total', 'hayMas', 'incompleta', 'grupo', 'desde', 'omitido', 'envios', 'via', 'devuelto',
  'anotado', 'meses', 'mes', 'incluidos', 'gastados', 'sinCobro', 'deMas', 'tramosCobrados', 'tramosPorCobrar',
]);

function camposDe(x: unknown, campos = new Set<string>()): Set<string> {
  if (Array.isArray(x)) x.forEach((y) => camposDe(y, campos));
  else if (x && typeof x === 'object') {
    for (const [k, v] of Object.entries(x)) {
      campos.add(k);
      camposDe(v, campos);
    }
  }
  return campos;
}

it('la clave de los agentes no abre nada fuera de su lista, tampoco con la sesión de un administrador al lado', async () => {
  const abiertas = new Set<string>();
  for (const r of deLaApi().filter((x) => !claseDe(x))) {
    const cuerpo = r.m === 'GET' || r.m === 'DELETE' ? null : cuerpoDe(AJENO);
    const x = await pedir(r.m, direccion(r.url, AJENO, AJENO), { ...sesionAdmin, ...comoAgente() }, cuerpo);
    if (x.estado !== 403 || !x.texto.includes('agentes_route_forbidden')) abiertas.add(`${r.m} ${r.url}: ${x.estado}`);
  }
  expect([...abiertas]).toEqual([]);
}, 120_000);

it('la clave de los agentes no ve un nombre, un correo, un teléfono, un NIF, una dirección, una IP ni un secreto', async () => {
  // Los ajustes y los ficheros del host también llevan datos: el emisor, los textos y los detalles de las copias.
  const m = `${AJENO}-ajuste`;
  // Lo que ya enseña la web o recibe todo cliente con su presupuesto.
  const publico = `${AJENO}-publico`;
  setSetting('billingProfile', JSON.stringify({ tradeName: publico, email: publico, companyName: m, taxId: m, address: m, phone: m, iban: m, bic: m, bankName: m, accountHolder: m, footer: m, invoicePrefix: m }));
  setSetting('remitente', JSON.stringify({ titular: m, nif: m, direccion: m, correo: publico, whatsapp: publico }));
  setSetting('quotes', JSON.stringify({ defaultIntro: m, notifyEmail: m, defaultTerms: publico, mailOnlyTerms: publico, mailDomainTerms: publico, mailTransferTerms: publico, domainTerms: publico, transferTerms: publico }));
  setSetting('portal', JSON.stringify({ brandName: publico, supportEmail: `${publico}@prueba.test`, activity: m }));
  setSetting('legal_web', JSON.stringify({ activo: true, error: m }));
  const estado = { formato: 1, configuradas: true, destino: { proveedor: 'otro', endpoint: m, bucket: m, prefijo: m }, ultima: { resultado: 'fallida', detalle: m, alcance: m, avisos: [m] }, ultimaHoraria: { resultado: 'correcta', detalle: m }, ultimaHorariaCorreo: { resultado: 'correcta', detalle: m }, sinCopias: { desde: m, motivo: m }, ultimoEnsayo: { resultado: 'correcta', detalle: m }, enCurso: { accion: 'copia', paso: m } };
  const orden = { id: '1', accion: 'reiniciar', pieza: 'skyway', motivo: m, solicitadoPor: m, detalle: `${AJENO}-salida`, resultado: 'correcta' };
  for (const [carpeta, contenido] of [['copias', estado], ['ordenes', { formato: 1, activas: true, enCurso: orden, historial: [orden] }]] as const) {
    fs.mkdirSync(path.join(config.dataDir, carpeta), { recursive: true });
    fs.writeFileSync(path.join(config.dataDir, carpeta, 'estado.json'), JSON.stringify(contenido));
  }

  // Un presupuesto aceptado que espera su encargo: el de `rellenar` ya tiene uno.
  const producto = createProduct({ name: 'PRUEBA web', category: 'web' }).id;
  const sinEncargo = `${AJENO}_quotes_sin_encargo`;
  db.prepare("INSERT INTO quotes (id, number, status, customer_name, title, workspace_id, lines, accepted_at, created_at, updated_at) VALUES (?, ?, 'accepted', ?, ?, ?, ?, ?, ?, ?)").run(
    sinEncargo, m, m, m, ids[AJENO].workspaces, JSON.stringify([{ id: 'l1', label: m, qty: 1, unitCents: 1, taxRate: 21, period: 'once', productId: producto }]), T, T, T,
  );
  const CUERPO_DE_AGENTES: Record<string, object> = {
    'POST /api/agentes/encargos': { quoteId: sinEncargo, tipo: 'web', rasgos: ['reservas'] },
    'POST /api/agentes/cuentas/:id/minutos': { concepto: 'cambio', minutos: 20, referencia: 'req_0011aabb' },
  };

  const antes = filasAjenas();
  const fallos = new Set<string>();
  const correctas = new Set<string>();
  for (const r of deLaApi()) {
    const clase = claseDe(r);
    if (!clase || clase === 'captacion' || clase === 'encargos') continue;
    const ruta = `${r.m} ${r.url}`;
    const lleva = r.m !== 'GET' && r.m !== 'DELETE';
    const direcciones = [direccion(r.url, AJENO, AJENO)];
    if (r.m === 'GET' && !r.url.includes('/:')) {
      direcciones.push(`${r.url}?cuenta=${ids[AJENO].workspaces}`, `${r.url}?repo=${AJENO}/web`, `${r.url}?todas=1&horas=48`, `${r.url}?cuenta=${AJENO}`);
    }
    for (const url of direcciones) {
      for (const cuerpo of lleva ? [cuerpoDe(AJENO), {}, ...(CUERPO_DE_AGENTES[ruta] ? [CUERPO_DE_AGENTES[ruta]] : [])] : [null]) {
        db.exec('BEGIN');
        const x = await pedir(r.m, url, comoAgente(), cuerpo);
        if (lleva) await new Promise((s) => setTimeout(s, 2));
        const despues = r.m === 'GET' ? antes : filasAjenas();
        if (db.inTransaction) db.exec('ROLLBACK');
        const falla = (que: string) => fallos.add(`${ruta} (${x.estado}): ${que}`);
        const quitado = despues.find((f) => !antes.includes(f)) ?? antes.find((f) => !despues.includes(f));

        if (x.estado < 300) correctas.add(ruta);
        if (x.estado === 0 || (x.estado >= 500 && x.estado !== 503)) falla(`no contesta bien: ${x.texto.slice(0, 200)}`);
        const texto = sinEco(x.texto.replace(TEXTOS_DE_AGENTES[ruta] ?? /$^/, ''), url, cuerpo);
        if (conDatos(texto)) falla(`enseña datos: ${texto.slice(0, 300)}`);
        if (clase === 'propias' && r.url.includes('/:') && x.estado !== 404) falla('abre una web que no es del proyecto de la clave');
        if (clase === 'propias' && quitado) falla(`cambia una fila de un cliente: ${quitado.slice(0, 200)}`);
        if (clase === 'clientes') {
          for (const c of camposDe(JSON.parse(x.texto))) if (!CAMPOS_DE_CLIENTES.has(c)) falla(`lleva el campo «${c}», sin clasificar`);
          // Solo despliega, vuelve atrás, reinicia, abre un encargo y anota minutos: cambia eso (y la alerta si falla), nunca la configuración.
          const cambiadas = [...despues.filter((f) => !antes.includes(f)), ...antes.filter((f) => !despues.includes(f))];
          const configuracion = cambiadas.find((f) => !/^(deployments|deployment_logs|alerts|encargos_web|encargos_web_eventos|minutos_trabajo) /.test(f));
          if (configuracion) falla(`cambia algo más que un despliegue: ${configuracion.slice(0, 200)}`);
        }
      }
    }
  }
  expect([...fallos]).toEqual([]);
  // Sin respuestas correctas, lo anterior no probaría nada.
  const deClientes = Object.entries(RUTAS_AGENTES).filter(([, c]) => c === 'clientes').map(([k]) => k);
  const sinDocker = ['POST /api/agentes/servicios/:id/reiniciar'];
  expect(deClientes.filter((k) => !correctas.has(k) && !sinDocker.includes(k))).toEqual([]);
}, 120_000);

it('en las rutas de captación y de encargos, la clave de los agentes ve y cambia lo mismo que la clave de cada una', async () => {
  const deCaptacion = generateCaptacionKey();
  insertCaptacionKey({ name: 'PRUEBA', key_hash: hashCaptacion(deCaptacion), prefix: 'skc_', created_by: null, expires_at: Date.now() + 1e6, lee_respuestas: 1 });
  const deEncargos = crearClaveEncargos({ name: 'PRUEBA', permisos: [...PERMISOS_ENCARGOS], dias: 1 }).secret;
  const probar = async (r: Ruta, url: string, clave: string, cuerpo: object | null) => {
    db.exec('BEGIN');
    const antes = filasAjenas();
    const x = await pedir(r.m, url, { authorization: `Bearer ${clave}` }, cuerpo);
    if (r.m !== 'GET') await new Promise((s) => setTimeout(s, 2));
    const despues = filasAjenas();
    if (db.inTransaction) db.exec('ROLLBACK');
    return { estado: x.estado, campos: [...camposDe(JSON.parse(x.texto))].sort(), texto: r.m === 'GET' ? x.texto : '', cambiadas: despues.filter((f) => !antes.includes(f)).map((f) => f.split(' ')[0]) };
  };
  let correctas = 0;
  for (const r of deLaApi().filter((x) => ['captacion', 'encargos'].includes(claseDe(x) ?? ''))) {
    const url = direccion(r.url, AJENO, AJENO);
    const cuerpo = r.m === 'GET' || r.m === 'DELETE' ? null : cuerpoDe(AJENO);
    const suya = await probar(r, url, r.url.startsWith('/api/captacion/') ? deCaptacion : deEncargos, cuerpo);
    expect(await probar(r, url, claveAgentes, cuerpo), `${r.m} ${r.url}`).toEqual(suya);
    if (suya.estado < 300) correctas++;
  }
  expect(correctas).toBeGreaterThanOrEqual(5);
  // La ficha de un encargo solo enseña de quién es a la administración.
  const ficha = await pedir('GET', `/api/encargos-web/${ids[AJENO].encargos_web}`, comoAgente());
  expect(ficha.estado).toBe(200);
  expect(Object.keys(JSON.parse(ficha.texto).encargo)).not.toContain('presupuesto');
}, 60_000);
