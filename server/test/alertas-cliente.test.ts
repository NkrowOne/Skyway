/**
 * Lo que lee un cliente de un fallo del servidor: la alerta le dice que no se ha
 * publicado y quién lo revisa; Docker y las órdenes del host, solo la
 * administración. Los fallos de su propio código se le enseñan enteros.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { signToken } from '../src/auth';
import { closeDb, createProject, createUser, createWorkspaceRow, initDb, insertAlert } from '../src/db';
import { hashPassword } from '../src/util';

let app: FastifyInstance;
let admin: Record<string, string>;
let duena: Record<string, string>;

const sesion = (usuario: { id: string }) => ({ cookie: `skyway_token=${signToken(usuario.id)}`, 'sec-fetch-site': 'same-origin' });
const leer = async (headers: Record<string, string>) =>
  (await app.inject({ method: 'GET', url: '/api/alerts', headers })).json().alerts as { title: string; message: string; explanation: string | null; reintentable?: boolean }[];

beforeAll(async () => {
  initDb();
  const cuenta = createWorkspaceRow('Cuenta de prueba');
  const proyecto = createProject('Web del cliente', 'web-del-cliente', null, cuenta.id);
  admin = sesion(createUser('admin@test.local', hashPassword('secreto123'), 'admin'));
  duena = sesion(createUser('duena@test.local', hashPassword('secreto123'), 'owner', cuenta.id));
  insertAlert({
    severity: 'warning',
    type: 'deploy_failed',
    project_id: proyecto.id,
    title: 'Despliegue fallido: web',
    message: 'Skyway no puede comunicarse con Docker. Proyecto «Web del cliente».',
    explanation: 'Comprueba en el servidor que Docker está en ejecución (`systemctl status docker`).',
  });
  insertAlert({
    severity: 'warning',
    type: 'deploy_failed',
    project_id: proyecto.id,
    title: 'Despliegue fallido: api',
    message: 'El comando de compilación ha fallado. Proyecto «Web del cliente».',
    explanation: 'Revisa el registro de compilación.',
  });
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('alertas de un fallo del servidor', () => {
  it('el cliente no lee Docker ni órdenes del host', async () => {
    const alertas = await leer(duena);
    const del = alertas.find((a) => a.title === 'Despliegue fallido: web')!;
    expect(del.message).toBe('No se ha podido publicar. Nubimio está revisando la incidencia. Proyecto «Web del cliente».');
    expect(del.explanation).toBeNull();
    // Reintentar no le sirve: el botón «Desplegar» no sale.
    expect(del.reintentable).toBe(false);
    expect(JSON.stringify(alertas)).not.toMatch(/Docker|systemctl/);
  });

  it('un fallo de su código se le enseña entero', async () => {
    const suyo = (await leer(duena)).find((a) => a.title === 'Despliegue fallido: api')!;
    expect(suyo.message).toBe('El comando de compilación ha fallado. Proyecto «Web del cliente».');
    expect(suyo.explanation).toBe('Revisa el registro de compilación.');
  });

  it('la administración lo lee todo', async () => {
    const del = (await leer(admin)).find((a) => a.title === 'Despliegue fallido: web')!;
    expect(del.message).toContain('Skyway no puede comunicarse con Docker');
    expect(del.explanation).toContain('systemctl');
    expect(del.reintentable).toBeUndefined();
  });
});
