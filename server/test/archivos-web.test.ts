/**
 * Los archivos de la web en manos del cliente: la pantalla del Área
 * (`routes/portalarchivos.ts`) y el SFTP (`sftp.ts`) contra el panel de verdad.
 */
import type { AddressInfo } from 'net';
import { Client, SFTPWrapper, utils } from 'ssh2';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/deploy/deployer', async (o) => ({ ...(await o<object>()), triggerDeploy: vi.fn(() => null) }));

import { listarCopias } from '../src/archivosweb';
import { buildApp } from '../src/app';
import { closeDb, createProject, createService, createUser, createWorkspaceRow, initDb } from '../src/db';
import { cancelarPublicaciones, olvidarFallosDeAcceso, publicacionProgramada } from '../src/sitioacceso';
import { escribirArchivo, leerArchivo, listarSitio, MAX_BYTES_SITIO } from '../src/sitios';
import { crearServidorSftp, leerPropfind, limpiarRuta } from '../src/sftp';
import type { ServiceRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword } from '../src/util';
import { configDeWebSubida } from '../src/webestatica';

let app: FastifyInstance;
let sftpd: ReturnType<typeof crearServidorSftp>;
let puerto = 0;
let clavePortal = '';
let admin: Record<string, string>;
let ws: WorkspaceRow;
let otra: WorkspaceRow;
let owner: UserRow;
let web: ServiceRow;
let ajena: ServiceRow;

const SO = { 'sec-fetch-site': 'same-origin' };
async function pedir(method: any, url: string, headers: Record<string, string>, payload?: any) {
  const r = await app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });
  let json: any = null;
  try {
    json = r.json();
  } catch {
    /* binario */
  }
  return { status: r.statusCode, json, raw: r.body };
}
const como = () => ({ authorization: `Bearer ${clavePortal}`, 'x-portal-user': owner.id });
const A = (p: string, s: ServiceRow = web) => `/api/portal/accounts/${ws.id}/webs/${s.id}${p}`;
const subir = (ruta: string, texto: string) => pedir('PUT', A(`/archivo?path=${encodeURIComponent(ruta)}`), { ...como(), 'content-type': 'application/octet-stream' }, texto);

beforeAll(async () => {
  initDb();
  createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  ws = createWorkspaceRow('Taller Alfa');
  otra = createWorkspaceRow('Bar Beta');
  owner = createUser('duena@alfa.test', hashPassword('secreto123'), 'owner', ws.id);
  const p = createProject('Web Alfa', 'web-alfa', null, ws.id);
  const q = createProject('Web Beta', 'web-beta', null, otra.id);
  web = createService(p.id, 'Web', 'web', 'image', configDeWebSubida({}, []));
  ajena = createService(q.id, 'Web', 'web', 'image', configDeWebSubida({}, []));
  await escribirArchivo(web.id, 'index.html', Buffer.from('<h1>Hola</h1>'), { bytesSitio: MAX_BYTES_SITIO });
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: SO, payload: { email: 'admin@test.local', password: 'secreto123' } });
  admin = { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...SO };
  clavePortal = (await pedir('POST', '/api/portal-admin/keys', admin, { name: 'web' })).json.key;
  sftpd = crearServidorSftp({ panel: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, claveServidor: utils.generateKeyPairSync('ed25519').private });
  await new Promise<void>((ok) => sftpd.listen(0, '127.0.0.1', ok));
  puerto = (sftpd.address() as AddressInfo).port;
});

afterAll(async () => {
  cancelarPublicaciones();
  sftpd.close();
  await app.close();
  closeDb();
});

describe('Área de clientes', () => {
  it('ve sus archivos, pero sin aceptar el aviso no cambia ni crea contraseña', async () => {
    const r = await pedir('GET', A('/archivos'), como());
    expect(r.status, r.raw).toBe(200);
    expect(r.json.entradas.map((e: any) => e.name)).toEqual(['index.html']);
    expect(r.json.aviso.aceptado).toBe(false);
    expect((await subir('a.txt', 'x')).json.code).toBe('risk_not_accepted');
    expect((await pedir('POST', A('/acceso'), como(), {})).status).toBe(409);
    expect((await pedir('POST', A('/eliminar'), como(), { path: 'index.html' })).status).toBe(409);
  });

  it('nunca alcanza la web de otra cuenta', async () => {
    expect((await pedir('GET', A('/archivos', ajena), como())).status).toBe(404);
    expect((await pedir('POST', A('/aceptar', ajena), como(), { acepto: true })).status).toBe(404);
  });

  it('aceptado el aviso: sube, renombra, elimina, descarga y vuelve a la copia anterior', async () => {
    expect((await pedir('POST', A('/aceptar'), como(), { acepto: true })).status).toBe(200);
    expect((await subir('css/estilo.css', 'body{}')).status).toBe(201);
    expect(listarCopias(web.id)).toHaveLength(1);
    expect(publicacionProgramada(web.id)).toBe(true);
    expect((await pedir('GET', A('/archivo?path=css%2Festilo.css'), como())).raw).toBe('body{}');
    expect((await pedir('POST', A('/mover'), como(), { from: 'css/estilo.css', to: 'css/uno.css' })).status).toBe(200);
    expect((await pedir('POST', A('/eliminar'), como(), { path: 'index.html' })).status).toBe(200);
    expect((await subir('../fuera.txt', 'x')).status).toBe(400);
    const [copia] = listarCopias(web.id);
    const r = await pedir('POST', A('/restaurar'), como(), { copia: copia.id });
    expect(r.status, r.raw).toBe(200);
    expect((await listarSitio(web.id)).files.map((f) => f.path)).toEqual(['index.html']);
  });
});

function conectar(username: string, password: string): Promise<{ c: Client; s: SFTPWrapper }> {
  return new Promise((ok, mal) => {
    const c = new Client();
    c.on('ready', () => c.sftp((err, s) => (err ? mal(err) : ok({ c, s })))).on('error', mal);
    c.connect({ host: '127.0.0.1', port: puerto, username, password });
  });
}
const p = <T = void>(f: (cb: (err: any, v?: T) => void) => void): Promise<T> => new Promise((ok, mal) => f((err, v) => (err ? mal(err) : ok(v as T))));

describe('SFTP', () => {
  it('rechaza una contraseña que no vale', async () => {
    olvidarFallosDeAcceso();
    await expect(conectar('web-nadie', 'mala')).rejects.toThrow(/authentication/i);
  });

  it('con la suya, lista, sube, baja, renombra y elimina; revocada, no entra', async () => {
    const acceso = (await pedir('POST', A('/acceso'), como(), {})).json;
    const { c, s } = await conectar(acceso.usuario, acceso.contrasena);
    expect((await p<any[]>((cb) => s.readdir('/', cb))).map((e) => e.filename)).toContain('index.html');
    const grande = Buffer.alloc(300_000, 'a');
    await p((cb) => s.writeFile('/foto.bin', grande, cb));
    expect((await leerArchivo(web.id, 'foto.bin', MAX_BYTES_SITIO)).equals(grande)).toBe(true);
    expect((await p<Buffer>((cb) => s.readFile('/foto.bin', cb))).equals(grande)).toBe(true);
    await p((cb) => s.appendFile('/index.html', '<p>más</p>', cb));
    expect(String(await leerArchivo(web.id, 'index.html', 1000))).toBe('<h1>Hola</h1><p>más</p>');
    await p((cb) => s.mkdir('/img', cb));
    await p((cb) => s.rename('/foto.bin', '/img/foto.bin', cb));
    await expect(p((cb) => s.rmdir('/img', cb))).rejects.toThrow(/vacía/);
    await p((cb) => s.unlink('/img/foto.bin', cb));
    await p((cb) => s.rmdir('/img', cb));
    await expect(p((cb) => s.stat('/../../etc/passwd', cb as never))).rejects.toThrow();
    // Sin consola ni órdenes.
    await expect(p((cb) => c.exec('id', cb as never))).rejects.toThrow();
    await pedir('DELETE', A('/acceso'), como());
    await expect(p((cb) => s.readdir('/', cb as never))).rejects.toThrow();
    c.end();
    await expect(conectar(acceso.usuario, acceso.contrasena)).rejects.toThrow();
  });

  it('la clave del equipo entra, se ve en la lista y se puede cortar', async () => {
    olvidarFallosDeAcceso();
    const cred = (await pedir('POST', `/api/services/${web.id}/site/access-equipo`, admin)).json;
    const { c } = await conectar(cred.username, cred.password);
    c.end();
    const lista = (await pedir('GET', '/api/sitios/accesos', admin)).json;
    expect(lista.accesos.map((a: any) => [a.tipo, a.usuario])).toEqual([['equipo', cred.username]]);
    expect((await pedir('DELETE', `/api/sitios/accesos/${web.id}?tipo=equipo`, admin)).status).toBe(200);
    await expect(conectar(cred.username, cred.password)).rejects.toThrow();
  });
});

it('limpia rutas y lee el listado', () => {
  expect(limpiarRuta('/../../etc//x/')).toBe('etc/x');
  expect(leerPropfind('<D:response><D:displayname>a&amp;b</D:displayname><D:resourcetype><D:collection/></D:resourcetype></D:response>')).toEqual([{ nombre: 'a&b', carpeta: true, tamano: 0, fecha: 0 }]);
});
