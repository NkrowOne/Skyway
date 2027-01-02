/**
 * Imágenes de una solicitud de presupuesto (`imagenessolicitud.ts`) y su vista previa
 * (`quotes.ts`): quién puede subirlas y con qué permiso, qué se guarda, los topes, quién
 * las ve y cuándo se eliminan; y que un presupuesto de web no sale sin su vista previa.
 */
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { config } from '../src/config';
import { closeDb, createUser, createWorkspaceRow, initDb, insertApiToken, insertPortalKey, listAlerts, negocioAll, negocioGet, negocioRun } from '../src/db';
import { DIAS_IMAGENES, MAX_IMAGEN_BYTES, VIDA_PERMISO_MS, pedirTurno, permisoImagenes, purgarImagenesDeSolicitudes, subirImagen, suprimirImagenesDeSolicitudes } from '../src/imagenessolicitud';
import { generatePortalKey } from '../src/portalauth';
import { getQuote, portalQuoteView } from '../src/quotes';
import { hashPassword, randomToken } from '../src/util';

type Json = any;
const DIA = 86_400_000;
const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
let semilla = 0;
/** Una JPEG mínima, distinta cada vez, con datos ocultos delante y algo más detrás del final. */
function jpeg(o: { ancho?: number; alto?: number; relleno?: number } = {}): Buffer {
  const datos = Buffer.alloc(8 + (o.relleno ?? 0), 0x11);
  datos.writeUInt32BE(++semilla, 0);
  return Buffer.concat([
    Buffer.from('ffd8ffe1000a', 'hex'), Buffer.from('SECRETO!'),
    Buffer.from('ffc0000b08', 'hex'), u16(o.alto ?? 600), u16(o.ancho ?? 800), Buffer.from('01011100', 'hex'),
    Buffer.from('ffda0004bbbb', 'hex'), datos, Buffer.from('ffd9', 'hex'), Buffer.from('<script>COLA</script>'),
  ]);
}

let app: FastifyInstance;
let admin: Record<string, string>;
let portal: Record<string, string>;
/** Eliminar pide la sesión de una persona (`borradosintoken.ts`). */
let sesion: Record<string, string>;
let n = 0;

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* un fichero */
  }
  return { status: r.statusCode, json, cuerpo: r.rawPayload, headers: r.headers };
}

const solicitar = (extra: Json = {}) =>
  call('POST', '/api/portal/requests', portal, {
    externalId: `solicitud-${++n}`, kind: 'quote', name: 'Ana', company: 'Panadería Norte', email: 'ana@norte.test', message: 'Panadería en Burgos',
    meta: { servicios: ['Web'], vistaPrevia: 'Sí' }, ...extra,
  });
async function solicitud(): Promise<{ id: string; permiso: string }> {
  const r = await solicitar();
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return { id: r.json.id, permiso: r.json.imagenes.permiso };
}
const subir = (permiso: string, datos: Buffer, headers = portal) => call('POST', '/api/portal/requests/imagenes', headers, { permiso, datos: datos.toString('base64') });
const carpeta = () => path.join(config.dataDir, 'solicitudes');
const enDisco = () => (fs.existsSync(carpeta()) ? fs.readdirSync(carpeta()) : []);

beforeAll(async () => {
  initDb();
  const u = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secreto}` };
  sesion = { cookie: `skyway_token=${signToken(u.id)}`, 'sec-fetch-site': 'same-origin' };
  const clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${clave}`, 'x-portal-client-ip': '203.0.113.9' };
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  negocioRun('DELETE FROM solicitud_imagenes');
  for (const f of enDisco()) fs.rmSync(path.join(carpeta(), f));
});

describe('permiso', () => {
  it('solo lo recibe una solicitud del formulario que incluye web', async () => {
    expect((await solicitar({ meta: { servicios: ['Correo (Mailway)'] } })).json.imagenes).toBeUndefined();
    expect((await solicitar({ kind: 'support' })).json.imagenes).toBeUndefined();
    expect((await solicitud()).permiso).toMatch(/^req_/);
  });

  it('caducado, falsificado o de otra solicitud no sirve, y no se guarda nada', async () => {
    const a = await solicitud();
    const b = await solicitud();
    const [, caduca, firma] = a.permiso.split('.');
    const malos = [
      permisoImagenes(a.id, Date.now() - VIDA_PERMISO_MS - 1),
      `${b.id}.${caduca}.${firma}`,
      `${a.id}.${Number(caduca) + 1000}.${firma}`,
      `${a.id}.${caduca}.${'A'.repeat(43)}`,
      'cualquiera',
    ];
    for (const p of malos) {
      const r = await subir(p, jpeg());
      expect(r.status, p).toBe(403);
      expect(r.json.code).toBe('permiso_no_valido');
    }
    expect(enDisco()).toHaveLength(0);
  });

  it('sin la clave de la web no se sube; y con ella no se lista, se lee ni se borra', async () => {
    const s = await solicitud();
    expect((await subir(s.permiso, jpeg(), {})).status).toBe(401);
    expect((await subir(s.permiso, jpeg())).status).toBe(201);
    const { id } = negocioGet<{ id: string }>('SELECT id FROM solicitud_imagenes')!;
    for (const [m, url] of [['GET', `/api/requests/${s.id}`], ['GET', `/api/requests/${s.id}/imagenes/${id}`], ['DELETE', `/api/requests/${s.id}`], ['GET', '/api/portal/requests/imagenes'], ['DELETE', '/api/portal/requests/imagenes']] as const) {
      expect((await call(m, url, portal)).status, `${m} ${url}`).toBeGreaterThanOrEqual(401);
    }
    expect(enDisco()).toHaveLength(1);
  });

  it('el cambio que solicita un cliente también lo recibe; una consulta, no, y con cuenta ajena no hay solicitud', async () => {
    const ws = createWorkspaceRow('Taller Ana');
    const otra = createWorkspaceRow('Otra cuenta');
    const u = createUser('ana@taller.test', hashPassword('secreto123'), 'owner', ws.id);
    const de = (extra: Json) => solicitar({ kind: 'change', message: 'Cambia el logotipo.', meta: undefined, workspaceId: ws.id, userId: u.id, ...extra });
    const r = await de({});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await subir(r.json.imagenes.permiso, jpeg())).json).toEqual({ total: 1 });
    expect((await subir(r.json.imagenes.permiso, jpeg())).json).toEqual({ total: 2 });
    expect((await call('GET', `/api/requests/${r.json.id}`, admin)).json.imagenes).toHaveLength(2);
    expect((await de({ kind: 'support' })).json.imagenes).toBeUndefined();
    expect((await de({ workspaceId: otra.id })).status).toBe(403);
  });

  it('no se amplía una solicitud ya resuelta', async () => {
    const s = await solicitud();
    await call('PATCH', `/api/requests/${s.id}`, admin, { status: 'done' });
    expect((await subir(s.permiso, jpeg())).json.code).toBe('permiso_no_valido');
  });
});

describe('contenido', () => {
  it('se guarda limpia y cifrada; solo la administración la descarga, con nombre y tipo propios', async () => {
    const s = await solicitud();
    const r = await subir(s.permiso, jpeg());
    expect(r.json).toEqual({ total: 1 });
    expect(fs.readFileSync(path.join(carpeta(), enDisco()[0])).subarray(0, 2).toString('hex')).not.toBe('ffd8');

    const ficha = (await call('GET', `/api/requests/${s.id}`, admin)).json;
    expect(ficha.imagenes).toEqual([{ id: expect.any(String), tipo: 'image/jpeg', bytes: expect.any(Number), createdAt: expect.any(Number) }]);
    const bajada = await call('GET', `/api/requests/${s.id}/imagenes/${ficha.imagenes[0].id}`, admin);
    expect(bajada.status).toBe(200);
    expect(bajada.headers).toMatchObject({
      'content-type': 'image/jpeg', 'content-disposition': 'attachment; filename="imagen-1.jpg"', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'",
    });
    const texto = bajada.cuerpo.toString('latin1');
    expect(texto).not.toContain('SECRETO!');
    expect(texto).not.toContain('COLA');

    // La imagen de una solicitud no se abre desde otra.
    const otra = await solicitud();
    expect((await call('GET', `/api/requests/${otra.id}/imagenes/${ficha.imagenes[0].id}`, admin)).status).toBe(404);
  });

  it('rechaza lo que no es una imagen fija, aunque lleve otro nombre', async () => {
    const s = await solicitud();
    const animada = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), ...(['IHDR', 'acTL', 'IDAT', 'IEND'] as const).map((b) => {
      const cuerpo = b === 'IHDR' ? Buffer.from('00000010000000100802000000', 'hex') : Buffer.alloc(b === 'IEND' ? 0 : 8);
      const largo = Buffer.alloc(4);
      largo.writeUInt32BE(cuerpo.length);
      return Buffer.concat([largo, Buffer.from(b), cuerpo, Buffer.alloc(4)]);
    })]);
    for (const malo of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), Buffer.from('<!doctype html><script>1</script>'), Buffer.from('GIF89a000000'), jpeg().subarray(0, 30), animada]) {
      const r = await subir(s.permiso, malo);
      expect(r.status, malo.toString('latin1', 0, 12)).toBe(415);
      expect(r.json.code).toBe('imagen_no_valida');
    }
    expect(enDisco()).toHaveLength(0);
  });

  it('rechaza la que pesa o mide demasiado', async () => {
    const s = await solicitud();
    expect((await subir(s.permiso, jpeg({ ancho: 65_000, alto: 65_000 }))).json.code).toBe('imagen_grande');
    expect((await subir(s.permiso, jpeg({ ancho: 11_000, alto: 11_000 }))).json.code).toBe('imagen_grande');
    await expect(subirImagen(s.permiso, jpeg({ relleno: MAX_IMAGEN_BYTES }))).rejects.toMatchObject({ code: 'imagen_grande' });
    // Por la ruta ni siquiera se lee entera.
    expect((await subir(s.permiso, Buffer.alloc(MAX_IMAGEN_BYTES * 2))).status).toBe(413);
    expect(enDisco()).toHaveLength(0);
  });
});

describe('topes', () => {
  it('cinco imágenes por solicitud, también si llegan a la vez; repetir una no la duplica', async () => {
    const s = await solicitud();
    const primera = jpeg();
    expect((await subir(s.permiso, primera)).json.total).toBe(1);
    expect((await subir(s.permiso, primera)).json.total).toBe(1);
    const r = await Promise.allSettled(Array.from({ length: 6 }, () => subirImagen(s.permiso, jpeg())));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(4);
    expect(r.find((x) => x.status === 'rejected')).toMatchObject({ reason: { code: 'imagenes_tope' } });
    expect((await subir(s.permiso, jpeg())).status).toBe(409);
    expect(enDisco()).toHaveLength(5);
  });

  it('10 MB por solicitud', async () => {
    const s = await solicitud();
    const grande = () => jpeg({ relleno: 4 * 1024 * 1024 });
    await subirImagen(s.permiso, grande());
    await subirImagen(s.permiso, grande());
    await expect(subirImagen(s.permiso, grande())).rejects.toMatchObject({ code: 'imagenes_tope' });
    expect(enDisco()).toHaveLength(2);
  });

  it('con el tope del día lleno, la solicitud entra igual y se avisa', async () => {
    negocioRun("INSERT INTO solicitud_imagenes (id, solicitud_id, tipo, bytes, sha256, created_at) VALUES ('sim_x', 'req_x', 'image/jpeg', ?, 'x', ?)", 200 * 1024 * 1024, Date.now());
    const s = await solicitud();
    const r = await subir(s.permiso, jpeg());
    expect(r.status).toBe(503);
    expect(r.json.code).toBe('imagenes_cerrado');
    expect(enDisco()).toHaveLength(0);
    expect(listAlerts({ openOnly: true }).some((a) => a.type === 'solicitud_imagenes')).toBe(true);
    // Al día siguiente vuelve a haber sitio.
    negocioRun('UPDATE solicitud_imagenes SET created_at = ?', Date.now() - DIA - 1000);
    expect((await subir(s.permiso, jpeg())).status).toBe(201);
  });

  it('pocas a la vez, y el sitio se libera al terminar', async () => {
    const s = await solicitud();
    const turnos = [pedirTurno(), pedirTurno(), pedirTurno()];
    expect(turnos.every(Boolean)).toBe(true);
    const r = await subir(s.permiso, jpeg());
    expect(r.json.code).toBe('imagenes_ocupado');
    expect(r.headers['retry-after']).toBe('5');
    turnos.forEach((t) => (t!(), t!()));
    for (let i = 0; i < 5; i++) expect((await subir(s.permiso, jpeg())).status).toBe(201);
  });
});

describe('eliminación', () => {
  it('con la solicitud', async () => {
    const s = await solicitud();
    await subir(s.permiso, jpeg());
    expect((await call('DELETE', `/api/requests/${s.id}`, sesion)).status).toBe(200);
    expect(enDisco()).toHaveLength(0);
    expect(negocioAll('SELECT * FROM solicitud_imagenes')).toHaveLength(0);
    expect((await subir(s.permiso, jpeg())).status).toBe(403);
  });

  it('a los 90 días o, si se contrata, 90 días después de aceptar', async () => {
    const libre = await solicitud();
    const contratada = await solicitud();
    await subir(libre.permiso, jpeg());
    await subir(contratada.permiso, jpeg());
    const q = await call('POST', `/api/requests/${contratada.id}/quote`, admin);
    const vence = Date.now() + DIAS_IMAGENES * DIA + 1000;
    negocioRun('UPDATE quotes SET accepted_at = ? WHERE id = ?', Date.now() + 10 * DIA, q.json.quote.id);
    expect(purgarImagenesDeSolicitudes(vence - 2 * DIA)).toBe(0);
    expect(purgarImagenesDeSolicitudes(vence)).toBe(1);
    expect(negocioAll<{ solicitud_id: string }>('SELECT solicitud_id FROM solicitud_imagenes')).toEqual([{ solicitud_id: contratada.id }]);
    expect(purgarImagenesDeSolicitudes(vence + 10 * DIA)).toBe(1);
    expect(enDisco()).toHaveLength(0);
  });

  it('al suprimir la cuenta que nació de esa solicitud', async () => {
    const s = await solicitud();
    const ajena = await solicitud();
    await subir(s.permiso, jpeg());
    await subir(ajena.permiso, jpeg());
    const ws = createWorkspaceRow('Panadería Norte');
    const q = await call('POST', `/api/requests/${s.id}/quote`, admin);
    negocioRun('UPDATE quotes SET workspace_id = ? WHERE id = ?', ws.id, q.json.quote.id);
    expect(suprimirImagenesDeSolicitudes(ws.id)).toBe(1);
    expect(enDisco()).toHaveLength(1);
  });
});

describe('vista previa en el presupuesto', () => {
  const linea = { label: 'Web de una página', qty: 1, unitCents: 19_900 };
  async function borrador(meta?: Json) {
    const s = (await solicitar(meta ? { meta } : {})).json;
    const q = (await call('POST', `/api/requests/${s.id}/quote`, admin)).json.quote;
    await call('PATCH', `/api/quotes/${q.id}`, admin, { lines: [linea] });
    return q.id as string;
  }
  const enviar = (id: string) => call('POST', `/api/quotes/${id}/send`, admin, { sendEmail: false });

  it('si la solicitud es de una web, no se envía sin ella; con ella, el cliente la recibe', async () => {
    const id = await borrador();
    expect((await call('GET', `/api/quotes/${id}`, admin)).json.quote).toMatchObject({ previewUrl: null, previewRequired: true });
    const sin = await enviar(id);
    expect(sin.status).toBe(409);
    expect(sin.json.code).toBe('falta_vista_previa');

    for (const mala of ['http://vista.nubimio.test', 'https://ana:clave@vista.nubimio.test', 'javascript:alert(1)', 'https://localhost']) {
      expect((await call('PATCH', `/api/quotes/${id}`, admin, { previewUrl: mala })).status, mala).toBe(400);
    }
    await call('PATCH', `/api/quotes/${id}`, admin, { previewUrl: 'https://vista.nubimio.test/panaderia' });
    const con = await enviar(id);
    expect(con.status, JSON.stringify(con.json)).toBe(200);
    expect(portalQuoteView(getQuote(id)!).previewUrl).toBe('https://vista.nubimio.test/panaderia');
  });

  it('no se exige si la solicitud no es de una web o al final solo se presupuesta un dominio', async () => {
    expect((await enviar(await borrador({ servicios: ['Asistente'] }))).status).toBe(200);
    const id = await borrador();
    negocioRun('UPDATE quotes SET lines = ? WHERE id = ?', JSON.stringify([{ ...linea, id: 'l1', taxRate: 21, period: 'once', productId: null, provision: { kind: 'domain' } }]), id);
    expect((await enviar(id)).status).toBe(200);
  });

  it('un presupuesto solo de tienda tampoco sale sin ella', async () => {
    const id = await borrador({ servicios: ['Tienda online'], vistaPrevia: 'Sí' });
    const tienda = { ...linea, label: 'Tienda online, alta', id: 'l1', taxRate: 21, period: 'once', productId: null, provision: { kind: 'tienda' } };
    negocioRun('UPDATE quotes SET lines = ? WHERE id = ?', JSON.stringify([tienda]), id);
    expect((await call('GET', `/api/quotes/${id}`, admin)).json.quote.previewRequired).toBe(true);
    expect(await enviar(id)).toMatchObject({ status: 409, json: { code: 'falta_vista_previa' } });
    await call('PATCH', `/api/quotes/${id}`, admin, { previewUrl: 'https://vista.nubimio.test/tienda' });
    expect((await enviar(id)).status).toBe(200);
  });

  it('quitarla cambia lo que recibe el cliente; no tenerla no cambia la huella de los demás', async () => {
    const id = await borrador({ servicios: ['Web'] });
    await enviar(id);
    expect((await call('GET', `/api/quotes/${id}`, admin)).json.quote.dirty).toBe(false);
    await call('PATCH', `/api/quotes/${id}`, admin, { previewUrl: 'https://vista.nubimio.test/x' });
    expect((await call('GET', `/api/quotes/${id}`, admin)).json.quote.dirty).toBe(true);
    await call('PATCH', `/api/quotes/${id}`, admin, { previewUrl: '' });
    expect((await call('GET', `/api/quotes/${id}`, admin)).json.quote).toMatchObject({ dirty: false, previewUrl: null });
  });
});
