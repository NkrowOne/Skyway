/**
 * Ajustes → Copias externas: lo que el panel lee de `<DATA_DIR>/copias/` (lo
 * escribe el host con `skyway copias`) y las peticiones que deja en
 * `copias/peticiones/`.
 *
 * - Sin instalar, con ficheros de ejemplo y con ficheros rotos o
 *   manipulados: nada de eso rompe la ruta.
 * - Permisos: todo es del administrador; la descarga del kit exige sesión de
 *   navegador, como la copia del panel.
 * - Peticiones: validación, una a la vez, nombre del fichero y contenido.
 * - Kit: descarga, nombres con `..` o enlaces simbólicos, borrado.
 * - Configuración del destino y ajustes desde el panel: las claves viajan
 *   cifradas con la clave pública del host y no quedan en claro en ningún sitio.
 * - Avisos de copias atrasadas o fallidas, sin duplicados.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { config } from '../src/config';
import { ALERTA_COPIAS_ATRASADAS, ALERTA_COPIAS_COBERTURA, ALERTA_COPIAS_CONTRASENA, ALERTA_COPIAS_FALLIDAS, comprobarCopiasExternas } from '../src/copiasexternas';
import {
  closeDb,
  createProject,
  createUser,
  createWorkspaceRow,
  getUserByEmail,
  createService,
  initDb,
  insertApiToken,
  listAlerts,
  listAudit,
  resolveAlert,
  setUserProjects,
  setSetting,
} from '../src/db';
import type { ProjectRow, UserRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const H = 3600_000;
const RUTA = '/api/system/copias-externas';
const ZIP = 'kit-20261013-033000-todo.zip';
const CONTENIDO_ZIP = Buffer.from('PK\u0003\u0004contenido cifrado del kit de pruebas');
/** Proyecto con un id bien formado que no existe en el panel. */
const PROYECTO_AJENO = 'prj_ffffffffffffffff';

let app: FastifyInstance;
let adminCookie = '';
let adminBearer: Record<string, string> = {};
let ownerA: Record<string, string> = {};
let memberA: Record<string, string> = {};
let proyecto: ProjectRow;

const admin = () => ({ cookie: adminCookie, ...SAME_ORIGIN });

function bearerFor(user: UserRow): Record<string, string> {
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secret}` };
}

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed: Json = null;
  try {
    parsed = r.json();
  } catch {
    /* sin JSON (la descarga del kit) */
  }
  return { status: r.statusCode, json: parsed, raw: r.rawPayload, headers: r.headers };
}

const carpeta = (...partes: string[]) => path.join(config.dataDir, 'copias', ...partes);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function escribir(nombre: string, contenido: unknown): void {
  const ruta = carpeta(nombre);
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, typeof contenido === 'string' || Buffer.isBuffer(contenido) ? contenido : JSON.stringify(contenido));
}

function peticiones(): string[] {
  try {
    return fs.readdirSync(carpeta('peticiones')).sort();
  } catch {
    return [];
  }
}

function estadoEjemplo(cambios: Record<string, unknown> = {}, ahora = Date.now()) {
  return {
    formato: 1,
    configuradas: true,
    destino: { endpoint: 'https://s3.cubbit.eu', bucket: 'mi-bucket', prefijo: 'skyway' },
    programacion: { activa: true, hora: '03:30', proxima: iso(ahora + 12 * H) },
    ultima: {
      id: '20261013-033000',
      inicio: iso(ahora - 6 * H),
      fin: iso(ahora - 5.8 * H),
      resultado: 'correcta',
      motivo: 'programada',
      alcance: 'todo',
      detalle: '12 elementos, 340 MB nuevos',
      avisos: ['Volumen sin regla copiado: foo'],
      elementos: 12,
      bytesNuevos: 356515840,
      duracionS: 668,
    },
    ultimaCorrecta: { id: '20261013-033000', fin: iso(ahora - 5.8 * H) },
    enCurso: null,
    ultimaComprobacion: { fecha: iso(ahora - 30 * H), resultado: 'correcta', detalle: 'Repositorio sin errores' },
    ultimaPruebaRestauracion: {
      fecha: iso(ahora - 5.7 * H),
      ejecucion: '20261013-033000',
      resultado: 'correcta',
      detalle: 'La base del panel de la copia 20261013-033000 se restaura y se abre bien (integridad: ok).',
    },
    ultimoEnsayo: {
      fecha: iso(ahora - 5 * H),
      ejecucion: '20261013-033000',
      resultado: 'correcta',
      detalle: 'Copia 20261013-033000. Base svc_a cargada sin errores (tablas: 2; filas: 251).',
      interno: 'no sale',
    },
    ultimaPeticion: null,
    actualizado: iso(ahora - 5.8 * H),
    ...cambios,
  };
}

function ejecucionesEjemplo() {
  return {
    formato: 1,
    actualizado: iso(Date.now()),
    ejecuciones: [
      {
        id: '20261013-033000',
        fecha: '2026-10-13T03:30:02Z',
        motivo: 'programada',
        alcance: 'todo',
        resultado: 'correcta',
        elementos: 12,
        tamano: 1234567890,
        versiones: { skyway: '0.41.0', mailway: '1.9.0' },
        proyectos: [
          { id: proyecto.id, nombre: 'Web de Acme', slug: 'web-acme' },
          { id: PROYECTO_AJENO, nombre: 'Proyecto eliminado', slug: 'eliminado' },
          // Un slug que no es de Skyway no puede acabar en una orden para copiar en la terminal.
          { id: 'prj_0123456789abcdef', nombre: 'Malicioso', slug: 'x; rm -rf /' },
          { id: '../../etc', nombre: 'Id inválido', slug: 'otro' },
        ],
        correo: true,
      },
      // Sin id válido: se descarta sin perder las demás.
      { id: 'malo', fecha: '2026-10-12T03:30:00Z' },
      {
        id: '20261012-033000',
        fecha: '2026-10-12T03:30:01Z',
        motivo: 'panel',
        alcance: 'todo',
        resultado: 'incompleta',
        tamano: 'mucho',
        proyectos: 'no es una lista',
        correo: false,
      },
    ],
  };
}

function kitEjemplo(cambios: Record<string, unknown> = {}) {
  return {
    formato: 1,
    estado: 'listo',
    fichero: ZIP,
    tamano: CONTENIDO_ZIP.length,
    ejecucion: '20261013-033000',
    alcance: 'todo',
    creado: iso(Date.now() - H),
    caduca: iso(Date.now() + 23 * H),
    detalle: null,
    ...cambios,
  };
}

/** Copias instaladas con estado, ejecuciones y un kit listo. */
function instalar(estado: Record<string, unknown> = estadoEjemplo()): void {
  escribir('estado.json', estado);
  escribir('ejecuciones.json', ejecucionesEjemplo());
  escribir('kit.json', kitEjemplo());
  escribir(`kits/${ZIP}`, CONTENIDO_ZIP);
}

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();

  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { email: 'admin@example.com', password: 'contraseña1' },
    headers: SAME_ORIGIN,
  });
  expect(setup.statusCode, setup.body).toBe(200);
  adminCookie = String(setup.headers['set-cookie']).split(';')[0];
  adminBearer = bearerFor(getUserByEmail('admin@example.com')!);

  proyecto = createProject('Web de Acme', 'web-acme', null, null);
  const ws = createWorkspaceRow('Cliente');
  const projCliente = createProject('Tienda', 'tienda', null, ws.id);
  ownerA = bearerFor(createUser('owner@example.com', hashPassword('contraseña1'), 'owner', ws.id));
  const member = createUser('member@example.com', hashPassword('contraseña1'), 'member', ws.id);
  setUserProjects(member.id, [projCliente.id]);
  memberA = bearerFor(member);
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  fs.rmSync(carpeta(), { recursive: true, force: true });
});

// ======================= lectura =======================

describe('sin copias instaladas', () => {
  it('la situación lo dice y no se admite ninguna petición', async () => {
    const r = await call('GET', RUTA, adminBearer);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      instalada: false,
      estadoIlegible: false,
      estado: null,
      ejecuciones: null,
      kit: null,
      kitDisponible: false,
      peticionesPendientes: 0,
      peticiones: [],
      ocupada: false,
    });

    const p = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'copia' });
    expect(p.status).toBe(409);
    expect(p.json.code).toBe('copias_no_instaladas');
    expect(p.json.error).toMatch(/Configura el destino en Ajustes → Copias externas/);
    expect(peticiones()).toEqual([]);

    expect((await call('GET', `${RUTA}/kit`, admin())).status).toBe(404);
    const d = await call('DELETE', `${RUTA}/kit`, admin());
    expect(d.status).toBe(404);
    expect(d.json.code).toBe('kit_no_disponible');
  });

  it('con «configuradas: false» tampoco cuenta como instalada', async () => {
    escribir('estado.json', estadoEjemplo({ configuradas: false }));
    const r = await call('GET', RUTA, adminBearer);
    expect(r.json).toMatchObject({ instalada: false, estadoIlegible: false });
    expect((await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'copia' })).json.code).toBe('copias_no_instaladas');
  });
});

describe('permisos', () => {
  it('sin sesión 401; un propietario o un miembro, 403 en todo', async () => {
    instalar();
    const rutas = [
      ['GET', RUTA],
      ['POST', `${RUTA}/peticiones`],
      ['GET', `${RUTA}/kit`],
      ['DELETE', `${RUTA}/kit`],
    ] as const;
    for (const [method, url] of rutas) {
      const body = method === 'POST' ? { accion: 'copia' } : undefined;
      expect((await call(method, url, {}, body)).status, `${method} ${url}`).toBe(401);
      for (const quien of [ownerA, memberA]) {
        expect((await call(method, url, quien, body)).status, `${method} ${url}`).toBe(403);
      }
    }
    expect(peticiones()).toEqual([]);
    expect(fs.existsSync(carpeta('kit.json'))).toBe(true);
  });

  it('el token de administrador consulta y pide, pero no descarga el kit', async () => {
    instalar();
    expect((await call('GET', RUTA, adminBearer)).status).toBe(200);
    const kit = await call('GET', `${RUTA}/kit`, adminBearer);
    expect(kit.status).toBe(403);
    expect(kit.json.error).toMatch(/sesión de navegador/);
    expect(listAudit({ action: 'copias_externas_kit_descargado' })).toEqual([]);

    const p = await call('POST', `${RUTA}/peticiones`, adminBearer, { accion: 'comprobar' });
    expect(p.status, p.raw.toString()).toBe(202);
    expect(p.json.peticion).toMatchObject({ accion: 'comprobar', solicitadoPor: 'admin@example.com' });
  });
});

describe('copias instaladas', () => {
  it('devuelve el estado, las ejecuciones válidas y el kit', async () => {
    instalar(estadoEjemplo({ enCurso: null }));
    const r = await call('GET', RUTA, admin());
    expect(r.status).toBe(200);
    const d = r.json;
    expect(d).toMatchObject({ instalada: true, estadoIlegible: false, kitDisponible: true, ocupada: false, enCurso: false });
    expect(d.estado).toMatchObject({
      formato: 1,
      destino: { endpoint: 'https://s3.cubbit.eu', bucket: 'mi-bucket', prefijo: 'skyway' },
      programacion: { activa: true, hora: '03:30' },
      ultima: { id: '20261013-033000', resultado: 'correcta', avisos: ['Volumen sin regla copiado: foo'], bytesNuevos: 356515840 },
      ultimaCorrecta: { id: '20261013-033000' },
      enCurso: null,
      ultimaPeticion: null,
    });

    // La ejecución sin id válido se descarta; las demás llegan, con lo que se pueda leer de cada una.
    expect(d.ejecuciones.map((e: Json) => e.id)).toEqual(['20261013-033000', '20261012-033000']);
    const [primera, segunda] = d.ejecuciones;
    expect(primera.versiones).toEqual({ skyway: '0.41.0', mailway: '1.9.0' });
    expect(primera.proyectos).toEqual([
      { id: proyecto.id, nombre: 'Web de Acme', slug: 'web-acme', enPanel: true },
      { id: PROYECTO_AJENO, nombre: 'Proyecto eliminado', slug: 'eliminado', enPanel: false },
      { id: 'prj_0123456789abcdef', nombre: 'Malicioso', slug: null, enPanel: false },
    ]);
    expect(segunda).toMatchObject({ resultado: 'incompleta', tamano: null, proyectos: [], correo: false, versiones: null });

    expect(d.kit).toMatchObject({ estado: 'listo', fichero: ZIP, ejecucion: '20261013-033000', alcance: 'todo' });
  });

  it('el pid del host no sale del servidor', async () => {
    instalar(estadoEjemplo({ enCurso: { accion: 'copia', inicio: iso(Date.now() - H), paso: 'Volumen skyway-web-db-data', pid: 1234 } }));
    const d = (await call('GET', RUTA, admin())).json;
    expect(d.estado.enCurso).toEqual({ accion: 'copia', inicio: expect.any(String), paso: 'Volumen skyway-web-db-data' });
    expect(d).toMatchObject({ enCurso: true, enCursoInterrumpido: false, ocupada: true });
  });

  it('un campo con un tipo inesperado queda en null sin invalidar el resto', async () => {
    instalar(
      estadoEjemplo({
        programacion: 'todas las noches',
        destino: { endpoint: 42, bucket: 'mi-bucket', prefijo: null },
        ultima: { id: '20261013-033000', resultado: 'correcta', bytesNuevos: 'mucho', avisos: [1, 'aviso', null], fin: 'ayer' },
        actualizado: 'no es una fecha',
        campoNuevoDelHost: { lo: 'que sea' },
      }),
    );
    const d = (await call('GET', RUTA, admin())).json;
    expect(d.instalada).toBe(true);
    expect(d.estado.programacion).toBeNull();
    expect(d.estado.destino).toEqual({ proveedor: null, endpoint: null, region: null, bucket: 'mi-bucket', prefijo: null });
    expect(d.estado.ultima).toMatchObject({ id: '20261013-033000', bytesNuevos: null, avisos: ['aviso'], fin: null });
    expect(d.estado.actualizado).toBeNull();
    expect(d.estado).not.toHaveProperty('campoNuevoDelHost');
  });
});

describe('ficheros rotos o manipulados', () => {
  it('un estado.json roto no rompe nada: las copias constan como no instaladas e ilegibles', async () => {
    escribir('estado.json', '{"formato": 1, "configuradas": tr');
    const r = await call('GET', RUTA, admin());
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ instalada: false, estadoIlegible: true, estado: null });
    expect((await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'copia' })).json.code).toBe('copias_no_instaladas');
  });

  it('un JSON válido sin formato, uno desmesurado o un enlace simbólico tampoco valen', async () => {
    escribir('estado.json', {});
    expect((await call('GET', RUTA, admin())).json).toMatchObject({ instalada: false, estadoIlegible: true });

    escribir('estado.json', { ...estadoEjemplo(), relleno: 'x'.repeat(1024 * 1024) });
    expect((await call('GET', RUTA, admin())).json).toMatchObject({ instalada: false, estadoIlegible: true });

    escribir('original.json', estadoEjemplo());
    fs.rmSync(carpeta('estado.json'));
    fs.symlinkSync(carpeta('original.json'), carpeta('estado.json'));
    expect((await call('GET', RUTA, admin())).json).toMatchObject({ instalada: false, estadoIlegible: true });
  });

  it('con ejecuciones.json o kit.json rotos, el resto se sigue leyendo', async () => {
    instalar();
    escribir('ejecuciones.json', '[[[');
    escribir('kit.json', '{"formato":1,"estado":"listo","fichero":');
    const d = (await call('GET', RUTA, admin())).json;
    expect(d).toMatchObject({ instalada: true, ejecuciones: null, kit: null, kitDisponible: false });
    expect(d.estado.ultima.id).toBe('20261013-033000');
    expect(d.estado.ultimaPruebaRestauracion).toMatchObject({ ejecucion: '20261013-033000', resultado: 'correcta' });
    expect(d.estado.ultimoEnsayo).toMatchObject({ ejecucion: '20261013-033000', resultado: 'correcta' });
    expect(d.estado.ultimoEnsayo).not.toHaveProperty('interno');
    expect((await call('GET', `${RUTA}/kit`, admin())).status).toBe(404);
  });
});

// ======================= peticiones =======================

describe('peticiones al servidor', () => {
  it('pide un ensayo de restauración de un proyecto y un buzón, y lo audita', async () => {
    instalar();
    const cuerpo = { accion: 'ensayo', proyecto: proyecto.id, buzon: 'soporte@acme.es' };
    const r = await call('POST', `${RUTA}/peticiones`, admin(), cuerpo);
    expect(r.status, r.raw.toString()).toBe(202);
    expect(r.json.peticion).toMatchObject(cuerpo);
    expect(peticiones()).toHaveLength(1);
    expect(listAudit({ action: 'copias_externas_peticion' })[0].detail).toContain(`ensayo · ${proyecto.id} · soporte@acme.es`);
  });

  it('pide leer un documento guardado desde la copia, y lo audita', async () => {
    instalar();
    const cuerpo = { accion: 'ensayo', documento: 'DOC20260004', ejecucion: '20261222-120000' };
    const r = await call('POST', `${RUTA}/peticiones`, admin(), cuerpo);
    expect(r.status, r.raw.toString()).toBe(202);
    expect(r.json.peticion).toMatchObject(cuerpo);
    expect(listAudit({ action: 'copias_externas_peticion' })[0].detail).toContain('ensayo · DOC20260004 · 20261222-120000');
  });

  it('pide arrancar una web desde la copia, solo si es un servicio de repositorio del panel', async () => {
    instalar();
    const web = createService(proyecto.id, 'Web', 'web', 'git', { repoUrl: 'acme/web', branch: 'main', port: 3000, domains: [], webhookSecret: '' });
    const base = createService(proyecto.id, 'Base', 'base', 'database', { template: 'postgres', version: '16' });
    const r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'ensayo', web: web.id });
    expect(r.status, r.raw.toString()).toBe(202);
    expect(r.json.peticion).toMatchObject({ accion: 'ensayo', web: web.id });
    expect(listAudit({ action: 'copias_externas_peticion' })[0].detail).toContain(`ensayo · ${web.id}`);
    for (const id of [base.id, 'svc_0123456789abcdef']) {
      const otra = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'ensayo', web: id });
      expect(otra.json.code, id).toBe('web_no_encontrada');
    }
  });

  it('un ensayo sin nada que ensayar o con un valor que no es válido se rechaza', async () => {
    instalar();
    for (const cuerpo of [
      {},
      { buzon: '--proyecto' },
      { buzon: 'a@b.es; rm -rf /' },
      { buzon: 'Soporte@acme.es' },
      { proyecto: 'todos' },
      { web: 'svc_x; rm -rf /' },
      { documento: 'DOC2026' },
      { documento: '../documentos.key' },
      { buzon: 'a@acme.es', alcance: 'todo' },
    ]) {
      const r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'ensayo', ...cuerpo });
      expect(r.status, JSON.stringify(cuerpo)).toBe(400);
    }
    const ajeno = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'ensayo', proyecto: PROYECTO_AJENO });
    expect(ajeno.json.code).toBe('proyecto_no_encontrado');
    expect(peticiones()).toEqual([]);
  });

  it('escribe la petición con el nombre y el contenido que espera el host, y la audita', async () => {
    instalar();
    const antes = Date.now();
    const r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'copia' });
    expect(r.status, r.raw.toString()).toBe(202);

    const ficheros = peticiones();
    expect(ficheros).toHaveLength(1);
    expect(ficheros[0]).toMatch(/^[0-9]{13}-[0-9a-f]{4}\.json$/);
    const id = ficheros[0].replace(/\.json$/, '');
    expect(Number(id.slice(0, 13))).toBeGreaterThanOrEqual(antes);
    expect(r.json.peticion.id).toBe(id);

    const contenido = JSON.parse(fs.readFileSync(carpeta('peticiones', ficheros[0]), 'utf8'));
    expect(contenido).toEqual({ formato: 1, accion: 'copia', solicitadoPor: 'admin@example.com', fecha: expect.any(String) });
    expect(contenido.fecha).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    const auditoria = listAudit({ action: 'copias_externas_peticion' });
    expect(auditoria[0]).toMatchObject({ actor: 'admin@example.com', target_id: 'copias-externas' });
    expect(auditoria[0].detail).toContain(`${id}: copia`);

    // La situación la cuenta como pendiente y no admite otra.
    const d = (await call('GET', RUTA, admin())).json;
    expect(d).toMatchObject({ peticionesPendientes: 1, ocupada: true });
    expect(d.peticiones).toEqual([
      { id, accion: 'copia', proveedor: null, alcance: null, proyecto: null, ejecucion: null, solicitadoPor: 'admin@example.com', fecha: contenido.fecha },
    ]);
    const otra = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'comprobar' });
    expect(otra.status).toBe(409);
    expect(otra.json.code).toBe('copias_ocupadas');
    expect(otra.json.error).toMatch(/petición pendiente/);
    expect(peticiones()).toEqual(ficheros);
  });

  it('con una operación en marcha está ocupada; pasadas 12 h se da por interrumpida', async () => {
    const ahora = Date.now();
    instalar(estadoEjemplo({ enCurso: { accion: 'copia', inicio: iso(ahora - 2 * H), paso: 'Volumen skyway-web-db-data' } }));
    let r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'copia' });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: 'copias_ocupadas' });
    expect(r.json.error).toMatch(/una copia en curso/);

    instalar(estadoEjemplo({ enCurso: { accion: 'copia', inicio: iso(ahora - 13 * H), paso: 'Volumen skyway-web-db-data' } }));
    const d = (await call('GET', RUTA, admin())).json;
    expect(d).toMatchObject({ enCurso: false, enCursoInterrumpido: true, ocupada: false });
    r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'comprobar' });
    expect(r.status, r.raw.toString()).toBe(202);
  });

  it('un kit en preparación también la ocupa, salvo que lleve más de 12 h', async () => {
    instalar();
    escribir('kit.json', kitEjemplo({ estado: 'preparando', fichero: null, creado: iso(Date.now() - H) }));
    let r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'kit', alcance: 'todo' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('copias_ocupadas');

    escribir('kit.json', kitEjemplo({ estado: 'preparando', fichero: null, creado: iso(Date.now() - 13 * H) }));
    expect((await call('GET', RUTA, admin())).json).toMatchObject({ kitPreparando: false, kitInterrumpido: true });
    r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'kit', alcance: 'todo' });
    expect(r.status, r.raw.toString()).toBe(202);
  });

  it('con la copia diaria desactivada el host no atiende peticiones: se rechazan', async () => {
    instalar(estadoEjemplo({ programacion: { activa: false, hora: null, proxima: null } }));
    const r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'copia' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('copias_desactivadas');
    expect(r.json.error).toMatch(/sudo skyway copias activar/);
    expect(peticiones()).toEqual([]);
  });

  it('rechaza los cuerpos no válidos sin escribir nada', async () => {
    instalar();
    const auditadas = listAudit({ action: 'copias_externas_peticion' }).length;
    const malos: unknown[] = [
      {},
      { accion: 'borrar' },
      { accion: 'copia', alcance: 'todo' },
      { accion: 'comprobar', ejecucion: '20261013-033000' },
      { accion: 'kit' },
      { accion: 'kit', alcance: 'servidor' },
      { accion: 'kit', alcance: 'proyecto' },
      { accion: 'kit', alcance: 'todo', proyecto: proyecto.id },
      { accion: 'kit', alcance: 'proyecto', proyecto: '../../estado' },
      { accion: 'kit', alcance: 'proyecto', proyecto: 5 },
      { accion: 'kit', alcance: 'todo', ejecucion: '2026-10-13' },
      { accion: 'kit', alcance: 'todo', ejecucion: '20261013-033000; rm -rf /' },
      { accion: 'kit', alcance: 'todo', orden: 'rm -rf /' },
    ];
    for (const cuerpo of malos) {
      const r = await call('POST', `${RUTA}/peticiones`, admin(), cuerpo);
      expect(r.status, JSON.stringify(cuerpo)).toBe(400);
      expect(r.json.code, JSON.stringify(cuerpo)).toBe('peticion_no_valida');
      expect(r.json.error).not.toMatch(/Expected|Invalid|Required/);
    }
    expect(peticiones()).toEqual([]);
    expect(listAudit({ action: 'copias_externas_peticion' })).toHaveLength(auditadas);
  });

  it('un kit de un proyecto exige que el proyecto exista en el panel', async () => {
    instalar();
    const r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'kit', alcance: 'proyecto', proyecto: PROYECTO_AJENO });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('proyecto_no_encontrado');
    expect(peticiones()).toEqual([]);

    const ok = await call('POST', `${RUTA}/peticiones`, admin(), {
      accion: 'kit',
      alcance: 'proyecto',
      proyecto: proyecto.id,
      ejecucion: '20261013-033000',
    });
    expect(ok.status, ok.raw.toString()).toBe(202);
    const [fichero] = peticiones();
    expect(JSON.parse(fs.readFileSync(carpeta('peticiones', fichero), 'utf8'))).toEqual({
      formato: 1,
      accion: 'kit',
      alcance: 'proyecto',
      proyecto: proyecto.id,
      ejecucion: '20261013-033000',
      solicitadoPor: 'admin@example.com',
      fecha: expect.any(String),
    });
    expect(listAudit({ action: 'copias_externas_peticion' })[0].detail).toContain(`kit · proyecto · ${proyecto.id} · ejecución 20261013-033000`);
  });

  it('un kit completo sin ejecución no lleva la clave (el host usa la última completa)', async () => {
    instalar();
    const r = await call('POST', `${RUTA}/peticiones`, admin(), { accion: 'kit', alcance: 'todo' });
    expect(r.status).toBe(202);
    const [fichero] = peticiones();
    const contenido = JSON.parse(fs.readFileSync(carpeta('peticiones', fichero), 'utf8'));
    expect(contenido).toEqual({ formato: 1, accion: 'kit', alcance: 'todo', solicitadoPor: 'admin@example.com', fecha: expect.any(String) });
    // Ni restos del temporal: el host solo debe ver peticiones completas.
    expect(peticiones()).toEqual([fichero]);
    expect(fs.readdirSync(carpeta()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

// ======================= kit =======================

describe('kit', () => {
  it('se descarga con sesión de navegador, con su nombre, y queda auditado', async () => {
    instalar();
    const r = await call('GET', `${RUTA}/kit`, admin());
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/zip');
    expect(r.headers['content-disposition']).toBe(`attachment; filename="${ZIP}"`);
    expect(Number(r.headers['content-length'])).toBe(CONTENIDO_ZIP.length);
    expect(Buffer.compare(r.raw, CONTENIDO_ZIP)).toBe(0);
    expect(listAudit({ action: 'copias_externas_kit_descargado' })[0]).toMatchObject({ actor: 'admin@example.com', detail: ZIP });
  });

  it('un nombre con ruta en kit.json nunca sale de copias/kits', async () => {
    instalar();
    const descargas = listAudit({ action: 'copias_externas_kit_descargado' }).length;
    // Un fichero que no debe poder descargarse a través del kit.
    escribir('secreto.zip', 'no es del kit');
    for (const fichero of [
      '../estado.json',
      '../secreto.zip',
      `${ZIP}/../../estado.json`,
      '/etc/passwd',
      'kit-20261013-033000-..zip',
      'kit-20261013-033000-todo.zip\u0000.txt',
      'KIT-20261013-033000-TODO.ZIP',
    ]) {
      escribir('kit.json', kitEjemplo({ fichero }));
      const d = (await call('GET', RUTA, admin())).json;
      expect(d.kit, fichero).toMatchObject({ estado: 'listo', fichero: null });
      expect(d.kitDisponible, fichero).toBe(false);
      expect((await call('GET', `${RUTA}/kit`, admin())).status, fichero).toBe(404);
    }
    expect(listAudit({ action: 'copias_externas_kit_descargado' })).toHaveLength(descargas);
  });

  it('un enlace simbólico con el nombre del kit no se sigue', async () => {
    instalar();
    fs.rmSync(carpeta('kits', ZIP));
    fs.symlinkSync(carpeta('estado.json'), carpeta('kits', ZIP));
    expect((await call('GET', RUTA, admin())).json.kitDisponible).toBe(false);
    expect((await call('GET', `${RUTA}/kit`, admin())).status).toBe(404);
  });

  it('un kit en preparación o fallido no se descarga', async () => {
    instalar();
    escribir('kit.json', kitEjemplo({ estado: 'preparando' }));
    expect((await call('GET', `${RUTA}/kit`, admin())).status).toBe(404);
    escribir('kit.json', kitEjemplo({ estado: 'fallido', detalle: 'No queda espacio en el disco' }));
    const d = (await call('GET', RUTA, admin())).json;
    expect(d).toMatchObject({ kitDisponible: false, kit: { estado: 'fallido', detalle: 'No queda espacio en el disco' } });
    expect((await call('GET', `${RUTA}/kit`, admin())).status).toBe(404);
  });

  it('se elimina (zip y kit.json) y queda auditado', async () => {
    instalar();
    const r = await call('DELETE', `${RUTA}/kit`, adminBearer);
    expect(r.status, r.raw.toString()).toBe(200);
    expect(fs.existsSync(carpeta('kits', ZIP))).toBe(false);
    expect(fs.existsSync(carpeta('kit.json'))).toBe(false);
    expect(listAudit({ action: 'copias_externas_kit_eliminado' })[0]).toMatchObject({ actor: expect.stringContaining('admin@example.com'), detail: ZIP });

    expect((await call('DELETE', `${RUTA}/kit`, admin())).status).toBe(404);
    expect((await call('GET', `${RUTA}/kit`, admin())).status).toBe(404);
    expect((await call('GET', RUTA, admin())).json).toMatchObject({ kit: null, kitDisponible: false });
  });

  it('con un nombre manipulado se retira kit.json y nada más', async () => {
    instalar();
    escribir('kit.json', kitEjemplo({ fichero: '../estado.json' }));
    expect((await call('DELETE', `${RUTA}/kit`, admin())).status).toBe(200);
    expect(fs.existsSync(carpeta('kit.json'))).toBe(false);
    expect(fs.existsSync(carpeta('estado.json'))).toBe(true);

    // Un kit.json ilegible también se puede retirar.
    escribir('kit.json', '{roto');
    expect((await call('DELETE', `${RUTA}/kit`, admin())).status).toBe(200);
    expect(fs.existsSync(carpeta('kit.json'))).toBe(false);
  });

  it('no se elimina mientras se prepara, salvo que lleve más de 12 h', async () => {
    instalar();
    escribir('kit.json', kitEjemplo({ estado: 'preparando', creado: iso(Date.now() - H) }));
    const r = await call('DELETE', `${RUTA}/kit`, admin());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('kit_en_preparacion');
    expect(fs.existsSync(carpeta('kit.json'))).toBe(true);

    escribir('kit.json', kitEjemplo({ estado: 'preparando', creado: iso(Date.now() - 13 * H) }));
    expect((await call('DELETE', `${RUTA}/kit`, admin())).status).toBe(200);
  });
});

// ======================= avisos =======================

// ======================= configuración desde el panel =======================

describe('configuración del destino y ajustes', () => {
  const CONFIG = `${RUTA}/configuracion`;
  const AJUSTES = `${RUTA}/ajustes`;
  const SEGUNDA = `${RUTA}/segunda-contrasena`;
  /** La contraseña de la cuenta de la administración. */
  const CUENTA = 'contraseña1';
  let privada: crypto.KeyObject;
  let publicaPem = '';

  // Secretos reconocibles: ninguno puede aparecer en claro en la petición, la respuesta ni la auditoría.
  const CLAVE_ID = '0051a2b3c4d5e6f0000000001';
  const CLAVE_SECRETA = 'K005SecretoDeLaClaveMaestraXyZ123';
  const CONTRASENA = 'contraseña-de-las-copias-ñandú-€-2026';
  const AVISO = 'https://hc-ping.com/1b2c3d4e-5f60-7182-93a4-b5c6d7e8f901';
  // Más de 400 bytes: se trocea en varios bloques.
  const TOKEN_DRIVE = JSON.stringify({
    access_token: `ya29.${'A'.repeat(300)}`,
    token_type: 'Bearer',
    refresh_token: `1//${'r'.repeat(200)}`,
    expiry: '2026-12-21T12:00:00.000Z',
  });

  beforeAll(() => {
    const par = crypto.generateKeyPairSync('rsa', { modulusLength: 4096 });
    privada = par.privateKey;
    publicaPem = par.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  });

  /** Copias preparadas para recibir configuración: clave pública del host y, si se indica, un estado. */
  function preparar(estado?: Record<string, unknown>): void {
    escribir('clave-publica.pem', publicaPem);
    if (estado) escribir('estado.json', estado);
  }

  function descifrar(bloques: unknown): string {
    expect(Array.isArray(bloques)).toBe(true);
    const partes = (bloques as unknown[]).map((b) => {
      expect(typeof b).toBe('string');
      const claro = crypto.privateDecrypt(
        { key: privada, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        Buffer.from(b as string, 'base64'),
      );
      expect(claro.length).toBeLessThanOrEqual(400);
      return claro;
    });
    return Buffer.concat(partes).toString('utf8');
  }

  function unicaPeticion(): Json {
    const ficheros = peticiones();
    expect(ficheros).toHaveLength(1);
    return JSON.parse(fs.readFileSync(carpeta('peticiones', ficheros[0]), 'utf8'));
  }

  function sinSecretos(texto: string, secretos: string[]): void {
    for (const secreto of secretos) {
      expect(texto).not.toContain(secreto);
      // Tampoco una parte reconocible (el primer bloque de un secreto largo).
      expect(texto).not.toContain(secreto.slice(0, 24));
    }
  }

  const backblaze = (cambios: Record<string, unknown> = {}) => ({
    proveedor: 'backblaze',
    bucket: 'copias-skyway',
    prefijo: 'servidor-1',
    claveId: CLAVE_ID,
    claveSecreta: CLAVE_SECRETA,
    contrasena: CONTRASENA,
    ...cambios,
  });

  it('sin la clave pública del host no se puede enviar: 409 y la situación lo indica', async () => {
    escribir('estado.json', estadoEjemplo({ configuradas: false }));
    expect((await call('GET', RUTA, admin())).json.receptor).toBe(false);
    const r = await call('POST', CONFIG, admin(), backblaze());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('copias_no_preparadas');
    expect(r.json.error).toMatch(/sudo skyway copias preparar/);
    expect(peticiones()).toEqual([]);

    preparar();
    expect((await call('GET', RUTA, admin())).json.receptor).toBe(true);
  });

  it('una clave pública rota, pequeña, que no es RSA, desmesurada o enlazada no cuenta como receptor', async () => {
    const pequena = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' });
    const malas: (string | Buffer)[] = [
      'no es una clave',
      publicaPem.slice(0, 200),
      pequena,
      ec,
      `${publicaPem}${' '.repeat(17 * 1024)}`,
    ];
    for (const mala of malas) {
      escribir('clave-publica.pem', mala);
      expect((await call('GET', RUTA, admin())).json.receptor).toBe(false);
      expect((await call('POST', CONFIG, admin(), backblaze())).json.code).toBe('copias_no_preparadas');
    }
    // Un enlace simbólico a una clave válida tampoco: el host la escribe como fichero normal.
    fs.rmSync(carpeta('clave-publica.pem'));
    escribir('otra.pem', publicaPem);
    fs.symlinkSync(carpeta('otra.pem'), carpeta('clave-publica.pem'));
    expect((await call('GET', RUTA, admin())).json.receptor).toBe(false);
    expect(peticiones()).toEqual([]);
  });

  it('exige administrador con sesión de navegador', async () => {
    preparar();
    for (const url of [CONFIG, AJUSTES]) {
      const body = url === CONFIG ? backblaze() : { hora: '04:00' };
      expect((await call('POST', url, {}, body)).status, url).toBe(401);
      for (const quien of [ownerA, memberA]) expect((await call('POST', url, quien, body)).status, url).toBe(403);
      const token = await call('POST', url, adminBearer, body);
      expect(token.status, url).toBe(403);
      expect(token.json.error).toMatch(/sesión de navegador/);
    }
    expect(peticiones()).toEqual([]);
  });

  it('Backblaze: la petición lleva el destino en claro y los secretos cifrados por bloques', async () => {
    preparar();
    const r = await call('POST', CONFIG, admin(), backblaze({ hora: '04:15', retencion: { diarias: 7, semanales: 4, mensuales: 6 }, avisoUrl: AVISO }));
    expect(r.status, r.raw.toString()).toBe(202);
    const id = peticiones()[0].replace(/\.json$/, '');
    expect(r.json).toEqual({ ok: true, peticion: { id, accion: 'configurar', proveedor: 'backblaze' } });

    const crudo = fs.readFileSync(carpeta('peticiones', `${id}.json`), 'utf8');
    sinSecretos(crudo, [CLAVE_ID, CLAVE_SECRETA, CONTRASENA, AVISO]);
    sinSecretos(r.raw.toString(), [CLAVE_ID, CLAVE_SECRETA, CONTRASENA, AVISO]);
    const p = JSON.parse(crudo);
    expect(p).toMatchObject({
      formato: 1,
      accion: 'configurar',
      proveedor: 'backblaze',
      bucket: 'copias-skyway',
      prefijo: 'servidor-1',
      hora: '04:15',
      retencion: { diarias: 7, semanales: 4, mensuales: 6 },
      solicitadoPor: 'admin@example.com',
      fecha: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
    });
    expect(Object.keys(p.cifrado).sort()).toEqual(['avisoUrl', 'claveId', 'claveSecreta', 'contrasena']);
    expect(descifrar(p.cifrado.claveId)).toBe(CLAVE_ID);
    expect(descifrar(p.cifrado.claveSecreta)).toBe(CLAVE_SECRETA);
    // Caracteres de varios bytes: se recuperan igual.
    expect(descifrar(p.cifrado.contrasena)).toBe(CONTRASENA);
    expect(descifrar(p.cifrado.avisoUrl)).toBe(AVISO);
    // Nada de secretos fuera de `cifrado`.
    expect(p.claveId).toBeUndefined();
    expect(p.contrasena).toBeUndefined();

    const auditoria = listAudit({ action: 'copias_externas_configuracion' });
    expect(auditoria[0]).toMatchObject({ actor: 'admin@example.com', target_id: 'copias-externas' });
    expect(auditoria[0].detail).toBe(`${id}: configurar · Backblaze B2 · bucket copias-skyway · prefijo servidor-1`);
    sinSecretos(JSON.stringify(listAudit({})), [CLAVE_ID, CLAVE_SECRETA, CONTRASENA, AVISO, TOKEN_DRIVE]);

    // La situación la cuenta como pendiente, con su destino y sin nada más.
    const d = (await call('GET', RUTA, admin())).json;
    expect(d).toMatchObject({ ocupada: true, receptor: true });
    // La huella es la que imprime el host (SHA-256 del DER de la clave pública).
    const der = crypto.createPublicKey(publicaPem).export({ type: 'spki', format: 'der' });
    const hex = crypto.createHash('sha256').update(der).digest('hex').toUpperCase();
    expect(d.huellaClave).toBe(hex.match(/.{4}/g)!.join(' '));
    expect(d.huellaClave).toMatch(/^([0-9A-F]{4} ){15}[0-9A-F]{4}$/);
    expect(d.peticiones[0]).toMatchObject({ id, accion: 'configurar', proveedor: 'backblaze' });
    sinSecretos(JSON.stringify(d), [CLAVE_ID, CLAVE_SECRETA, CONTRASENA, AVISO]);

    // Ocupada: no se admite otra.
    const otra = await call('POST', CONFIG, admin(), backblaze());
    expect(otra.status).toBe(409);
    expect(otra.json.code).toBe('copias_ocupadas');
    expect(peticiones()).toHaveLength(1);
  });

  it('Google Drive: un token de más de 400 bytes se trocea y se recupera entero', async () => {
    preparar();
    expect(Buffer.byteLength(TOKEN_DRIVE)).toBeGreaterThan(400);
    const r = await call('POST', CONFIG, admin(), {
      proveedor: 'drive',
      carpeta: 'Copias/skyway',
      driveToken: TOKEN_DRIVE,
      driveClienteId: '1234-abc.apps.googleusercontent.com',
      driveClienteSecreto: 'GOCSPX-secretoDelCliente',
      contrasena: CONTRASENA,
    });
    expect(r.status, r.raw.toString()).toBe(202);
    expect(r.json.peticion).toMatchObject({ accion: 'configurar', proveedor: 'drive' });
    const crudo = fs.readFileSync(carpeta('peticiones', peticiones()[0]), 'utf8');
    sinSecretos(crudo, [TOKEN_DRIVE, 'GOCSPX-secretoDelCliente', '1234-abc.apps.googleusercontent.com', CONTRASENA, 'ya29.AAAA']);
    const p = unicaPeticion();
    expect(p).toMatchObject({ accion: 'configurar', proveedor: 'drive', prefijo: 'Copias/skyway' });
    expect(p.bucket).toBeUndefined();
    expect(p.endpoint).toBeUndefined();
    expect(p.cifrado.driveToken.length).toBeGreaterThan(1);
    expect(descifrar(p.cifrado.driveToken)).toBe(TOKEN_DRIVE);
    expect(descifrar(p.cifrado.driveClienteId)).toBe('1234-abc.apps.googleusercontent.com');
    expect(descifrar(p.cifrado.driveClienteSecreto)).toBe('GOCSPX-secretoDelCliente');
    expect(descifrar(p.cifrado.contrasena)).toBe(CONTRASENA);
    expect(listAudit({ action: 'copias_externas_configuracion' })[0].detail).toContain('Google Drive · carpeta Copias/skyway');
  });

  it('otro S3 compatible: endpoint, región y bucket', async () => {
    preparar();
    const r = await call('POST', CONFIG, admin(), {
      proveedor: 'otro',
      endpoint: 'https://s3.eu-central-003.example.com:8443',
      region: 'eu-central-003',
      bucket: 'mi.bucket-1',
      claveId: CLAVE_ID,
      claveSecreta: CLAVE_SECRETA,
      contrasena: CONTRASENA,
    });
    expect(r.status, r.raw.toString()).toBe(202);
    const p = unicaPeticion();
    expect(p).toMatchObject({
      proveedor: 'otro',
      endpoint: 'https://s3.eu-central-003.example.com:8443',
      region: 'eu-central-003',
      bucket: 'mi.bucket-1',
    });
    expect(descifrar(p.cifrado.claveSecreta)).toBe(CLAVE_SECRETA);
  });

  it('la contraseña es obligatoria hasta que el host la guarda, y después no se admite', async () => {
    preparar(estadoEjemplo({ configuradas: false, contrasenaGuardada: false }));
    const sin = await call('POST', CONFIG, admin(), backblaze({ contrasena: undefined }));
    expect(sin.status).toBe(400);
    expect(sin.json.code).toBe('contrasena_obligatoria');

    preparar(estadoEjemplo({ contrasenaGuardada: true }));
    const con = await call('POST', CONFIG, admin(), backblaze());
    expect(con.status).toBe(400);
    expect(con.json.code).toBe('contrasena_guardada');
    expect(con.json.error).toMatch(/se mantiene la existente/);
    expect(peticiones()).toEqual([]);

    const r = await call('POST', CONFIG, admin(), backblaze({ contrasena: undefined }));
    expect(r.status, r.raw.toString()).toBe(202);
    const p = unicaPeticion();
    expect(p.cifrado.contrasena).toBeUndefined();
    expect(descifrar(p.cifrado.claveId)).toBe(CLAVE_ID);
  });

  it('rechaza las configuraciones no válidas sin escribir nada ni mostrar los secretos', async () => {
    preparar();
    const auditadas = listAudit({ action: 'copias_externas_configuracion' }).length;
    const malos: unknown[] = [
      {},
      { proveedor: 'dropbox', claveId: CLAVE_ID },
      backblaze({ claveId: undefined }),
      backblaze({ claveSecreta: '' }),
      backblaze({ claveSecreta: `${CLAVE_SECRETA} con espacios` }),
      backblaze({ bucket: 'Bucket_Mayúsculas' }),
      backblaze({ bucket: 'ab' }),
      backblaze({ prefijo: '../fuera' }),
      backblaze({ prefijo: 'a/../b' }),
      backblaze({ prefijo: '/absoluta' }),
      backblaze({ prefijo: 'x'.repeat(201) }),
      backblaze({ endpoint: 'https://s3.example.com' }),
      backblaze({ hora: '24:00' }),
      backblaze({ hora: '3:30' }),
      backblaze({ retencion: { diarias: 0, semanales: 4, mensuales: 6 } }),
      backblaze({ retencion: { diarias: 7, semanales: 27, mensuales: 6 } }),
      backblaze({ retencion: { diarias: 7, semanales: 4, mensuales: 7 } }),
      backblaze({ retencion: { diarias: 7.5, semanales: 4, mensuales: 6 } }),
      backblaze({ retencion: { diarias: 7 } }),
      backblaze({ avisoUrl: 'http://hc-ping.com/abc' }),
      backblaze({ avisoUrl: `https://hc-ping.com/${'a'.repeat(300)}` }),
      backblaze({ contrasena: 'corta' }),
      backblaze({ contrasena: 'x'.repeat(129) }),
      backblaze({ contrasena: `${CONTRASENA}\nsalto` }),
      { proveedor: 'otro', bucket: 'mi-bucket', claveId: CLAVE_ID, claveSecreta: CLAVE_SECRETA, contrasena: CONTRASENA },
      { proveedor: 'otro', endpoint: 'ftp://s3.example.com', bucket: 'mi-bucket', claveId: CLAVE_ID, claveSecreta: CLAVE_SECRETA, contrasena: CONTRASENA },
      { proveedor: 'otro', endpoint: 'https://s3.example.com/ruta', bucket: 'mi-bucket', claveId: CLAVE_ID, claveSecreta: CLAVE_SECRETA, contrasena: CONTRASENA },
      { proveedor: 'otro', endpoint: 'https://s3.example.com', region: 'EU Central', bucket: 'mi-bucket', claveId: CLAVE_ID, claveSecreta: CLAVE_SECRETA, contrasena: CONTRASENA },
      { proveedor: 'drive', driveToken: 'no es JSON', contrasena: CONTRASENA },
      { proveedor: 'drive', driveToken: JSON.stringify({ token_type: 'Bearer' }), contrasena: CONTRASENA },
      { proveedor: 'drive', driveToken: JSON.stringify({ refresh_token: 'x'.repeat(4100) }), contrasena: CONTRASENA },
      { proveedor: 'drive', driveToken: TOKEN_DRIVE, driveClienteId: 'solo-el-id', contrasena: CONTRASENA },
      { proveedor: 'drive', driveToken: TOKEN_DRIVE, contrasena: CONTRASENA },
      { proveedor: 'drive', driveToken: TOKEN_DRIVE, bucket: 'mi-bucket', contrasena: CONTRASENA },
      { proveedor: 'drive', driveToken: TOKEN_DRIVE, carpeta: '..', contrasena: CONTRASENA },
    ];
    for (const body of malos) {
      const r = await call('POST', CONFIG, admin(), body);
      expect(r.status, JSON.stringify(body).slice(0, 200)).toBe(400);
      expect(r.json.code).toMatch(/^(peticion_no_valida|contrasena_obligatoria)$/);
      sinSecretos(r.raw.toString(), [CLAVE_ID, CLAVE_SECRETA, CONTRASENA, TOKEN_DRIVE]);
    }
    expect(peticiones()).toEqual([]);
    expect(listAudit({ action: 'copias_externas_configuracion' })).toHaveLength(auditadas);
  });

  it('ajustes: exigen copias instaladas y llevan la URL del vigilante cifrada', async () => {
    preparar();
    let r = await call('POST', AJUSTES, admin(), { hora: '04:00' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('copias_no_instaladas');

    instalar();
    fs.rmSync(carpeta('clave-publica.pem'));
    r = await call('POST', AJUSTES, admin(), { hora: '04:00' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('copias_no_preparadas');

    preparar();
    for (const malo of [
      {},
      { avisoUrl: AVISO, quitarAviso: true },
      { quitarAviso: false },
      { hora: '04:00', bucket: 'otro' },
      { retencion: { diarias: 181, semanales: 4, mensuales: 6 } },
      { avisoUrl: 'hc-ping.com/abc' },
    ]) {
      r = await call('POST', AJUSTES, admin(), malo);
      expect(r.status, JSON.stringify(malo)).toBe(400);
      expect(r.json.code).toBe('peticion_no_valida');
    }
    expect(peticiones()).toEqual([]);

    r = await call('POST', AJUSTES, admin(), { hora: '05:45', retencion: { diarias: 14, semanales: 8, mensuales: 5 }, avisoUrl: AVISO });
    expect(r.status, r.raw.toString()).toBe(202);
    const id = peticiones()[0].replace(/\.json$/, '');
    expect(r.json).toEqual({ ok: true, peticion: { id, accion: 'ajustes' } });
    const crudo = fs.readFileSync(carpeta('peticiones', `${id}.json`), 'utf8');
    sinSecretos(crudo, [AVISO]);
    const p = JSON.parse(crudo);
    expect(p).toMatchObject({
      formato: 1,
      accion: 'ajustes',
      hora: '05:45',
      retencion: { diarias: 14, semanales: 8, mensuales: 5 },
      solicitadoPor: 'admin@example.com',
    });
    expect(p.quitarAviso).toBeUndefined();
    expect(descifrar(p.cifrado.avisoUrl)).toBe(AVISO);
    const auditoria = listAudit({ action: 'copias_externas_ajustes' });
    expect(auditoria[0].detail).toBe(`${id}: ajustes · hora 05:45 · retención 14/8/5 · vigilante externo configurado`);
    sinSecretos(JSON.stringify(listAudit({})), [AVISO]);

    // Ocupada por la anterior.
    r = await call('POST', AJUSTES, admin(), { quitarAviso: true });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('copias_ocupadas');

    fs.rmSync(carpeta('peticiones'), { recursive: true });
    r = await call('POST', AJUSTES, admin(), { quitarAviso: true });
    expect(r.status, r.raw.toString()).toBe(202);
    expect(unicaPeticion()).toMatchObject({ accion: 'ajustes', quitarAviso: true, cifrado: {} });

    fs.rmSync(carpeta('peticiones'), { recursive: true });
    expect((await call('POST', AJUSTES, admin(), { borradoCorreo: 'true' })).status).toBe(400);
    r = await call('POST', AJUSTES, admin(), { borradoCorreo: false });
    expect(r.status, r.raw.toString()).toBe(202);
    expect(unicaPeticion()).toMatchObject({ accion: 'ajustes', borradoCorreo: false, cifrado: {} });
    expect(listAudit({ action: 'copias_externas_ajustes' })[0].detail).toContain('borrado completo del correo eliminado desactivado');
  });

  it('segunda contraseña: la añade una sesión con la contraseña de la cuenta, cifrada, auditada y con aviso', async () => {
    const nueva = 'segunda-contraseña-ñ-€-2026-larga';
    const cuerpo = { operacion: 'anadir', etiqueta: '  Caja fuerte ', contrasena: nueva, actual: CUENTA };
    const con = (segundaContrasena: unknown) => {
      fs.rmSync(carpeta('peticiones'), { recursive: true, force: true });
      preparar(estadoEjemplo({ segundaContrasena }));
    };

    // Con unas herramientas del servidor anteriores no se puede.
    preparar(estadoEjemplo());
    let r = await call('POST', SEGUNDA, admin(), cuerpo);
    expect([r.status, r.json.code]).toEqual([409, 'copias_no_preparadas']);

    con({ otras: 0, etiqueta: null, desde: null });
    expect((await call('GET', RUTA, admin())).json.estado.segundaContrasena).toEqual({ otras: 0, etiqueta: null, desde: null });
    r = await call('POST', SEGUNDA, admin(), { ...cuerpo, actual: 'otra-contraseña' });
    expect([r.status, r.json.code]).toEqual([400, 'invalid_password']);
    expect(listAudit({ action: 'copias_externas_segunda_rechazada' })).toHaveLength(1);
    expect(peticiones()).toEqual([]);
    expect(listAlerts({}).filter((a) => a.type === ALERTA_COPIAS_CONTRASENA)).toEqual([]);

    r = await call('POST', SEGUNDA, admin(), cuerpo);
    expect(r.status, r.raw.toString()).toBe(202);
    const id = peticiones()[0].replace(/\.json$/, '');
    expect(r.json).toEqual({ ok: true, peticion: { id, accion: 'segunda-contrasena', operacion: 'anadir' } });
    const crudo = fs.readFileSync(carpeta('peticiones', `${id}.json`), 'utf8');
    const p = JSON.parse(crudo);
    expect(p).toMatchObject({ formato: 1, accion: 'segunda-contrasena', operacion: 'anadir', etiqueta: 'Caja fuerte', solicitadoPor: 'admin@example.com' });
    expect(descifrar(p.cifrado.contrasena)).toBe(nueva);
    expect(listAudit({ action: 'copias_externas_segunda_contrasena' })[0].detail).toBe(`${id}: añadir · etiqueta «Caja fuerte»`);
    const aviso = listAlerts({}).filter((a) => a.type === ALERTA_COPIAS_CONTRASENA);
    expect(aviso).toHaveLength(1);
    expect(aviso[0]).toMatchObject({ severity: 'warning', project_id: null });
    expect(aviso[0].message).toBe('admin@example.com ha solicitado añadir la segunda contraseña de las copias externas («Caja fuerte»).');
    // Ni la segunda ni la de la cuenta quedan en claro en ningún sitio.
    for (const texto of [crudo, r.raw.toString(), JSON.stringify(listAudit({})), JSON.stringify(aviso)]) sinSecretos(texto, [nueva, CUENTA]);

    // Una a la vez; y con una puesta no se añade otra: se cambia o se quita.
    expect((await call('POST', SEGUNDA, admin(), cuerpo)).json.code).toBe('copias_ocupadas');
    con({ otras: 1, etiqueta: 'Caja fuerte', desde: iso(Date.now()) });
    expect((await call('POST', SEGUNDA, admin(), cuerpo)).json.code).toBe('segunda_contrasena');
    expect((await call('POST', SEGUNDA, admin(), { ...cuerpo, operacion: 'cambiar' })).status).toBe(202);
    con({ otras: 1, etiqueta: 'Caja fuerte', desde: iso(Date.now()) });
    expect((await call('POST', SEGUNDA, admin(), { operacion: 'quitar', actual: CUENTA })).status).toBe(202);
    const quitar = unicaPeticion();
    expect(quitar).toMatchObject({ accion: 'segunda-contrasena', operacion: 'quitar' });
    expect(quitar.cifrado).toBeUndefined();
    expect(listAlerts({}).filter((a) => a.type === ALERTA_COPIAS_CONTRASENA)).toHaveLength(3);
    con({ otras: 0, etiqueta: null, desde: null });
    expect((await call('POST', SEGUNDA, admin(), { operacion: 'quitar', actual: CUENTA })).json.code).toBe('segunda_contrasena');
  });

  it('segunda contraseña: ni un token ni un cuerpo no válido la cambian, y los intentos tienen límite', async () => {
    preparar(estadoEjemplo({ segundaContrasena: { otras: 0, etiqueta: null, desde: null } }));
    const cuerpo = { operacion: 'anadir', etiqueta: 'Caja fuerte', contrasena: 'segunda-contrasena-de-prueba', actual: CUENTA };
    const conToken = await call('POST', SEGUNDA, adminBearer, cuerpo);
    expect(conToken.status).toBe(403);
    expect(conToken.json.error).toMatch(/sesión de navegador/);
    expect((await call('POST', SEGUNDA, ownerA, cuerpo)).status).toBe(403);
    // El límite es de cada cuenta: con una propia no depende de las demás pruebas.
    const sesion = async (email: string): Promise<Record<string, string>> => {
      createUser(email, hashPassword(CUENTA), 'admin', null);
      const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: SAME_ORIGIN, payload: { email, password: CUENTA } });
      expect(r.statusCode, r.body).toBe(200);
      return { cookie: String(r.headers['set-cookie']).split(';')[0], ...SAME_ORIGIN };
    };
    let quien = await sesion('admin2@example.com');
    for (const [cambio, mensaje] of [
      [{ contrasena: 'diecinueve-letras-x' }, /al menos 20/],
      [{ contrasena: ' segunda-contrasena-de-prueba' }, /espacio/],
      [{ contrasena: 'segunda-contrasena\nde-prueba' }, /caracteres de control/],
      [{ contrasena: 'x'.repeat(129) }, /128/],
      [{ etiqueta: '  ' }, /etiqueta/],
      [{ etiqueta: 'x'.repeat(61) }, /60/],
      [{ actual: undefined }, /contraseña de tu cuenta/],
      [{ operacion: 'quitar' }, /no corresponden/],
      [{ operacion: 'otra' }, /«anadir», «cambiar» o «quitar»/],
    ] as [Record<string, unknown>, RegExp][]) {
      const r = await call('POST', SEGUNDA, quien, { ...cuerpo, ...cambio });
      expect(r.status, JSON.stringify(cambio)).toBe(400);
      expect(r.json.error).toMatch(mensaje);
      sinSecretos(r.raw.toString(), ['diecinueve-letras-x', 'segunda-contrasena']);
    }
    expect(peticiones()).toEqual([]);
    quien = await sesion('admin3@example.com');
    let ultimo = 0;
    let intentos = 0;
    while (ultimo !== 429 && intentos < 20) {
      ultimo = (await call('POST', SEGUNDA, quien, { ...cuerpo, actual: `mala-${intentos}` })).status;
      intentos++;
    }
    expect([ultimo, intentos]).toEqual([429, 11]);
    expect(peticiones()).toEqual([]);
  });

  it('el estado nuevo del host se lee: proveedor, región, retención, vigilante y contraseña', async () => {
    preparar(
      estadoEjemplo({
        destino: { proveedor: 'drive', endpoint: null, region: null, bucket: null, prefijo: 'Copias/skyway' },
        retencion: { diarias: 7, semanales: 4, mensuales: 6 },
        avisoExterno: true,
        contrasenaGuardada: true,
      }),
    );
    const d = (await call('GET', RUTA, admin())).json;
    expect(d.estado).toMatchObject({
      destino: { proveedor: 'drive', endpoint: null, region: null, bucket: null, prefijo: 'Copias/skyway' },
      retencion: { diarias: 7, semanales: 4, mensuales: 6 },
      avisoExterno: true,
      contrasenaGuardada: true,
    });
    // Un proveedor desconocido o un tipo inesperado quedan en null sin invalidar el resto.
    preparar(estadoEjemplo({ destino: { proveedor: 'ftp', bucket: 'b' }, avisoExterno: 'sí', contrasenaGuardada: 1 }));
    const e = (await call('GET', RUTA, admin())).json.estado;
    expect(e.destino).toMatchObject({ proveedor: null, bucket: 'b' });
    expect(e.avisoExterno).toBeNull();
    expect(e.contrasenaGuardada).toBeNull();
  });

  it('las copias de cada hora, de Skyway y del correo, se leen por separado', async () => {
    const skyway = { id: '20261013-092000', fin: iso(Date.now() - H), resultado: 'correcta', detalle: '1,2 MB nuevos, en 9 s' };
    const correo = { id: '20261013-092010', fin: iso(Date.now() - H), resultado: 'fallida', detalle: 'No queda espacio' };
    preparar(estadoEjemplo({ ultimaHoraria: skyway, ultimaHorariaCorreo: { ...correo, fallosSeguidos: 1 } }));
    const { estado } = (await call('GET', RUTA, admin())).json;
    expect(estado.ultimaHoraria).toEqual(skyway);
    expect(estado.ultimaHorariaCorreo).toEqual(correo);
    expect(estado.sinCopias).toBeNull();
  });

  it('en un servidor en espera, dice desde cuándo y por qué no hace copias', async () => {
    const sinCopias = { desde: iso(Date.now() - H), motivo: 'Este servidor está en espera: no se hacen copias.' };
    preparar(estadoEjemplo({ sinCopias }));
    expect((await call('GET', RUTA, admin())).json.estado.sinCopias).toEqual(sinCopias);
  });
});

describe('avisos de copias atrasadas o fallidas', () => {
  const abiertas = (tipo: string) => listAlerts({ openOnly: true, limit: 200 }).filter((a) => a.type === tipo);
  const todas = (tipo: string) => listAlerts({ limit: 200 }).filter((a) => a.type === tipo);
  const t0 = Date.parse('2026-10-13T12:00:00Z');

  /** Estado con la última copia correcta terminada `horas` antes de `t0`. */
  function conUltimaCorrecta(id: string, horas: number, cambios: Record<string, unknown> = {}) {
    const fin = iso(t0 - horas * H);
    return estadoEjemplo(
      {
        ultima: { id, inicio: fin, fin, resultado: 'correcta', motivo: 'programada' },
        ultimaCorrecta: { id, fin },
        ...cambios,
      },
      t0,
    );
  }

  it('sin copias instaladas no avisa de nada', () => {
    comprobarCopiasExternas(new Date(t0));
    escribir('estado.json', '{roto');
    comprobarCopiasExternas(new Date(t0));
    expect(todas(ALERTA_COPIAS_ATRASADAS)).toEqual([]);
    expect(todas(ALERTA_COPIAS_FALLIDAS)).toEqual([]);
  });

  it('avisa una vez cuando la última correcta tiene más de 26 h, y se resuelve con una copia nueva', () => {
    escribir('estado.json', conUltimaCorrecta('20261012-033000', 10));
    comprobarCopiasExternas(new Date(t0));
    expect(todas(ALERTA_COPIAS_ATRASADAS)).toEqual([]);

    escribir('estado.json', conUltimaCorrecta('20261012-033000', 30));
    for (let i = 0; i < 3; i++) comprobarCopiasExternas(new Date(t0 + i * 600_000));
    expect(todas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(1);
    const [alerta] = abiertas(ALERTA_COPIAS_ATRASADAS);
    expect(alerta).toMatchObject({ severity: 'warning', title: 'Copias externas atrasadas', project_id: null, service_id: null });
    expect(alerta.message).toContain('12/10/2026 a las 06:00 UTC');

    // Un estado.json que un momento no se puede leer no retira el aviso ni lo duplica después.
    escribir('estado.json', '{roto');
    comprobarCopiasExternas(new Date(t0 + H));
    expect(abiertas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(1);
    escribir('estado.json', conUltimaCorrecta('20261012-033000', 30));
    comprobarCopiasExternas(new Date(t0 + H));
    expect(todas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(1);

    // Resuelta a mano mientras nada cambia: no vuelve a aparecer en la vuelta siguiente.
    resolveAlert(alerta.id);
    comprobarCopiasExternas(new Date(t0 + H));
    expect(abiertas(ALERTA_COPIAS_ATRASADAS)).toEqual([]);
    expect(todas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(1);

    // Una copia correcta nueva: al día.
    escribir('estado.json', conUltimaCorrecta('20261013-033000', 1));
    comprobarCopiasExternas(new Date(t0));
    expect(abiertas(ALERTA_COPIAS_ATRASADAS)).toEqual([]);

    // Si esa también se queda vieja, es otro aviso; con una copia en marcha se espera a que termine.
    const despues = new Date(t0 + 30 * H);
    escribir(
      'estado.json',
      conUltimaCorrecta('20261013-033000', 1, { enCurso: { accion: 'copia', inicio: iso(t0 + 29 * H), paso: 'Subida' } }),
    );
    comprobarCopiasExternas(despues);
    expect(abiertas(ALERTA_COPIAS_ATRASADAS)).toEqual([]);
    escribir('estado.json', conUltimaCorrecta('20261013-033000', 1));
    comprobarCopiasExternas(despues);
    comprobarCopiasExternas(despues);
    expect(abiertas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(1);
    expect(todas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(2);

    // Copia diaria desactivada: el aviso de atraso deja de aplicar.
    escribir('estado.json', conUltimaCorrecta('20261013-033000', 1, { programacion: { activa: false } }));
    comprobarCopiasExternas(despues);
    expect(abiertas(ALERTA_COPIAS_ATRASADAS)).toEqual([]);
  });

  it('sin ninguna copia correcta cuenta desde que el panel ve activa la copia diaria', () => {
    escribir('estado.json', estadoEjemplo({ ultima: null, ultimaCorrecta: null }, t0));
    const antes = todas(ALERTA_COPIAS_ATRASADAS).length;
    comprobarCopiasExternas(new Date(t0));
    comprobarCopiasExternas(new Date(t0 + 20 * H));
    expect(todas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(antes);
    comprobarCopiasExternas(new Date(t0 + 27 * H));
    comprobarCopiasExternas(new Date(t0 + 28 * H));
    expect(todas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(antes + 1);
    const [aviso] = abiertas(ALERTA_COPIAS_ATRASADAS);
    expect(abiertas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(1);
    expect(aviso.message).toMatch(/No consta ninguna copia externa correcta/);

    escribir('estado.json', conUltimaCorrecta('20261014-033000', -26));
    comprobarCopiasExternas(new Date(t0 + 28 * H));
    expect(abiertas(ALERTA_COPIAS_ATRASADAS)).toEqual([]);
  });

  it('avisa una vez si la copia de cada hora deja de ejecutarse, y no si está desactivada', () => {
    const detenidas = () => abiertas(ALERTA_COPIAS_ATRASADAS).filter((a) => a.title === 'Copia de Skyway de cada hora detenida');
    const con = (horas: number, horaria: boolean) =>
      conUltimaCorrecta('20261013-033000', 6, {
        programacion: { activa: true, horaria },
        ultimaHoraria: { id: '20261013-082000', fin: iso(t0 - horas * H), resultado: 'correcta', detalle: null },
      });
    escribir('estado.json', con(2, true));
    comprobarCopiasExternas(new Date(t0));
    expect(detenidas()).toEqual([]);
    escribir('estado.json', con(3.5, false));
    comprobarCopiasExternas(new Date(t0));
    expect(detenidas()).toEqual([]);
    escribir('estado.json', con(3.5, true));
    comprobarCopiasExternas(new Date(t0));
    comprobarCopiasExternas(new Date(t0));
    expect(detenidas()).toHaveLength(1);
    // Sin tocar el aviso de la diaria, que está al día.
    expect(abiertas(ALERTA_COPIAS_ATRASADAS)).toHaveLength(1);
    escribir('estado.json', con(0.5, true));
    comprobarCopiasExternas(new Date(t0));
    expect(detenidas()).toEqual([]);
  });

  it('avisa una vez por cada copia fallida y se resuelve con una correcta', () => {
    const fallida = (id: string) =>
      estadoEjemplo(
        { ultima: { id, inicio: iso(t0 - H), fin: iso(t0), resultado: 'fallida', motivo: 'programada', detalle: 'El bucket no responde' } },
        t0,
      );
    escribir('estado.json', fallida('20261013-033000'));
    comprobarCopiasExternas(new Date(t0));
    comprobarCopiasExternas(new Date(t0));
    expect(todas(ALERTA_COPIAS_FALLIDAS)).toHaveLength(1);
    const [primera] = abiertas(ALERTA_COPIAS_FALLIDAS);
    expect(primera.title).toBe('Copia externa fallida');
    expect(primera.message).toBe('La copia externa 20261013-033000 (programada) ha fallado: El bucket no responde');
    expect(primera.explanation).toContain('sudo skyway copias ver 20261013-033000');

    // Resuelta a mano: la misma ejecución no vuelve a avisar.
    resolveAlert(primera.id);
    comprobarCopiasExternas(new Date(t0));
    expect(todas(ALERTA_COPIAS_FALLIDAS)).toHaveLength(1);

    // Otra fallida: un aviso nuevo, que sustituye al anterior.
    escribir('estado.json', fallida('20261014-033000'));
    comprobarCopiasExternas(new Date(t0));
    comprobarCopiasExternas(new Date(t0));
    expect(todas(ALERTA_COPIAS_FALLIDAS)).toHaveLength(2);
    expect(abiertas(ALERTA_COPIAS_FALLIDAS).map((a) => a.message)).toEqual([
      'La copia externa 20261014-033000 (programada) ha fallado: El bucket no responde',
    ]);

    // Una correcta después: el aviso se resuelve.
    escribir('estado.json', conUltimaCorrecta('20261015-033000', 1));
    comprobarCopiasExternas(new Date(t0));
    expect(abiertas(ALERTA_COPIAS_FALLIDAS)).toEqual([]);
    expect(todas(ALERTA_COPIAS_FALLIDAS)).toHaveLength(2);
  });
});

describe('cobertura independiente de copias de correo y restauración', () => {
  const ahora = Date.parse('2026-12-25T10:00:00Z');
  const abiertasCobertura = () => listAlerts({ openOnly: true, limit: 200 }).filter(a => a.type === ALERTA_COPIAS_COBERTURA);
  const abiertasTitulo = (titulo: string) => abiertasCobertura().filter(a => a.title === titulo);
  const correo = 'No consta una copia horaria reciente del correo';
  const restore = 'Prueba de restauración mensual sin evidencia reciente';
  const reloj = 'Reloj o marcas de cobertura de copias no verificables';
  const falla = 'Última prueba de restauración fallida';
  beforeEach(() => {
    for (const a of abiertasCobertura()) resolveAlert(a.id);
    for (const k of ['correoHorariaObservada','avisoAtrasoCorreoHoraria','correoHorariaDesde','avisoAtrasoRestauracion','restauracionDesde','relojCobertura','pruebaRestauracionFallida']) {
      setSetting('copiasExternas.'+k,null);
    }
  });
  const con = (cambios: Record<string,unknown>, t=ahora) => estadoEjemplo({
    programacion:{activa:true,horaria:true},
    ultimaHoraria:{id:'20261225-090000',fin:iso(t-H),resultado:'correcta'},
    ...cambios,
  },t);
  it('Skyway al día no prueba el correo; sin historia no avisa, con marca perdida alerta y se recupera',()=>{
    escribir('estado.json',con({ultimaHorariaCorreo:null}));
    comprobarCopiasExternas(new Date(ahora));
    expect(abiertasTitulo(correo)).toHaveLength(0);
    escribir('estado.json',con({ultimaHorariaCorreo:{id:'20261225-060000',fin:iso(ahora-4*H),resultado:'correcta'}}));
    comprobarCopiasExternas(new Date(ahora));
    expect(abiertasTitulo(correo)).toHaveLength(1);
    fs.rmSync(path.join(carpeta(),'estado.json'));
    comprobarCopiasExternas(new Date(ahora));
    expect(abiertasTitulo(correo)).toHaveLength(1);
    escribir('estado.json',con({ultimaHorariaCorreo:null}));
    comprobarCopiasExternas(new Date(ahora+H));
    expect(abiertasTitulo(correo)).toHaveLength(1);
    escribir('estado.json',con({ultimaHorariaCorreo:{id:'20261225-100000',fin:iso(ahora),resultado:'correcta'}}));
    comprobarCopiasExternas(new Date(ahora+H));
    expect(abiertasTitulo(correo)).toHaveLength(0);
    escribir('estado.json',con({ultimaHorariaCorreo:null,sinCopias:{desde:iso(ahora),motivo:'Pausa deliberada'}},ahora+10*H));
    comprobarCopiasExternas(new Date(ahora+10*H));
    expect(abiertasTitulo(correo)).toHaveLength(0);
  });
  it('sin prueba al principio no alerta; después de 35 días sí, y una nueva prueba cierra el atraso',()=>{
    for (const dias of [0,34,36]) {
      const t=ahora+dias*24*H;
      escribir('estado.json',con({ultimaPruebaRestauracion:null},t));
      comprobarCopiasExternas(new Date(t));
      expect(abiertasTitulo(restore)).toHaveLength(dias>35?1:0);
    }
    const t=ahora+36*24*H;
    escribir('estado.json',con({},t));
    comprobarCopiasExternas(new Date(t));
    expect(abiertasTitulo(restore)).toHaveLength(0);
  });
  it('el resultado de una prueba fallida es alerta propia y fecha futura no se toma por evidencia sana',()=>{
    escribir('estado.json',con({ultimaPruebaRestauracion:{fecha:iso(ahora-H),resultado:'fallida',ejecucion:'20261225-090000'}}));
    comprobarCopiasExternas(new Date(ahora));
    comprobarCopiasExternas(new Date(ahora));
    expect(abiertasTitulo(falla)).toHaveLength(1);
    escribir('estado.json',con({ultimaPruebaRestauracion:{fecha:iso(ahora+H),resultado:'correcta',ejecucion:'20261225-110000'}}));
    comprobarCopiasExternas(new Date(ahora));
    expect(abiertasTitulo(reloj)).toHaveLength(1);
    expect(abiertasTitulo(falla)).toHaveLength(1);
    escribir('estado.json',con({}));
    comprobarCopiasExternas(new Date(ahora));
    expect(abiertasTitulo(reloj)).toHaveLength(0);
    expect(abiertasTitulo(falla)).toHaveLength(0);
  });
});
