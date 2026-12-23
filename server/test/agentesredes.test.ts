/**
 * Los vídeos de redes que deja un agente (`agentesredes.ts`): solo en un lote de
 * la carpeta de paso de la web de Nubimio, y solo se lee su resultado.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const contenedor = vi.hoisted(() => ({ ordenes: [] as string[], ficheros: new Map<string, Buffer>(), parado: false, carpeta: '0 4 1', terminar: 'hecho' }));
vi.mock('../src/docker/containers', async (o) => ({
  ...(await o<typeof import('../src/docker/containers')>()),
  execInContainer: async (nombre: string, orden: string, opts: { env: string[] }) => {
    const env = Object.fromEntries(opts.env.map((e) => e.split(/=(.*)/s)));
    const preparar = orden.startsWith('mkdir');
    contenedor.ordenes.push(preparar ? `${nombre}: carpeta ${env.ENTRADA}/${env.LOTE}` : `${nombre}: ${env.PARTE} pasa a ${env.ARCHIVO}`);
    return { output: `${preparar ? contenedor.carpeta : contenedor.terminar}\n`, exitCode: 0 };
  },
}));
vi.mock('../src/files', async (o) => {
  const real = await o<typeof import('../src/files')>();
  const enMarcha = () => {
    if (contenedor.parado) throw new Error('El contenedor skyway-secreto-web no está en ejecución.');
  };
  return {
    ...real,
    contenedorEnMarcha: async (_p: unknown, s: { name: string }) => (enMarcha(), s.name),
    uploadFile: async (_p: unknown, s: { name: string }, dir: string, nombre: string, c: Buffer) => (enMarcha(), void contenedor.ordenes.push(`${s.name}: ${dir}/${nombre} (${c.length})`)),
    downloadFile: async (_p: unknown, _s: unknown, ruta: string) => {
      enMarcha();
      const content = contenedor.ficheros.get(ruta);
      if (!content) throw new real.ArchivoInexistente('El archivo no existe en el contenedor.');
      return { name: ruta, content };
    },
  };
});

import { crearClaveAgentes } from '../src/agentesauth';
import { buildApp } from '../src/app';
import { savePortalSettings } from '../src/brandmail';
import { closeDb, createProject, createService, createWorkspaceRow, initDb, negocioAll } from '../src/db';
import { registrarAceptacionesLegales } from '../src/legal';

let app: FastifyInstance;
let clave = '';
const LOTE = 'guardar-1766444400000-ab12cd34';
const PNG = Buffer.from('89504e470d0a1a0a00', 'hex');
const JPG = Buffer.from('ffd8ffe000', 'hex');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(988)]);
const web = (nombre: string, dominio: string, cuenta: string | null) =>
  createService(createProject(nombre, nombre, null, cuenta).id, nombre, nombre, 'git', { repoUrl: 'https://github.com/x/y', branch: 'main', port: 3000, domains: [dominio] } as never);

async function pedir(method: 'GET' | 'PUT', url: string, payload?: Buffer | string) {
  const r = await app.inject({ method, url, headers: { authorization: `Bearer ${clave}`, ...(payload ? { 'content-type': 'application/octet-stream' } : {}) }, payload });
  return { status: r.statusCode, json: r.json(), texto: r.body };
}

beforeAll(async () => {
  initDb();
  // Como en producción: la web propia, en una cuenta interna que no ha aceptado ningún contrato.
  web('nubimio', 'www.nubimio.test', createWorkspaceRow('Interna', {}).id);
  const cliente = createWorkspaceRow('Cliente SL', {}).id;
  web('cliente', 'cliente.test', cliente);
  registrarAceptacionesLegales(cliente, { encargo: { id: 'encargo', titulo: 'Contrato', version: '1.2', url: 'https://nubimio.test/c' } as never }, { via: 'client_portal', ip: '', ua: '', nombre: '', userId: null, quoteId: null });
  clave = crearClaveAgentes({ name: 'PRUEBA', projectId: null, dominio: null, createdBy: null }).secret;
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  contenedor.ordenes.length = 0;
  Object.assign(contenedor, { parado: false, carpeta: '0 4 1', terminar: 'hecho' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
});
afterAll(async () => {
  await app.close();
  closeDb();
});

it('deja un vídeo y su orden en la carpeta de paso de la web de Nubimio, y queda en la actividad', async () => {
  expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/r5-video.mp4`, MP4)).json).toEqual({ ok: true, bytes: 1000 });
  expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/orden.json`, '{"accion":"listar"}')).status).toBe(201);
  // Se escribe con otro nombre y toma el suyo al terminar.
  expect(contenedor.ordenes).toEqual([
    `nubimio: carpeta /data/.entrada-redes/${LOTE}`,
    `nubimio: /data/.entrada-redes/${LOTE}/.r5-video.mp4.parte (1000)`,
    'nubimio: .r5-video.mp4.parte pasa a r5-video.mp4',
    `nubimio: carpeta /data/.entrada-redes/${LOTE}`,
    `nubimio: /data/.entrada-redes/${LOTE}/.orden.json.parte (19)`,
    'nubimio: .orden.json.parte pasa a orden.json',
  ]);
  const actividad = negocioAll<{ actor: string; detail: string }>("SELECT actor, detail FROM audit_log WHERE action = 'redes_archivo' ORDER BY detail DESC");
  expect(actividad).toEqual([
    { actor: 'agentes:PRUEBA', detail: `${LOTE}/r5-video.mp4 (1000 B)` },
    { actor: 'agentes:PRUEBA', detail: `${LOTE}/orden.json (19.0 B)` },
  ]);
});

it('ningún otro nombre ni otra carpeta', async () => {
  for (const camino of [
    `${LOTE}/index.html`, `${LOTE}/.env`, `${LOTE}/otro.json`, `${LOTE}/..%2F..%2Fdatos.png`, `${LOTE}/a%00.png`, `${LOTE}/A.png`,
    '..%2F..%2Fetc/a.png', '.lote/a.png', `${'x'.repeat(41)}/a.png`, `${LOTE}/${'x'.repeat(82)}.png`,
  ]) {
    const r = await pedir('PUT', `/api/agentes/redes/${camino}`, PNG);
    expect(r.status, camino).toBe(400);
  }
  expect((await pedir('GET', '/api/agentes/redes/..%2Fsecreto')).status).toBe(400);
  expect(contenedor.ordenes).toEqual([]);
});

it('el contenido tiene que ser del tipo que dice el nombre', async () => {
  for (const [archivo, contenido] of [['a.mp4', PNG], ['a.png', JPG], ['a.jpg', MP4], ['a.png', '<svg/>'], ['orden.json', 'accion=listar'], ['a.png', undefined]] as const) {
    expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/${archivo}`, contenido)).json.code, archivo).toBe('tipo_no_valido');
  }
  expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/orden.json`, 'x'.repeat(64 * 1024 + 1))).status).toBe(413);
  expect(contenedor.ordenes).toEqual([]);
  for (const [archivo, contenido] of [['a.jpg', JPG], ['a.png', PNG]] as const) expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/${archivo}`, contenido)).status).toBe(201);
});

it('no escribe si la carpeta es un enlace, si el lote está completo o si hay demasiados sin recoger', async () => {
  const enviar = () => pedir('PUT', `/api/agentes/redes/${LOTE}/a.png`, PNG);
  for (const [carpeta, status, code] of [
    ['fuera', 503, 'web_no_disponible'],
    ['25 100 1', 413, 'lote_completo'],
    [`3 ${300 * 1024} 1`, 413, 'lote_completo'],
    ['0 4 11', 409, 'lotes_pendientes'],
  ] as const) {
    contenedor.carpeta = carpeta;
    const r = await enviar();
    expect([r.status, r.json.code], carpeta).toEqual([status, code]);
  }
  expect(contenedor.ordenes.filter((o) => !o.includes('carpeta'))).toEqual([]);
  // Y si al terminar la carpeta ya no es la que era, no lo da por bueno.
  Object.assign(contenedor, { carpeta: '0 4 1', terminar: '' });
  expect((await enviar()).json.code).toBe('web_no_disponible');
});

it('del resultado salen solo sus campos; mientras no está, null', async () => {
  expect((await pedir('GET', `/api/agentes/redes/${LOTE}`)).json).toEqual({ resultado: null });
  const ruta = `/data/.entrada-redes/${LOTE}.resultado.json`;
  const pieza = { id: 'r5', titulo: 'Reserva', fecha: '2026-12-23', condicion: '', publicada: null };
  contenedor.ficheros.set(ruta, Buffer.from(JSON.stringify({ ok: true, secreto: 'no-sale', piezas: [{ ...pieza, nota: 'no-sale' }] })));
  const r = await pedir('GET', `/api/agentes/redes/${LOTE}`);
  expect(r.json).toEqual({ resultado: { ok: true, piezas: [pieza] } });
  // Algo que no es un resultado no se devuelve, ni se cita en el error.
  contenedor.ficheros.set(ruta, Buffer.from('clave=no-sale'));
  const roto = await pedir('GET', `/api/agentes/redes/${LOTE}`);
  expect(roto.status).toBe(503);
  expect(roto.texto).not.toContain('no-sale');
});

it('si la dirección pública es de un cliente, no es de nadie o la web está parada, no escribe', async () => {
  for (const publicUrl of ['https://cliente.test', 'https://otra.test', '']) {
    savePortalSettings({ publicUrl });
    expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/a.png`, PNG)).json.code, publicUrl).toBe('web_no_encontrada');
    expect((await pedir('GET', `/api/agentes/redes/${LOTE}`)).json.code, publicUrl).toBe('web_no_encontrada');
  }
  savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
  contenedor.parado = true;
  const r = await pedir('PUT', `/api/agentes/redes/${LOTE}/a.png`, PNG);
  expect(r.json.code).toBe('web_no_disponible');
  expect(r.texto).not.toContain('skyway-secreto');
  expect(contenedor.ordenes).toEqual([]);
});
