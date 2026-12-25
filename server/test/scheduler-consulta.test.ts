import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { crearClaveAgentes, revocarClaveAgentes } from '../src/agentesauth';
import { signToken } from '../src/auth';
import { closeDb, createUser, initDb, insertGestionKey, setSetting } from '../src/db';
import { crearSesionGestion, generateGestionKey, hashGestion } from '../src/gestionauth';
import { RegistroScheduler } from '../src/schedulerregistro';
import { hashPassword } from '../src/util';

const url = '/api/system/scheduler';
beforeAll(() => initDb());
afterAll(() => closeDb());

it('solo consulta y administración obtienen el resumen sin datos privados, también durante una ejecución', async () => {
  const app = buildApp();
  const consulta = crearClaveAgentes({ name: 'consulta de prueba', perfil: 'consulta', projectId: null, dominio: null, createdBy: null });
  const operacion = crearClaveAgentes({ name: 'operación de prueba', perfil: 'operacion', projectId: null, dominio: null, createdBy: null });
  const admin = createUser('admin-scheduler@test.local', hashPassword('prueba-segura-123'), 'admin');
  const owner = createUser('owner-scheduler@test.local', hashPassword('prueba-segura-123'), 'owner');
  const gestion = generateGestionKey();
  const fila = insertGestionKey({ name: 'gestión de prueba', key_hash: hashGestion(gestion), prefix: gestion.slice(0, 12), created_by: admin.id });
  const sesion = crearSesionGestion(fila, admin);
  const headers = { authorization: `Bearer ${consulta.secret}` };
  const cookie = `skyway_token=${signToken(admin.id)}`;
  const r = new RegistroScheduler('instancia-privada-de-prueba', Date.now, () => false);
  r.inicializar();
  await r.ejecutar('qonto', () => { throw new Error('excepcion-privada-de-prueba'); });
  let terminar!: () => void;
  const bloqueo = new Promise<void>((listo) => { terminar = listo; });
  const pendiente = r.ejecutar('stripe', async () => { await bloqueo; return { estado: 'checked' }; });
  try {
    const respuesta = await app.inject({ method: 'GET', url, headers });
    expect(respuesta.statusCode).toBe(200);
    expect(respuesta.headers['cache-control']).toBe('no-store');
    const datos = respuesta.json();
    expect(datos.tareas).toHaveLength(7);
    expect(datos.tareas.find((t: { tarea: string }) => t.tarea === 'qonto')).toMatchObject({ estado: 'failed', error: 'exception' });
    expect(datos.tareas.find((t: { tarea: string }) => t.tarea === 'stripe')).toMatchObject({ estado: 'running' });
    for (const t of datos.tareas) {
      expect(Object.keys(t).sort()).toEqual(['tarea', 'nombre', 'estado', 'ultimoEstado', 'ultimoInicio', 'ultimoFin', 'ultimoExito', 'duracionMs', 'duracionEnCursoMs', 'siguienteComprobacion', 'maxDuracionMs', 'omision', 'error', 'atraso'].sort());
    }
    expect(respuesta.body).not.toContain('privada-de-prueba');
    expect((await app.inject({ method: 'GET', url: '/api/agentes', headers })).json().rutas[`GET ${url}`]).toBe('nadie');
    const administracion = await app.inject({ method: 'GET', url, headers: { cookie } });
    expect(administracion.statusCode).toBe(200);
    expect(administracion.headers['cache-control']).toBe('no-store');
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url, headers: { cookie: `skyway_token=${signToken(owner.id)}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${operacion.secret}`, cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${gestion}`, 'x-gestion-session': sesion.session } })).statusCode).toBe(403);
    for (const otra of ['/api/system', '/api/system/docker-usage', `${url}/detalle`, `${url}?detalle=1`]) {
      expect((await app.inject({ method: 'GET', url: otra, headers: { ...headers, cookie } })).statusCode, otra).toBe(403);
    }
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE'] as const) {
      expect((await app.inject({ method, url, headers: { ...headers, cookie } })).statusCode, method).toBe(403);
    }
    revocarClaveAgentes(consulta.key.id);
    expect((await app.inject({ method: 'GET', url, headers })).statusCode).toBe(401);
  } finally {
    terminar();
    await pendiente;
    revocarClaveAgentes(consulta.key.id);
    revocarClaveAgentes(operacion.key.id);
    setSetting('scheduler.registro.qonto', null);
    setSetting('scheduler.registro.stripe', null);
    await app.close();
  }
});
