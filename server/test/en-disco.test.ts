/**
 * Un corte de luz no se lleva lo que la API ya ha dado por hecho. SQLite solo
 * espera al disco en las transacciones; el resto lo confirma la respuesta.
 * Reproducido copiando un ext4 en el instante de la respuesta: la contraseña
 * cambiada volvía a ser la anterior.
 */
import type { FastifyInstance } from 'fastify';
import fs from 'fs';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { asegurarEnDisco, closeDb, createUser, getUser, initDb, setSetting } from '../src/db';
import { hashPassword, verifyPassword } from '../src/util';

const disco = { guardados: [] as string[], falla: false };
const deVerdad = fs.fdatasyncSync;
vi.spyOn(fs, 'fdatasyncSync').mockImplementation((fd) => {
  if (disco.falla) throw new Error('EIO');
  deVerdad(fd);
  disco.guardados.push(fs.readlinkSync(`/proc/self/fd/${fd}`));
});

let app: FastifyInstance;
let sesion: Record<string, string>;
let id = '';
const sitio = { 'sec-fetch-site': 'same-origin' };
const entrar = (password: string) => app.inject({ method: 'POST', url: '/api/auth/login', headers: sitio, payload: { email: 'admin@example.com', password } });
const cambiar = (current: string, next: string) => app.inject({ method: 'POST', url: '/api/auth/password', headers: sesion, payload: { current, next } });
const abrirSesion = async (password: string) => {
  const r = await entrar(password);
  sesion = { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...sitio };
};

beforeAll(async () => {
  initDb();
  id = createUser('admin@example.com', hashPassword('contraseña-de-prueba-1'), 'admin').id;
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  disco.falla = false;
  asegurarEnDisco();
  disco.guardados.length = 0;
});
afterAll(async () => {
  await app.close();
  closeDb();
});

it('antes de contestar que la contraseña ha cambiado, está en el disco', async () => {
  await abrirSesion('contraseña-de-prueba-1');
  disco.guardados.length = 0;
  expect((await cambiar('contraseña-de-prueba-1', 'contraseña-de-prueba-2')).statusCode).toBe(200);
  // Solo el registro de escritura: cerrar la base o su `-shm` soltaría los bloqueos de SQLite.
  expect(disco.guardados).toEqual([expect.stringMatching(/skyway\.db-wal$/)]);
});

it('una lectura no espera, y sin nada nuevo tampoco se vuelve al disco', async () => {
  setSetting('prueba', '1');
  expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  expect(disco.guardados).toHaveLength(0);
  asegurarEnDisco();
  asegurarEnDisco();
  expect(disco.guardados).toHaveLength(1);
});

it('si el disco falla, el cambio se responde y el siguiente intento lo confirma', async () => {
  await abrirSesion('contraseña-de-prueba-2');
  disco.guardados.length = 0;
  disco.falla = true;
  expect((await cambiar('contraseña-de-prueba-2', 'contraseña-de-prueba-3')).statusCode).toBe(200);
  expect(verifyPassword('contraseña-de-prueba-3', getUser(id)!.password_hash)).toBe(true);
  disco.falla = false;
  asegurarEnDisco();
  expect(disco.guardados).toHaveLength(1);
});
