/** Código en lo delicado del Área de clientes: qué lo pide, por dónde llega y qué abre. */
import { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrandMail } from '../src/brandmail';

const correos: BrandMail[] = [];
vi.mock('../src/brandmail', async (original) => ({
  ...(await original<typeof import('../src/brandmail')>()),
  canSendMail: () => true,
  sendBrandMail: async (m: BrandMail) => {
    correos.push(m);
    return { ok: true };
  },
}));

import { guardarSecreto } from '../src/ajustessecretos';
import { buildApp } from '../src/app';
import { hashApiToken, signToken } from '../src/auth';
import { LECTURAS_CON_CODIGO, MINUTOS_PASE, MINUTOS_PASE_RECIENTE, SIN_CODIGO, TOPE_FALLOS_DIA } from '../src/codigoseguridad';
import { closeDb, createUser, createWorkspaceRow, getWorkspace, initDb, insertPortalKey, negocioGet, negocioRun, updateWorkspace } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { UserRow } from '../src/types';
import { hashPassword } from '../src/util';
import { guardarAjustesSms } from '../src/verificacionmovil';

let app: FastifyInstance;
let clave: string;
let ws: string;
let ana: UserRow;
let admin: UserRow;
const sms: { message: string; recipient: { msisdn: string }[] }[] = [];
let respuesta: () => Response;
let n = 0;

const MOVIL = '34612345678';
const ajustes = (exigirCodigo: boolean, activo = true): void => guardarAjustesSms({ activo, usuario: 'prueba@ejemplo.com', remitente: '34600000000', exigirCodigo });
const verificar = (numero = MOVIL, hace = 3 * 86_400_000): void =>
  negocioRun('INSERT OR REPLACE INTO sms_moviles (workspace_id, numero, verificado_at, user_id) VALUES (?, ?, ?, ?)', ws, numero, Date.now() - hace, ana.id) as unknown as void;

type Metodo = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
async function pedir(method: Metodo, ruta: string, o: { pase?: string; cuerpo?: object } = {}) {
  const r = await app.inject({
    method,
    url: `/api/portal/accounts/${ws}${ruta}`,
    headers: { authorization: `Bearer ${clave}`, 'x-portal-user': ana.id, 'x-portal-epoch': String(ana.session_epoch), ...(o.pase ? { 'x-portal-seguridad': o.pase } : {}) },
    ...(o.cuerpo ? { payload: o.cuerpo } : {}),
  });
  return { estado: r.statusCode, json: r.json() as Record<string, unknown> & { code?: string } };
}
const codigoDelSms = (): string => /\b(\d{6})\b/.exec(sms.at(-1)!.message)![1];
const codigoDelCorreo = (): string => correos.filter((c) => c.kind === 'access_codigo').at(-1)!.details![0].value;
/** Pasa un minuto: el siguiente código ya se puede pedir. */
const pasaUnMinuto = (): void => void negocioRun('UPDATE codigos_seguridad SET enviado_at = enviado_at - 60001, cerrado = 1');
async function confirmar(): Promise<string> {
  pasaUnMinuto();
  const p = await pedir('POST', '/seguridad/codigo', { cuerpo: {} });
  expect(p.estado).toBe(200);
  const r = await pedir('POST', '/seguridad/comprobar', { cuerpo: { codigo: p.json.canal === 'sms' ? codigoDelSms() : codigoDelCorreo() } });
  expect(r.estado).toBe(200);
  return (r.json.seguridad as { pase: string }).pase;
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
  ws = createWorkspaceRow(`Peluquería ${++n}`).id;
  ana = createUser(`ana${n}@ejemplo.es`, hashPassword('contrasena-ana'), 'owner', ws);
  updateWorkspace(ws, { billing_email: 'facturas@ejemplo.es', contact_phone: '612345678' });
  correos.length = 0;
  sms.length = 0;
  negocioRun('DELETE FROM sms_envios');
  respuesta = () => new Response(JSON.stringify({ code: '0' }), { status: 200 });
  vi.stubGlobal('fetch', async (_url: string, o: { body: string }) => {
    sms.push(JSON.parse(o.body));
    return respuesta();
  });
  ajustes(true);
});

describe('código en lo delicado del Área', () => {
  it('apagado, todo sigue como antes', async () => {
    ajustes(false);
    verificar();
    expect((await pedir('PATCH', '/profile', { cuerpo: { billingEmail: 'otro@ejemplo.es' } })).estado).toBe(200);
    expect((await pedir('POST', '/seguridad/codigo', { cuerpo: {} })).json.code).toBe('codigo_no_exigido');
  });

  it('toda escritura lo pide salvo la lista, y la lista no nombra rutas que no existen', async () => {
    for (const [metodo, ruta] of [
      ['POST', '/mail/mailboxes/x/password'],
      ['POST', '/mail/mailboxes/x/setup-link'],
      ['POST', '/mail/aliases'],
      ['POST', '/dominios/x/dns'],
      ['POST', '/claves-alojamiento'],
      ['POST', '/team'],
      ['POST', '/sso'],
      ['POST', '/exportaciones'],
      ['GET', '/exportaciones/x/descarga'],
      ['DELETE', '/tarjeta'],
      ['PATCH', '/profile'],
      ['POST', '/movil/codigo'],
      ['POST', '/upgrades'],
    ] as [Metodo, string][]) {
      const r = await pedir(metodo, ruta, metodo === 'GET' ? {} : { cuerpo: {} });
      expect([metodo, ruta, r.estado, r.json.code]).toEqual([metodo, ruta, 403, 'codigo_necesario']);
    }
    for (const entrada of [...SIN_CODIGO, ...LECTURAS_CON_CODIGO]) {
      const [metodo, url] = entrada.split(' ');
      expect(app.hasRoute({ method: metodo as Metodo, url }), entrada).toBe(true);
    }
    // Pagar no lo pide: la factura no existe, y eso es lo que responde.
    expect((await pedir('POST', '/invoices/x/transfer-notice', { cuerpo: {} })).json.code).toBe('invoice_not_found');
  });

  it('sin móvil verificado, el código va al correo y nunca en el asunto', async () => {
    const pase = await confirmar();
    expect(sms).toHaveLength(0);
    expect(correos[0]).toMatchObject({ to: ana.email, kind: 'access_codigo', subject: 'Tu código de seguridad' });
    expect((await pedir('PATCH', '/profile', { pase, cuerpo: { contactName: 'Ana' } })).estado).toBe(200);
  });

  it('con el móvil verificado va por SMS, aunque el de contacto ya sea otro, y no enseña sus últimas cifras', async () => {
    verificar();
    updateWorkspace(ws, { contact_phone: '699999999' });
    const r = await pedir('POST', '/seguridad/codigo', { cuerpo: {} });
    expect(r.json).toMatchObject({ canal: 'sms', destino: '612 ••• •••' });
    expect(sms[0].recipient).toEqual([{ msisdn: MOVIL }]);
    // Cabe en un SMS y sin caracteres que lo partan en dos.
    expect(sms[0].message.length).toBeLessThanOrEqual(160);
    expect(sms[0].message).toMatch(/^[\x20-\x7e]+$/);
    expect(correos).toHaveLength(0);
  });

  it('el pase del correo no sirve a quien tiene el móvil verificado', async () => {
    const pase = await confirmar();
    verificar();
    expect((await pedir('PATCH', '/profile', { pase, cuerpo: { contactName: 'Ana' } })).json.code).toBe('codigo_necesario');
  });

  it('al llegar al tope de SMS no pasa al correo; si LabsMobile falla, sí', async () => {
    verificar();
    for (let i = 0; i < 5; i++) await confirmar();
    pasaUnMinuto();
    expect((await pedir('POST', '/seguridad/codigo', { cuerpo: {} })).json.code).toBe('sms_tope');
    expect(correos.filter((c) => c.kind === 'access_codigo')).toHaveLength(0);

    negocioRun('DELETE FROM sms_envios');
    negocioRun('DELETE FROM codigos_seguridad');
    respuesta = () => new Response(JSON.stringify({ code: '35' }), { status: 402 });
    const pase = await confirmar();
    expect(correos.filter((c) => c.kind === 'access_codigo')).toHaveLength(1);
    expect(correos.some((c) => c.kind === 'admin_notice') || negocioGet('SELECT 1 FROM alerts WHERE dedupe_key LIKE ?', 'sms:caido:%')).toBeTruthy();
    expect((await pedir('PATCH', '/profile', { pase, cuerpo: { contactName: 'Ana' } })).estado).toBe(200);
  });

  it('cambiar el contacto pide un código cada vez; un dato mal escrito no lo gasta', async () => {
    const pase = await confirmar();
    expect((await pedir('PATCH', '/profile', { pase, cuerpo: { billingEmail: 'nuevo@ejemplo.es', taxId: 'X' } })).estado).toBe(400);
    expect((await pedir('PATCH', '/profile', { pase, cuerpo: { billingEmail: 'nuevo@ejemplo.es' } })).estado).toBe(200);
    expect(getWorkspace(ws)!.billing_email).toBe('nuevo@ejemplo.es');
    expect((await pedir('PATCH', '/profile', { pase, cuerpo: { contactPhone: '699999999' } })).json.code).toBe('codigo_necesario');
    // Lo demás sigue valiendo, y escribir el mismo número de otra forma no es cambiarlo.
    expect((await pedir('PATCH', '/profile', { pase, cuerpo: { contactPhone: '+34 612 34 56 78' } })).estado).toBe(200);
  });

  it('el pase caduca y es de esa persona, esa cuenta y esa sesión', async () => {
    const pase = await confirmar();
    const cambiar = () => pedir('PATCH', '/profile', { pase, cuerpo: { contactName: 'Ana' } });
    negocioRun('UPDATE pases_seguridad SET creado_at = creado_at - ?', (MINUTOS_PASE_RECIENTE + 1) * 60_000);
    expect((await pedir('PATCH', '/profile', { pase, cuerpo: { billingEmail: 'nuevo@ejemplo.es' } })).json.code).toBe('codigo_necesario');
    expect((await cambiar()).estado).toBe(200);
    negocioRun('UPDATE pases_seguridad SET epoch = epoch + 1');
    expect((await cambiar()).json.code).toBe('codigo_necesario');
    negocioRun('UPDATE pases_seguridad SET epoch = epoch - 1, creado_at = creado_at - ?', MINUTOS_PASE * 60_000);
    expect((await cambiar()).json.code).toBe('codigo_necesario');
  });

  it('cuenta los fallos: cinco por código y un tope al día por destino', async () => {
    const mal = () => pedir('POST', '/seguridad/comprobar', { cuerpo: { codigo: '000000' } });
    let fallos = 0;
    while (fallos < TOPE_FALLOS_DIA) {
      pasaUnMinuto();
      await pedir('POST', '/seguridad/codigo', { cuerpo: {} });
      if (codigoDelCorreo() === '000000') continue;
      for (let i = 0; i < 5; i++, fallos++) expect((await mal()).json.code).toBe('codigo_incorrecto');
      if (fallos < TOPE_FALLOS_DIA) expect((await mal()).json.code).toBe('codigo_caducado');
    }
    pasaUnMinuto();
    expect((await pedir('POST', '/seguridad/codigo', { cuerpo: {} })).json.code).toBe('codigo_bloqueado');
  });

  it('un código solo se usa una vez', async () => {
    await confirmar();
    expect((await pedir('POST', '/seguridad/comprobar', { cuerpo: { codigo: codigoDelCorreo() } })).json.code).toBe('codigo_caducado');
  });

  it('otra persona de la cuenta no recibe sus códigos en el móvil de Ana ni puede cambiarlo', async () => {
    verificar();
    const luis = createUser(`luis${n}@ejemplo.es`, hashPassword('contrasena-luis'), 'owner', ws);
    ana = luis;
    updateWorkspace(ws, { contact_phone: '699999999' });
    const pase = await confirmar();
    expect(sms).toHaveLength(0);
    expect((await pedir('POST', '/movil/codigo', { pase, cuerpo: {} })).json.code).toBe('movil_de_otra_persona');
  });

  it('quitar el móvil lo hace una persona con su sesión, y se avisa al cliente', async () => {
    verificar();
    const url = `/api/workspaces/${ws}/movil-verificado`;
    expect((await app.inject({ method: 'DELETE', url, headers: { authorization: `Bearer ${clave}` } })).statusCode).toBe(401);
    const headers = { cookie: `skyway_token=${signToken(admin.id)}`, 'sec-fetch-site': 'same-origin' };
    const r = await app.inject({ method: 'GET', url, headers });
    expect(r.json().movil.numero).toBe(`+${MOVIL}`);
    expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(200);
    expect(correos.at(-1)).toMatchObject({ to: ana.email, kind: 'access_seguridad' });
    await confirmar();
    expect(sms).toHaveLength(0);
  });
});
