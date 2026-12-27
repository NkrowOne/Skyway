/**
 * Fotografías y textos del cliente (`contenidos.ts`): quién puede subirlos y
 * con qué contrato, la prueba de la casilla, qué se guarda y quién lo ve, los
 * topes y su eliminación (el cliente, a los 90 días y al suprimir la cuenta).
 */
import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getAlta } from '../src/altaweb';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { config } from '../src/config';
import { DECLARACION, purgarContenidos, suprimirContenidos } from '../src/contenidos';
import { closeDb, createUser, createWorkspaceRow, initDb, insertApiToken, insertPortalKey, listAlerts, negocioAll, negocioGet, negocioRun } from '../src/db';
import { META_TIENDA } from '../src/gestiontienda';
import { purgarImagenesDeSolicitudes } from '../src/imagenessolicitud';
import { contratoDesde } from '../src/legal';
import { purgarPlazos } from '../src/plazos';
import { generatePortalKey } from '../src/portalauth';
import { hashPassword, randomToken } from '../src/util';


type Json = any;
const DIA = 86_400_000;
// Una JPEG mínima con datos ocultos.
const FOTO = Buffer.concat([Buffer.from('ffd8ffe1000a', 'hex'), Buffer.from('SECRETO!'), Buffer.from('ffdb0004aaaaffda0004bbbb0102ffd9', 'hex')]);

let app: FastifyInstance;
let admin: Record<string, string>;
let portal: Record<string, string>;
let n = 0;

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* un fichero */
  }
  return { status: r.statusCode, json, cuerpo: r.rawPayload, headers: r.headers };
}

function aceptar(ws: string, version: string): void {
  negocioRun("INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via) VALUES (?, ?, 'encargo', ?, 'https://nubimio.test/c', ?, 'client_link')", `ac_${++n}`, ws, version, Date.now());
}

/** Un alta en marcha, con su enlace y el contrato en la versión que se diga. */
function alta(o: { contrato?: string; estado?: string; tipo?: string } = {}) {
  const ws = createWorkspaceRow(`Negocio ${++n}`);
  const token = randomBytes(32).toString('base64url');
  const id = `alt_${n}`;
  const ahora = Date.now();
  negocioRun(
    'INSERT INTO altas_web (id, workspace_id, quote_id, negocio, modo, estado, token_hash, tipo, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, ws.id, `quo_${n}`, 'Horno', 'nuevo', o.estado ?? 'esperando_dominio', createHash('sha256').update(token).digest('hex'), o.tipo ?? 'web', ahora, ahora,
  );
  aceptar(ws.id, o.contrato ?? '1.2');
  return { id, ws: ws.id, token, url: `/api/portal/altas/${token}` };
}

const envio = (o: Json = {}) => ({ fotos: [{ nombre: 'C:\\fotos\\Mi escaparate.HEIC.jpeg', datos: FOTO.toString('base64') }], texto: 'Abrimos de 9 a 14.', declaracion: DECLARACION.version, ...o });
const subir = (a: { url: string }, o?: Json) => call('POST', `${a.url}/contenidos`, portal, envio(o));
const enDisco = () => (fs.existsSync(path.join(config.dataDir, 'contenidos')) ? fs.readdirSync(path.join(config.dataDir, 'contenidos')) : []);

beforeAll(async () => {
  initDb();
  const u = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secreto}` };
  const clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${clave}`, 'x-portal-client-ip': '203.0.113.9', 'x-portal-client-ua': 'Navegador' };
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  negocioRun('DELETE FROM alta_contenidos');
  for (const f of enDisco()) fs.rmSync(path.join(config.dataDir, 'contenidos', f));
});

describe('subir', () => {
  it('guarda lo enviado sin datos ocultos y cifrado, y la prueba de la casilla', async () => {
    const a = alta();
    const r = await subir(a);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.contenidos.archivos.map((c: Json) => c.nombre)).toEqual(expect.arrayContaining(['Mi escaparate.HEIC.jpg', 'textos.txt']));
    // Al cliente no le llega ninguna dirección ni la huella.
    expect(JSON.stringify(r.json)).not.toMatch(/sha256|https?:/);
    expect(enDisco()).toHaveLength(2);
    for (const f of enDisco()) expect(fs.readFileSync(path.join(config.dataDir, 'contenidos', f)).includes('Abrimos')).toBe(false);

    const d = negocioAll<Json>('SELECT * FROM declaraciones_contenidos WHERE alta_id = ?', a.id);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ workspace_id: a.ws, version: DECLARACION.version, texto: DECLARACION.texto, ficheros: 2, ip: '203.0.113.9', ua: 'Navegador' });
    expect(() => negocioRun("UPDATE declaraciones_contenidos SET texto = ''")).toThrow();

    // La administración lo ve en el alta y lo descarga; con eso se cierra su aviso.
    const abierto = () => listAlerts({ openOnly: true }).some((x) => x.type === 'alta_contenidos');
    expect(abierto()).toBe(true);
    const ficha = await call('GET', `/api/altas-web/${a.id}`, admin);
    const foto = ficha.json.alta.contenidos.find((c: Json) => c.tipo === 'image/jpeg');
    const bajada = await call('GET', `/api/altas-web/${a.id}/contenidos/${foto.id}`, admin);
    expect(bajada.status).toBe(200);
    expect(bajada.headers['content-disposition']).toBe('attachment; filename="Mi-escaparate.HEIC.jpg"');
    expect(bajada.cuerpo.includes('SECRETO!')).toBe(false);
    expect(bajada.cuerpo.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(abierto()).toBe(false);
  });

  it('mirar una miniatura queda anotado como visto, no como descargado', async () => {
    const a = alta();
    const foto = (await subir(a)).json.contenidos.archivos.find((c: Json) => c.tipo === 'image/jpeg');
    const anotado = () => negocioAll<Json>("SELECT action FROM audit_log WHERE detail = ?", foto.id).map((r) => r.action);
    await call('GET', `/api/altas-web/${a.id}/contenidos/${foto.id}?vista=1`, admin);
    expect(anotado()).toEqual(['alta_web_contenido_visto']);
    await call('GET', `/api/altas-web/${a.id}/contenidos/${foto.id}`, admin);
    expect(anotado()).toContain('alta_web_contenido_descargado');
  });

  it('una imagen con demasiada resolución no se admite', async () => {
    const bloque = (tipo: string, datos: Buffer) => {
      const largo = Buffer.alloc(4);
      largo.writeUInt32BE(datos.length);
      return Buffer.concat([largo, Buffer.from(tipo, 'latin1'), datos, Buffer.alloc(4)]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(20_000, 0);
    ihdr.writeUInt32BE(100, 4);
    const enorme = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), bloque('IHDR', ihdr), bloque('IDAT', Buffer.alloc(4)), bloque('IEND', Buffer.alloc(0))]);
    const r = await subir(alta(), { fotos: [{ nombre: 'enorme.png', datos: enorme.toString('base64') }] });
    expect(r.json.code).toBe('foto_grande');
    expect(enDisco()).toHaveLength(0);
  });

  it('solo con el contrato 1.2 o posterior', async () => {
    const vieja = alta({ contrato: '1.1' });
    expect((await call('GET', vieja.url, portal)).json.alta.contenidos).toBeNull();
    expect((await subir(vieja)).json.code).toBe('contenidos_cerrado');
    aceptar(vieja.ws, '1.10');
    expect((await call('GET', vieja.url, portal)).json.alta.contenidos.puedeSubir).toBe(true);
    for (const [v, vale] of [['1.2', true], ['2', true], ['1.2.1', true], ['1', false], ['1.2-borrador', false]] as const) {
      expect(contratoDesde(alta({ contrato: v }).ws, '1.2'), v).toBe(vale);
    }
  });

  it('ni con la web publicada, cancelada o un alta de solo correo', async () => {
    for (const a of [alta({ estado: 'hecho' }), alta({ estado: 'cancelada' }), alta({ tipo: 'correo' })]) expect((await subir(a)).status).toBe(409);
    expect((await call('POST', `/api/portal/altas/${'x'.repeat(43)}/contenidos`, portal, envio())).status).toBe(404);
    expect((await call('POST', `${alta().url}/contenidos`, {}, envio())).status).toBe(401);
  });

  it('sin la casilla vigente, sin contenido o con algo que no es una fotografía no guarda nada', async () => {
    const a = alta();
    expect((await subir(a, { declaracion: undefined })).status).toBe(400);
    expect((await subir(a, { declaracion: 'antigua' })).json.code).toBe('declaracion_cambiada');
    expect((await subir(a, { fotos: [], texto: '  ' })).json.code).toBe('contenidos_vacio');
    const mala = { nombre: 'dni.jpg', datos: Buffer.from('%PDF-1.7').toString('base64') };
    expect((await subir(a, { fotos: [envio().fotos[0], mala] })).json).toMatchObject({ code: 'foto_invalida', error: expect.stringContaining('dni.jpg') });
    expect(enDisco()).toHaveLength(0);
    expect(negocioGet('SELECT 1 FROM declaraciones_contenidos WHERE alta_id = ?', a.id)).toBeUndefined();
  });

  it('reenviar lo mismo no duplica ni vuelve a avisar', async () => {
    const a = alta();
    const veces = () => negocioAll('SELECT 1 FROM declaraciones_contenidos WHERE alta_id = ?', a.id).length;
    expect((await subir(a)).status).toBe(201);
    expect((await subir(a)).status).toBe(201);
    expect(enDisco()).toHaveLength(2);
    expect(veces()).toBe(1);
    // Con algo nuevo entre lo repetido, solo entra lo nuevo.
    const otra = { nombre: 'interior.jpg', datos: Buffer.from('ffd8ffdb0004bbbbffda0004cccc0304ffd9', 'hex').toString('base64') };
    const r = await subir(a, { fotos: [envio().fotos[0], otra, otra] });
    expect(r.json.contenidos.archivos).toHaveLength(3);
    expect(enDisco()).toHaveLength(3);
    expect(veces()).toBe(2);
  });

  it('por encima del tope del alta no se queda ningún fichero', async () => {
    const a = alta();
    for (let i = 0; i < 59; i++) negocioRun("INSERT INTO alta_contenidos VALUES (?, ?, ?, 'x', 'text/plain', 1, '', 0)", `con_t${i}`, a.id, a.ws);
    expect((await subir(a)).json.code).toBe('contenidos_tope');
    expect(enDisco()).toHaveLength(0);
    expect((await subir(a, { texto: '' })).status).toBe(201);
  });
});

describe('eliminar', () => {
  it('el cliente, desde el enlace o su cuenta, y nunca lo de otra', async () => {
    const a = alta();
    const otra = alta();
    const [uno, dos] = (await subir(a)).json.contenidos.archivos;
    expect((await call('DELETE', `${otra.url}/contenidos/${uno.id}`, portal)).status).toBe(404);
    expect((await call('DELETE', `${a.url}/contenidos/${uno.id}`, portal)).json.contenidos.archivos).toHaveLength(1);

    const dueno = createUser(`dueno${n}@test.local`, hashPassword('secreto123'), 'owner', a.ws);
    const ajeno = createUser(`ajeno${n}@test.local`, hashPassword('secreto123'), 'owner', otra.ws);
    const como = (u: { id: string }) => ({ ...portal, 'x-portal-user': u.id });
    const base = `/api/portal/accounts/${a.ws}/contenidos`;
    expect((await call('GET', base, como(ajeno))).status).toBe(403);
    expect((await call('DELETE', `/api/portal/accounts/${otra.ws}/contenidos/${dos.id}`, como(ajeno))).status).toBe(404);
    expect((await call('GET', base, como(dueno))).json.archivos).toHaveLength(1);
    expect((await call('DELETE', `${base}/${dos.id}`, como(dueno))).json.archivos).toHaveLength(0);
    expect(enDisco()).toHaveLength(0);
  });

  it('a los 90 días de publicar o de cancelar, no antes ni con el alta en marcha', async () => {
    const ahora = Date.now();
    const publicada = alta();
    const cancelada = alta();
    const enMarcha = alta();
    for (const a of [publicada, cancelada, enMarcha]) await subir(a, { texto: '' });
    negocioRun("UPDATE altas_web SET estado = 'hecho', hecha_at = ? WHERE id = ?", ahora - 89 * DIA, publicada.id);
    negocioRun("UPDATE altas_web SET estado = 'cancelada', updated_at = ? WHERE id = ?", ahora - 91 * DIA, cancelada.id);
    negocioRun('UPDATE altas_web SET updated_at = ? WHERE id = ?', ahora - 200 * DIA, enMarcha.id);
    expect(purgarContenidos(ahora)).toBe(1);
    expect(purgarPlazos(ahora + 2 * DIA).contenidos).toBe(1);
    expect(negocioAll<Json>('SELECT alta_id FROM alta_contenidos')).toEqual([{ alta_id: enMarcha.id }]);
    expect(enDisco()).toHaveLength(1);
    // La prueba de la casilla sigue.
    expect(negocioGet('SELECT 1 AS n FROM declaraciones_contenidos WHERE alta_id = ?', cancelada.id)).toBeTruthy();
    expect(getAlta(enMarcha.id)).toBeTruthy();
  });

  it('lo que un corte dejó sin apuntar se borra pasado un día, sin tocar lo apuntado ni un envío en marcha', async () => {
    await subir(alta(), { texto: '' });
    const carpeta = path.join(config.dataDir, 'contenidos');
    const anteayer = new Date(Date.now() - 2 * DIA);
    for (const f of ['con_suelto.enc', 'con_suelto.enc.0a0b0c0d.tmp']) fs.writeFileSync(path.join(carpeta, f), 'x');
    for (const f of enDisco()) fs.utimesSync(path.join(carpeta, f), anteayer, anteayer);
    fs.writeFileSync(path.join(carpeta, 'con_ahora.enc'), 'x');
    expect(purgarContenidos()).toBe(2);
    expect(enDisco().sort()).toEqual([`${negocioGet<Json>('SELECT id FROM alta_contenidos')!.id}.enc`, 'con_ahora.enc'].sort());
  });

  it('al suprimir la cuenta se borran sus ficheros y solo los suyos', async () => {
    const a = alta();
    const otra = alta();
    await subir(a);
    await subir(otra);
    expect(suprimirContenidos(a.ws)).toBe(2);
    expect(enDisco()).toHaveLength(2);
  });
});

describe('lo que ya envió', () => {
  /** Una solicitud con sus imágenes, sin pasar por el formulario: aquí solo se mira quién las ve. */
  function solicitud(o: { ws?: string | null; kind?: string; source?: string; meta?: Json; imagenes?: number }): string {
    const id = `req_${++n}`;
    negocioRun(
      "INSERT INTO requests (id, kind, source, workspace_id, name, email, message, meta, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'Ana', 'ana@horno.test', '', ?, 'in_progress', 1, 1)",
      id, o.kind ?? 'quote', o.source ?? 'web_form', o.ws ?? null, JSON.stringify(o.meta ?? {}),
    );
    for (let i = 0; i < (o.imagenes ?? 1); i++) {
      negocioRun("INSERT INTO solicitud_imagenes (id, solicitud_id, tipo, bytes, sha256, created_at) VALUES (?, ?, 'image/jpeg', 100, ?, ?)", `sim_${++n}`, id, `h${n}`, n);
    }
    return id;
  }
  const presupuestoDe = (a: { id: string }, requestId: string) =>
    negocioRun(
      "INSERT INTO quotes (id, number, status, version, request_id, customer_name, title, lines, created_at, updated_at) VALUES ((SELECT quote_id FROM altas_web WHERE id = ?), ?, 'accepted', 1, ?, 'x', 'x', '[]', 1, 1)",
      a.id, `P-${++n}`, requestId,
    );
  const vista = async (a: { url: string }) => (await call('GET', a.url, portal)).json.alta.contenidos;
  const ficha = async (a: { id: string }) => (await call('GET', `/api/altas-web/${a.id}`, admin)).json.alta;

  it('las del presupuesto y las de un cambio constan en el alta; las de la tienda y las de otra cuenta, no', async () => {
    const a = alta();
    const otra = alta();
    const suya = solicitud({ imagenes: 2 });
    presupuestoDe(a, suya);
    const cambio = solicitud({ ws: a.ws, kind: 'change', source: 'portal' });
    solicitud({ ws: a.ws, kind: 'change', source: 'portal', meta: { tienda: META_TIENDA } });
    solicitud({ ws: otra.ws, kind: 'change', source: 'portal' });
    solicitud({});

    expect((await ficha(a)).imagenes.map((i: Json) => [i.solicitudId, i.origen])).toEqual([[suya, 'presupuesto'], [suya, 'presupuesto'], [cambio, 'solicitud']]);
    expect((await ficha(otra)).imagenes).toHaveLength(1);
    // El cliente solo sabe cuántas.
    expect((await vista(a)).recibidas).toEqual({ imagenes: 3, otraVia: false });
  });

  it('una persona anota dónde están las que llegaron por otra vía, y el cliente no ve el sitio', async () => {
    const a = alta();
    const anotar = (donde: unknown) => call('POST', `/api/altas-web/${a.id}/contenidos-recibidos`, admin, { donde });
    expect((await anotar('  Correo del 3 de enero\n en hola@  ')).json.alta.contenidosDonde).toBe('Correo del 3 de enero en hola@');
    const publico = await call('GET', a.url, portal);
    expect(publico.json.alta.contenidos.recibidas).toEqual({ imagenes: 0, otraVia: true });
    expect(publico.cuerpo.toString()).not.toContain('hola@');
    expect((await anotar('')).json.alta.contenidosDonde).toBeNull();
    expect((await vista(a)).recibidas.otraVia).toBe(false);
    expect((await anotar('x'.repeat(201))).status).toBe(400);
    expect((await call('POST', `/api/altas-web/${a.id}/contenidos-recibidos`, portal, { donde: 'x' })).status).toBeGreaterThanOrEqual(401);
  });

  it('las del presupuesto se conservan con el alta en curso y se eliminan 90 días después de publicar o de cancelar', () => {
    const ahora = Date.now();
    // Las imágenes son de 1970: sin un alta que las necesite, ya han vencido.
    const casos = [
      { estado: 'esperando_dominio', tipo: 'web', cerrada: 200, queda: true },
      { estado: 'hecho', tipo: 'web', cerrada: 80, queda: true },
      { estado: 'hecho', tipo: 'web', cerrada: 91, queda: false },
      { estado: 'cancelada', tipo: 'web', cerrada: 80, queda: true },
      { estado: 'cancelada', tipo: 'web', cerrada: 91, queda: false },
      { estado: 'esperando_dominio', tipo: 'correo', cerrada: 0, queda: false },
    ].map((c) => {
      const a = alta(c);
      negocioRun('UPDATE altas_web SET updated_at = ?, hecha_at = ? WHERE id = ?', ahora - c.cerrada * DIA, c.estado === 'hecho' ? ahora - c.cerrada * DIA : null, a.id);
      const id = solicitud({});
      presupuestoDe(a, id);
      return { ...c, id };
    });
    purgarImagenesDeSolicitudes(ahora);
    for (const c of casos) {
      expect(!!negocioGet('SELECT 1 FROM solicitud_imagenes WHERE solicitud_id = ?', c.id), `${c.tipo} ${c.estado} ${c.cerrada}`).toBe(c.queda);
    }
  });

  it('con la web publicada o en «Solo correo» no se anota', async () => {
    for (const a of [alta({ estado: 'hecho' }), alta({ tipo: 'correo' })]) {
      expect((await call('POST', `/api/altas-web/${a.id}/contenidos-recibidos`, admin, { donde: 'Correo' })).json.code).toBe('alta_cerrada');
    }
  });
});
