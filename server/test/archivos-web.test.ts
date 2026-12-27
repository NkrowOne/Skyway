/**
 * Los archivos de la web en manos del cliente: la pantalla del Área
 * (`routes/portalarchivos.ts`) y el SFTP (`sftp.ts`) contra el panel de verdad.
 */
import type { AddressInfo } from 'net';
import { Client, SFTPWrapper, utils } from 'ssh2';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/deploy/deployer', async (o) => ({ ...(await o<object>()), triggerDeploy: vi.fn(() => null) }));
vi.mock('../src/brandmail', async (o) => ({ ...(await o<object>()), sendBrandMail: vi.fn(async () => ({ ok: true })) }));

import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import { Readable } from 'stream';
import { copiasSobrantes, limpiarCopiasDeWebsAMedias, listarCopias } from '../src/archivosweb';
import { buildApp } from '../src/app';
import { getPortalSettings, savePortalSettings, sendBrandMail } from '../src/brandmail';
import { config } from '../src/config';
import {
  closeDb,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  deleteUser,
  getService,
  getSiteAccess,
  initDb,
  negocioRun,
  setProjectWorkspace,
  updateService,
  updateUserPassword,
} from '../src/db';
import { establecerIpsSftp } from '../src/proxyconfianza';
import { Temporal } from '../src/sftp';
import { cancelarPublicaciones, olvidarFallosDeAcceso, publicacionProgramada } from '../src/sitioacceso';
import { conZipRecibido, escribirArchivo, leerArchivo, listarSitio, MAX_BYTES_SITIO } from '../src/sitios';
import { crc32 } from 'zlib';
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
let claves: { private: string; public: string };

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
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', selfService: { files: true } });
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: SO, payload: { email: 'admin@test.local', password: 'secreto123' } });
  admin = { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...SO };
  clavePortal = (await pedir('POST', '/api/portal-admin/keys', admin, { name: 'web' })).json.key;
  claves = utils.generateKeyPairSync('ed25519');
  sftpd = crearServidorSftp({ panel: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, claveServidor: claves.private });
  await new Promise<void>((ok) => sftpd.listen(0, '127.0.0.1', ok));
  puerto = (sftpd.address() as AddressInfo).port;
  process.env.SKYWAY_SFTP_INTERNO = `127.0.0.1:${puerto}`;
});

afterAll(async () => {
  cancelarPublicaciones();
  sftpd.close();
  await app.close();
  closeDb();
});

describe('Área de clientes', () => {
  it('ve sus archivos, pero sin aceptar el aviso no cambia ni crea contraseña', async () => {
    const r = await pedir('GET', A('/arbol'), como());
    expect(r.status, r.raw).toBe(200);
    expect(r.json.archivos.map((f: any) => f[0])).toEqual(['index.html']);
    expect(r.json.aviso.aceptado).toBe(false);
    expect((await subir('a.txt', 'x')).json.code).toBe('risk_not_accepted');
    expect((await pedir('POST', A('/acceso'), como(), {})).status).toBe(409);
    expect((await pedir('POST', A('/eliminar'), como(), { paths: ['index.html'] })).status).toBe(409);
  });

  it('nunca alcanza la web de otra cuenta', async () => {
    expect((await pedir('GET', A('/arbol', ajena), como())).status).toBe(404);
    expect((await pedir('POST', A('/aceptar', ajena), como(), { acepto: true })).status).toBe(404);
  });

  it('aceptado el aviso: sube, renombra, elimina, descarga y vuelve a la copia anterior', async () => {
    expect((await pedir('POST', A('/aceptar'), como(), { acepto: true })).status).toBe(200);
    expect((await subir('css/estilo.css', 'body{}')).status).toBe(201);
    expect(listarCopias(web.id)).toHaveLength(1);
    expect(publicacionProgramada(web.id)).toBe(true);
    expect((await pedir('GET', A('/archivo?path=css%2Festilo.css'), como())).raw).toBe('body{}');
    expect((await pedir('POST', A('/mover'), como(), { items: [{ from: 'css/estilo.css', to: 'css/uno.css' }] })).status).toBe(200);
    expect((await pedir('POST', A('/eliminar'), como(), { paths: ['index.html'] })).status).toBe(200);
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

// ---------- lo que pidió Ciberseguridad (27-12) ----------

/** Un ZIP sin comprimir, como el que monta el Área para subir varios archivos. */
function zip(archivos: Record<string, string>): Buffer {
  const partes: Buffer[] = [];
  const indice: Buffer[] = [];
  let desde = 0;
  for (const [nombre, texto] of Object.entries(archivos)) {
    const n = Buffer.from(nombre);
    const datos = Buffer.from(texto);
    const crc = crc32(datos);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(datos.length, 18);
    local.writeUInt32LE(datos.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(datos.length, 20);
    central.writeUInt32LE(datos.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(desde, 42);
    partes.push(local, n, datos);
    indice.push(central, n);
    desde += 30 + n.length + datos.length;
  }
  const cd = Buffer.concat(indice);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(Object.keys(archivos).length, 8);
  fin.writeUInt16LE(Object.keys(archivos).length, 10);
  fin.writeUInt32LE(cd.length, 12);
  fin.writeUInt32LE(desde, 16);
  return Buffer.concat([...partes, cd, fin]);
}

const basic = (u: string, c: string) => ({ authorization: `Basic ${Buffer.from(`${u}:${c}`).toString('base64')}` });
const leer = async (s: ServiceRow, ruta: string) => String(await leerArchivo(s.id, ruta, 100_000));
const rutas = async (s: ServiceRow) => (await listarSitio(s.id)).files.map((f) => f.path).sort();

/** Una web montada por el alta: con sus textos legales, de una cuenta propia y con la contraseña creada. */
async function webMontada(slug: string) {
  const cuenta = createWorkspaceRow(`Cuenta ${slug}`);
  const duena = createUser(`duena@${slug}.test`, hashPassword('secreto123'), 'owner', cuenta.id);
  const proyecto = createProject(`Web ${slug}`, `web-${slug}`, null, cuenta.id);
  const servicio = createService(proyecto.id, 'Web', 'web', 'image', configDeWebSubida({}, []));
  for (const [ruta, texto] of [['index.html', 'inicio'], ['aviso-legal.html', 'AVISO'], ['cookies.html', 'COOKIES']]) {
    await escribirArchivo(servicio.id, ruta, Buffer.from(texto), { bytesSitio: MAX_BYTES_SITIO });
  }
  negocioRun(
    "INSERT INTO altas_web (id, workspace_id, quote_id, negocio, token_hash, servicio_id, created_at, updated_at) VALUES (?, ?, ?, 'N', ?, ?, 0, 0)",
    `alta-${slug}`, cuenta.id, `q-${slug}`, `h-${slug}`, servicio.id,
  );
  const portal = { authorization: `Bearer ${clavePortal}`, 'x-portal-user': duena.id };
  const api = (p: string) => `/api/portal/accounts/${cuenta.id}/webs/${servicio.id}${p}`;
  expect((await pedir('POST', api('/aceptar'), portal, { acepto: true })).status).toBe(200);
  const acceso = (await pedir('POST', api('/acceso'), portal, {})).json as { usuario: string; contrasena: string };
  return { cuenta, duena, proyecto, servicio, portal, api, acceso };
}

const desplegarZip = (acceso: { usuario: string; contrasena: string }, contenido: Buffer, merge = false) =>
  pedir('POST', `/api/hosting/deploy${merge ? '?merge=1' : ''}`, { ...basic(acceso.usuario, acceso.contrasena), 'content-type': 'application/zip' }, contenido);

async function sesionDe(email: string) {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: SO, payload: { email, password: 'secreto123' } });
  return { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...SO };
}

describe('textos legales: ninguna vía los cambia', () => {
  it('publicar un ZIP con la contraseña del cliente guarda copia y los conserva (sustituir y añadir)', async () => {
    const m = await webMontada('zip');
    let r = await desplegarZip(m.acceso, zip({ 'index.html': 'nuevo', 'AVISO-LEGAL.html': 'falso' }));
    expect(r.status, r.raw).toBe(201);
    expect(await rutas(m.servicio)).toEqual(['aviso-legal.html', 'cookies.html', 'index.html']);
    expect(await leer(m.servicio, 'aviso-legal.html')).toBe('AVISO');
    expect(listarCopias(m.servicio.id).length).toBeGreaterThan(0);
    r = await desplegarZip(m.acceso, zip({ 'cookies.html': 'falso', 'otra.html': 'x' }), true);
    expect(r.status, r.raw).toBe(201);
    expect(await leer(m.servicio, 'cookies.html')).toBe('COOKIES');
    expect(await leer(m.servicio, 'otra.html')).toBe('x');
  });

  it('volver a una copia no devuelve textos legales antiguos', async () => {
    const m = await webMontada('copia');
    expect((await pedir('PUT', m.api('/archivo?path=a.txt'), { ...m.portal, 'content-type': 'text/plain' }, 'a')).status).toBe(201);
    const [copia] = listarCopias(m.servicio.id);
    // Nubimio actualiza el aviso después de la copia.
    await escribirArchivo(m.servicio.id, 'aviso-legal.html', Buffer.from('AVISO 2'), { bytesSitio: MAX_BYTES_SITIO });
    expect((await pedir('POST', m.api('/restaurar'), m.portal, { copia: copia.id })).status).toBe(200);
    expect(await leer(m.servicio, 'aviso-legal.html')).toBe('AVISO 2');
    expect(await rutas(m.servicio)).not.toContain('a.txt');
  });

  it('ni por WebDAV (tampoco creando una carpeta o un bloqueo), ni por el Área, ni por el panel del propietario', async () => {
    const m = await webMontada('vias');
    const dav = basic(m.acceso.usuario, m.acceso.contrasena);
    for (const [metodo, url] of [['PUT', '/dav/aviso-legal.html'], ['DELETE', '/dav/cookies.html'], ['MKCOL', '/dav/aviso-cookies.js'], ['LOCK', '/dav/Aviso-Cookies.js']] as const) {
      expect((await pedir(metodo, url, dav)).status, `${metodo} ${url}`).toBe(403);
    }
    expect((await pedir('POST', m.api('/carpeta'), m.portal, { path: 'aviso-cookies.js' })).status).toBe(403);
    expect((await pedir('POST', m.api('/copiar'), m.portal, { items: [{ from: 'index.html', to: 'cookies.html' }], sobrescribir: true })).status).toBe(403);
    expect((await pedir('POST', m.api('/lote'), { ...m.portal, 'content-type': 'application/zip' }, zip({ 'aviso-legal.html': 'falso' }))).status).toBe(403);
    const panel = await sesionDe(m.duena.email);
    expect((await pedir('POST', `/api/services/${m.servicio.id}/site/delete`, panel, { paths: ['aviso-legal.html'] })).status).toBe(403);
    expect((await pedir('PUT', `/api/services/${m.servicio.id}/site/files?path=cookies.html`, { ...panel, 'content-type': 'application/octet-stream' }, 'x')).status).toBe(403);
    expect((await pedir('POST', `/api/services/${m.servicio.id}/site/zip?replace=1`, { ...panel, 'content-type': 'application/zip' }, zip({ 'index.html': 'z' }))).status).toBe(201);
    expect(await leer(m.servicio, 'aviso-legal.html')).toBe('AVISO');
    expect(await leer(m.servicio, 'cookies.html')).toBe('COOKIES');
  });
});

describe('la contraseña deja de servir cuando cambia quién puede entrar', () => {
  const entra = async (a: { usuario: string; contrasena: string }) => (await pedir('PROPFIND', '/dav/', { ...basic(a.usuario, a.contrasena), depth: '0' })).status;

  it('al cambiar la contraseña del propietario, al quitar a la persona y al pasar el proyecto a otra cuenta', async () => {
    olvidarFallosDeAcceso();
    const uno = await webMontada('clave');
    expect(await entra(uno.acceso)).toBe(207);
    updateUserPassword(uno.duena.id, hashPassword('otra-secreta-1'));
    expect(await entra(uno.acceso)).toBe(401);
    expect(getSiteAccess(uno.servicio.id)).toBeUndefined();

    const dos = await webMontada('baja');
    deleteUser(dos.duena.id);
    expect(await entra(dos.acceso)).toBe(401);

    const tres = await webMontada('traspaso');
    setProjectWorkspace(tres.proyecto.id, otra.id, null);
    expect(await entra(tres.acceso)).toBe(401);
    olvidarFallosDeAcceso();
  });

  it('crearla o cambiarla avisa por correo al propietario', async () => {
    vi.mocked(sendBrandMail).mockClear();
    const m = await webMontada('aviso');
    await pedir('POST', m.api('/acceso'), m.portal, {});
    const enviados = vi.mocked(sendBrandMail).mock.calls.map(([x]) => [x.to, x.subject]);
    expect(enviados).toEqual([
      [m.duena.email, 'Contraseña de SFTP creada: Web'],
      [m.duena.email, 'Contraseña de SFTP cambiada: Web'],
    ]);
  });
});

it('una cuenta cortada por impago no cambia archivos ni crea contraseñas, por ninguna vía', async () => {
  olvidarFallosDeAcceso();
  const m = await webMontada('impago');
  negocioRun("INSERT INTO cortes_impago (workspace_id, objetivo, motivo, created_at, updated_at) VALUES (?, 'suspendido', 'impago', 0, 0)", m.cuenta.id);
  for (const r of [
    await pedir('PUT', m.api('/archivo?path=a.txt'), { ...m.portal, 'content-type': 'text/plain' }, 'a'),
    await pedir('POST', m.api('/acceso'), m.portal, {}),
    await pedir('POST', m.api('/eliminar'), m.portal, { paths: ['index.html'] }),
  ]) expect(r.status, r.raw).toBe(409);
  expect((await pedir('PUT', '/dav/a.txt', basic(m.acceso.usuario, m.acceso.contrasena), 'a')).status).toBe(403);
  expect((await desplegarZip(m.acceso, zip({ 'index.html': 'z' }))).status).toBe(403);
  const panel = await sesionDe(m.duena.email);
  expect((await pedir('POST', `/api/services/${m.servicio.id}/site/access`, panel, { acepto: true })).status).toBe(403);
  expect((await pedir('POST', `/api/services/${m.servicio.id}/site/mkdir`, panel, { path: 'x' })).status).toBe(403);
  // Leer y llevarse sus archivos, sí.
  expect((await pedir('GET', m.api('/archivo?path=index.html'), m.portal)).raw).toBe('inicio');
});

describe('copias: tope de disco', () => {
  it('guarda las últimas y una por día, sin pasar del tope', () => {
    const dia = 86_400_000;
    const copias = Array.from({ length: 40 }, (_, i) => ({ id: String(i), fecha: 100 * dia - i * (dia / 4), bytes: 100 }));
    const quedan = copias.filter((c) => !copiasSobrantes(copias, 1_000_000).some((s) => s.id === c.id));
    expect(quedan).toHaveLength(12);
    const conTope = copias.filter((c) => !copiasSobrantes(copias, 350).some((s) => s.id === c.id));
    expect(conTope.map((c) => c.id)).toEqual(['0', '1', '2']);
    // La más nueva se guarda aunque sola pase del tope.
    expect(copiasSobrantes(copias, 1)).toHaveLength(39);
  });

  it('sin sitio en el disco no se cambia nada', async () => {
    const m = await webMontada('disco');
    process.env.SKYWAY_COPIAS_RESERVA = String(Number.MAX_SAFE_INTEGER);
    try {
      const r = await pedir('PUT', m.api('/archivo?path=a.txt'), { ...m.portal, 'content-type': 'text/plain' }, 'a');
      expect(r.status, r.raw).toBe(503);
      expect(await rutas(m.servicio)).not.toContain('a.txt');
    } finally {
      delete process.env.SKYWAY_COPIAS_RESERVA;
    }
  });

  it('restaurar tiene un tope por hora y al arrancar se limpia lo que quedó a medias', async () => {
    const m = await webMontada('tope');
    await pedir('PUT', m.api('/archivo?path=a.txt'), { ...m.portal, 'content-type': 'text/plain' }, 'a');
    const estados: number[] = [];
    for (let i = 0; i < 6; i += 1) estados.push((await pedir('POST', m.api('/restaurar'), m.portal, { copia: listarCopias(m.servicio.id)[0].id })).status);
    expect(estados).toEqual([200, 200, 200, 200, 200, 429]);
    const dir = path.join(config.dataDir, 'sites', m.servicio.id, 'copias');
    fs.writeFileSync(path.join(dir, '1.parcial'), 'x');
    fs.writeFileSync(path.join(dir, '1700000000000.zip.restaurando'), 'x');
    limpiarCopiasDeWebsAMedias();
    expect(fs.readdirSync(dir).filter((n) => !n.endsWith('.zip'))).toEqual([]);
  });
});

describe('SFTP: que uno no tumbe a todos', () => {
  const crear = (opciones: { esperaEntradaMs?: number; maxEnCola?: number } = {}) => {
    const servidor = crearServidorSftp({ panel: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, claveServidor: claves.private, ...opciones });
    return new Promise<{ servidor: typeof servidor; puerto: number }>((ok) => servidor.listen(0, '127.0.0.1', () => ok({ servidor, puerto: (servidor.address() as AddressInfo).port })));
  };
  const cerrada = (s: net.Socket) => new Promise<void>((ok) => (s.destroyed ? ok() : s.once('close', () => ok()).resume()));

  it('cada web tiene su parte de /tmp y el espacio se devuelve', () => {
    const t = new Temporal(100, 60);
    expect(t.reservar('a', 60)).toBe(true);
    expect(t.reservar('a', 1)).toBe(false);
    expect(t.reservar('b', 40)).toBe(true);
    expect(t.reservar('c', 1)).toBe(false);
    t.liberar('a', 60);
    expect(t.reservar('c', 60)).toBe(true);
  });

  it('si no se puede bajar el archivo al abrirlo, el espacio reservado se libera', async () => {
    olvidarFallosDeAcceso();
    const m = await webMontada('baja-sftp');
    const { c, s } = await conectar(m.acceso.usuario, m.acceso.contrasena);
    const original = globalThis.fetch;
    const espia = vi.spyOn(globalThis, 'fetch').mockImplementation((entrada, init) => (init?.method === 'GET' ? Promise.reject(new Error('corte')) : original(entrada, init)));
    try {
      await expect(p((cb) => s.appendFile('/index.html', 'x', cb))).rejects.toThrow();
    } finally {
      espia.mockRestore();
    }
    expect((sftpd as unknown as { temporal: Temporal }).temporal.usado).toBe(0);
    c.end();
  });

  it('las conexiones que no se identifican se cierran y tienen tope por IP', async () => {
    const { servidor, puerto: otro } = await crear({ esperaEntradaMs: 300 });
    const abrir = () => new Promise<net.Socket>((ok) => { const s = net.connect(otro, '127.0.0.1', () => ok(s)); s.on('error', () => undefined); });
    const sockets = [];
    for (let i = 0; i < 8; i += 1) sockets.push(await abrir());
    const antes = Date.now();
    await cerrada(await abrir());
    expect(Date.now() - antes).toBeLessThan(250);
    await Promise.all(sockets.map(cerrada));
    servidor.close();
  });

  it('no ofrece compresión, admite un solo canal SFTP y corta a quien no espera respuesta', async () => {
    olvidarFallosDeAcceso();
    const m = await webMontada('topes');
    const { servidor, puerto: otro } = await crear({ maxEnCola: 5 });
    const datos = { host: '127.0.0.1', port: otro, username: m.acceso.usuario, password: m.acceso.contrasena };
    await expect(
      new Promise<void>((ok, mal) => {
        const c = new Client();
        c.on('ready', () => ok()).on('error', mal).connect({ ...datos, algorithms: { compress: ['zlib@openssh.com'] } });
      }),
    ).rejects.toThrow(/compression|handshake|algorithm/i);
    const c = new Client();
    await new Promise<void>((ok, mal) => c.on('ready', () => ok()).on('error', mal).connect(datos));
    const s = await new Promise<SFTPWrapper>((ok, mal) => c.sftp((err, w) => (err ? mal(err) : ok(w))));
    await expect(new Promise((ok, mal) => c.sftp((err, w) => (err ? mal(err) : ok(w))))).rejects.toThrow();
    const cortado = new Promise<void>((ok) => c.once('close', () => ok()));
    for (let i = 0; i < 50; i += 1) s.stat('/index.html', () => undefined);
    await cortado;
    servidor.close();
  });
});

it('desde la pasarela SFTP solo se puede llamar a /dav', async () => {
  establecerIpsSftp(['10.9.9.9']);
  try {
    expect((await app.inject({ method: 'GET', url: '/api/health', remoteAddress: '10.9.9.9' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '10.9.9.9', payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/dav/', remoteAddress: '10.9.9.9' })).statusCode).toBe(401);
  } finally {
    establecerIpsSftp([]);
  }
});

it('un token no crea la contraseña de un cliente, y en el panel el cliente acepta antes el aviso', async () => {
  const token = (await pedir('POST', '/api/tokens', admin, { name: 'ci' })).json.token as string;
  const r = await pedir('POST', `/api/services/${web.id}/site/access`, { authorization: `Bearer ${token}` }, {});
  expect(r.status, r.raw).toBe(403);
  const m = await webMontada('panel');
  negocioRun('DELETE FROM site_access_aceptaciones WHERE service_id = ?', m.servicio.id);
  const panel = await sesionDe(m.duena.email);
  expect((await pedir('POST', `/api/services/${m.servicio.id}/site/access`, panel, {})).json.code).toBe('risk_not_accepted');
  expect((await pedir('POST', `/api/services/${m.servicio.id}/site/access`, panel, { acepto: true })).status).toBe(200);
});

it('apagado de fábrica: ni el Área ni SFTP con la contraseña del cliente', async () => {
  olvidarFallosDeAcceso();
  const m = await webMontada('apagado');
  const antes = getPortalSettings().selfService.files;
  savePortalSettings({ selfService: { files: false } });
  try {
    expect((await pedir('GET', m.api('/arbol'), m.portal)).json.code).toBe('self_service_disabled');
    expect((await pedir('POST', m.api('/acceso'), m.portal, {})).status).toBe(403);
    await expect(conectar(m.acceso.usuario, m.acceso.contrasena)).rejects.toThrow();
    // Cortar el acceso sigue disponible.
    expect((await pedir('DELETE', m.api('/acceso'), m.portal)).status).toBe(200);
  } finally {
    savePortalSettings({ selfService: { files: antes } });
  }
});

it('en una dirección de Nubimio el cliente no cambia archivos', async () => {
  olvidarFallosDeAcceso();
  const m = await webMontada('marca');
  updateService(m.servicio.id, m.servicio.name, { ...m.servicio.config, domains: ['negocio.nubimio.test'] } as never);
  expect((await pedir('GET', m.api('/arbol'), m.portal)).json.code).toBe('brand_address');
  expect((await desplegarZip(m.acceso, zip({ 'index.html': 'z' }))).status).toBe(403);
  await expect(conectar(m.acceso.usuario, m.acceso.contrasena)).rejects.toThrow();
});

it('el Área enseña la huella del servidor SFTP', async () => {
  const r = await pedir('GET', A('/arbol?entradas=0'), como());
  const clave = utils.parseKey(claves.public);
  if (clave instanceof Error) throw clave;
  expect(r.json.sftp.huella).toBe(`SHA256:${createHash('sha256').update((clave as { getPublicSSH(): Buffer }).getPublicSSH()).digest('base64').replace(/=+$/, '')}`);
});

it('varios archivos de una vez: en su carpeta, sin pisar carpetas; mover, copiar y bajar en un ZIP', async () => {
  const m = await webMontada('lote');
  const lote = (carpeta: string, archivos: Record<string, string>) =>
    pedir('POST', m.api(`/lote?carpeta=${carpeta}`), { ...m.portal, 'content-type': 'application/zip' }, zip(archivos));
  expect((await lote('img', { 'fotos/a.jpg': 'a', 'fotos/b.jpg': 'b' })).status).toBe(201);
  expect(await rutas(m.servicio)).toContain('img/fotos/a.jpg');
  expect((await lote('', { img: 'x' })).status).toBe(409);
  expect((await lote('', { '../fuera': 'x' })).status).toBe(400);
  expect((await pedir('POST', m.api('/copiar'), m.portal, { items: [{ from: 'img/fotos', to: 'img/copia' }] })).status).toBe(200);
  expect((await pedir('POST', m.api('/mover'), m.portal, { items: [{ from: 'img/fotos/a.jpg', to: 'img/copia/a.jpg' }] })).status).toBe(409);
  expect((await pedir('POST', m.api('/mover'), m.portal, { items: [{ from: 'img/fotos/a.jpg', to: 'a.jpg' }] })).status).toBe(200);
  const r = await app.inject({ method: 'GET', url: m.api('/zip?path=img%2Fcopia&base=img'), headers: m.portal });
  expect(r.statusCode).toBe(200);
  expect(r.rawPayload.toString('latin1')).toContain('copia/b.jpg');
  expect(r.rawPayload.toString('latin1')).not.toContain('index.html');
});

it('la librería SSH va fijada a una versión exacta', () => {
  expect(JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).dependencies.ssh2).toBe('1.17.0');
});

describe('un cliente no puede llenar el disco ni la memoria', () => {
  const MB = 1024 * 1024;
  /** Una web montada con un tope de disco pequeño. */
  async function conCuota(slug: string, mb: number) {
    const m = await webMontada(slug);
    updateService(m.servicio.id, m.servicio.name, { ...m.servicio.config, diskMb: mb } as ServiceRow['config']);
    m.servicio = getService(m.servicio.id)!;
    return m;
  }
  const ocupa = async (s: ServiceRow) => (await listarSitio(s.id)).bytes;
  const poner = (m: Awaited<ReturnType<typeof webMontada>>, ruta: string, datos: Buffer) =>
    pedir('PUT', m.api(`/archivo?path=${ruta}`), { ...m.portal, 'content-type': 'application/octet-stream' }, datos);

  it('copiar o subir muchas veces a la vez no pasa del tope de la web', async () => {
    const m = await conCuota('paralelo', 3);
    expect((await poner(m, 'a.bin', Buffer.alloc(MB, 1))).status).toBe(201);
    const copias = await Promise.all(
      Array.from({ length: 12 }, (_, i) => pedir('POST', m.api('/copiar'), m.portal, { items: [{ from: 'a.bin', to: `c${i}.bin` }] })),
    );
    expect(copias.filter((r) => r.status === 200)).toHaveLength(1);
    expect(copias.filter((r) => r.status === 413)).toHaveLength(11);
    expect(await ocupa(m.servicio)).toBeLessThanOrEqual(3 * MB);
    expect((await pedir('POST', m.api('/eliminar'), m.portal, { paths: ['a.bin', 'c0.bin', 'c1.bin', 'c2.bin'] })).status).toBeLessThan(500);
    for (const f of await rutas(m.servicio)) if (f.endsWith('.bin')) await pedir('POST', m.api('/eliminar'), m.portal, { paths: [f] });
    const subidas = await Promise.all(Array.from({ length: 8 }, (_, i) => poner(m, `s${i}.bin`, Buffer.alloc(MB, 2))));
    expect(subidas.filter((r) => r.status === 201)).toHaveLength(2);
    expect(await ocupa(m.servicio)).toBeLessThanOrEqual(3 * MB);
  });

  it('las carpetas cuentan en el tope, con un máximo de niveles, y se comprueba antes de extraer', async () => {
    const m = await webMontada('carpetas');
    const hondo = Array.from({ length: 21 }, () => 'n').join('/');
    expect((await pedir('POST', m.api('/carpeta'), m.portal, { path: hondo })).json.code).toBe('site_full');
    const lote = (archivos: Record<string, string>) => pedir('POST', m.api('/lote'), { ...m.portal, 'content-type': 'application/zip' }, zip(archivos));
    expect((await lote({ [`${hondo}/a.txt`]: 'x' })).status).toBe(413);
    const cadenas = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}/${'d/'.repeat(18)}a.txt`, 'x']));
    const demasiado = await lote(cadenas(1000));
    expect(demasiado.status, demasiado.raw).toBe(413);
    expect((await listarSitio(m.servicio.id)).dirs).toEqual([]);
    expect((await lote(cadenas(999))).status).toBe(201);
    const { files, dirs } = await listarSitio(m.servicio.id);
    expect(files.length + dirs.length).toBeLessThanOrEqual(20_000);
    const llena = await pedir('POST', m.api('/carpeta'), m.portal, { path: `otra/${'d/'.repeat(18)}d` });
    expect(llena.status, llena.raw).toBe(413);
    // Mover una carpeta no puede dejar nada por debajo del último nivel.
    const mover = await pedir('POST', m.api('/mover'), m.portal, { items: [{ from: 'c0', to: 'c1/d/c0' }] });
    expect(mover.status).toBe(413);
  }, 60_000);

  it('dos descargas en ZIP a la vez por cuenta, y quien no lee la pierde', async () => {
    const m = await webMontada('descargas');
    await escribirArchivo(m.servicio.id, 'grande.bin', randomBytes(30 * MB), { bytesSitio: MAX_BYTES_SITIO });
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const pedirZip = () =>
      new Promise<http.IncomingMessage>((ok, mal) => {
        const peticion = http.get(`${base}${m.api('/zip?path=grande.bin')}`, { headers: m.portal, agent: false }, ok);
        peticion.on('error', mal);
      });
    process.env.SKYWAY_DESCARGA_ESPERA_MS = '1500';
    try {
      // Las dos primeras no leen nada.
      const paradas = [await pedirZip(), await pedirZip()];
      for (const r of paradas) r.on('error', () => undefined).pause();
      expect(paradas.map((r) => r.statusCode)).toEqual([200, 200]);
      const tercera = await pedirZip();
      expect(tercera.statusCode).toBe(429);
      tercera.resume();
      await new Promise((ok) => setTimeout(ok, 3000));
      const despues = await pedirZip();
      expect(despues.statusCode).toBe(200);
      let recibido = 0;
      despues.on('data', (d: Buffer) => (recibido += d.length));
      await new Promise((ok) => despues.on('end', ok));
      expect(recibido).toBeGreaterThan(30 * MB);
      for (const r of paradas) r.destroy();
    } finally {
      delete process.env.SKYWAY_DESCARGA_ESPERA_MS;
    }
  }, 60_000);

  it('dos ZIP a la vez no cambian los textos legales, y un tercero espera su turno', async () => {
    const m = await webMontada('a-la-vez');
    const trampa = zip({ 'index.html': 'mía', 'aviso-legal.html': 'OTRO', 'cookies.html': 'OTRO' });
    for (let i = 0; i < 3; i += 1) {
      const r = await Promise.all([desplegarZip(m.acceso, trampa, true), desplegarZip(m.acceso, trampa)]);
      expect(r.map((x) => x.status)).toEqual([201, 201]);
      expect(await leer(m.servicio, 'aviso-legal.html')).toBe('AVISO');
      expect(await leer(m.servicio, 'cookies.html')).toBe('COOKIES');
    }
    let soltar!: () => void;
    const parado = new Promise<void>((ok) => (soltar = ok));
    const uno = conZipRecibido(m.servicio.id, Readable.from([Buffer.from('a')]), MB, () => parado);
    const dos = conZipRecibido(m.servicio.id, Readable.from([Buffer.from('b')]), MB, () => parado);
    await expect(conZipRecibido(m.servicio.id, Readable.from([Buffer.from('c')]), MB, async () => undefined)).rejects.toMatchObject({ status: 429 });
    soltar();
    await Promise.all([uno, dos]);
    await expect(conZipRecibido(m.servicio.id, Readable.from([Buffer.from('d')]), MB, async () => 'vale')).resolves.toBe('vale');
  });
});
