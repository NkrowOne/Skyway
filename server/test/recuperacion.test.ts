/**
 * Recuperación del acceso: códigos de recuperación (cualquier cuenta, también
 * administración) y enlace por correo pedido por la propia persona (nunca para
 * un administrador). Cada prueba afirma el comportamiento SEGURO: secretos una
 * sola vez, un solo uso, sin enumeración de cuentas, con freno por IP y sin
 * que nadie pueda cerrarle la vía a otra persona.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Correo de marca: se captura en vez de enviarse (no hay SMTP en las pruebas).
const correo = vi.hoisted(() => ({
  smtp: true,
  enviados: [] as { to: string; subject: string; paragraphs: string[]; action?: { label: string; url: string } }[],
}));
vi.mock('../src/brandmail', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/brandmail')>();
  return {
    ...real,
    canSendMail: () => correo.smtp,
    sendBrandMail: async (m: (typeof correo.enviados)[number]) => {
      correo.enviados.push(m);
      return { ok: true as const };
    },
    notifyAdmin: async () => undefined,
  };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createUser, getUser, initDb, insertApiToken, insertPasskey, listApiTokens, listAudit, listPasskeys, deleteUser, recoveryCodesSummary } from '../src/db';
import { lookupPasswordLink } from '../src/passwordlinks';
import type { UserRow } from '../src/types';
import { hashPassword, randomToken, verifyPassword } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SO = { 'sec-fetch-site': 'same-origin' };
const PANEL = 'panel.skyway.example';
const CLAVE = 'clave-inicial-123';
const CODIGO_RE = /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}(-[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}){3}$/;

let app: FastifyInstance;
let n = 0;
/** Cada prueba usa su propia IP: los frenos por IP no se pisan entre pruebas. */
let ip = '';

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string> = {}, body?: unknown, remoteAddress = ip) {
  const r = await app.inject({ method, url, headers, payload: body as never, remoteAddress });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin cuerpo JSON */
  }
  return { status: r.statusCode, json, setCookie: r.headers['set-cookie'] ? String(r.headers['set-cookie']).split(';')[0] : '' };
}

function nuevoUsuario(role: UserRow['role'] = 'admin'): UserRow {
  n++;
  return createUser(`persona${n}@ejemplo.test`, hashPassword(CLAVE), role);
}

async function sesion(user: UserRow): Promise<Record<string, string>> {
  const r = await call('POST', '/api/auth/login', {}, { email: user.email, password: CLAVE });
  expect(r.status).toBe(200);
  return { cookie: r.setCookie, ...SO };
}

async function generar(user: UserRow): Promise<string[]> {
  const r = await call('POST', '/api/auth/recovery-codes', await sesion(user), { current: CLAVE });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.codes;
}

const recuperar = (email: string, code: string, password = 'clave-nueva-456', remoteAddress = ip) =>
  call('POST', '/api/auth/recover', {}, { email, code, password }, remoteAddress);

beforeAll(async () => {
  process.env.SKYWAY_DOMAIN = PANEL;
  initDb();
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  delete process.env.SKYWAY_DOMAIN;
  await app.close();
  closeDb();
});

beforeEach(() => {
  correo.smtp = true;
  correo.enviados.length = 0;
  ip = `10.0.${Math.floor(n / 200)}.${(n % 200) + 1}`;
  n++;
});

describe('generar códigos de recuperación', () => {
  it('exige la sesión del navegador: un token sky_ no puede', async () => {
    const u = nuevoUsuario('member');
    const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
    insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
    const auth = { authorization: `Bearer ${secret}` };
    expect((await call('POST', '/api/auth/recovery-codes', auth, { current: CLAVE })).status).toBe(403);
    expect((await call('GET', '/api/auth/recovery-codes', auth)).status).toBe(403);
    expect((await call('DELETE', '/api/auth/recovery-codes', auth)).status).toBe(403);
    expect((await call('POST', '/api/auth/recovery-codes', {}, { current: CLAVE })).status).toBe(401);
    expect(recoveryCodesSummary(u.id).total).toBe(0);
  });

  it('exige la contraseña actual', async () => {
    const u = nuevoUsuario('member');
    const r = await call('POST', '/api/auth/recovery-codes', await sesion(u), { current: 'otra-clave-999' });
    expect(r.status).toBe(401);
    expect(r.json).toEqual({ error: 'La contraseña actual no es correcta' });
    expect(recoveryCodesSummary(u.id).total).toBe(0);
  });

  it('devuelve 8 códigos con formato, solo se guarda su hash y GET los cuenta', async () => {
    const u = nuevoUsuario('member');
    const h = await sesion(u);
    expect((await call('GET', '/api/auth/recovery-codes', h)).json).toEqual({ total: 0, remaining: 0, createdAt: null });
    const r = await call('POST', '/api/auth/recovery-codes', h, { current: CLAVE });
    expect(r.status).toBe(200);
    expect(r.json.codes).toHaveLength(8);
    expect(new Set(r.json.codes).size).toBe(8);
    for (const c of r.json.codes) expect(c).toMatch(CODIGO_RE);
    expect(typeof r.json.createdAt).toBe('number');
    const g = await call('GET', '/api/auth/recovery-codes', h);
    expect(g.json).toEqual({ total: 8, remaining: 8, createdAt: r.json.createdAt });
    // La auditoría registra la acción, nunca los códigos.
    const textoAuditoria = JSON.stringify(listAudit({ limit: 200 }));
    expect(textoAuditoria).toContain('recovery_codes_generated');
    for (const c of r.json.codes) expect(textoAuditoria).not.toContain(c);
  });

  it('regenerar invalida los anteriores y DELETE los elimina', async () => {
    const u = nuevoUsuario('member');
    const h = await sesion(u);
    const primeros = (await call('POST', '/api/auth/recovery-codes', h, { current: CLAVE })).json.codes as string[];
    const segundos = (await call('POST', '/api/auth/recovery-codes', h, { current: CLAVE })).json.codes as string[];
    expect(recoveryCodesSummary(u.id)).toMatchObject({ total: 8, remaining: 8 });
    expect((await recuperar(u.email, primeros[0])).status).toBe(401);
    const d = await call('DELETE', '/api/auth/recovery-codes', h);
    expect(d.json).toEqual({ ok: true });
    expect(recoveryCodesSummary(u.id).total).toBe(0);
    expect((await recuperar(u.email, segundos[0])).status).toBe(401);
    expect(JSON.stringify(listAudit({ limit: 200 }))).toContain('recovery_codes_deleted');
  });

  it('se eliminan con el usuario', async () => {
    const u = nuevoUsuario('member');
    await generar(u);
    deleteUser(u.id);
    expect(recoveryCodesSummary(u.id).total).toBe(0);
  });
});

describe('recuperar con un código', () => {
  it('cambia la contraseña, abre sesión, consume el código, cierra las sesiones anteriores y conserva tokens y llaves', async () => {
    const u = nuevoUsuario('member');
    const anterior = await sesion(u);
    const codes = await generar(u);
    const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
    insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
    insertPasskey({
      user_id: u.id,
      credential_id: randomToken(16),
      public_key: 'clave',
      counter: 0,
      transports: null,
      device_type: null,
      backed_up: 0,
      rp_id: PANEL,
      name: 'Portátil',
    });

    const r = await recuperar(u.email.toUpperCase(), codes[0]);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.user.email).toBe(u.email);
    expect(r.json.remaining).toBe(7);
    expect(r.setCookie).toMatch(/^skyway_token=/);
    expect(verifyPassword('clave-nueva-456', getUser(u.id)!.password_hash)).toBe(true);

    const me = await call('GET', '/api/auth/me', { cookie: r.setCookie });
    expect(me.json.user.id).toBe(u.id);
    const viejo = await call('GET', '/api/auth/me', { cookie: anterior.cookie });
    expect(viejo.json.user).toBeNull();

    expect(listApiTokens(u.id)).toHaveLength(1);
    expect(listPasskeys(u.id)).toHaveLength(1);
    expect(recoveryCodesSummary(u.id)).toMatchObject({ total: 8, remaining: 7 });

    // Un solo uso.
    const otra = await recuperar(u.email, codes[0], 'clave-otra-789');
    expect(otra.status).toBe(401);
    expect(verifyPassword('clave-nueva-456', getUser(u.id)!.password_hash)).toBe(true);

    // Aviso por correo a la persona, sin enlaces.
    const aviso = correo.enviados.find((m) => m.to === u.email);
    expect(aviso?.subject).toMatch(/^Se ha recuperado el acceso a su cuenta · /);
    expect(aviso?.paragraphs.join(' ')).toContain('Le quedan 7 códigos');
    expect(aviso?.action).toBeUndefined();

    const textoAuditoria = JSON.stringify(listAudit({ limit: 200 }));
    expect(textoAuditoria).toContain('recovery_code_used');
    expect(textoAuditoria).toContain('quedan 7 códigos');
  });

  it('el código vale en minúsculas, sin guiones y con espacios', async () => {
    const u = nuevoUsuario('member');
    const codes = await generar(u);
    const variantes = [codes[0].toLowerCase(), codes[1].replace(/-/g, ''), ` ${codes[2].replace(/-/g, ' ')} `, codes[3].toLowerCase().replace(/-/g, '')];
    for (const v of variantes) {
      const r = await recuperar(u.email, v);
      expect(r.status, v).toBe(200);
    }
    expect(recoveryCodesSummary(u.id).remaining).toBe(4);
  });

  it('misma respuesta para correo inexistente, código incorrecto y código de otra cuenta', async () => {
    const a = nuevoUsuario('member');
    const b = nuevoUsuario('member');
    await generar(a);
    const deB = await generar(b);
    const respuestas = [
      await recuperar('nadie@ejemplo.test', deB[0], undefined, '10.9.0.1'),
      await recuperar(a.email, 'ABCD-EFGH-JKMN-PQRS', undefined, '10.9.0.2'),
      await recuperar(a.email, deB[0], undefined, '10.9.0.3'),
    ];
    for (const r of respuestas) {
      expect(r.status).toBe(401);
      expect(r.json).toEqual({ error: 'El correo o el código de recuperación no son correctos.', code: 'invalid_recovery' });
      expect(r.setCookie).toBe('');
    }
    // El código de B sigue sin usar.
    expect(recoveryCodesSummary(b.id).remaining).toBe(8);
    expect(JSON.stringify(listAudit({ limit: 200 }))).toContain('recovery_failed');
  });

  it('valida la contraseña nueva con la política del panel', async () => {
    const u = nuevoUsuario('member');
    const codes = await generar(u);
    const r = await recuperar(u.email, codes[0], 'corta');
    expect(r.status).toBe(400);
    expect(r.json.error).toBe('La contraseña debe tener al menos 8 caracteres.');
    expect(recoveryCodesSummary(u.id).remaining).toBe(8);
  });

  it('sin bloqueo por cuenta: los fallos de otros no le cierran la vía a la titular', async () => {
    const u = nuevoUsuario('member');
    const codes = await generar(u);
    // Alguien falla muchas veces sobre su correo, cada vez desde una IP distinta.
    for (let i = 0; i < 12; i++) expect((await recuperar(u.email, 'ABCD-EFGH-JKMN-PQRS', undefined, `10.8.0.${i + 1}`)).status).toBe(401);
    expect(recoveryCodesSummary(u.id).remaining).toBe(8);
    // Su código bueno sigue valiendo, y el inicio de sesión normal también.
    const login = await call('POST', '/api/auth/login', {}, { email: u.email, password: CLAVE }, '10.8.0.100');
    expect(login.status).toBe(200);
    const r = await recuperar(u.email, codes[0], undefined, '10.8.0.99');
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(recoveryCodesSummary(u.id).remaining).toBe(7);
  });

  it('freno por IP: 429 al superar los intentos de inicio de sesión', async () => {
    let ultimo = 0;
    for (let i = 0; i < 10; i++) ultimo = (await recuperar(`nadie${i}@ejemplo.test`, 'ABCD-EFGH-JKMN-PQRS')).status;
    expect(ultimo).toBe(429);
    const r = await recuperar('nadie@ejemplo.test', 'ABCD-EFGH-JKMN-PQRS');
    expect(r.json).toEqual({ error: 'Demasiados intentos fallidos. Espera 15 minutos.' });
  });

  it('un administrador puede recuperar con un código', async () => {
    const adm = nuevoUsuario('admin');
    const codes = await generar(adm);
    const r = await recuperar(adm.email, codes[5]);
    expect(r.status).toBe(200);
    expect(r.json.user.role).toBe('admin');
    expect(correo.enviados.some((m) => m.to === adm.email)).toBe(true);
  });
});

describe('echar a alguien de la cuenta borra también sus códigos', () => {
  it('cuando un administrador le restablece la contraseña desde Usuarios', async () => {
    const adm = nuevoUsuario('admin');
    const u = nuevoUsuario('member');
    const codes = await generar(u);
    const r = await app.inject({ method: 'PATCH', url: `/api/users/${u.id}`, headers: await sesion(adm), payload: { password: 'otra-clave-999' }, remoteAddress: ip });
    expect(r.statusCode, r.body).toBe(200);
    expect(recoveryCodesSummary(u.id)).toMatchObject({ total: 0, remaining: 0 });
    // Un código de la tanda anterior ya no abre nada.
    expect((await recuperar(u.email, codes[0])).status).toBe(401);
    expect(verifyPassword('otra-clave-999', getUser(u.id)!.password_hash)).toBe(true);
    expect(JSON.stringify(listAudit({ limit: 200 }))).toContain('8 códigos de recuperación');
  });

  it('quien cambia la suya los conserva, salvo que pida revocar los accesos', async () => {
    const u = nuevoUsuario('member');
    await generar(u);
    let r = await call('POST', '/api/auth/password', await sesion(u), { current: CLAVE, next: 'clave-segunda-456' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(recoveryCodesSummary(u.id).remaining).toBe(8);
    const login = await call('POST', '/api/auth/login', {}, { email: u.email, password: 'clave-segunda-456' });
    r = await call('POST', '/api/auth/password', { cookie: login.setCookie, ...SO }, { current: 'clave-segunda-456', next: 'clave-tercera-789', revocarAccesos: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.revocadas.codigos).toBe(8);
    expect(recoveryCodesSummary(u.id)).toMatchObject({ total: 0, remaining: 0 });
  });

  it('el enlace de restablecimiento por correo, al canjearse, también los borra', async () => {
    const u = nuevoUsuario('member');
    const codes = await generar(u);
    expect((await call('POST', '/api/auth/recovery-link', {}, { email: u.email })).status).toBe(200);
    await vi.waitFor(() => expect(correo.enviados.filter((m) => m.to === u.email)).toHaveLength(1));
    const token = correo.enviados.find((m) => m.to === u.email)!.action!.url.split('t=')[1];
    const r = await call('POST', `/api/auth/password-link/${token}`, {}, { password: 'clave-del-enlace-1' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(recoveryCodesSummary(u.id)).toMatchObject({ total: 0, remaining: 0 });
    expect((await recuperar(u.email, codes[0])).status).toBe(401);
  });
});

describe('enlace por correo pedido por uno mismo', () => {
  const pedir = (email: string, remoteAddress = ip) => call('POST', '/api/auth/recovery-link', {}, { email }, remoteAddress);

  it('responde igual para un correo inexistente y para un administrador, sin enviar nada', async () => {
    const adm = nuevoUsuario('admin');
    expect(await pedir('nadie@ejemplo.test')).toMatchObject({ status: 200, json: { ok: true } });
    expect(await pedir(adm.email)).toMatchObject({ status: 200, json: { ok: true } });
    await new Promise((r) => setTimeout(r, 20));
    expect(correo.enviados).toHaveLength(0);
  });

  it('a un miembro le crea un enlace vigente; el segundo en 10 minutos no crea otro', async () => {
    const u = nuevoUsuario('member');
    expect(await pedir(u.email)).toMatchObject({ status: 200, json: { ok: true } });
    await vi.waitFor(() => expect(correo.enviados.filter((m) => m.to === u.email)).toHaveLength(1));
    const token = correo.enviados[0].action!.url.split('t=')[1];
    expect(correo.enviados[0].action!.url.startsWith(`https://${PANEL}/crear-contrasena?t=`)).toBe(true);
    expect(lookupPasswordLink(token)?.user.id).toBe(u.id);

    expect(await pedir(u.email)).toMatchObject({ status: 200, json: { ok: true } });
    await new Promise((r) => setTimeout(r, 20));
    expect(correo.enviados).toHaveLength(1);
    // El primero sigue vigente: el freno va antes de crear (y anular) nada.
    expect(lookupPasswordLink(token)?.user.id).toBe(u.id);
    const textoAuditoria = JSON.stringify(listAudit({ limit: 200 }));
    expect(textoAuditoria).toContain('password_link_requested');
    expect(textoAuditoria).not.toContain(token);
  });

  it('sin correo configurado responde igual y no crea nada', async () => {
    correo.smtp = false;
    const u = nuevoUsuario('member');
    expect(await pedir(u.email)).toMatchObject({ status: 200, json: { ok: true } });
    await new Promise((r) => setTimeout(r, 20));
    expect(correo.enviados).toHaveLength(0);
  });

  it('límite por IP: 429 a partir de la sexta petición', async () => {
    const estados: number[] = [];
    for (let i = 0; i < 6; i++) estados.push((await pedir(`nadie${i}@ejemplo.test`)).status);
    expect(estados).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe('/api/auth/me', () => {
  it('recuperacion.enlacePorCorreo sigue al correo y a la URL pública', async () => {
    expect((await call('GET', '/api/auth/me')).json.recuperacion).toEqual({ enlacePorCorreo: true });
    correo.smtp = false;
    expect((await call('GET', '/api/auth/me')).json.recuperacion).toEqual({ enlacePorCorreo: false });
    correo.smtp = true;
    delete process.env.SKYWAY_DOMAIN;
    try {
      expect((await call('GET', '/api/auth/me')).json.recuperacion).toEqual({ enlacePorCorreo: false });
    } finally {
      process.env.SKYWAY_DOMAIN = PANEL;
    }
  });
});
