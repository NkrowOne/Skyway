import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, getUserByEmail, initDb, insertApiToken } from '../src/db';
import type { UserRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

const url = '/api/cloudflare/diagnostic/summary';
const old = process.env.SKYWAY_CLOUDFLARE_DIAGNOSTIC_ZONE;
let app: FastifyInstance;
let admin: Record<string,string>;
let owner: Record<string,string>;
const bearer = (user: UserRow) => {
  const token = API_TOKEN_PREFIX + randomToken(24);
  insertApiToken({user_id:user.id,name:'diagnostico',token_hash:hashApiToken(token),prefix:token.slice(0,12),expires_at:null});
  return {authorization:'Bearer '+token};
};

beforeAll(async () => {
  delete process.env.SKYWAY_CLOUDFLARE_DIAGNOSTIC_ZONE;
  initDb();
  vi.stubGlobal('fetch',vi.fn(async () => { throw new Error('red prohibida en las pruebas'); }));
  app=buildApp();
  await app.ready();
  const setup=await app.inject({method:'POST',url:'/api/auth/setup',payload:{email:'admin-diagnostico@example.test',password:'contraseña1'},headers:{'sec-fetch-site':'same-origin'}});
  expect(setup.statusCode).toBe(200);
  admin=bearer(getUserByEmail('admin-diagnostico@example.test')!);
  const ws=createWorkspaceRow('Cuenta de prueba');
  owner=bearer(createUser('owner-diagnostico@example.test',hashPassword('contraseña1'),'owner',ws.id));
});
afterAll(async () => {
  if(old===undefined) delete process.env.SKYWAY_CLOUDFLARE_DIAGNOSTIC_ZONE;
  else process.env.SKYWAY_CLOUDFLARE_DIAGNOSTIC_ZONE=old;
  vi.unstubAllGlobals();
  await app?.close();
  closeDb();
});
it('la ruta de diagnóstico solo admite administrador real y no elige zona de query',async()=>{
  expect((await app.inject({method:'GET',url})).statusCode).toBe(401);
  expect((await app.inject({method:'GET',url,headers:owner})).statusCode).toBe(403);
  const r=await app.inject({method:'GET',url:url+'?zona=ajena.test',headers:admin});
  expect(r.statusCode).toBe(200);
  expect(r.json()).toEqual({estado:'zona_no_configurada'});
  expect(r.headers['cache-control']).toBe('no-store');
});
