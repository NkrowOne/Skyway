/**
 * Analítica completa de punta a punta: un Traefik de verdad con lo que publica
 * Skyway, el medidor en su propio proceso y una web detrás. Comprueba que solo
 * sus rutas salen de la web y que el medidor caído no la afecta.
 *
 * Necesita el binario (`TRAEFIK_BIN`); la CI lo saca de la imagen del compose.
 */
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => {
  const d = `${process.env.DATA_DIR}/medicion-traefik`;
  process.env.MEDICION_DIR = d;
  return d;
});

import { closeDb, initDb, setSetting } from '../src/db';
import { abrirAlmacen, cerrarAlmacen } from '../src/medicion/almacen';
import { configuracionDeMedicion } from '../src/medicion/webs';
import { setTraefikAcmeStateForTests } from '../src/tls';

const BIN = process.env.TRAEFIK_BIN;
const SECRETO = 'SESION-DE-LA-WEB-0123456789';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const WEB = { id: 'svc_e2e', cuenta: null, hosts: ['web.test'], rutas: [], prueba: true as const };

let conf = '';
let web: http.Server;
let traefik: ChildProcess;
let medidor: ChildProcess;
let puerto = 0;
let salida = '';
const llegadas: string[] = [];

const puertoLibre = () =>
  new Promise<number>((ok) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => ok(p));
    });
  });

const pedir = (metodo: string, ruta: string, cuerpo?: string, mas: Record<string, string> = {}) =>
  new Promise<{ status: number; texto: string; cookie: string }>((ok, mal) => {
    const r = https.request({
      host: '127.0.0.1', port: puerto, method: metodo, path: ruta, servername: 'web.test', rejectUnauthorized: false, agent: false,
      headers: {
        Host: 'web.test', Origin: 'https://web.test', 'Sec-Fetch-Site': 'same-origin', 'User-Agent': CHROME, 'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.77', ...mas, Cookie: `sesion=${SECRETO}${mas.Cookie ? `; ${mas.Cookie}` : ''}`,
      },
    }, (res) => {
      let texto = '';
      res.on('data', (d) => (texto += d));
      res.on('end', () => ok({ status: res.statusCode ?? 0, texto, cookie: res.headers['set-cookie']?.[0] ?? '' }));
    });
    r.on('error', mal);
    r.end(cuerpo);
  });
const enviar = (m: object, cookie = '') => pedir('POST', '/.nubimio/m', JSON.stringify(m), { Cookie: cookie });
const espera = async (listo: () => Promise<boolean>, que: string) => {
  for (let i = 0; i < 150; i++) {
    if (await listo().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Sin respuesta: ${que}\n${salida}`);
};

describe.skipIf(!BIN)('analítica con Traefik y el medidor', () => {
  beforeAll(async () => {
    initDb();
    setSetting('letsencryptEmail', 'ops@acme.es');
    setTraefikAcmeStateForTests({ status: 'ok', email: 'ops@acme.es', checkedAt: Date.now() });
    conf = fs.mkdtempSync(path.join(os.tmpdir(), 'medicion-traefik-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'webs.json'), JSON.stringify({ webs: [WEB] }));
    web = http.createServer((q, r) => { llegadas.push(`${q.method} ${q.url}`); r.end('la web'); }).listen(0, '127.0.0.1');
    await new Promise((ok) => web.once('listening', ok));
    const [pMedidor, pTraefik] = [await puertoLibre(), await puertoLibre()];
    puerto = pTraefik;
    // Lo que publica Skyway, con el certificado propio de Traefik en vez de Let's Encrypt y el medidor en este equipo.
    const publicado = JSON.parse(JSON.stringify(configuracionDeMedicion([WEB])).replaceAll('{"certResolver":"le"}', '{}').replace('http://skyway-medidor:4010', `http://127.0.0.1:${pMedidor}`));
    publicado.http.routers.web = { rule: 'Host(`web.test`)', entryPoints: ['websecure'], service: 'web', tls: {} };
    publicado.http.services.web = { loadBalancer: { servers: [{ url: `http://127.0.0.1:${(web.address() as AddressInfo).port}` }] } };
    fs.writeFileSync(path.join(conf, 'web.yml'), JSON.stringify(publicado));
    traefik = spawn(BIN!, [`--providers.file.directory=${conf}`, `--entrypoints.websecure.address=127.0.0.1:${puerto}`]);
    // Sin nada del entorno salvo lo suyo: arranca sin DATA_DIR, sin Docker y sin secretos.
    medidor = spawn(process.execPath, [path.resolve(__dirname, '../../node_modules/tsx/dist/cli.mjs'), path.resolve(__dirname, '../src/medidor.ts')], {
      env: { PATH: process.env.PATH, MEDICION_DIR: dir, PORT: String(pMedidor), MEDIDOR_PROXY: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    for (const p of [traefik, medidor]) for (const s of [p.stdout!, p.stderr!]) s.on('data', (d) => (salida += d));
    await espera(async () => (await pedir('GET', '/.nubimio/medir.js')).texto.includes('nubimioMedir'), 'medidor');
  }, 40_000);
  afterAll(async () => {
    traefik?.kill();
    medidor?.kill('SIGKILL');
    web?.close();
    closeDb();
    if (conf) fs.rmSync(conf, { recursive: true, force: true });
  });

  it('solo sus rutas llegan al medidor; lo demás, a la web', async () => {
    llegadas.length = 0;
    for (const [m, r] of [['GET', '/'], ['GET', '/.nubimio/m'], ['POST', '/.nubimio/medir.js'], ['GET', '/.nubimio/salud'], ['GET', '/salud'], ['POST', '/.nubimio/m/x'], ['GET', '/.nubimio/p']]) {
      expect((await pedir(m, r)).texto, `${m} ${r}`).toBe('la web');
    }
    expect(llegadas).toHaveLength(7);
    expect((await enviar({ t: 'numero' })).texto).toBe('{"n":null}');
    expect((await pedir('POST', '/.nubimio/m', 'x'.repeat(5000))).status).toBe(413);
    const permiso = (v: string) => pedir('POST', '/.nubimio/p', JSON.stringify({ t: 'si', n: 'b'.repeat(32), v, o: ['externo'] }));
    expect(await permiso('0'.repeat(16))).toEqual({ status: 200, texto: '{"texto":true}', cookie: '' });
    expect((await permiso('x'.repeat(9000))).status).toBe(413);
    expect(llegadas).toHaveLength(7);
  });

  it('una visita aceptada queda guardada, sin IP, sin la sesión de la web y sin nada en los registros', async () => {
    const cookie = (await enviar({ t: 'si', v: '1' })).cookie.split(';')[0];
    expect(cookie).toMatch(/^nubimio_visitante=[0-9a-f]{32}$/);
    const i = 'a'.repeat(18);
    await enviar({ t: 'p', i, r: '/precios', o: 'www.google.com', c: {}, w: 390, l: 'es' }, cookie);
    await enviar({ t: 'a', i, k: 'whatsapp' }, cookie);
    const a = abrirAlmacen(dir);
    const fila = () => a.recorridos.prepare('SELECT entrada, origen, contactos FROM visitas').get();
    await espera(async () => (fila() as { contactos: number } | undefined)?.contactos === 1, 'visita');
    expect(fila()).toEqual({ entrada: '/precios', origen: 'Google', contactos: 1 });
    cerrarAlmacen(a);
    const guardado = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'latin1')).join('');
    for (const mal of [SECRETO, '203.0.113.77', '127.0.0.1']) expect(guardado + salida).not.toContain(mal);
    await enviar({ t: 'no' }, cookie);
  });

  it('se para limpio, y con el medidor parado la web sigue igual', async () => {
    const fin = new Promise((ok) => medidor.once('exit', ok));
    medidor.kill('SIGTERM');
    await fin;
    expect(await pedir('GET', '/').then((r) => r.texto)).toBe('la web');
    expect((await pedir('GET', '/.nubimio/medir.js')).status).toBe(502);
  });
}, 60_000);
