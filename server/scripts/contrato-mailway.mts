/** Prueba cruzada de contrato: cliente HTTP Skyway y rutas Mailway reales.
 * Solo checkouts de prueba locales. No escucha, no usa credenciales externas.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const [skywayPath, skywaySha, mailwayPath, mailwaySha] = args;
const requireAlta = args[4] === '--exigir-alta-correo';
if (!skywayPath || !mailwayPath || !/^[a-f0-9]{40}$/.test(skywaySha || '') || !/^[a-f0-9]{40}$/.test(mailwaySha || '') || args.length !== (requireAlta ? 5 : 4)) {
  console.error('Uso: npm run test:contrato-mailway -w server -- <Skyway> <SHA40> <Mailway> <SHA40> [--exigir-alta-correo]');
  process.exit(2);
}
function checkout(dir: string, expected: string): string {
  const root = realpathSync(dir);
  const git = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' }).trim();
  assert.equal(realpathSync(git('rev-parse', '--show-toplevel')), root, 'indicar la raíz del checkout');
  assert.equal(git('rev-parse', 'HEAD'), expected, 'SHA del checkout distinto del indicado');
  const changes = git('status', '--porcelain', '--untracked-files=normal').split('\n').filter((l) => l && l !== '?? node_modules' && l !== '?? server/node_modules');
  assert.equal(changes.length, 0, 'checkout con cambios: usar un árbol de pruebas limpio');
  const lockHash = createHash('sha256').update(readFileSync(path.join(root, 'package-lock.json'))).digest('hex');
  console.log(`SHA ${expected} lock sha256 ${lockHash}`);
  return root;
}
const skyway = checkout(skywayPath, skywaySha);
const mailway = checkout(mailwayPath, mailwaySha);
const load = (repo: string, file: string) => import(pathToFileURL(path.join(repo, file)).href);
const tmp = mkdtempSync(path.join(os.tmpdir(), 'contrato-mailway-'));
let closeSkyway: (() => void) | undefined;
let closeMailway: (() => void) | undefined;
let closeApp: (() => Promise<void>) | undefined;
let etapa = 'preparar';
const origin = 'https://mailway-contrato.test';
const blocked = () => { throw new Error('Red desactivada en la prueba de contrato'); };
// Incluso durante los imports: no leer configuración real ni permitir conexiones.
for (const k of Object.keys(process.env)) if (k.startsWith('MAILWAY_') || k.startsWith('SKYWAY_')) delete process.env[k];
Object.assign(process.env, {
  DATA_DIR: path.join(tmp, 'skyway'), JWT_SECRET: randomBytes(32).toString('hex'), LOG_LEVEL: 'silent',
  DOCKER_SOCK: path.join(tmp, 'sin-docker.sock'), SKYWAY_AI_PRICES_SYNC: 'off',
  MAILWAY_DATA_DIR: path.join(tmp, 'mailway'), MAILWAY_SECRET: randomBytes(32).toString('hex'),
  MAILWAY_DEMO: '1', MAILWAY_DNS_OFFLINE: '1', MAILWAY_WEBMAIL_AUTOMATICO: '0', MAILWAY_WATCHDOG_DISABLED: '1',
});
mkdirSync(path.join(tmp, 'skyway'));
mkdirSync(path.join(tmp, 'mailway'));
net.Socket.prototype.connect = blocked;
net.Server.prototype.listen = blocked;
dgram.Socket.prototype.send = blocked;
dgram.Socket.prototype.bind = blocked;
// Ninguna consulta DNS debe salir del proceso, tampoco los resolutores que
// usan el módulo directamente en lugar de fetch.
const blockedDns = Object.assign(blocked, { __promisify__: blocked });
dns.lookup = blockedDns;
dns.resolve = blockedDns;
dns.promises.lookup = blocked;
dns.promises.resolve = blocked;
globalThis.fetch = async () => blocked();
try {
  const [sdb, secrets, cliente, mdb, helpers] = await Promise.all([
    load(skyway, 'server/src/db.ts'), load(skyway, 'server/src/ajustessecretos.ts'), load(skyway, 'server/src/mailway.ts'),
    load(mailway, 'server/src/core/db.ts'), load(mailway, 'server/test/helpers.ts'),
  ]);
  closeSkyway = () => sdb.closeDb(); closeMailway = () => mdb.db.close();
  sdb.initDb();
  const ctx = await helpers.adminContext();
  closeApp = () => ctx.app.close();
  const tokenDe = async (cookie: string) => {
    const r = await ctx.app.inject({ method: 'POST', url: '/api/tokens', headers: { cookie }, payload: { name: 'Contrato temporal' } });
    assert.equal(r.statusCode, 200, 'crear credencial de prueba');
    const token = r.json().token;
    assert.equal(typeof token, 'string', 'credencial de prueba');
    return token as string;
  };
  const admin = await tokenDe(ctx.adminCookie);
  sdb.setSetting(cliente.MAILWAY_SETTING.baseUrl, origin);
  secrets.guardarSecreto('mailway.token', admin);
  let requests = 0;
  // El consumidor construye peticiones HTTP normales. Solo se sustituye el
  // transporte por Fastify.inject en las rutas reales del otro checkout.
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.origin !== origin || !['GET', 'POST', 'PATCH'].includes(init?.method ?? 'GET')) return blocked();
    const headers = Object.fromEntries(new Headers(init?.headers));
    const r = await ctx.app.inject({ method: init?.method ?? 'GET', url: url.pathname + url.search, headers, payload: init?.body });
    requests++;
    return new Response(r.statusCode === 204 ? null : r.body, { status: r.statusCode, headers: { 'content-type': String(r.headers['content-type'] ?? 'application/json') } });
  };
  etapa = 'capacidades';
  const info = await cliente.getInfo({ fresh: true });
  assert.equal(info.user.role, 'admin');
  assert.equal(typeof info.version, 'string');
  const alta = info.features?.buzonesContratadosEnAlta === true;
  const pendiente = info.features?.suspensionPending === true;
  if (requireAlta) {
    assert.equal(alta, true, 'falta capacidad de alta con cuota');
    assert.equal(pendiente, true, 'falta estado pendiente de suspensión');
  }
  console.log(`Capacidades: cuota en alta=${alta}; suspensión pendiente=${pendiente}`);
  etapa = 'alta repetida y consulta';
  const ref = 'skyway:contrato:alta';
  const payload = { externalRef: ref, name: 'Cuenta de prueba', ...(alta ? { buzonesContratados: 0 } : {}) };
  const a = await cliente.ensureClient(payload);
  assert.equal(a.created, true);
  assert.equal(a.client.externalRef, ref);
  assert.equal(a.client.suspended, false);
  if (alta) assert.equal(a.client.buzonesContratados, 0, 'el cero de cuota no se pierde');
  const repetido = await cliente.ensureClient({ ...payload, name: 'Otro nombre', ...(alta ? { buzonesContratados: 3 } : {}) });
  assert.equal(repetido.created, false);
  assert.equal(repetido.client.id, a.client.id);
  assert.equal(repetido.client.name, a.client.name);
  const consultado = await cliente.getClientByRef(ref);
  assert.equal(consultado?.id, a.client.id);
  if (alta) {
    assert.equal(consultado.buzonesContratados, 0, 'ensure repetido no cambia la cuota');
    const invalida = 'skyway:contrato:cuota-invalida';
    await assert.rejects(() => cliente.ensureClient({ ...payload, externalRef: invalida, buzonesContratados: -1 }), (e: any) => e?.status === 400);
    assert.equal(await cliente.getClientByRef(invalida), null, 'el rechazo no crea cuenta');
  }
  assert.equal(await cliente.getClientByRef('skyway:contrato:ausente'), null);
  etapa = 'suspensión y reactivación';
  for (const suspended of [true, false]) {
    await cliente.setClientSuspended(a.client.id, suspended);
    const c = await cliente.getClientByRef(ref);
    assert.equal(c?.suspended, suspended);
    if (pendiente) assert.equal(c.suspensionPending, false, 'el motor de prueba confirma el estado');
  }
  etapa = 'rechazo por permisos';
  const otro = await helpers.createClient(ctx, { withUser: true });
  assert.equal(typeof otro.userCookie, 'string');
  secrets.guardarSecreto('mailway.token', await tokenDe(otro.userCookie));
  cliente.resetMailwayCaches();
  const ajeno = 'skyway:contrato:sin-permiso';
  await assert.rejects(() => cliente.ensureClient({ externalRef: ajeno, name: 'Cuenta de prueba' }), (e: any) => e?.status === 403);
  secrets.guardarSecreto('mailway.token', admin);
  cliente.resetMailwayCaches();
  assert.equal(await cliente.getClientByRef(ajeno), null, 'el rechazo no crea cuenta');
  console.log(`Contrato correcto (${requests} peticiones inyectadas).`);
} catch (error) {
  console.error(`Contrato fallido en ${etapa}: ${error instanceof Error ? error.name : 'error'}`);
  if (error instanceof assert.AssertionError) console.error(error.message.slice(0, 250));
  process.exitCode = 1;
} finally {
  // Limpiar incluso al fallar, sin volver a habilitar red durante el cierre.
  try { await closeApp?.(); } finally {
    try { closeMailway?.(); } finally {
      try { closeSkyway?.(); } finally {
        // El proceso es exclusivo de esta prueba; no reactivar la red.
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }
}
