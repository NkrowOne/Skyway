#!/usr/bin/env node
/**
 * Prueba real con Docker y Traefik del aislamiento de red entre proyectos
 * (redes de borde, `server/src/redesborde.ts` y `aislamientored.ts`).
 *
 * No la ejecuta la CI (necesita Docker y tres imágenes en local) y NO se lanza
 * en un servidor con Skyway en marcha: usa sus mismos nombres de contenedor
 * (`skyway`, `skyway-traefik`, `mailway-mail`, `mailway-webmail`) para que la
 * topología sea la de producción, y se niega a empezar si alguno existe.
 *
 *   npm install                       # una vez, en la raíz del repositorio
 *   docker pull busybox:stable        # servicios de prueba y sondas de Skyway
 *   docker pull traefik:v3.7.22       # el Traefik del docker-compose.yml
 *   docker pull redis:7-alpine        # la base de datos del proyecto
 *   node scripts/prueba-real-redes.mjs
 *
 * Variables:
 *   SKYWAY_DIR    raíz del repositorio de Skyway que se prueba (por defecto, la de este script).
 *   PORT_PRUEBA   puerto del Skyway de la prueba (4999); el Mailway simulado usa el siguiente.
 *   CONSERVAR=1   no limpia al terminar (para mirar a mano lo que ha quedado).
 *   PETICIONES_POR_SEGUNDO   tráfico a cada dominio durante los relevos (10; con 50 se
 *                 comprueba que tampoco se pierde ni se retrasa ninguna con más carga).
 *
 * Qué monta:
 *  - Un Skyway propio (`npx tsx src/index.ts`, DATA_DIR temporal) que escucha en
 *    la puerta de enlace de `skyway-edge`, y un contenedor `skyway` en esa red
 *    que reenvía su puerto 4000 a ese Skyway: es el `http://skyway:4000` que ve
 *    Traefik (y que no debe ver el contenedor de un cliente).
 *  - Un Traefik real, `skyway-traefik`, con los proveedores de docker-compose.yml
 *    (Docker y el HTTP que lee las rutas de Mailway a través de Skyway).
 *  - Un Mailway simulado: su API (en este proceso) y dos contenedores,
 *    `mailway-mail` (el motor) y `mailway-webmail`, en `skyway-edge`.
 *  - Cuatro proyectos: dos del cliente A (una tienda con web, servicio interno
 *    compartido y Redis; y un panel que usa el servicio compartido), uno del
 *    cliente B y el de plataforma con el panel de Mailway.
 *
 * Qué comprueba, por este orden: el agujero con la red compartida; que activar
 * el aislamiento no toca nada; el paso a las redes de borde sin perder ni
 * retrasar una petición (ni ahí ni en ningún otro relevo de la prueba: es
 * también la prueba real del relevo sin corte, `server/src/relevotraefik.ts`);
 * que A no abre ningún puerto de B, del panel ni de Mailway y que
 * Traefik llega a todos; redes compartidas, base de datos, webmail, rutas de
 * Mailway y panel; proyectos de plataforma; un servicio detenido; Traefik
 * recreado (con el panel y sin él, con el paso de `skyway update`); que
 * repetir no hace nada; la vuelta atrás y de nuevo adelante; el borrado de
 * un proyecto; y el relevo sin corte con réplicas, con una réplica que sobra y
 * con un cambio de dominios. Al acabar (también si falla) elimina todo lo que
 * ha creado.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKYWAY_DIR = process.env.SKYWAY_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT_PRUEBA || 4999);
const PORT_MAILWAY = PORT + 1;
const CONSERVAR = process.env.CONSERVAR === '1';
/** Para acortar la prueba al investigar: se detiene tras la sección indicada. */
const HASTA = Number(process.env.HASTA || 99);
const IMAGEN = 'busybox:stable';
const IMAGEN_TRAEFIK = 'traefik:v3.7.22';
const IMAGEN_REDIS = 'redis:7-alpine';
const EDGE = 'skyway-edge';
/** Peticiones por segundo a cada dominio mientras dura un relevo. */
const PETICIONES_POR_SEGUNDO = Math.min(Math.max(Number(process.env.PETICIONES_POR_SEGUNDO) || 10, 1), 200);
const TRAEFIK = 'skyway-traefik';
const PANEL = 'skyway';
const MOTOR = 'mailway-mail';
const WEBMAIL = 'mailway-webmail';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-prueba-redes-'));
const DOCKER_SOCK = process.env.DOCKER_SOCK || '/var/run/docker.sock';

/** Una web: httpd en $PORT que sirve el nombre del servicio; con SIGTERM sigue 1 s y sale. */
const web = (texto, extra = '') =>
  `mkdir -p /www; echo "${texto}" > /www/index.html; httpd -f -p "$PORT" -h /www & pid=$!; ${extra}` +
  'trap \'sleep 1; kill $pid; exit 0\' TERM; while :; do sleep 1; done';
/** Un segundo puerto que Traefik no publica: lo que un vecino no debería poder abrir. */
const PUERTO_INTERNO = 'httpd -p 9090 -h /www; ';

const resultados = [];
let servidor = null;
let mailwaySimulado = null;
let sonda = null;
let eventos = { lista: [], parar: () => undefined };
let token = '';
let cookie = '';
let puerta = '';
let edgeExistia = true;
const proyectos = [];
/** Rutas que anuncia el Mailway simulado en /api/traefik/config. */
let rutasMailway = { http: { routers: {}, services: {} } };

function ok(nombre, cond, detalle = '') {
  resultados.push({ nombre, ok: !!cond, detalle });
  console.log(`${cond ? 'OK  ' : 'FALLO'} ${nombre}${detalle ? ` — ${detalle}` : ''}`);
}
const nota = (texto) => console.log(`   ${texto}`);
const titulo = (texto) => console.log(`\n== ${texto}`);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function intentar(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

async function esperar(cond, plazoMs, paso = 300) {
  const fin = Date.now() + plazoMs;
  while (Date.now() < fin) {
    if (await cond()) return true;
    await dormir(paso);
  }
  return false;
}

// ---------------------------------------------------------------- Skyway

const base = () => `http://${puerta}:${PORT}`;

async function responde() {
  try {
    return (await fetch(`${base()}/api/health`)).ok;
  } catch {
    return false;
  }
}

async function arrancarSkyway() {
  const log = fs.openSync(path.join(DATA_DIR, 'servidor.log'), 'a');
  servidor = spawn('npx', ['tsx', 'src/index.ts'], {
    cwd: path.join(SKYWAY_DIR, 'server'),
    env: { ...process.env, DATA_DIR, PORT: String(PORT), HOST: puerta, NODE_ENV: 'production' },
    stdio: ['ignore', log, log],
    // Grupo de procesos propio: npx y tsx lanzan hijos.
    detached: true,
  });
  if (!(await esperar(responde, 60_000, 500))) throw new Error(`Skyway no ha arrancado; mira ${DATA_DIR}/servidor.log`);
}

function matarSkyway() {
  if (!servidor) return Promise.resolve();
  const proc = servidor;
  servidor = null;
  const p = new Promise((r) => proc.once('exit', r));
  try {
    process.kill(-proc.pid, 'SIGTERM');
  } catch {
    proc.kill('SIGTERM');
  }
  return p.then(() => esperar(async () => !(await responde()), 15_000, 200));
}

/** `sesion: true`: con la cookie del navegador y sin token (lo que exige `requireSession`). */
async function api(metodo, ruta, cuerpo, { sesion = false, tolerar = false } = {}) {
  const r = await fetch(`${base()}/api${ruta}`, {
    method: metodo,
    headers: {
      ...(cuerpo !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(sesion ? { cookie, 'sec-fetch-site': 'same-origin' } : { authorization: `Bearer ${token}` }),
    },
    body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined,
  });
  const texto = await r.text();
  let json = null;
  try {
    json = JSON.parse(texto);
  } catch {
    /* no es JSON */
  }
  if (!r.ok && !tolerar) throw new Error(`${metodo} ${ruta} → ${r.status}: ${texto.slice(0, 300)}`);
  return { json, status: r.status };
}

async function iniciarSesion() {
  const setup = await fetch(`${base()}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ email: 'prueba@redes.test', password: 'clave-de-prueba-123' }),
  });
  if (!setup.ok) throw new Error(`setup → ${setup.status}: ${await setup.text()}`);
  cookie = (setup.headers.get('set-cookie') || '').split(';')[0];
  const t = await fetch(`${base()}/api/tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', cookie },
    body: JSON.stringify({ name: 'prueba-redes' }),
  });
  if (!t.ok) throw new Error(`tokens → ${t.status}: ${await t.text()}`);
  token = (await t.json()).token;
}

async function esperarDespliegue(depId, plazoMs = 240_000) {
  const fin = Date.now() + plazoMs;
  for (;;) {
    const d = (await api('GET', `/deployments/${depId}`)).json.deployment;
    if (!['queued', 'building', 'deploying'].includes(d.status)) return d;
    if (Date.now() > fin) throw new Error(`El despliegue ${depId} no ha terminado a tiempo`);
    await dormir(400);
  }
}

async function crearProyecto(name, client) {
  const p = (await api('POST', '/projects', { name, ...(client ? { client } : {}) })).json.project;
  proyectos.push(p);
  return p;
}

async function crearServicio(proyecto, cuerpo) {
  const c = (await api('POST', `/projects/${proyecto.id}/services`, cuerpo)).json;
  const d = await esperarDespliegue(c.deployment.id);
  if (d.status !== 'success') throw new Error(`El servicio «${cuerpo.name ?? cuerpo.template}» de «${proyecto.name}» no ha desplegado: ${d.error ?? d.status}`);
  return c.service;
}

async function desplegar(serviceId) {
  const { json } = await api('POST', `/services/${serviceId}/deploy`, {});
  return esperarDespliegue(json.deployment.id);
}

const estadoRed = async () => (await api('GET', '/system/red')).json;

/** Lanza «aplicar» y espera a que termine el cambio de red de todos los servicios. */
async function aplicar() {
  const r = await api('POST', '/system/red/aplicar', {});
  if (r.json.total > 0) {
    const fin = await esperar(async () => !(await estadoRed()).migracion.enCurso, 600_000, 500);
    if (!fin) throw new Error('El cambio de red no ha terminado a tiempo');
  }
  return { total: r.json.total, status: r.status, estado: await estadoRed() };
}

// ---------------------------------------------------------------- Docker

/** Copias en marcha de un servicio (nombres de contenedor). */
function copias(serviceId) {
  const out = docker('ps', '--filter', `label=skyway.service=${serviceId}`, '--filter', 'status=running', '--format', '{{.Names}}');
  return out ? out.split('\n') : [];
}

/** Redes de un contenedor y su IP en cada una. */
function redesDe(contenedor) {
  const redes = JSON.parse(docker('inspect', '-f', '{{json .NetworkSettings.Networks}}', contenedor));
  return Object.fromEntries(Object.entries(redes).map(([n, r]) => [n, r.IPAddress]));
}

const etiqueta = (contenedor, nombre) => docker('inspect', '-f', `{{index .Config.Labels "${nombre}"}}`, contenedor);

/** ¿Abre `desde` una conexión TCP con host:puerto? (un nombre que no resuelve cuenta como que no) */
function abre(desde, host, puerto) {
  try {
    docker('exec', desde, 'nc', '-z', '-w', '2', host, String(puerto));
    return true;
  } catch {
    return false;
  }
}

/** ¿Resuelve `desde` ese nombre por el DNS de Docker? */
function resuelve(desde, nombre) {
  try {
    return /Address(?: \d+)?:\s+\d+\.\d+\.\d+\.\d+/.test(docker('exec', desde, 'nslookup', nombre).split('\n').slice(2).join('\n'));
  } catch {
    return false;
  }
}

/** Cuerpo de una petición HTTP hecha desde dentro de un contenedor, o null. */
function pide(desde, url) {
  return intentar(() => docker('exec', desde, 'wget', '-q', '-T', '3', '-O', '-', url));
}

const ipTraefik = () => redesDe(TRAEFIK)[EDGE];

function arrancarTraefik() {
  docker(
    'run', '-d', '--name', TRAEFIK, '--network', EDGE, '--sysctl', 'net.ipv4.ip_forward=0',
    '-v', `${DOCKER_SOCK}:/var/run/docker.sock:ro`, IMAGEN_TRAEFIK,
    '--providers.docker=true', '--providers.docker.exposedbydefault=false', `--providers.docker.network=${EDGE}`,
    '--entrypoints.web.address=:80', '--entrypoints.websecure.address=:443',
    // Como en docker-compose.yml: sin esto, la petición que pilla a una copia recién muerta espera 30 s.
    '--serversTransport.forwardingTimeouts.dialTimeout=2s',
    // Solo de la prueba: el reenvío del contenedor «skyway» (nc) no cierra bien las conexiones
    // en reposo, y Traefik reutilizaba una ya muerta para la primera petición tras una pausa.
    '--serversTransport.forwardingTimeouts.idleConnTimeout=1s',
    `--providers.http.endpoint=http://${PANEL}:4000/api/traefik/mailway`, '--providers.http.pollInterval=2s', '--providers.http.pollTimeout=5s',
  );
}

/** Una petición a Traefik como la de un visitante: por su puerto 80 y con el dominio en `Host`. */
function porTraefik(host, ruta = '/') {
  return new Promise((resolve) => {
    let ip;
    try {
      ip = ipTraefik();
    } catch {
      return resolve({ s: 0, cuerpo: '' });
    }
    const req = http.request({ host: ip, port: 80, path: ruta, headers: { Host: host }, timeout: 3000 }, (res) => {
      let cuerpo = '';
      res.on('data', (b) => (cuerpo += b));
      res.on('end', () => resolve({ s: res.statusCode, cuerpo: cuerpo.trim() }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ s: 0, cuerpo: '' }));
    req.end();
  });
}

const sirve = (host, ruta = '/', plazo = 30_000, paso = 200) => esperar(async () => (await porTraefik(host, ruta)).s === 200, plazo, paso);

/**
 * Peticiones continuas por Traefik a cada dominio (10 por segundo, o las de
 * `PETICIONES_POR_SEGUNDO`), en un proceso aparte (este usa llamadas
 * bloqueantes a `docker`): si un cambio de red deja un dominio sin servicio
 * aunque sea un instante, aquí se ve.
 */
const SONDEO = `
const http = require('http');
const [ip, cadaMs, ...destinos] = process.argv.slice(1);
function pedir(destino) {
  const [host, ruta] = destino.split('|');
  const t = Date.now();
  const fin = (s, e) => console.log(JSON.stringify({ t, host, s, ms: Date.now() - t, e }));
  const req = http.request({ host: ip, port: 80, path: ruta || '/', headers: { Host: host }, timeout: 10000 }, (res) => {
    res.resume();
    res.on('end', () => fin(res.statusCode));
  });
  req.on('timeout', () => req.destroy(new Error('sin respuesta en 10 s')));
  req.on('error', (e) => fin(0, e.message));
  req.end();
}
setInterval(() => destinos.forEach(pedir), Number(cadaMs));
`;

/** Peticiones que tardan más que esto cuentan como lentas: nadie las pierde, pero se notan. */
const LENTA_MS = 1000;

function arrancarSondeo(destinos) {
  const lineas = [];
  const proc = spawn(process.execPath, ['-e', SONDEO, ipTraefik(), String(Math.round(1000 / PETICIONES_POR_SEGUNDO)), ...destinos], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let resto = '';
  proc.stdout.on('data', (b) => {
    resto += b.toString();
    let i;
    while ((i = resto.indexOf('\n')) >= 0) {
      const linea = resto.slice(0, i);
      resto = resto.slice(i + 1);
      try {
        lineas.push(JSON.parse(linea));
      } catch {
        /* línea incompleta */
      }
    }
  });
  sonda = proc;
  return {
    /** Espera a que contesten las peticiones en vuelo, para no dejar ninguna sin contar. */
    async parar() {
      await dormir(1500);
      proc.kill();
      sonda = null;
      const porHost = {};
      for (const l of lineas) {
        const h = (porHost[l.host] ??= { total: 0, fallos: 0, lentas: 0, maxMs: 0, codigos: {}, malas: [] });
        h.total += 1;
        h.maxMs = Math.max(h.maxMs, l.ms);
        if (l.s !== 200) {
          h.fallos += 1;
          const clave = l.s || l.e || 'error';
          h.codigos[clave] = (h.codigos[clave] ?? 0) + 1;
          h.malas.push(l);
        } else if (l.ms > LENTA_MS) {
          h.lentas += 1;
          h.malas.push(l);
        }
      }
      return porHost;
    },
  };
}

function resumenSondeo(porHost) {
  return Object.entries(porHost)
    .map(
      ([h, r]) =>
        `${h} ${r.total - r.fallos}/${r.total}` +
        (r.fallos ? ` (fallos: ${JSON.stringify(r.codigos)})` : '') +
        (r.lentas ? ` (${r.lentas} lentas)` : '') +
        `, máx ${r.maxMs} ms`,
    )
    .join('; ');
}

/**
 * Lo que un relevo puede costar: nada. Antes de parar una copia, Skyway publica
 * en el proveedor HTTP una ruta temporal hacia las que se quedan y espera a que
 * Traefik la aplique (`server/src/relevotraefik.ts`): la copia que se va ya no
 * recibe peticiones cuando se queda sin red. Una sola petición fallida, o de
 * más de 1 s, es que alguna ha vuelto a salir hacia una copia muerta (agota el
 * `dialTimeout` de 2 s y se reintenta): sin la ruta temporal eran una o dos por
 * relevo a 10 peticiones por segundo, y de cuatro a siete a 50.
 */
const relevoLimpio = (porHost) => Object.values(porHost).every((r) => r.total > 5 && r.fallos === 0 && r.lentas === 0);
/** Dominios a los que no se les toca nada: ni una petición fallida ni lenta. */
const intactos = (porHost, hosts) => hosts.every((h) => porHost[h] && porHost[h].total > 5 && porHost[h].fallos === 0 && porHost[h].lentas === 0);

/** Peticiones de todos los sondeos de la prueba, para el resumen final. */
const totalTrafico = { total: 0, fallos: 0, lentas: 0 };
function anotarTrafico(porHost) {
  for (const r of Object.values(porHost)) {
    totalTrafico.total += r.total;
    totalTrafico.fallos += r.fallos;
    totalTrafico.lentas += r.lentas;
  }
  return porHost;
}

/** `docker events` de contenedores y redes, para situar una petición fallida o lenta. */
function escucharEventos() {
  const lista = [];
  const proc = spawn('docker', ['events', '--filter', 'type=container', '--filter', 'type=network', '--format', '{{json .}}'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let resto = '';
  proc.stdout.on('data', (b) => {
    resto += b.toString();
    let i;
    while ((i = resto.indexOf('\n')) >= 0) {
      const linea = resto.slice(0, i);
      resto = resto.slice(i + 1);
      try {
        const e = JSON.parse(linea);
        const a = e.Actor?.Attributes ?? {};
        if (!['start', 'kill', 'die', 'destroy', 'connect', 'disconnect', 'rename'].includes(e.Action)) continue;
        lista.push({ t: Number(e.timeNano) / 1e6, texto: `${e.Type} ${e.Action} ${a.name ?? ''}${a.container ? ` ← ${a.container.slice(0, 12)}` : ''}` });
      } catch {
        /* línea incompleta */
      }
    }
  });
  return { lista, parar: () => proc.kill() };
}

/** Lo que pasó en Docker alrededor de las peticiones fallidas o lentas de un dominio. */
function explicar(porHost) {
  for (const [host, r] of Object.entries(porHost)) {
    if (r.malas.length === 0) continue;
    const desde = Math.min(...r.malas.map((m) => m.t));
    const hasta = Math.max(...r.malas.map((m) => m.t + m.ms));
    nota(`${host}: ${r.malas.length} peticiones malas entre +0 y +${Math.round(hasta - desde)} ms (${r.malas.slice(0, 3).map((m) => `${m.s || m.e} en ${m.ms} ms`).join(', ')}…)`);
    for (const e of eventos.lista.filter((x) => x.t >= desde - 4000 && x.t <= hasta + 500)) {
      nota(`     ${e.t - desde >= 0 ? '+' : ''}${Math.round(e.t - desde)} ms  ${e.texto}`);
    }
  }
}

// ---------------------------------------------------------------- Mailway simulado

function arrancarMailway() {
  return new Promise((resolve, reject) => {
    mailwaySimulado = http.createServer((req, res) => {
      const responder = (codigo, cuerpo) => {
        res.writeHead(codigo, { 'content-type': 'application/json' });
        res.end(JSON.stringify(cuerpo));
      };
      const ruta = (req.url || '').split('?')[0];
      if (ruta === '/api/integrations/info') {
        return responder(200, {
          version: '9.9.9',
          brandName: 'Mailway de prueba',
          mailHostname: 'mail.prueba.test',
          webmailUrl: 'http://webmail.prueba.test',
          panelUrl: 'http://correo.prueba.test',
          user: { id: 'u1', email: 'admin@prueba.test', name: 'Prueba', role: 'admin', clientId: null },
          features: {},
          traefik: { configPath: '/api/traefik/config', token: 'tk-prueba-redes' },
        });
      }
      if (ruta === '/api/traefik/config') return responder(200, rutasMailway);
      if (ruta === '/api/whitelabel/domains') return responder(200, { domains: [] });
      return responder(404, { error: 'No encontrado', code: 'not_found' });
    });
    mailwaySimulado.once('error', reject);
    mailwaySimulado.listen(PORT_MAILWAY, puerta, resolve);
  });
}

// ---------------------------------------------------------------- limpieza

async function limpiar() {
  sonda?.kill();
  eventos.parar();
  if (CONSERVAR) {
    console.log(`\n(CONSERVAR=1) No se limpia. Datos en ${DATA_DIR}; Skyway en ${base()} (pid ${servidor?.pid ?? '—'}).`);
    return;
  }
  try {
    if (servidor) {
      for (const p of proyectos) {
        await api('DELETE', `/projects/${p.id}?confirm=${encodeURIComponent(p.name)}`, undefined, { tolerar: true }).catch(() => undefined);
      }
    }
  } finally {
    await matarSkyway();
    mailwaySimulado?.close();
    for (const p of proyectos) {
      const restos = intentar(() => docker('ps', '-aq', '--filter', `label=skyway.project=${p.id}`));
      if (restos) intentar(() => docker('rm', '-f', ...restos.split('\n')));
      const volumenes = intentar(() => docker('volume', 'ls', '-q', '--filter', `label=skyway.project=${p.id}`));
      if (volumenes) intentar(() => docker('volume', 'rm', '-f', ...volumenes.split('\n')));
    }
    for (const c of [TRAEFIK, PANEL, MOTOR, WEBMAIL]) intentar(() => docker('rm', '-f', c));
    for (const p of proyectos) {
      intentar(() => docker('network', 'rm', `skyway_edge_${p.slug}`));
      intentar(() => docker('network', 'rm', `skyway-${p.slug}`));
    }
    if (!edgeExistia) intentar(() => docker('network', 'rm', EDGE));
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- la prueba

async function principal() {
  for (const img of [IMAGEN, IMAGEN_TRAEFIK, IMAGEN_REDIS]) {
    if (intentar(() => docker('image', 'inspect', img)) === null) throw new Error(`Falta la imagen ${img}: docker pull ${img}`);
  }
  for (const c of [PANEL, TRAEFIK, MOTOR, WEBMAIL]) {
    if (intentar(() => docker('inspect', '--type', 'container', c)) !== null) {
      throw new Error(`Ya existe un contenedor «${c}»: esta prueba no se ejecuta en un servidor con Skyway o Mailway en marcha.`);
    }
  }
  edgeExistia = intentar(() => docker('network', 'inspect', EDGE)) !== null;
  if (!edgeExistia) docker('network', 'create', EDGE);
  puerta = docker('network', 'inspect', '-f', '{{(index .IPAM.Config 0).Gateway}}', EDGE);
  const commit = intentar(() => execFileSync('git', ['-C', SKYWAY_DIR, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()) ?? '?';
  console.log(`Skyway: ${SKYWAY_DIR} (${commit}); Docker ${docker('version', '-f', '{{.Server.Version}}')}; ${IMAGEN_TRAEFIK}; panel en ${puerta}:${PORT}`);

  titulo('0. Plataforma: Skyway, el contenedor «skyway», Traefik y Mailway');
  eventos = escucharEventos();
  await arrancarMailway();
  await arrancarSkyway();
  await iniciarSesion();
  // El panel de producción: un contenedor «skyway» en skyway-edge con el 4000
  // y su ruta de Traefik en las etiquetas (docker-compose.yml).
  docker(
    'run', '-d', '--name', PANEL, '--network', EDGE,
    '--label', 'traefik.enable=true', '--label', `traefik.docker.network=${EDGE}`,
    '--label', 'traefik.http.routers.skyway.rule=Host(`panel.prueba.test`)', '--label', 'traefik.http.routers.skyway.entrypoints=web',
    '--label', 'traefik.http.services.skyway.loadbalancer.server.port=4000',
    IMAGEN, 'nc', '-lk', '-p', '4000', '-e', 'nc', puerta, String(PORT),
  );
  docker('run', '-d', '--name', MOTOR, '--network', EDGE, '-e', 'PORT=8080', IMAGEN, 'sh', '-c', web('motor de correo'));
  docker('run', '-d', '--name', WEBMAIL, '--network', EDGE, '-e', 'PORT=80', IMAGEN, 'sh', '-c', web('webmail de Mailway'));
  arrancarTraefik();
  rutasMailway = {
    http: {
      routers: { 'mw-webmail': { rule: 'Host(`webmail.prueba.test`)', entryPoints: ['web'], service: 'mw-webmail' } },
      services: { 'mw-webmail': { loadBalancer: { servers: [{ url: `http://${WEBMAIL}:80` }] } } },
    },
  };
  await api('PUT', '/mailway/config', { baseUrl: `http://${puerta}:${PORT_MAILWAY}`, token: 'mwt_prueba_redes_1234' }, { sesion: true });
  ok('el panel responde por Traefik (panel.prueba.test)', await sirve('panel.prueba.test', '/api/health'));
  ok('el webmail de Mailway responde por Traefik (ruta del proveedor HTTP, leída en http://skyway:4000)', await sirve('webmail.prueba.test'));

  // ------------------------------------------------------------ antes
  titulo('1. Antes: todo en la red compartida (aislamiento desactivado)');
  let estado = (await api('PUT', '/system/red', { aislamiento: false }, { sesion: true })).json;
  ok('el aislamiento se desactiva con sesión de navegador', estado.activo === false);
  const conToken = await api('PUT', '/system/red', { aislamiento: false }, { tolerar: true });
  ok('con un token de API no se puede cambiar el aislamiento', conToken.status === 403, `HTTP ${conToken.status}`);

  const tiendaA = await crearProyecto('Tienda A', 'Cliente A');
  const panelA = await crearProyecto('Panel A', 'Cliente A');
  const tiendaB = await crearProyecto('Tienda B', 'Cliente B');
  const correo = await crearProyecto('Correo');
  const webA = await crearServicio(tiendaA, { type: 'image', name: 'web', image: IMAGEN, port: 8080, startCmd: web('web de A'), domains: ['a.prueba.test'] });
  const internoA = await crearServicio(tiendaA, { type: 'image', name: 'interno', image: IMAGEN, port: 9000, startCmd: web('interno de A') });
  const redisA = await crearServicio(tiendaA, { type: 'database', template: 'redis' });
  const paradoA = await crearServicio(tiendaA, { type: 'image', name: 'parado', image: IMAGEN, port: 8080, startCmd: web('parado de A'), domains: ['parado.prueba.test'] });
  const webA2 = await crearServicio(panelA, { type: 'image', name: 'web', image: IMAGEN, port: 8080, startCmd: web('panel de A'), domains: ['a2.prueba.test'] });
  const webB = await crearServicio(tiendaB, { type: 'image', name: 'web', image: IMAGEN, port: 8080, startCmd: web('web de B', PUERTO_INTERNO), domains: ['b.prueba.test'] });
  const panelCorreo = await crearServicio(correo, { type: 'image', name: 'panel', image: IMAGEN, port: 4100, startCmd: web('panel de Mailway'), domains: ['correo.prueba.test'] });
  for (const s of [webA, webA2, webB, panelCorreo]) await api('PATCH', `/services/${s.id}`, { config: { healthcheckPath: '/' } });
  // Compartido con el otro proyecto del mismo cliente (service_shares).
  await api('PUT', `/services/${internoA.id}/shares`, { projectIds: [panelA.id] });
  for (const s of [webA, webA2, webB, panelCorreo, internoA]) {
    const d = await desplegar(s.id);
    if (d.status !== 'success') throw new Error(`Segundo despliegue de ${s.name}: ${d.error ?? d.status}`);
  }
  await api('POST', `/services/${paradoA.id}/stop`, {});
  const estrategia = (await api('GET', `/services/${webA.id}`)).json.deploy;
  nota(`estrategia de las webs: ${JSON.stringify(estrategia)}`);

  const dominios = ['a.prueba.test', 'a2.prueba.test', 'b.prueba.test', 'correo.prueba.test'];
  for (const d of dominios) ok(`${d} responde por Traefik`, await sirve(d));
  let cA = copias(webA.id)[0];
  let cB = copias(webB.id)[0];
  nota(`redes de ${cA}: ${Object.keys(redesDe(cA)).join(', ')}; de ${cB}: ${Object.keys(redesDe(cB)).join(', ')}`);
  ok('antes: las webs de A y de B están en la red compartida', !!redesDe(cA)[EDGE] && !!redesDe(cB)[EDGE]);
  ok('antes (el agujero): A abre el puerto que publica B', abre(cA, cB, 8080));
  ok('antes (el agujero): A abre un puerto de B que Traefik no publica (9090)', abre(cA, cB, 9090));
  ok('antes (el agujero): A llega a http://skyway:4000', (pide(cA, `http://${PANEL}:4000/api/health`) ?? '').includes('"ok":true'));
  ok('antes (el agujero): A llega a la API del motor de correo (mailway-mail:8080)', pide(cA, `http://${MOTOR}:8080/`) === 'motor de correo');

  // Referencia: lo que le pasa al tráfico en un despliegue cualquiera de estas
  // webs, antes de tocar nada de redes. El cambio de red no debe ser peor.
  let sondeo = arrancarSondeo(['a.prueba.test', 'b.prueba.test']);
  await dormir(1000);
  for (const s of [webA, webB]) await desplegar(s.id);
  const referencia = anotarTrafico(await sondeo.parar());
  ok('un despliegue normal de A y de B con tráfico no pierde ni retrasa ninguna petición', relevoLimpio(referencia), resumenSondeo(referencia));
  explicar(referencia);
  cA = copias(webA.id)[0];
  cB = copias(webB.id)[0];
  if (HASTA <= 1) return;

  // ------------------------------------------------------------ activar
  titulo('2. Activar el aislamiento no toca ningún contenedor');
  const idsAntes = docker('ps', '-q', '--no-trunc').split('\n').sort().join(',');
  estado = (await api('PUT', '/system/red', { aislamiento: true }, { sesion: true })).json;
  const pendientes = estado.servicios.filter((s) => s.pendiente && s.enMarcha).map((s) => `${s.project}/${s.service}`).sort();
  nota(`pendientes: ${pendientes.join(', ')}; detenidos: ${estado.detenidos}; plataforma: ${estado.plataforma.map((p) => `${p.project} (${p.motivo})`).join(', ') || '—'}`);
  ok(
    'activado: los cuatro servicios con dominio en marcha quedan pendientes',
    estado.activo && estado.pendientes === 4 && pendientes.join() === 'Correo/panel,Panel A/web,Tienda A/web,Tienda B/web',
  );
  ok('activado: el servicio detenido cuenta aparte', estado.detenidos === 1);
  ok('activado: ningún contenedor se ha recreado', docker('ps', '-q', '--no-trunc').split('\n').sort().join(',') === idsAntes);
  ok('activado: el panel de Mailway aún no es de plataforma (sin emparejar y sin variables)', !estado.plataforma.some((p) => p.projectId === correo.id));
  // Mailway desplegado en Skyway sin conectar en Ajustes: se reconoce por su STALWART_URL.
  await api('PATCH', `/services/${panelCorreo.id}/env`, { set: { STALWART_URL: `http://${MOTOR}:8080` } });
  estado = await estadoRed();
  ok(
    'un proyecto sin cliente que habla con mailway-mail se queda en la red de plataforma (usa_mailway)',
    estado.plataforma.some((p) => p.projectId === correo.id && p.motivo === 'usa_mailway') && estado.pendientes === 3,
  );
  const alertas = (await api('GET', '/alerts', undefined, { tolerar: true })).json;
  const alerta = (alertas?.alerts ?? []).find((a) => a.type === 'red_borde_sin_aislar' && !a.resolved_at);
  ok('hay una alerta que avisa de los servicios sin aislar', !!alerta, alerta?.title ?? 'sin alerta');

  // ------------------------------------------------------------ aislar
  titulo('3. «Aislar ahora»: cada servicio pasa a la red de su proyecto, con tráfico continuo');
  sondeo = arrancarSondeo([...dominios, 'webmail.prueba.test', 'panel.prueba.test|/api/health']);
  await dormir(1500);
  let hecho = await aplicar();
  let trafico = anotarTrafico(await sondeo.parar());
  nota(`resultados: ${hecho.estado.migracion.resultados.map((r) => `${r.project}/${r.service}=${r.estado}${r.detalle ? ` (${r.detalle})` : ''}`).join('; ')}`);
  nota(`tráfico durante el cambio: ${resumenSondeo(trafico)}`);
  ok('aislar: «aplicar» responde 202 y trata los tres servicios', hecho.status === 202 && hecho.total === 3);
  ok('aislar: los tres despliegues terminan bien', hecho.estado.migracion.resultados.length === 3 && hecho.estado.migracion.resultados.every((r) => r.estado === 'ok'));
  ok('aislar: no queda ningún servicio en marcha pendiente', hecho.estado.pendientes === 0);
  explicar(trafico);
  ok('aislar: el relevo no pierde ni retrasa ninguna petición (ninguna de más de 1 s)', relevoLimpio(trafico), resumenSondeo(trafico));
  ok(
    'aislar: lo que no cambia de red (el panel de Mailway, el webmail y el panel) no pierde ni retrasa una petición',
    intactos(trafico, ['correo.prueba.test', 'webmail.prueba.test', 'panel.prueba.test']),
    resumenSondeo(trafico),
  );
  const registro = (await api('GET', `/services/${webA.id}/deployments`)).json.deployments?.[0];
  ok('aislar: el despliegue es «cambio de red» y no compila', registro?.trigger === 'red-de-borde', `trigger ${registro?.trigger}`);
  const alertasDespues = (await api('GET', '/alerts', undefined, { tolerar: true })).json;
  ok('aislar: la alerta de servicios sin aislar se cierra', !(alertasDespues?.alerts ?? []).some((a) => a.type === 'red_borde_sin_aislar' && !a.resolved_at));
  if (HASTA <= 3) return;

  // ------------------------------------------------------------ después
  titulo('4. Después: A no llega a B, al panel ni a Mailway; Traefik llega a todos');
  cA = copias(webA.id)[0];
  cB = copias(webB.id)[0];
  const cA2 = copias(webA2.id)[0];
  const cInterno = copias(internoA.id)[0];
  const cRedis = copias(redisA.id)[0];
  let cCorreo = copias(panelCorreo.id)[0];
  const rA = redesDe(cA);
  const rB = redesDe(cB);
  const bordeA = `skyway_edge_${tiendaA.slug}`;
  const bordeB = `skyway_edge_${tiendaB.slug}`;
  nota(`redes de ${cA}: ${JSON.stringify(rA)}`);
  nota(`redes de ${cB}: ${JSON.stringify(rB)}`);
  ok('A: solo en su red privada y en su red de borde', Object.keys(rA).sort().join() === [`skyway-${tiendaA.slug}`, bordeA].sort().join());
  ok('B: solo en su red privada y en su red de borde', Object.keys(rB).sort().join() === [`skyway-${tiendaB.slug}`, bordeB].sort().join());
  ok('A lleva su red de borde en traefik.docker.network', etiqueta(cA, 'traefik.docker.network') === bordeA);
  for (const [red, ip] of Object.entries(rB)) {
    ok(`A NO abre el puerto 8080 de B por ${red} (${ip})`, !abre(cA, ip, 8080));
    ok(`A NO abre el puerto 9090 de B por ${red} (${ip})`, !abre(cA, ip, 9090));
  }
  ok('A NO resuelve ni abre el contenedor de B por su nombre', !resuelve(cA, cB) && !abre(cA, cB, 8080));
  for (const [red, ip] of Object.entries(rA)) ok(`B NO abre el puerto 8080 de A por ${red} (${ip})`, !abre(cB, ip, 8080));
  ok('B NO abre el servicio interno de A', Object.values(redesDe(cInterno)).every((ip) => !abre(cB, ip, 9000)));
  ok('B NO abre la base de datos de A', Object.values(redesDe(cRedis)).every((ip) => !abre(cB, ip, 6379)));
  const ipPanel = redesDe(PANEL)[EDGE];
  ok('A NO resuelve «skyway»', !resuelve(cA, PANEL));
  ok('A NO abre http://skyway:4000 (por nombre)', !abre(cA, PANEL, 4000) && pide(cA, `http://${PANEL}:4000/api/health`) === null);
  ok(`A NO abre el 4000 del panel por su IP (${ipPanel})`, !abre(cA, ipPanel, 4000));
  ok('B NO abre http://skyway:4000 (por nombre ni por IP)', !abre(cB, PANEL, 4000) && !abre(cB, ipPanel, 4000));
  ok('A NO abre la API del motor de correo (mailway-mail:8080)', !abre(cA, MOTOR, 8080) && !abre(cA, redesDe(MOTOR)[EDGE], 8080));
  ok('A NO abre el webmail de Mailway por dentro', !abre(cA, redesDe(WEBMAIL)[EDGE], 80));
  ok('A NO abre el panel de Mailway por dentro', Object.values(redesDe(cCorreo)).every((ip) => !abre(cA, ip, 4100)));
  const rT = redesDe(TRAEFIK);
  nota(`redes de Traefik: ${Object.keys(rT).join(', ')}`);
  ok('Traefik está en la red de plataforma y en la de borde de cada proyecto', [EDGE, bordeA, bordeB, `skyway_edge_${panelA.slug}`].every((r) => !!rT[r]));
  ok('Traefik NO está en la red privada de ningún proyecto', !Object.keys(rT).some((r) => r.startsWith('skyway-') && r !== EDGE));
  for (const d of dominios) {
    const r = await porTraefik(d);
    ok(`Traefik llega a ${d}`, r.s === 200, `HTTP ${r.s} «${r.cuerpo}»`);
  }
  ok('A sí abre el puerto 80 de Traefik (es lo único que comparte con él)', abre(cA, rT[bordeA], 80));
  ok('A NO puede usar Traefik de puente: no llega a B ni al panel enrutando por él', (() => {
    // Sin NET_ADMIN no puede añadir rutas; se comprueba además que Traefik no reenvía.
    const reenvio = intentar(() => docker('exec', TRAEFIK, 'cat', '/proc/sys/net/ipv4/ip_forward'));
    return reenvio === '0';
  })(), 'net.ipv4.ip_forward=0 en Traefik');

  titulo('5. Lo que debe seguir funcionando');
  ok('redes compartidas: Panel A llega a «interno.<tienda-a>» (service_shares)', pide(cA2, `http://${internoA.slug}.${tiendaA.slug}:9000/`) === 'interno de A');
  ok('red privada: la web de A llega a su servicio interno por su nombre', pide(cA, `http://${internoA.slug}:9000/`) === 'interno de A');
  const redis = intentar(() => docker('exec', cA, 'sh', '-c', `(printf 'PING\\r\\n'; sleep 0.5) | nc -w 2 ${redisA.slug} 6379`)) ?? '';
  ok('base de datos: la web de A habla con su Redis por su nombre', /NOAUTH|PONG/.test(redis), redis.trim());
  ok('el webmail de Mailway responde por Traefik', (await porTraefik('webmail.prueba.test')).cuerpo === 'webmail de Mailway');
  ok('el panel responde por Traefik', (await porTraefik('panel.prueba.test', '/api/health')).s === 200);
  ok('el panel de Mailway sigue en la red de plataforma', !!redesDe(cCorreo)[EDGE] && etiqueta(cCorreo, 'traefik.docker.network') === EDGE);
  ok('el panel de Mailway llega a su motor (mailway-mail:8080)', pide(cCorreo, `http://${MOTOR}:8080/`) === 'motor de correo');
  ok('el panel de Skyway llega al de Mailway por su nombre de contenedor', pide(PANEL, `http://${cCorreo}:4100/`) === 'panel de Mailway');
  // Emparejado: Skyway sabe cuál es el servicio del panel y Mailway anuncia una ruta hacia él.
  await api('PUT', '/mailway/config', { serviceId: panelCorreo.id }, { sesion: true });
  await api('PATCH', `/services/${panelCorreo.id}/env`, { unset: ['STALWART_URL'] });
  rutasMailway.http.routers['mw-auto'] = { rule: 'Host(`autoconfig.prueba.test`)', entryPoints: ['web'], service: 'mw-auto' };
  rutasMailway.http.services['mw-auto'] = { loadBalancer: { servers: [{ url: `http://${cCorreo}:4100` }] } };
  estado = await estadoRed();
  ok('con Mailway conectado, su proyecto es de plataforma (mailway)', estado.plataforma.some((p) => p.projectId === correo.id && p.motivo === 'mailway'));
  ok('la ruta de Mailway hacia su panel (autoconfiguración) responde por Traefik', await sirve('autoconfig.prueba.test', '/', 40_000));
  let d = await desplegar(panelCorreo.id);
  cCorreo = copias(panelCorreo.id)[0];
  ok('el panel de Mailway vuelve a desplegarse en la red de plataforma', d.status === 'success' && !!redesDe(cCorreo)[EDGE] && !redesDe(cCorreo)[`skyway_edge_${correo.slug}`]);

  titulo('6. Subredes: una pequeña por proyecto, todas del mismo trozo');
  const subredes = [tiendaA, panelA, tiendaB].map((p) => {
    const i = JSON.parse(docker('network', 'inspect', `skyway_edge_${p.slug}`))[0];
    return { red: i.Name, subred: i.IPAM.Config[0].Subnet, trozo: i.Labels['skyway.edge.pool'], proyecto: i.Labels['skyway.project'] };
  });
  nota(subredes.map((s) => `${s.red} ${s.subred} (trozo ${s.trozo})`).join('; '));
  ok('cada red de borde tiene una subred /25 distinta', subredes.every((s) => s.subred.endsWith('/25')) && new Set(subredes.map((s) => s.subred)).size === 3);
  ok('todas salen del mismo trozo del espacio de Docker', new Set(subredes.map((s) => s.trozo)).size === 1);
  ok('no queda ninguna red de sondeo', docker('network', 'ls', '--filter', 'name=skyway_edge__sonda_', '-q') === '');

  // ------------------------------------------------------------ plataforma
  titulo('7. Proyecto de plataforma: marcar y desmarcar');
  estado = (await api('PUT', '/system/red', { plataforma: [tiendaB.id] }, { sesion: true })).json;
  ok('marcado: B entra en la red de plataforma en caliente, sin recrear nada', !!redesDe(cB)[EDGE] && copias(webB.id)[0] === cB);
  ok('marcado: B recupera lo que hay en esa red (el motor de correo) y sigue respondiendo', abre(cB, MOTOR, 8080) && (await porTraefik('b.prueba.test')).s === 200);
  ok('marcado: no queda pendiente', estado.pendientes === 0 && estado.plataforma.some((p) => p.projectId === tiendaB.id && p.motivo === 'elegido'));
  estado = (await api('PUT', '/system/red', { plataforma: [] }, { sesion: true })).json;
  ok('desmarcado: B queda pendiente de volver a su red', estado.pendientes === 1);
  sondeo = arrancarSondeo(['b.prueba.test']);
  hecho = await aplicar();
  trafico = anotarTrafico(await sondeo.parar());
  cB = copias(webB.id)[0];
  explicar(trafico);
  ok('desmarcado y aplicado: B vuelve a estar aislado, sin perder ni retrasar ninguna petición', hecho.total === 1 && !redesDe(cB)[EDGE] && !abre(cB, MOTOR, 8080) && relevoLimpio(trafico), resumenSondeo(trafico));

  // ------------------------------------------------------------ detenido
  titulo('8. Un servicio detenido cambia de red cuando se le toca');
  estado = await estadoRed();
  ok('detenido: sigue contado aparte y no se ha tocado', estado.detenidos === 1 && estado.pendientes === 0);
  await api('POST', `/services/${paradoA.id}/start`, {});
  await sirve('parado.prueba.test');
  estado = await estadoRed();
  ok('detenido: al arrancarlo (mismo contenedor) sigue en la compartida y pasa a pendiente', estado.pendientes === 1 && estado.detenidos === 0);
  hecho = await aplicar();
  const rParado = redesDe(copias(paradoA.id)[0]);
  ok(
    'detenido: «aplicar» lo pasa a la red de su proyecto',
    hecho.total === 1 && hecho.estado.pendientes === 0 && !rParado[EDGE] && (await sirve('parado.prueba.test')),
    `total ${hecho.total}, pendientes ${hecho.estado.pendientes}, redes ${Object.keys(rParado).join(', ')}; ${hecho.estado.migracion.resultados.map((r) => `${r.estado}${r.detalle ? ` (${r.detalle})` : ''}`).join('; ')}`,
  );

  // ------------------------------------------------------------ idempotencia
  titulo('9. Repetir no hace nada');
  const idsEstable = docker('ps', '-q', '--no-trunc').split('\n').sort().join(',');
  hecho = await aplicar();
  ok('segundo «aplicar»: 200 y cero servicios', hecho.status === 200 && hecho.total === 0);
  const conc = (await api('POST', '/system/red/conciliar', {})).json;
  ok('conciliar: nada que conectar ni que retirar', conc.resultado.conectadas.length === 0 && conc.resultado.retiradas.length === 0 && conc.resultado.errores.length === 0, JSON.stringify(conc.resultado));
  ok('ningún contenedor se ha recreado', docker('ps', '-q', '--no-trunc').split('\n').sort().join(',') === idsEstable);
  ok('Traefik: sin redes por conectar y sin reenvío', conc.estado.traefik.sinConectar.length === 0 && conc.estado.traefik.sinReenvio === true);

  // ------------------------------------------------------------ Traefik recreado
  titulo('10. Traefik recreado (docker compose up): recupera sus redes de borde');
  docker('rm', '-f', TRAEFIK);
  let t0 = Date.now();
  arrancarTraefik();
  ok('recreado con el panel en marcha: a.prueba.test vuelve a responder', await sirve('a.prueba.test', '/', 30_000, 100), `${((Date.now() - t0) / 1000).toFixed(1)} s desde que arranca`);
  ok('recreado: b.prueba.test y a2.prueba.test también', (await sirve('b.prueba.test')) && (await sirve('a2.prueba.test')));
  ok('recreado: Traefik vuelve a estar en todas las redes de borde', [bordeA, bordeB, `skyway_edge_${panelA.slug}`].every((r) => !!redesDe(TRAEFIK)[r]));
  // Sin el panel (está arrancando o caído): lo hace `skyway update` desde el servidor.
  await matarSkyway();
  docker('rm', '-f', TRAEFIK);
  arrancarTraefik();
  await dormir(3000);
  ok('recreado con el panel parado: los dominios aislados no responden…', (await porTraefik('a.prueba.test')).s !== 200);
  t0 = Date.now();
  execFileSync('bash', ['-c', `set -euo pipefail; source <(sed -n '/^reconectar_traefik() {/,/^}/p' "$1"); reconectar_traefik`, 'bash', path.join(SKYWAY_DIR, 'scripts', 'skyway')], { stdio: 'pipe' });
  ok('…hasta el paso «reconectar_traefik» de `skyway update`, sin panel', (await sirve('a.prueba.test')) && (await sirve('b.prueba.test')), `${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await arrancarSkyway();
  ok('el panel arranca de nuevo y responde por Traefik', await sirve('panel.prueba.test', '/api/health', 40_000));

  // ------------------------------------------------------------ vuelta atrás
  titulo('11. Vuelta atrás y de nuevo adelante');
  estado = (await api('PUT', '/system/red', { aislamiento: false }, { sesion: true })).json;
  ok('desactivado: los servicios aislados quedan pendientes de volver', estado.activo === false && estado.pendientes === 4, `pendientes ${estado.pendientes}`);
  sondeo = arrancarSondeo([...dominios, 'parado.prueba.test']);
  await dormir(1000);
  hecho = await aplicar();
  trafico = anotarTrafico(await sondeo.parar());
  cA = copias(webA.id)[0];
  cB = copias(webB.id)[0];
  nota(`tráfico durante la vuelta: ${resumenSondeo(trafico)}`);
  explicar(trafico);
  ok('vuelta atrás: todos en la red compartida otra vez', hecho.total === 4 && hecho.estado.pendientes === 0 && !!redesDe(cA)[EDGE] && etiqueta(cA, 'traefik.docker.network') === EDGE && !redesDe(cA)[bordeA]);
  ok('vuelta atrás: sin perder ni retrasar ninguna petición', relevoLimpio(trafico), resumenSondeo(trafico));
  ok('vuelta atrás: es el estado anterior (A vuelve a abrir B)', abre(cA, cB, 9090));
  estado = (await api('PUT', '/system/red', { aislamiento: true }, { sesion: true })).json;
  sondeo = arrancarSondeo([...dominios, 'parado.prueba.test']);
  await dormir(1000);
  hecho = await aplicar();
  trafico = anotarTrafico(await sondeo.parar());
  cA = copias(webA.id)[0];
  cB = copias(webB.id)[0];
  nota(`tráfico al aislar de nuevo: ${resumenSondeo(trafico)}`);
  explicar(trafico);
  ok('de nuevo adelante: aislados otra vez, sin perder ni retrasar ninguna petición', hecho.total === 4 && hecho.estado.pendientes === 0 && !redesDe(cA)[EDGE] && relevoLimpio(trafico), resumenSondeo(trafico));
  ok('de nuevo adelante: A no abre B ni el panel', Object.values(redesDe(cB)).every((ip) => !abre(cA, ip, 9090)) && !abre(cA, PANEL, 4000));

  // ------------------------------------------------------------ borrado y nombre reservado
  titulo('12. Borrar un proyecto retira su red de borde; el nombre «edge» está reservado');
  await api('DELETE', `/projects/${tiendaB.id}?confirm=${encodeURIComponent(tiendaB.name)}`);
  await esperar(() => intentar(() => docker('network', 'inspect', bordeB)) === null, 30_000);
  ok('borrado: la red de borde de B ya no existe', intentar(() => docker('network', 'inspect', bordeB)) === null);
  ok('borrado: Traefik ya no está conectado a ella y sigue sirviendo a A', !redesDe(TRAEFIK)[bordeB] && (await porTraefik('a.prueba.test')).s === 200);
  const edge = await crearProyecto('edge');
  ok('un proyecto llamado «edge» no recibe el identificador «edge» (su red privada sería skyway-edge)', edge.slug !== 'edge', `identificador «${edge.slug}»`);
  if (HASTA <= 12) return;

  // ------------------------------------------------------------ relevo sin corte: réplicas y dominios
  titulo('13. Relevo sin corte: réplicas, réplica sobrante y cambio de dominios, con tráfico');
  /** Despliega con tráfico continuo a esos dominios y devuelve cómo ha ido. */
  const conTrafico = async (serviceId, destinos) => {
    const s = arrancarSondeo(destinos);
    await dormir(1000);
    const dep = await desplegar(serviceId);
    const t = anotarTrafico(await s.parar());
    nota(`tráfico: ${resumenSondeo(t)}`);
    explicar(t);
    return { dep, t };
  };
  await api('PATCH', `/services/${webA2.id}`, { config: { replicas: 2 } });
  let paso = await conTrafico(webA2.id, ['a2.prueba.test', 'a.prueba.test']);
  ok('de una réplica a dos: las dos en marcha, sin perder ni retrasar ninguna petición', paso.dep.status === 'success' && copias(webA2.id).length === 2 && relevoLimpio(paso.t), resumenSondeo(paso.t));
  paso = await conTrafico(webA2.id, ['a2.prueba.test', 'a.prueba.test']);
  ok('actualización rodante de dos réplicas: sin perder ni retrasar ninguna petición', paso.dep.status === 'success' && copias(webA2.id).length === 2 && relevoLimpio(paso.t), resumenSondeo(paso.t));
  await api('PATCH', `/services/${webA2.id}`, { config: { replicas: 1 } });
  paso = await conTrafico(webA2.id, ['a2.prueba.test', 'a.prueba.test']);
  ok('de dos réplicas a una: la que sobra se retira sin perder ni retrasar ninguna petición', paso.dep.status === 'success' && copias(webA2.id).length === 1 && relevoLimpio(paso.t), resumenSondeo(paso.t));

  // Con otro dominio, el router de las etiquetas cambia de nombre: durante el
  // relevo conviven el de la copia anterior y el de la nueva.
  await api('PATCH', `/services/${webA.id}`, { config: { domains: ['a.prueba.test', 'a-bis.prueba.test'] } });
  paso = await conTrafico(webA.id, ['a.prueba.test', 'a2.prueba.test']);
  ok('un dominio más: el que ya tenía no pierde ni retrasa ninguna petición', paso.dep.status === 'success' && relevoLimpio(paso.t), resumenSondeo(paso.t));
  ok('un dominio más: el nuevo responde por Traefik', await sirve('a-bis.prueba.test'));
  await api('PATCH', `/services/${webA.id}`, { config: { domains: ['a.prueba.test'] } });
  paso = await conTrafico(webA.id, ['a.prueba.test', 'a2.prueba.test']);
  ok('un dominio menos: el que se queda no pierde ni retrasa ninguna petición', paso.dep.status === 'success' && relevoLimpio(paso.t), resumenSondeo(paso.t));
  ok('un dominio menos: el que se ha quitado deja de servirse', (await porTraefik('a-bis.prueba.test')).s === 404);
}

principal()
  .catch((err) => {
    ok('la prueba ha terminado sin errores', false, err.stack || err.message);
    const log = intentar(() => fs.readFileSync(path.join(DATA_DIR, 'servidor.log'), 'utf8'));
    if (log) console.log(`\n--- últimas líneas de servidor.log ---\n${log.split('\n').slice(-40).join('\n')}`);
  })
  .finally(async () => {
    await limpiar().catch((e) => console.log(`(limpieza) ${e.message}`));
    const fallos = resultados.filter((r) => !r.ok);
    console.log(
      `\nTráfico durante los cambios (${PETICIONES_POR_SEGUNDO} peticiones por segundo a cada dominio): ${totalTrafico.total} peticiones, ` +
        `${totalTrafico.fallos} perdidas y ${totalTrafico.lentas} de más de ${LENTA_MS / 1000} s (servidas).`,
    );
    console.log(`\n${resultados.length - fallos.length}/${resultados.length} comprobaciones correctas.`);
    process.exit(fallos.length ? 1 : 0);
  });
