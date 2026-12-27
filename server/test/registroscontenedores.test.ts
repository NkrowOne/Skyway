/**
 * Registros de los contenedores: 90 días como máximo (la política de privacidad
 * lo dice) y con tope de tamaño en todos los servicios. El recorte se prueba
 * sobre ficheros como los de Docker; el lanzamiento, con Docker simulado.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const d = vi.hoisted(() => ({
  creado: null as null | { Cmd: string[]; HostConfig: Record<string, unknown> },
  salida: '{"revisados":2,"recortados":1,"bytes":2048,"ilegibles":0,"errores":0}\n',
  codigo: 0,
  borrados: 0,
}));
vi.mock('../src/docker/client', async (importOriginal) => {
  const contenedor = {
    id: 'c1',
    inspect: async () => ({ Image: 'sha256:propia' }),
    start: async () => undefined,
    wait: async () => ({ StatusCode: d.codigo }),
    logs: async () => Buffer.from(d.salida),
    remove: async () => void (d.borrados += 1),
  };
  const falso = {
    getContainer: () => contenedor,
    listContainers: async () => [
      { Id: 'web1', Names: ['/skyway-panaderia'], Labels: {} },
      { Id: 'motor', Names: ['/mailway-mail'], Labels: {} },
      { Id: 'otro', Names: ['/x'], Labels: { 'com.docker.compose.project': 'mailway-mail' } },
      { Id: 'web2', Names: ['/skyway-traefik'], Labels: {} },
    ],
    info: async () => ({ DockerRootDir: '/srv/docker' }),
    createContainer: async (o: typeof d.creado) => ((d.creado = o), contenedor),
  };
  return { ...(await importOriginal<object>()), docker: falso, dockerQuery: falso, dockerAvailable: async () => true };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, getUserByEmail, initDb, insertApiToken, negocioAll } from '../src/db';
import { RUTAS_GESTION } from '../src/gestionauth';
import { randomToken } from '../src/util';
import { contarRegistros, fijarRecorte, registrosContenedoresTick } from '../src/registroscontenedores';
import { recortarFichero, recortarRegistros } from '../src/tools/recortar-registros';

const DIA = 86_400_000;
const AHORA = Date.parse('2027-04-01T00:00:00Z');
const CORTE = AHORA - 90 * DIA;
const linea = (dias: number, texto: string) => `${JSON.stringify({ log: `${texto}\n`, stream: 'stdout', time: new Date(AHORA - dias * DIA).toISOString() })}\n`;

let dir = '';
beforeAll(() => {
  initDb();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registros-'));
});
afterAll(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fichero(nombre: string, contenido: string): string {
  const ruta = path.join(dir, nombre);
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, contenido);
  return ruta;
}

/** El contenido sin el relleno de espacios del principio (Docker también lo ignora). */
const leido = (ruta: string) => fs.readFileSync(ruta, 'utf8').trimStart();

describe('recortar un fichero', () => {
  it('borra solo lo anterior a 90 días y quien lo tiene abierto sigue escribiendo en él', () => {
    const ruta = fichero('uno.log', linea(200, 'vieja 203.0.113.7') + linea(91, 'caducada') + linea(89, 'vigente') + linea(0, 'hoy ñ'));
    const daemon = fs.openSync(ruta, 'a'); // como Docker: O_APPEND
    const { ino: inodo, size: tamano } = fs.statSync(ruta);
    expect(recortarFichero(ruta, CORTE).bytes).toBeGreaterThan(0);
    // El daemon guarda por dónde va: si el fichero encoge, «docker logs» se bloquea.
    expect(fs.statSync(ruta).size).toBe(tamano);
    fs.writeSync(daemon, linea(0, 'después'));
    fs.closeSync(daemon);
    expect(leido(ruta)).toBe(linea(89, 'vigente') + linea(0, 'hoy ñ') + linea(0, 'después'));
    expect(fs.statSync(ruta).ino).toBe(inodo);
  });

  it('no se pierde ni se desordena ninguna línea escrita mientras se recorta', async () => {
    const viejas = Array.from({ length: 20_000 }, (_, i) => linea(120, `vieja ${i} ${'x'.repeat(300)}`)).join('');
    const ruta = fichero('concurrente.log', viejas);
    // Otro proceso añade líneas sin parar, como el daemon.
    const escritor = spawn(process.execPath, [
      '-e',
      `const fs=require('fs');const fd=fs.openSync(process.argv[1],'a');console.log('ya');const fin=Date.now()+1200;let i=0;
       while(Date.now()<fin){fs.writeSync(fd,JSON.stringify({log:'n'+i+++'\\n',stream:'stdout',time:'2027-03-31T00:00:00Z'})+'\\n')}
       console.log(i)`,
      ruta,
    ]);
    let salida = '';
    escritor.stdout.on('data', (x) => (salida += x));
    await once(escritor.stdout, 'data');
    let bytes = 0;
    for (let n = 0; n < 5; n++) bytes += recortarFichero(ruta, CORTE).bytes;
    expect(escritor.exitCode).toBeNull(); // seguía escribiendo
    await once(escritor, 'close');
    expect(bytes).toBe(Buffer.byteLength(viejas));
    const lineas = leido(ruta).trimEnd().split('\n');
    const escritas = Number(salida.trim().split('\n').pop());
    expect(lineas.length).toBe(escritas);
    expect(lineas.every((l, i) => JSON.parse(l).log === `n${i}\n`)).toBe(true);
  });

  it('con todo vigente no lo toca; con todo caducado lo deja en blanco (el rotado se borra)', () => {
    const vigente = fichero('vigente.log', linea(10, 'a') + linea(1, 'b'));
    expect(recortarFichero(vigente, CORTE).bytes).toBe(0);
    const caducado = fichero('caducado.log', linea(300, 'a') + linea(200, 'b'));
    recortarFichero(caducado, CORTE);
    expect(leido(caducado)).toBe('');
    fs.appendFileSync(caducado, linea(0, 'nueva'));
    expect(recortarFichero(caducado, CORTE)).toEqual({ bytes: 0, ilegible: false });
    const rotado = fichero('caducado.log.1', linea(300, 'a') + linea(200, 'b'));
    recortarFichero(rotado, CORTE, 'recortar', true);
    expect(fs.existsSync(rotado)).toBe(false);
  });

  it('ficheros de varios MB, con las líneas partidas entre lecturas: otro día solo cuenta lo nuevo', () => {
    const relleno = 'x'.repeat(700);
    const viejas = Array.from({ length: 4000 }, (_, i) => linea(120, `${i} ${relleno}`)).join('');
    const nuevas = Array.from({ length: 4000 }, (_, i) => linea(5, `${i} ${relleno}`)).join('');
    const ruta = fichero('grande.log', viejas + nuevas);
    recortarFichero(ruta, CORTE);
    expect(leido(ruta) === nuevas).toBe(true);
    expect(fs.statSync(ruta).size).toBe(Buffer.byteLength(viejas + nuevas));
    expect(recortarFichero(ruta, CORTE)).toEqual({ bytes: 0, ilegible: false });
    expect(recortarFichero(ruta, CORTE + 90 * DIA).bytes).toBe(Buffer.byteLength(nuevas));
    expect(leido(ruta)).toBe('');
  });

  it('una línea ilegible se conserva, con todo lo posterior, y se avisa', () => {
    const cola = `{"log":"cortada\n${linea(120, 'tras la ilegible')}${linea(1, 'hoy')}`;
    const ruta = fichero('ilegible.log', linea(200, 'vieja') + cola);
    expect(recortarFichero(ruta, CORTE).ilegible).toBe(true);
    expect(leido(ruta)).toBe(cola);
  });

  it('contar no cambia nada', () => {
    const texto = linea(200, 'vieja') + linea(1, 'hoy');
    const ruta = fichero('contar.log', texto);
    expect(recortarFichero(ruta, CORTE, 'contar').bytes).toBe(Buffer.byteLength(linea(200, 'vieja')));
    expect(fs.readFileSync(ruta, 'utf8')).toBe(texto);
  });
});

it('solo abre los registros de los contenedores pedidos: ni la configuración, ni enlaces, ni otros', () => {
  const raiz = path.join(dir, 'containers');
  const [a, b, otro, enlazado] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(64));
  const vieja = linea(500, 'x');
  fichero(`containers/${a}/${a}-json.log`, linea(1, 'hoy'));
  fichero(`containers/${a}/${a}-json.log.1`, linea(100, 'vieja') + linea(80, 'vale'));
  const gz = fichero(`containers/${b}/${b}-json.log.2.gz`, 'comprimido');
  fs.utimesSync(gz, new Date(CORTE - DIA), new Date(CORTE - DIA));
  const intactos = [
    fichero(`containers/${b}/config.v2.json`, vieja),
    fichero(`containers/${b}/${a}-json.log`, vieja),
    fichero(`containers/${otro}/${otro}-json.log`, vieja),
    fichero('fuera.log', vieja),
  ];
  fs.symlinkSync(intactos[3], path.join(raiz, b, `${b}-json.log`));
  fs.symlinkSync(path.join(raiz, otro), path.join(raiz, enlazado));
  expect(() => recortarFichero(path.join(raiz, b, `${b}-json.log`), CORTE)).toThrow(/ELOOP/);
  expect(recortarRegistros(raiz, CORTE, [a, b, enlazado, '../fuera', 'e'.repeat(64)])).toMatchObject({ revisados: 3, recortados: 2, errores: 2 });
  expect(leido(path.join(raiz, a, `${a}-json.log.1`))).toBe(linea(80, 'vale'));
  expect(fs.existsSync(gz)).toBe(false);
  for (const f of intactos) expect(fs.readFileSync(f, 'utf8')).toBe(vieja);
});

describe('la tarea diaria', () => {
  beforeEach(() => {
    d.creado = null;
    d.borrados = 0;
  });

  it('apagada por defecto', async () => {
    expect(await registrosContenedoresTick(AHORA)).toBeNull();
    expect(d.creado).toBeNull();
  });

  it('contar no necesita activarla y monta la carpeta de solo lectura', async () => {
    expect(await contarRegistros(AHORA)).toMatchObject({ recortados: 1, excluidos: 2 });
    expect(d.creado!.Cmd[2]).toBe('contar');
    expect(d.creado!.HostConfig.Binds).toEqual(['/srv/docker/containers:/registros:ro']);
    fijarRecorte(true);
  });

  it('activada, lanza la propia imagen sin red ni permisos, con una sola carpeta y sin los contenedores de Mailway, una vez al día', async () => {
    expect(await registrosContenedoresTick(AHORA)).toMatchObject({ recortados: 1 });
    expect(d.creado).toMatchObject({
      Image: 'sha256:propia',
      Cmd: ['node', 'server/dist/tools/recortar-registros.js', 'recortar', '/registros', String(CORTE), 'web1', 'web2'],
      HostConfig: { NetworkMode: 'none', Binds: ['/srv/docker/containers:/registros'], ReadonlyRootfs: true, CapDrop: ['ALL'] },
    });
    expect(d.borrados).toBe(2); // el resto de antes y el de ahora
    d.creado = null;
    expect(await registrosContenedoresTick(AHORA + DIA - 1)).toBeNull();
    expect(d.creado).toBeNull();
  });

  it('si falla, avisa, limpia y lo reintenta en una hora; al ir bien, el aviso se cierra', async () => {
    const abiertas = () => negocioAll("SELECT id FROM alerts WHERE type = 'registros_contenedores' AND resolved_at IS NULL").length;
    d.codigo = 1;
    d.salida = 'EACCES';
    expect(await registrosContenedoresTick(AHORA + 2 * DIA)).toBeNull();
    expect(abiertas()).toBe(1);
    expect(d.borrados).toBe(2);
    d.codigo = 0;
    d.salida = '{"revisados":2,"recortados":0,"bytes":0,"ilegibles":0,"errores":0}\n';
    expect(await registrosContenedoresTick(AHORA + 2 * DIA + 60 * 60_000)).toMatchObject({ recortados: 0 });
    expect(abiertas()).toBe(0);
  });
});

it('un token del administrador lo consulta; activarlo o desactivarlo, solo la sesión del navegador', async () => {
  const app = buildApp();
  await app.ready();
  const mismo = { 'sec-fetch-site': 'same-origin' };
  const alta = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: mismo });
  const cookie = String(alta.headers['set-cookie']).split(';')[0];
  const token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: getUserByEmail('admin@example.com')!.id, name: 'x', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  const url = '/api/system/registros';
  for (const headers of [{}, { authorization: `Bearer ${token}` }]) {
    expect((await app.inject({ method: 'PUT', url, payload: { activo: false }, headers })).statusCode).toBeGreaterThanOrEqual(401);
  }
  expect((await app.inject({ method: 'POST', url: `${url}/contar` })).statusCode).toBe(401);
  expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
  expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } })).json()).toMatchObject({ activo: true });
  expect((await app.inject({ method: 'GET', url, headers: { cookie } })).json()).toMatchObject({ activo: true, dias: 90 });
  expect((await app.inject({ method: 'PUT', url, payload: { activo: false }, headers: { cookie, ...mismo } })).json().activo).toBe(false);
  expect([...RUTAS_GESTION].some((r) => r.includes('/system/registros'))).toBe(false);
  await app.close();
});

it('todos los servicios del compose llevan el tope de tamaño', () => {
  const texto = fs.readFileSync(path.resolve(__dirname, '../../docker-compose.yml'), 'utf8');
  const servicios = texto.split(/^services:\n/m)[1].split(/^\S/m)[0].split(/^(?= {2}[a-z][\w-]*:\s*$)/m).filter((b) => /^ {2}[a-z]/.test(b));
  expect(servicios.length).toBeGreaterThanOrEqual(2);
  for (const s of servicios) expect(s, s.split('\n')[0]).toMatch(/^ {4}logging: \*registros$/m);
  expect(texto).toMatch(/max-size: 10m\n\s+max-file: "3"/);
});
