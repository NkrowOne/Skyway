/**
 * Lo que se resuelve en el panel de Nubimio lleva allí desde «Pendiente» y las
 * alertas. El enlace interno no cambia: es el que convierte la web de Nubimio.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { signToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { closeDb, createUser, initDb, insertAlert, insertGestionKey, negocioRun } from '../src/db';
import { enNubimio } from '../src/enlacenubimio';
import { hashPassword } from '../src/util';

const WEB = 'https://web.example.com';
let app: FastifyInstance;
let cookie = '';

const pedir = async (url: string) => (await app.inject({ method: 'GET', url, headers: { cookie, 'sec-fetch-site': 'same-origin' } })).json();
const mensaje = (id: string, uso: string, categoria: string | null) =>
  negocioRun("INSERT INTO captacion_respuestas (id, uso, jmap_id, tipo, categoria, recibida_at, created_at) VALUES (?, ?, ?, 'respuesta', ?, ?, ?)", id, uso, `jmap-${id}`, categoria, Date.now(), Date.now());
const enlaces = async () => Object.fromEntries((await pedir('/api/pendientes')).pendientes.filter((p: { tipo: string }) => p.tipo === 'respuestas_sin_atender').map((p: { id: string; enNubimio?: string }) => [p.id, p.enNubimio]));

beforeAll(async () => {
  initDb();
  cookie = `skyway_token=${signToken(createUser('admin@test.local', hashPassword('secreto123'), 'admin').id)}`;
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('enlaces al panel de Nubimio', () => {
  it('sin la web o sin una clave de gestión, no hay adónde ir', () => {
    expect(enNubimio('respuestas_sin_atender', '/client-area#buzones')).toBeNull();
    savePortalSettings({ publicUrl: WEB });
    expect(enNubimio('respuestas_sin_atender', '/client-area#buzones')).toBeNull();
    insertGestionKey({ name: 'Panel', key_hash: 'huella', prefix: 'skg_prueba', created_by: null });
    expect(enNubimio('respuestas_sin_atender', '/client-area#buzones')).toBe(`${WEB}/panel/captacion/respuestas`);
  });

  it.each([
    ['respuestas_sin_atender', '/client-area?ver=soporte#buzones', null, '/captacion/respuestas?ver=soporte'],
    ['respuestas_sin_atender', '/client-area?ver=soporte&clase=automaticas#buzones', null, '/captacion/respuestas?ver=soporte&clase=automaticas'],
    ['respuestas_sin_atender', '/client-area?ver=//otra.web&clase=x#buzones', null, '/captacion/respuestas'],
    ['respuesta_por_aprobar', '/client-area?respuesta=crp_1#buzones', null, '/captacion/respuestas/crp_1'],
    ['respuesta_por_aprobar', '/client-area?respuesta=../salir#buzones', null, '/captacion/respuestas'],
    ['captacion_respuesta', '/client-area#buzones', 'captacion:respuesta:clientes:-', '/captacion/respuestas?ver=soporte'],
    ['captacion_respuesta', '/client-area#buzones', 'captacion:respuesta:captacion:bar-luna', '/captacion/respuestas'],
    ['captacion_automaticos', '/client-area#buzones', 'captacion:automaticos:soporte', '/captacion/respuestas?ver=soporte&clase=automaticas'],
    ['captacion_rebote', '/client-area#buzones', null, '/captacion/envio'],
    ['envio_comercial', '/client-area#envio-comercial', null, '/captacion/envio'],
  ])('%s %s', (tipo, enlace, clave, ruta) => {
    expect(enNubimio(tipo, enlace, clave)).toBe(`${WEB}/panel${ruta}`);
  });

  it('lo que se arregla en Skyway se queda aquí', () => {
    expect(enNubimio('captacion_buzon_sin_leer', '/client-area#buzones')).toBeNull();
    // Lo que llega al buzón de envío no aparece en el panel de Nubimio.
    expect(enNubimio('captacion_respuesta', '/client-area#buzones', 'captacion:envio:persona:-')).toBeNull();
    expect(enNubimio('disco', '/monitor')).toBeNull();
    expect(enNubimio('algo_nuevo', null)).toBeNull();
  });

  it('«Pendiente» abre el apartado donde están los mensajes', async () => {
    mensaje('a1', 'soporte', 'automatico');
    mensaje('a2', 'soporte', 'automatico');
    mensaje('a3', 'captacion', 'automatico');
    mensaje('p1', 'soporte', 'incidencia');
    expect(await enlaces()).toEqual({
      'respuestas:sin_atender': `${WEB}/panel/captacion/respuestas?ver=soporte`,
      'respuestas:automaticas': `${WEB}/panel/captacion/respuestas?ver=soporte&clase=automaticas`,
    });
  });

  it('las alertas, también, y conservan su enlace interno', async () => {
    insertAlert({ severity: 'warning', type: 'envio_comercial', title: 'Envío detenido', message: 'Detenido.' });
    expect((await pedir('/api/alerts')).alerts).toMatchObject([{ enlace: '/client-area#envio-comercial', enNubimio: `${WEB}/panel/captacion/envio` }]);
  });
});
