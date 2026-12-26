/** «No puedo entrar en mi correo»: qué se comprueba, qué no se dice, quién lo decide y cómo se para. */
import { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrandMail } from '../src/brandmail';

const correos: BrandMail[] = [];
vi.mock('../src/brandmail', async (original) => ({
  ...(await original<typeof import('../src/brandmail')>()),
  canSendMail: () => true,
  portalPublicUrl: () => 'https://web.example',
  sendBrandMail: async (m: BrandMail) => {
    correos.push(m);
    return { ok: true };
  },
}));

import { guardarSecreto } from '../src/ajustessecretos';
import { buildApp } from '../src/app';
import { hashApiToken, signToken } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, getUser, getUserByEmail, getWorkspace, initDb, insertPortalKey, negocioGet, negocioRun, updateWorkspace } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { HORAS_ESPERA, TOPE_SOLICITUDES_DIA, aplicarRecuperaciones } from '../src/recuperacionacceso';
import { UserRow } from '../src/types';
import { hashPassword } from '../src/util';
import { guardarAjustesSms } from '../src/verificacionmovil';

let app: FastifyInstance;
let clave: string;
let admin: UserRow;
let ana: UserRow;
let ws: string;
let nuevo: string;
let movil: string;
let n = 0;
const sms: string[] = [];
const NIF = '12345678Z';
const HORA = 3_600_000;

const ajustes = (exigirCodigo: boolean): void => guardarAjustesSms({ activo: true, usuario: 'prueba@ejemplo.com', remitente: '34600000000', exigirCodigo });

type Json = Record<string, unknown> & { code?: string; solicitud?: string };
async function paso(ruta: string, payload: object) {
  const r = await app.inject({ method: 'POST', url: `/api/portal/access/recuperar${ruta}`, headers: { authorization: `Bearer ${clave}` }, payload });
  return { estado: r.statusCode, json: r.json() as Json };
}
async function decide(que: 'aprobar' | 'rechazar', headers?: Record<string, string>) {
  const id = pendiente()!.id;
  return app.inject({
    method: 'POST',
    url: `/api/workspaces/${ws}/recuperacion-acceso/${id}/${que}`,
    headers: headers ?? { cookie: `skyway_token=${signToken(admin.id)}`, 'sec-fetch-site': 'same-origin' },
  });
}
const pendiente = () => negocioGet<{ id: string; estado: string }>('SELECT id, estado FROM recuperaciones_acceso WHERE user_id = ? ORDER BY rowid DESC LIMIT 1', ana.id);
const cifrasDe = (texto: string): string => /\b(\d{6})\b/.exec(texto)![1];
const otroCodigo = (c: string): string => (c === '000000' ? '111111' : '000000');
const para = (a: string): BrandMail[] => correos.filter((c) => c.to === a);

/** Los tres pasos, hasta que solo falta la persona. */
async function solicitar(): Promise<void> {
  const { solicitud } = (await paso('', { email: ana.email, cifras: movil.slice(-4) })).json;
  expect((await paso('/confirmar', { solicitud, codigo: cifrasDe(sms.at(-1)!), nif: ' 12345678-z ' })).estado).toBe(200);
  expect((await paso('/correo', { solicitud, email: nuevo })).estado).toBe(200);
  expect((await paso('/terminar', { solicitud, codigo: para(nuevo).at(-1)!.details![0].value })).json).toEqual({ correo: nuevo, horas: 48 });
}

beforeAll(async () => {
  initDb();
  admin = createUser('admin@example.com', hashPassword('contrasena-admin'), 'admin');
  clave = generatePortalKey();
  insertPortalKey({ name: 'Web', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  guardarSecreto('sms.labsmobileToken', 'token-de-prueba');
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  n += 1;
  correos.length = 0;
  sms.length = 0;
  ws = createWorkspaceRow(`Bar ${n}`).id;
  ana = createUser(`ana${n}@example.com`, hashPassword('contrasena-ana'), 'owner', ws);
  nuevo = `nuevo${n}@example.com`;
  movil = `346123456${String(n).padStart(2, '0')}`;
  updateWorkspace(ws, { billing_tax_id: NIF, billing_email: ana.email });
  negocioRun('INSERT INTO sms_moviles (workspace_id, numero, verificado_at, user_id) VALUES (?, ?, ?, ?)', ws, movil, Date.now() - 72 * HORA, ana.id);
  ajustes(true);
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    sms.push((JSON.parse(String(init.body)) as { message: string }).message);
    return new Response(JSON.stringify({ code: '0' }), { status: 200 });
  });
});

describe('sin dar pistas', () => {
  it('la respuesta es igual sin cuenta, con otras cifras y con las buenas; solo la última envía un SMS', async () => {
    const casos = [
      { email: 'nadie@example.com', cifras: '1234' },
      { email: ana.email, cifras: '0000' },
      { email: admin.email, cifras: '1234' },
      { email: ana.email, cifras: movil.slice(-4) },
    ];
    for (const [i, c] of casos.entries()) {
      const r = await paso('', c);
      expect(r.estado).toBe(200);
      expect(Object.keys(r.json)).toEqual(['solicitud']);
      expect(r.json.solicitud).toMatch(/^[\w-]{43}$/);
      expect(sms).toHaveLength(i === 3 ? 1 : 0);
      if (i < 3) expect((await paso('/confirmar', { solicitud: r.json.solicitud, codigo: '123456', nif: NIF })).json.code).toBe('datos_incorrectos');
    }
  });

  it('con el código mal o el NIF/CIF mal, el mismo mensaje, y se acaba a los 5 intentos', async () => {
    const { solicitud } = (await paso('', { email: ana.email, cifras: movil.slice(-4) })).json;
    const codigo = cifrasDe(sms[0]);
    const malCodigo = await paso('/confirmar', { solicitud, codigo: otroCodigo(codigo), nif: NIF });
    const malNif = await paso('/confirmar', { solicitud, codigo, nif: '00000000T' });
    expect(malCodigo).toEqual(malNif);
    for (let i = 0; i < 3; i++) await paso('/confirmar', { solicitud, codigo: otroCodigo(codigo), nif: NIF });
    expect(await paso('/confirmar', { solicitud, codigo, nif: NIF })).toEqual(malCodigo);
  });

  it('probar cifras se acaba: después de cinco, ni con las buenas', async () => {
    for (let i = 0; i < TOPE_SOLICITUDES_DIA; i++) await paso('', { email: ana.email, cifras: '9999' });
    await paso('', { email: ana.email, cifras: movil.slice(-4) });
    expect(sms).toHaveLength(0);
  });

  it('un móvil verificado hace menos de 48 horas o por otra persona no sirve', async () => {
    negocioRun('UPDATE sms_moviles SET verificado_at = ? WHERE workspace_id = ?', Date.now() - 47 * HORA, ws);
    await paso('', { email: ana.email, cifras: movil.slice(-4) });
    negocioRun('UPDATE sms_moviles SET verificado_at = 1, user_id = ? WHERE workspace_id = ?', admin.id, ws);
    await paso('', { email: ana.email, cifras: movil.slice(-4) });
    expect(sms).toHaveLength(0);
  });

  it('apagado, no existe', async () => {
    ajustes(false);
    expect((await paso('', { email: ana.email, cifras: movil.slice(-4) })).estado).toBe(503);
  });
});

describe('el correo nuevo', () => {
  it('no se llega sin confirmar quién es, y no vale uno de otra cuenta ni el mismo', async () => {
    const { solicitud } = (await paso('', { email: ana.email, cifras: movil.slice(-4) })).json;
    expect((await paso('/correo', { solicitud, email: nuevo })).json.code).toBe('solicitud_caducada');
    await paso('/confirmar', { solicitud, codigo: cifrasDe(sms[0]), nif: NIF });
    expect((await paso('/correo', { solicitud, email: admin.email })).json.code).toBe('correo_en_uso');
    expect((await paso('/correo', { solicitud, email: ana.email.toUpperCase() })).json.code).toBe('mismo_correo');
    expect((await paso('/terminar', { solicitud, codigo: '123456' })).json.code).toBe('solicitud_caducada');
    // Corregir una errata no espera; repetir el mismo, un minuto.
    expect((await paso('/correo', { solicitud, email: `x${nuevo}` })).estado).toBe(200);
    expect((await paso('/correo', { solicitud, email: nuevo })).estado).toBe(200);
    expect((await paso('/correo', { solicitud, email: nuevo })).estado).toBe(429);
    const viejo = para(`x${nuevo}`)[0].details![0].value;
    if (viejo !== para(nuevo)[0].details![0].value) expect((await paso('/terminar', { solicitud, codigo: viejo })).json.code).toBe('codigo_incorrecto');
  });
});

describe('la decisión y la espera', () => {
  it('avisa al correo anterior, al nuevo, al móvil y a la administración, y no cambia nada todavía', async () => {
    await solicitar();
    expect(para(ana.email).at(-1)!.action!.url).toMatch(/^https:\/\/web\.example\/clientes\/recuperar\/cancelar\?t=/);
    expect(para(nuevo).at(-1)!.heading).toBe('Hemos recibido tu solicitud');
    expect(sms.at(-1)).toContain('Si no has sido tu');
    expect(negocioGet("SELECT 1 FROM alerts WHERE type = 'portal_recuperacion' AND workspace_id = ? AND resolved_at IS NULL", ws)).toBeTruthy();
    // Pasan las 48 horas sin el «sí» de una persona: sigue igual.
    await aplicarRecuperaciones(Date.now() + 100 * HORA);
    expect(getUser(ana.id)!.email).toBe(ana.email);
  });

  it('aprobada, espera a las 48 horas y entonces cambia el correo y cierra todo lo demás', async () => {
    await solicitar();
    const antes = getUser(ana.id)!;
    const r = await decide('aprobar');
    expect(r.json()).toEqual({ hecha: false });
    await aplicarRecuperaciones(Date.now() + (HORAS_ESPERA - 1) * HORA);
    expect(getUser(ana.id)!.email).toBe(ana.email);
    await aplicarRecuperaciones(Date.now() + HORAS_ESPERA * HORA + 1000);
    const despues = getUser(ana.id)!;
    expect(despues.email).toBe(nuevo);
    expect(despues.session_epoch).toBeGreaterThan(antes.session_epoch);
    expect(despues.password_hash).not.toBe(antes.password_hash);
    expect(getWorkspace(ws)!.billing_email).toBe(nuevo);
    expect(para(nuevo).at(-1)!.heading).toBe('Ya puedes acceder con tu correo nuevo');
    expect(para(ana.email).at(-1)!.heading).toBe('Tu correo de acceso ha cambiado');
    expect(negocioGet('SELECT decidida_por, numero FROM recuperaciones_acceso WHERE user_id = ?', ana.id)).toEqual({ decidida_por: admin.email, numero: movil });
  });

  it('solo decide la administración con su sesión', async () => {
    await solicitar();
    expect((await decide('aprobar', {})).statusCode).toBe(401);
    expect((await decide('aprobar', { cookie: `skyway_token=${signToken(ana.id)}`, 'sec-fetch-site': 'same-origin' })).statusCode).toBe(403);
    expect((await decide('aprobar', { authorization: `Bearer ${clave}` })).statusCode).toBe(401);
  });

  it('el dueño lo para desde su correo, también después de aprobado', async () => {
    await solicitar();
    const token = new URL(para(ana.email).at(-1)!.action!.url).searchParams.get('t')!;
    await decide('aprobar');
    expect((await paso('/cancelar', { token: 'otro' })).json).toEqual({ cancelada: false });
    expect((await paso('/cancelar', { token })).json).toEqual({ cancelada: true });
    await aplicarRecuperaciones(Date.now() + 100 * HORA);
    expect(getUser(ana.id)!.email).toBe(ana.email);
    expect((await paso('/cancelar', { token })).json).toEqual({ cancelada: false });
  });

  it('rechazada, o si algo ha cambiado durante la espera, no se hace y se dice', async () => {
    await solicitar();
    expect((await decide('rechazar')).statusCode).toBe(200);
    expect(para(nuevo).at(-1)!.heading).toBe('No hemos cambiado el correo de acceso');
    negocioRun('DELETE FROM recuperaciones_acceso');
    negocioRun('DELETE FROM sms_envios');
    await solicitar();
    await decide('aprobar');
    createUser(nuevo, hashPassword('contrasena-otra'), 'member', ws);
    await aplicarRecuperaciones(Date.now() + 100 * HORA);
    expect(getUser(ana.id)!.email).toBe(ana.email);
    expect(getUserByEmail(nuevo)!.id).not.toBe(ana.id);
    expect(pendiente()!.estado).toBe('rechazada');
  });
});
