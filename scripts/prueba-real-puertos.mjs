#!/usr/bin/env node
/**
 * Prueba real con Docker de los puertos públicos adicionales, TCP y UDP
 * (`server/src/puertospublicos.ts`): mensajes de ida y vuelta por cada puerto,
 * cambio de puertos, un puerto ocupado y el borrado.
 *
 * No la ejecuta la CI y NO se lanza en un servidor con Skyway en marcha. Tarda
 * alrededor de un minuto.
 *
 *   docker pull node:22-alpine
 *   docker pull busybox:stable
 *   node scripts/prueba-real-puertos.mjs
 *
 * Variables:
 *   SKYWAY_ANTERIOR   carpeta con otra versión de Skyway (un `git worktree` con sus
 *                     dependencias): crea con ella un servicio con su puerto TCP y
 *                     comprueba que la actual no lo reinicia ni lo cambia.
 *   PORT_PRUEBA       puerto del Skyway de la prueba (4997).
 */
import { execFileSync, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANTERIOR = process.env.SKYWAY_ANTERIOR ? path.resolve(process.env.SKYWAY_ANTERIOR) : null;
const PORT = Number(process.env.PORT_PRUEBA) || 4997;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-prueba-puertos-'));

/** Responde lo que recibe, con la dirección de quien lo envía: por TCP en 25565 y por UDP en 19132 y 24454. */
const ECO = `node -e "
const d=require('dgram'),n=require('net');
n.createServer(s=>{s.on('error',()=>{});s.on('data',b=>s.end('tcp '+b))}).listen(25565);
for(const p of [19132,24454]){const s=d.createSocket('udp4');s.on('message',(m,r)=>s.send('udp'+p+' '+r.address+' '+m,r.port,r.address));s.bind(p)}
"`.replace(/\n/g, '');

let fallos = 0;
let servidor = null;
let cookie = '';
let proyecto = null;
const ok = (nombre, cond, detalle = '') => {
  if (!cond) fallos++;
  console.log(`${cond ? 'OK   ' : 'FALLO'} ${nombre}${detalle ? ` — ${detalle}` : ''}`);
};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function esperar(cond, plazoMs, paso = 250) {
  for (const fin = Date.now() + plazoMs; Date.now() < fin; await dormir(paso)) if (await cond()) return true;
  return false;
}
const responde = () => fetch(`${BASE}/api/health`).then((r) => r.ok, () => false);

async function arrancar(raiz) {
  const log = fs.openSync(path.join(DATA_DIR, 'servidor.log'), 'a');
  servidor = spawn('npx', ['tsx', 'src/index.ts'], {
    cwd: path.join(raiz, 'server'),
    env: { ...process.env, DATA_DIR, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'production' },
    stdio: ['ignore', log, log],
    detached: true,
  });
  if (!(await esperar(responde, 60_000))) throw new Error(`Skyway no ha arrancado; mira ${DATA_DIR}/servidor.log`);
}
async function parar() {
  if (!servidor) return;
  const p = servidor;
  servidor = null;
  process.kill(-p.pid, 'SIGTERM');
  await esperar(async () => !(await responde()), 15_000);
}

async function api(metodo, ruta, cuerpo, tolerar = false) {
  const r = await fetch(`${BASE}/api${ruta}`, {
    method: metodo,
    headers: { cookie, 'sec-fetch-site': 'same-origin', ...(cuerpo ? { 'content-type': 'application/json' } : {}) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  const json = await r.json().catch(() => null);
  if (ruta === '/auth/setup') cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  if (!r.ok && !tolerar) throw new Error(`${metodo} ${ruta} → ${r.status}: ${json?.error}`);
  return { status: r.status, json };
}
async function terminar(id) {
  for (;;) {
    const d = (await api('GET', `/deployments/${id}`)).json.deployment;
    if (!['queued', 'building', 'deploying'].includes(d.status)) return d;
    await dormir(300);
  }
}
const desplegar = async (id) => terminar((await api('POST', `/services/${id}/deploy`, {})).json.deployment.id);
const guardar = (id, config, tolerar) => api('PATCH', `/services/${id}`, { config }, tolerar);
const puertosDe = async (id) => (await api('GET', `/services/${id}`)).json.service.config.extraPorts;

/** Envía y espera la respuesta, con reintentos: UDP no avisa si se pierde. */
async function udp(puerto, texto = 'hola', { host = '127.0.0.1', socket = null, intentos = 5 } = {}) {
  const s = socket ?? dgram.createSocket('udp4');
  try {
    for (let i = 0; i < intentos; i++) {
      const r = await new Promise((resolve) => {
        const recibir = (m) => (clearTimeout(t), resolve(String(m)));
        const t = setTimeout(() => (s.off('message', recibir), resolve(null)), 400);
        s.once('message', recibir);
        s.send(texto, puerto, host, () => undefined);
      });
      if (r) return r;
    }
    return null;
  } finally {
    if (!socket) s.close();
  }
}
const tcp = (puerto) =>
  new Promise((resolve) => {
    const s = net.connect(puerto, '127.0.0.1', () => s.write('hola'));
    s.setTimeout(3000, () => (s.destroy(), resolve(null)));
    s.once('data', (b) => (s.destroy(), resolve(String(b))));
    s.once('error', () => resolve(null));
  });
/** Lo que escucha el servidor en un puerto: «udp 0.0.0.0:19132». */
const escucha = (puerto) =>
  execFileSync('ss', ['-Hltnu'], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/)).filter((c) => c[4]?.endsWith(`:${puerto}`)).map((c) => `${c[0]} ${c[4]}`).sort();

const contenedorDe = (id) => docker('ps', '-q', '--no-trunc', '--filter', `label=skyway.service=${id}`);
/** Lo que define al contenedor, sin lo que cambia en cada despliegue (ids y nombres propios de la copia). */
function definicion(id) {
  const c = JSON.parse(docker('inspect', contenedorDe(id)))[0];
  const { Env, Labels, Hostname, ...config } = c.Config;
  const etiquetas = Object.fromEntries(Object.entries(Labels).filter(([k]) => !['skyway.deployment', 'skyway.instance'].includes(k)));
  return JSON.stringify({ config, etiquetas, variables: Env.map((e) => e.split('=')[0]).sort(), host: c.HostConfig });
}

async function probar() {
  const imagen = { type: 'image', image: 'node:22-alpine', port: 25565, startCmd: ECO };
  await arrancar(ANTERIOR ?? RAIZ);
  await api('POST', '/auth/setup', { email: 'prueba@puertos.test', password: 'clave-de-prueba-123' });
  proyecto = (await api('POST', '/projects', { name: 'Prueba puertos' })).json.project;
  const alta = (await api('POST', `/projects/${proyecto.id}/services`, { ...imagen, name: 'juego' })).json;
  await terminar(alta.deployment.id);
  const id = alta.service.id;
  await guardar(id, { hostPort: 25565 });
  let d = await desplegar(id);
  ok('un servicio con su puerto TCP de siempre despliega y responde', d.status === 'success' && (await tcp(25565)) === 'tcp hola', d.error ?? '');

  if (ANTERIOR) {
    const antes = { id: contenedorDe(id), def: definicion(id), inicio: docker('inspect', '-f', '{{.State.StartedAt}}', contenedorDe(id)) };
    const config = JSON.stringify((await api('GET', `/services/${id}`)).json.service.config);
    await parar();
    await arrancar(RAIZ);
    await dormir(3000);
    ok('al actualizar Skyway, el contenedor es el mismo y no se ha reiniciado', contenedorDe(id) === antes.id && docker('inspect', '-f', '{{.State.StartedAt}}', antes.id) === antes.inicio);
    ok('su configuración guardada no cambia', JSON.stringify((await api('GET', `/services/${id}`)).json.service.config) === config);
    ok('guardar Ajustes sin tocar los puertos no pide desplegar', (await guardar(id, { hostPort: 25565, extraPorts: [] })).json.needsRedeploy === false);
    await desplegar(id);
    ok('desplegado con la versión nueva, el contenedor se define igual', definicion(id) === antes.def);
    ok('y su puerto TCP responde', (await tcp(25565)) === 'tcp hola');
  }

  const g = await guardar(id, { extraPorts: [{ protocol: 'udp', port: 19132, hostPort: 19132 }, { protocol: 'udp', port: 24454 }] });
  const voz = (await puertosDe(id))[1].hostPort;
  ok('guardar dos puertos UDP pide desplegar y asigna el que falta', g.json.needsRedeploy && voz >= 20000 && voz < 30000, String(voz));
  ok('hasta desplegar, el UDP sigue cerrado', escucha(19132).length === 0);
  d = await desplegar(id);
  ok('despliega con TCP y UDP a la vez', d.status === 'success', d.error ?? '');
  ok('TCP 25565: ida y vuelta', (await tcp(25565)) === 'tcp hola');
  ok('UDP 19132: ida y vuelta', (await udp(19132))?.startsWith('udp19132') === true, String(await udp(19132)));
  ok(`UDP ${voz} (asignado): ida y vuelta`, (await udp(voz))?.startsWith('udp24454') === true, String(await udp(voz)));
  ok('el UDP solo escucha por IPv4', escucha(19132).join() === 'udp 0.0.0.0:19132', escucha(19132).join());

  // Desde otro contenedor, en otra red, contra la IP del servidor.
  const ip = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('172.'))?.address;
  if (ip) {
    const fuera = docker(
      'run', '--rm', 'node:22-alpine', 'node', '-e',
      `const s=require('dgram').createSocket('udp4');s.on('message',m=>{console.log(s.address().port,String(m));process.exit()});setInterval(()=>s.send('fuera',19132,'${ip}'),300);setTimeout(()=>process.exit(1),5000)`,
    );
    ok('desde otro contenedor, contra la IP del servidor', / udp19132 [\d.]+ fuera$/.test(fuera), fuera);
  }

  // El mismo jugador (mismo puerto de origen) antes y después de desplegar: Docker no puede seguir enviando a la copia anterior.
  const jugador = dgram.createSocket('udp4');
  await udp(19132, 'uno', { socket: jugador });
  d = await desplegar(id);
  ok('tras volver a desplegar, un jugador que ya estaba conectado sigue llegando', d.status === 'success' && !!(await udp(19132, 'dos', { socket: jugador })));

  await guardar(id, { extraPorts: [{ protocol: 'udp', port: 19132, hostPort: 19140 }] });
  await desplegar(id);
  ok('al cambiar el puerto, responde el nuevo', !!(await udp(19140)));
  ok('y los anteriores quedan cerrados', escucha(19132).length + escucha(voz).length === 0 && !(await udp(19132, 'x', { intentos: 2 })));
  ok('el TCP sigue igual', (await tcp(25565)) === 'tcp hola');

  const ajeno = dgram.createSocket('udp4');
  await new Promise((r) => ajeno.bind(19150, '0.0.0.0', r));
  await guardar(id, { extraPorts: [{ protocol: 'udp', port: 19132, hostPort: 19150 }] });
  d = await desplegar(id);
  ok('con el puerto ocupado por otro programa, el despliegue falla', d.status === 'failed', (d.error ?? '').slice(0, 160));
  ok('y la versión anterior vuelve con sus puertos', (await tcp(25565)) === 'tcp hola' && !!(await udp(19140)));
  ajeno.close();
  await dormir(200);

  const segundo = (await api('POST', `/projects/${proyecto.id}/services`, { ...imagen, name: 'segundo' })).json;
  await terminar(segundo.deployment.id);
  const choque = await guardar(segundo.service.id, { extraPorts: [{ protocol: 'udp', port: 19132, hostPort: 19150 }] }, true);
  ok('otro servicio no puede pedir el mismo puerto', choque.status === 409, choque.json?.error);

  await api('DELETE', `/services/${id}?confirm=juego`);
  ok('al eliminar el servicio se cierran sus puertos', escucha(25565).length + escucha(19140).length === 0);
  ok('y el puerto queda libre para otro', (await guardar(segundo.service.id, { extraPorts: [{ protocol: 'udp', port: 19132, hostPort: 19150 }] }, true)).status === 200);
}

if (docker('ps', '-a', '--format', '{{.Names}}').split('\n').some((n) => n === 'skyway' || n === 'skyway-traefik')) {
  console.error('Aquí hay un Skyway en marcha: esta prueba no se ejecuta en un servidor real.');
  process.exit(1);
}
try {
  await probar();
} catch (err) {
  fallos++;
  console.error('FALLO', err);
} finally {
  if (proyecto) await api('DELETE', `/projects/${proyecto.id}?confirm=${encodeURIComponent('Prueba puertos')}`, undefined, true).catch(() => undefined);
  await parar();
  if (fallos === 0) fs.rmSync(DATA_DIR, { recursive: true, force: true });
  else console.error(`Registro de la prueba: ${DATA_DIR}/servidor.log`);
}
console.log(fallos === 0 ? '\nTodo correcto.' : `\n${fallos} fallos.`);
process.exit(fallos === 0 ? 0 : 1);
