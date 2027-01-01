/**
 * Visitas con un Traefik de verdad: las opciones de `docker-compose.yml` y las
 * etiquetas de `traefikLabels`, tal cual. Comprueba que ni un secreto ni la IP
 * llegan al registro y que Traefik abre otro fichero cuando se le pide.
 *
 * Necesita el binario (`TRAEFIK_BIN`); la CI lo saca de la imagen del compose.
 */
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, createProject, createService, initDb, setSetting } from '../src/db';
import { traefikLabels } from '../src/docker/containers';
import { setTraefikAcmeStateForTests } from '../src/tls';
import { detalleDeWeb, leerVisitas } from '../src/visitas';
import type { ServiceRow } from '../src/types';

const BIN = process.env.TRAEFIK_BIN;
const SECRETO = 'SECRETO0123456789abcdefSECRETO';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

let dir = '';
let destino: http.Server;
let traefik: ChildProcess;
let puerto = 0;
let salida = '';
let entera: ServiceRow;
let porRutas: ServiceRow;

const puertoLibre = () =>
  new Promise<number>((ok) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => ok(p));
    });
  });

/** Las etiquetas de Docker como fichero de configuración (las claves de los routers, en árbol). */
function comoFichero(etiquetas: Record<string, string>, url: string): object {
  const routers: Record<string, any> = {};
  let servicio = '';
  for (const [k, v] of Object.entries(etiquetas)) {
    const m = /^traefik\.http\.routers\.([^.]+)\.(.+)$/.exec(k);
    if (!m) continue;
    const r = (routers[m[1]] ??= {});
    if (m[2] === 'rule') r.rule = v;
    else if (m[2] === 'entrypoints') r.entryPoints = [v];
    else if (m[2] === 'service') r.service = servicio = v;
    else if (m[2] === 'tls.certresolver') r.tls = {}; // el certificado propio de Traefik: sin Let's Encrypt
    else if (m[2] === 'observability.accesslogs') r.observability = { accessLogs: v === 'true' };
  }
  return { http: { routers, services: { [servicio]: { loadBalancer: { servers: [{ url }] } } } } };
}

const pedir = (host: string, ruta: string, cabeceras: Record<string, string> = {}) =>
  new Promise<number>((ok, mal) => {
    https
      .get({
        host: '127.0.0.1', port: puerto, path: ruta, servername: host, rejectUnauthorized: false, agent: false,
        headers: {
          Host: host, 'User-Agent': CHROME, 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'cross-site', Cookie: `sesion=${SECRETO}`,
          Authorization: `Bearer ${SECRETO}`, 'X-Forwarded-For': '203.0.113.77', 'X-Api-Key': SECRETO, ...cabeceras,
        },
      }, (r) => r.resume().on('end', () => ok(r.statusCode ?? 0)))
      .on('error', mal);
  });

const registro = () => path.join(dir, 'visitas', 'accesos.log');
const espera = async (listo: () => boolean | Promise<boolean>, que: string) => {
  for (let i = 0; i < 100; i++) {
    if (await listo()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Sin respuesta: ${que}\n${salida}`);
};

describe.skipIf(!BIN)('visitas con Traefik', () => {
  beforeAll(async () => {
    initDb();
    setSetting('letsencryptEmail', 'ops@acme.es');
    setTraefikAcmeStateForTests({ status: 'ok', email: 'ops@acme.es', checkedAt: Date.now() });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'visitas-traefik-'));
    for (const d of ['visitas', 'conf']) fs.mkdirSync(path.join(dir, d));
    destino = http.createServer((_q, r) => r.end('hola')).listen(0, '127.0.0.1');
    await new Promise((ok) => destino.once('listening', ok));
    const url = `http://127.0.0.1:${(destino.address() as AddressInfo).port}`;
    const p = createProject('Prueba', 'prueba');
    const crear = (slug: string, extra: object) =>
      createService(p.id, slug, slug, 'git', { repoUrl: 'https://github.com/a/b', branch: 'main', port: 3000, domains: [`${slug}.test`], webhookSecret: 'x', ...extra } as never);
    entera = crear('entera', {});
    porRutas = crear('rutas', { visitasSolo: ['/', '/blog'] });
    const apagada = crear('apagada', { visitas: false });
    for (const s of [entera, porRutas, apagada]) {
      fs.writeFileSync(path.join(dir, 'conf', `${s.slug}.json.yml`), JSON.stringify(comoFichero(traefikLabels(p, s, [`${s.slug}.test`], 3000), url)));
    }
    puerto = await puertoLibre();
    const compose = fs.readFileSync(path.resolve(__dirname, '../../docker-compose.yml'), 'utf8');
    const opciones = [...compose.matchAll(/^ {6}- (--(?:accesslog|entrypoints\.\w+\.observability)\S*)$/gm)].map((m) => m[1]);
    expect(opciones.length).toBeGreaterThan(10);
    traefik = spawn(BIN!, [
      ...opciones.map((o) => o.replace('/registro-visitas/', `${dir}/visitas/`)),
      `--providers.file.directory=${dir}/conf`, `--entrypoints.websecure.address=127.0.0.1:${puerto}`,
      `--entrypoints.web.address=127.0.0.1:${await puertoLibre()}`,
    ]);
    for (const s of [traefik.stdout!, traefik.stderr!]) s.on('data', (d) => (salida += d));
    // «apagada» no se registra: sirve para saber que ya responde sin contar nada.
    await espera(() => pedir('apagada.test', '/').then((c) => c === 200, () => false), 'Traefik');
    await espera(() => pedir('rutas.test', '/privado').then((c) => c === 200, () => false), 'rutas');
  }, 30_000);
  afterAll(async () => {
    traefik?.kill();
    destino?.close();
    closeDb();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('ni secretos, ni IP, ni lo que no se mide llegan al registro; y las visitas se cuentan', async () => {
    const google = { Referer: 'https://www.google.com/' };
    expect(await pedir('entera.test', `/servicios?token=${SECRETO}`, google)).toBe(200);
    expect(await pedir('rutas.test', '/', google)).toBe(200);
    expect(await pedir('rutas.test', `/blog/articulo?t=${SECRETO}`)).toBe(200);
    expect(await pedir('rutas.test', `/presupuesto/${SECRETO}`)).toBe(200);
    expect(await pedir('rutas.test', `/clientes/acceso?t=${SECRETO}`)).toBe(200);
    expect(await pedir('apagada.test', `/${SECRETO}`)).toBe(200);
    // Desde una página con el secreto en la ruta: el navegador manda solo el origen (`strict-origin`).
    expect(await pedir('rutas.test', '/blog/desde-enlace', { Referer: 'https://rutas.test/', 'Sec-Fetch-Site': 'same-origin' })).toBe(200);
    await espera(() => fs.readFileSync(registro(), 'utf8').trim().split('\n').length >= 4, 'registro');

    const texto = fs.readFileSync(registro(), 'utf8');
    expect(texto).not.toContain(SECRETO);
    expect(texto).not.toMatch(/127\.0\.0\.1|203\.0\.113/);
    expect(texto).not.toMatch(/presupuesto|clientes|apagada/);
    const lineas = texto.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lineas).toHaveLength(4);
    const campos = [
      'DownstreamStatus', 'RequestHost', 'RequestMethod', 'RequestPath', 'StartUTC', 'level', 'msg', 'time',
      'request_Referer', 'request_Sec-Fetch-Dest', 'request_Sec-Fetch-Site', 'request_User-Agent',
    ];
    for (const l of lineas) for (const c of Object.keys(l)) expect(campos).toContain(c);

    const reabrir = async () => traefik.kill('SIGUSR1');
    expect(await leerVisitas(path.join(dir, 'visitas'), reabrir)).toBe(4);
    // Dos días: las peticiones de justo antes de la medianoche de Madrid cuentan en el día anterior.
    expect(detalleDeWeb(entera, 2)).toMatchObject({ total: { visits: 1 }, pages: [{ path: '/servicios' }], sources: [{ source: 'Google' }] });
    expect(detalleDeWeb(porRutas, 2).total.visits).toBe(2);
    // Traefik sigue escribiendo en el fichero nuevo, y el contado ya no está.
    expect(await pedir('entera.test', '/otra')).toBe(200);
    await espera(() => fs.statSync(registro()).size > 0, 'registro nuevo');
    expect(await leerVisitas(path.join(dir, 'visitas'), reabrir)).toBe(1);
    expect(fs.readdirSync(path.join(dir, 'visitas'))).toEqual(['accesos.log']);
  }, 30_000);

  it('con el registro sin sitio donde escribir, las webs siguen respondiendo', async () => {
    // Un disco lleno: `/dev/full` falla en cada escritura.
    fs.rmSync(registro());
    fs.symlinkSync('/dev/full', registro());
    traefik.kill('SIGUSR1');
    await new Promise((r) => setTimeout(r, 500));
    for (let i = 0; i < 5; i++) expect(await pedir('entera.test', '/')).toBe(200);
  }, 30_000);
});
