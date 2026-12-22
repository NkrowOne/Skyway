/**
 * Los vídeos de redes que deja un agente (`agentesredes.ts`): solo en un lote de
 * la carpeta de paso de la web de Nubimio, y solo se lee su resultado.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const contenedor = vi.hoisted(() => ({ ordenes: [] as string[], ficheros: new Map<string, Buffer>(), parado: false }));
vi.mock('../src/files', async (o) => {
  const real = await o<typeof import('../src/files')>();
  const enMarcha = () => {
    if (contenedor.parado) throw new Error('El contenedor skyway-secreto-web no está en ejecución.');
  };
  return {
    ...real,
    makeDir: async (_p: unknown, s: { name: string }, dir: string) => (enMarcha(), void contenedor.ordenes.push(`${s.name}: carpeta ${dir}`)),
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

let app: FastifyInstance;
let clave = '';
const LOTE = 'guardar-1766444400000-ab12cd34';
const web = (nombre: string, dominio: string, cuenta: string | null) =>
  createService(createProject(nombre, nombre, null, cuenta).id, nombre, nombre, 'git', { repoUrl: 'https://github.com/x/y', branch: 'main', port: 3000, domains: [dominio] } as never);

async function pedir(method: 'GET' | 'PUT', url: string, payload?: Buffer | string) {
  const r = await app.inject({ method, url, headers: { authorization: `Bearer ${clave}`, ...(payload ? { 'content-type': 'application/octet-stream' } : {}) }, payload });
  return { status: r.statusCode, json: r.json(), texto: r.body };
}

beforeAll(async () => {
  initDb();
  web('nubimio', 'www.nubimio.test', null);
  web('cliente', 'cliente.test', createWorkspaceRow('Cliente SL', {}).id);
  clave = crearClaveAgentes({ name: 'PRUEBA', projectId: null, dominio: null, createdBy: null }).secret;
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  contenedor.ordenes.length = 0;
  contenedor.parado = false;
  savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
});
afterAll(async () => {
  await app.close();
  closeDb();
});

it('deja un vídeo y su orden en la carpeta de paso de la web de Nubimio, y queda en la actividad', async () => {
  expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/r5-video.mp4`, Buffer.alloc(1000, 1))).json).toEqual({ ok: true, bytes: 1000 });
  expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/orden.json`, '{"accion":"listar"}')).status).toBe(201);
  expect(contenedor.ordenes).toEqual([
    `nubimio: carpeta /data/.entrada-redes/${LOTE}`,
    `nubimio: /data/.entrada-redes/${LOTE}/r5-video.mp4 (1000)`,
    `nubimio: carpeta /data/.entrada-redes/${LOTE}`,
    `nubimio: /data/.entrada-redes/${LOTE}/orden.json (19)`,
  ]);
  expect(negocioAll<{ actor: string }>("SELECT actor FROM audit_log WHERE action = 'redes_archivo'").map((f) => f.actor)).toEqual(['agentes:PRUEBA', 'agentes:PRUEBA']);
});

it('ningún otro nombre ni otra carpeta', async () => {
  for (const camino of [
    `${LOTE}/index.html`, `${LOTE}/.env`, `${LOTE}/otro.json`, `${LOTE}/..%2F..%2Fdatos.png`, `${LOTE}/a%00.png`, `${LOTE}/A.png`,
    '..%2F..%2Fetc/a.png', '.lote/a.png', `${'x'.repeat(81)}/a.png`, `${LOTE}/${'x'.repeat(82)}.png`,
  ]) {
    const r = await pedir('PUT', `/api/agentes/redes/${camino}`, Buffer.from('x'));
    expect(r.status, camino).toBe(400);
  }
  expect((await pedir('GET', '/api/agentes/redes/..%2Fsecreto')).status).toBe(400);
  expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/orden.json`, 'x'.repeat(64 * 1024 + 1))).status).toBe(413);
  expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/a.png`)).status).toBe(400);
  expect(contenedor.ordenes).toEqual([]);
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
    expect((await pedir('PUT', `/api/agentes/redes/${LOTE}/a.png`, Buffer.from('x'))).json.code, publicUrl).toBe('web_no_encontrada');
    expect((await pedir('GET', `/api/agentes/redes/${LOTE}`)).json.code, publicUrl).toBe('web_no_encontrada');
  }
  savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
  contenedor.parado = true;
  const r = await pedir('PUT', `/api/agentes/redes/${LOTE}/a.png`, Buffer.from('x'));
  expect(r.json.code).toBe('web_no_disponible');
  expect(r.texto).not.toContain('skyway-secreto');
  expect(contenedor.ordenes).toEqual([]);
});
