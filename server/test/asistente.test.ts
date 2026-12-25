/**
 * Conversaciones del asistente con IA: qué cuenta y qué no, el máximo del mes, los
 * avisos al cliente, el cierre con su cargo y quién puede hacer cada cosa.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; text: string }[], fallar: false }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: { to: string; subject: string; text: string }) => {
      if (smtp.fallar) throw new real.MailError('El servidor de correo no responde.');
      smtp.enviados.push(msg);
    },
  };
});

import { setAllowedModels, setAnthropicApiKey } from '../src/aigateway';
import { buildApp } from '../src/app';
import {
  activarAsistente, asistentesDeCuenta, avisosAsistente, cambiarTope, cerrarMeses, desactivarAsistente, encenderAsistente, mesDe, purgarRecuento, registrarMensaje,
  registrarRespuesta, repasarConversaciones, textoAvisoAsistente, vistaAsistente, type Resultado,
} from '../src/asistente';
import { hashApiToken, signToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import {
  closeDb, createProject, createUser, createWorkspaceRow, getProject, getWorkspace, initDb, insertPortalKey, listPendingCharges, negocioAll, negocioGet,
  negocioRun, setModelPrice, updateWorkspace, updateWorkspaceAi,
} from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { enableProjectAi, setProjectAiIncluded } from '../src/projectai';
import { generateCycleDraft } from '../src/routes/billing';
import { saveSkywayUrlSetting } from '../src/sso';
import type { ProjectRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword } from '../src/util';

type Json = any;

const MIN = 60_000;
const DIA = 86_400_000;
/** 15 de enero de 2027 a las 12:00 en Madrid. */
const T0 = Date.UTC(2027, 0, 15, 11);
const FEBRERO = Date.UTC(2027, 1, 1, 6);

let app: FastifyInstance;
let admin: UserRow;
let adminCookie = '';
let ownerCookie = '';
let portalKey = '';
let n = 0;

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method, url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, json: (r.body ? r.json() : null) as Json };
}
const comoAdmin = () => ({ cookie: adminCookie, 'sec-fetch-site': 'same-origin' });

interface Caso { ws: WorkspaceRow; dueno: UserRow; project: ProjectRow; clave: string; ids: { projectId: string; workspaceId: string } }

/** Cuenta con una web, su IA incluida y su asistente. */
async function caso(activar = true): Promise<Caso> {
  n += 1;
  const w = createWorkspaceRow(`Cliente ${n}`);
  updateWorkspace(w.id, { billing_email: `cliente${n}@ejemplo.test`, billing_day: 1 });
  updateWorkspaceAi(w.id, { ai_enabled: 1 });
  const dueno = createUser(`dueno${n}@ejemplo.test`, hashPassword('secreto123'), 'owner', w.id);
  const p = createProject(`Web ${n}`, `web-${n}`, w.name, w.id);
  const { secret } = await enableProjectAi(p.id, admin, { included: true, budgetCentsMonth: 1500 });
  const project = getProject(p.id)!;
  if (activar) activarAsistente(project, admin.id, T0 - 30 * DIA);
  return { ws: getWorkspace(w.id)!, dueno, project, clave: secret, ids: { projectId: p.id, workspaceId: w.id } };
}

/** Un mensaje del visitante y lo que pasa con él. */
function turno(c: Caso, conversacion: string | null, ms: number, resultado: Resultado = 'ok', prueba = false): string {
  const r = registrarMensaje({ ...c.ids, conversacion, prueba }, ms);
  if (!r.responder) throw new Error(`no contesta: ${r.motivo}`);
  registrarRespuesta({ ...c.ids, conversacion: r.conversacion, mensaje: r.mensaje, resultado }, ms + 1000);
  return r.conversacion;
}

/** Deja el recuento de un día en la cifra indicada, sin pasar por cada conversación. */
function poner(c: Caso, dia: string, contadas: number): void {
  negocioRun(
    `INSERT INTO asistente_dias (project_id, workspace_id, dia, contadas) VALUES (?, ?, ?, ?)
     ON CONFLICT (project_id, workspace_id, dia) DO UPDATE SET contadas = excluded.contadas`,
    c.ids.projectId, c.ids.workspaceId, dia, contadas,
  );
}
const dia = (c: Caso, d: string) => negocioGet<Record<string, number>>('SELECT * FROM asistente_dias WHERE project_id = ? AND dia = ?', c.ids.projectId, d);
const mesCerrado = (c: Caso) => negocioGet<Record<string, unknown>>('SELECT * FROM asistente_meses WHERE project_id = ?', c.ids.projectId);
const correos = (c: Caso) => smtp.enviados.filter((m) => m.to === c.ws.billing_email);

beforeAll(async () => {
  initDb();
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  adminCookie = `skyway_token=${signToken(admin.id)}`;
  const k = generatePortalKey();
  insertPortalKey({ name: 'web', key_hash: hashApiToken(k), prefix: k.slice(0, 12), created_by: admin.id });
  portalKey = k;
  setAnthropicApiKey('sk-ant-operador');
  saveSkywayUrlSetting('https://panel.test');
  setAllowedModels(['claude-haiku-5-5']);
  setModelPrice({ model: 'claude-haiku-5-5', cost_micros_in: 100e6, cost_micros_cache: 10e6, cost_micros_out: 500e6, margin_pct: 20, currency: 'EUR', source: 'auto' });
  savePortalSettings({ publicUrl: 'https://web.test' });
  app = buildApp();
  await app.ready();
  const r = await call('PUT', '/api/billing/profile', comoAdmin(), {
    companyName: 'Pruebas', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', smtpHost: 'smtp.ejemplo.test', smtpPort: 587, smtpFrom: 'no-reply@ejemplo.test',
  });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  encenderAsistente(true);
  smtp.enviados.length = 0;
  smtp.fallar = false;
  // Cada prueba mira solo lo suyo: los asistentes anteriores no avisan ni cierran.
  for (const t of ['asistentes', 'asistente_dias', 'asistente_meses', 'asistente_avisos', 'asistente_topes', 'asistente_conversaciones', 'pending_charges']) negocioRun(`DELETE FROM ${t}`);
});

describe('qué cuenta como una conversación', () => {
  it('una visita contestada cuenta una vez, y otra más si se escribe pasados 30 minutos', async () => {
    const c = await caso();
    const a = turno(c, null, T0);
    expect(turno(c, a, T0 + 29 * MIN)).toBe(a);
    expect(dia(c, '2027-01-15')!.contadas).toBe(1);
    const b = turno(c, a, T0 + 60 * MIN);
    expect(b).not.toBe(a);
    expect(dia(c, '2027-01-15')!.contadas).toBe(2);
  });

  it('20 mensajes valen una; el 21, dos; y nunca más de dos', async () => {
    const c = await caso();
    let id: string | null = null;
    for (let i = 0; i < 20; i++) id = turno(c, id, T0 + i * MIN);
    expect(dia(c, '2027-01-15')).toMatchObject({ contadas: 1, dobles: 0 });
    for (let i = 20; i < 70; i++) id = turno(c, id, T0 + i * MIN);
    expect(dia(c, '2027-01-15')).toMatchObject({ contadas: 2, dobles: 1 });
  });

  it('las pruebas, los errores, los abusos y las visitas sin respuesta no cuentan, y consta el motivo', async () => {
    const c = await caso();
    turno(c, null, T0, 'ok', true);
    turno(c, null, T0, 'error');
    const abuso = turno(c, null, T0, 'abuso');
    expect(registrarMensaje({ ...c.ids, conversacion: abuso }, T0 + MIN)).toEqual({ responder: false, motivo: 'abuso' });
    registrarMensaje(c.ids, T0);
    // Falló una vez y después contestó: cuenta.
    turno(c, turno(c, null, T0, 'error'), T0 + MIN);
    repasarConversaciones(T0 + 32 * MIN);
    repasarConversaciones(T0 + 40 * MIN);
    expect(dia(c, '2027-01-15')).toMatchObject({ contadas: 1, pruebas: 1, errores: 1, abusos: 1, sin_respuesta: 1, sobre_tope: 0 });
  });

  it('un aviso repetido o de otra web no cuenta', async () => {
    const c = await caso();
    const otro = await caso();
    const r = registrarMensaje(c.ids, T0);
    if (!r.responder) throw new Error();
    const aviso = { conversacion: r.conversacion, mensaje: r.mensaje, resultado: 'ok' as const };
    expect(registrarRespuesta({ ...otro.ids, ...aviso }, T0)).toBe(false);
    expect(registrarRespuesta({ ...c.ids, ...aviso }, T0)).toBe(true);
    expect(registrarRespuesta({ ...c.ids, ...aviso }, T0)).toBe(false);
    expect(dia(c, '2027-01-15')!.contadas).toBe(1);
    // La conversación de una web no sirve en otra: empieza una propia.
    expect(turno(otro, r.conversacion, T0)).not.toBe(r.conversacion);
  });

  it('el día y el mes son los de Madrid', async () => {
    const c = await caso();
    turno(c, null, Date.UTC(2027, 0, 31, 22, 59));
    turno(c, null, Date.UTC(2027, 0, 31, 23, 1));
    expect(dia(c, '2027-01-31')!.contadas).toBe(1);
    expect(dia(c, '2027-02-01')!.contadas).toBe(1);
  });

  it('los identificadores se borran a los 30 días y el recuento se queda', async () => {
    const c = await caso();
    turno(c, null, T0);
    repasarConversaciones(T0 + 29 * DIA);
    expect(negocioAll('SELECT id FROM asistente_conversaciones')).toHaveLength(1);
    repasarConversaciones(T0 + 31 * DIA);
    expect(negocioAll('SELECT id FROM asistente_conversaciones')).toHaveLength(0);
    expect(dia(c, '2027-01-15')!.contadas).toBe(1);
  });
});

describe('máximo del mes', () => {
  it('no empiezan más, la que está en marcha termina y el mes siguiente vuelve a contestar', async () => {
    const c = await caso();
    poner(c, '2027-01-10', 999);
    const ultima = turno(c, null, T0);
    expect(registrarMensaje(c.ids, T0 + MIN)).toEqual({ responder: false, motivo: 'tope' });
    for (let i = 1; i < 20; i++) turno(c, ultima, T0 + i * MIN);
    // La empezada termina sin coste añadido: el mensaje 21 no la cuenta dos veces, ni aunque después suba el máximo.
    turno(c, ultima, T0 + 21 * MIN);
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'cliente', c.dueno.id, T0 + 22 * MIN);
    turno(c, ultima, T0 + 23 * MIN);
    expect(dia(c, '2027-01-15')).toMatchObject({ contadas: 1, dobles: 0 });
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 1000, 'cliente', c.dueno.id, T0 + 24 * MIN);
    expect(registrarMensaje({ ...c.ids, prueba: true }, T0).responder).toBe(true);
    expect(registrarMensaje(c.ids, FEBRERO).responder).toBe(true);
  });

  it('con varias visitas a la vez y una sola plaza, el recuento no pasa del máximo', async () => {
    const c = await caso();
    poner(c, '2027-01-10', 999);
    const dos = [registrarMensaje(c.ids, T0), registrarMensaje(c.ids, T0)];
    for (const r of dos) if (r.responder) registrarRespuesta({ ...c.ids, conversacion: r.conversacion, mensaje: r.mensaje, resultado: 'ok' }, T0);
    repasarConversaciones(T0 + 31 * MIN);
    expect(dia(c, '2027-01-15')).toMatchObject({ contadas: 1, sobre_tope: 1 });
  });

  it('solo admite 1.000, 2.000 o 3.000 y guarda quién lo cambió, cuándo y de cuánto a cuánto', async () => {
    const c = await caso();
    expect(() => cambiarTope(c.ids.projectId, c.ids.workspaceId, 2500, 'cliente', c.dueno.id)).toThrow(/máximos disponibles/);
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'cliente', c.dueno.id, T0);
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'cliente', c.dueno.id, T0);
    expect(negocioAll('SELECT anterior, nuevo, origen, user_id FROM asistente_topes ORDER BY id')).toEqual([
      { anterior: null, nuevo: 1000, origen: 'administracion', user_id: admin.id },
      { anterior: 1000, nuevo: 2000, origen: 'cliente', user_id: c.dueno.id },
    ]);
  });
});

describe('avisos al cliente', () => {
  it('80 % y 100 % de lo incluido y 80 % de su máximo, una vez cada uno', async () => {
    const c = await caso();
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'cliente', c.dueno.id, T0);
    for (const total of [799, 800, 900, 1000, 1599, 1600, 1700]) {
      poner(c, '2027-01-10', total);
      await avisosAsistente(T0);
    }
    expect(correos(c).map((m) => m.subject.split(' · ')[0])).toEqual([
      'Asistente con IA: 80 % de las conversaciones incluidas',
      'Asistente con IA: has usado las conversaciones incluidas',
      'Asistente con IA: 80 % de tu máximo del mes',
    ]);
    expect(correos(c)[2].text).toContain('50,00 € + IVA');
  });

  it('un máximo nuevo necesita su propio aviso', async () => {
    const c = await caso();
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'cliente', c.dueno.id, T0);
    poner(c, '2027-01-10', 1700);
    await avisosAsistente(T0);
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 3000, 'cliente', c.dueno.id, T0);
    poner(c, '2027-01-10', 2400);
    await avisosAsistente(T0);
    expect(correos(c).filter((m) => m.subject.includes('tu máximo'))).toHaveLength(2);
  });

  it('si el correo falla, lo reintenta a la hora y avisa a la administración, no al cliente', async () => {
    const c = await caso();
    poner(c, '2027-01-10', 800);
    smtp.fallar = true;
    await avisosAsistente(T0);
    smtp.fallar = false;
    await avisosAsistente(T0 + 30 * MIN);
    expect(correos(c)).toHaveLength(0);
    expect(negocioGet("SELECT 1 FROM alerts WHERE type = 'portal_assistant_notice_failed' AND workspace_id = ? AND resolved_at IS NULL", c.ws.id)).toBeTruthy();
    await avisosAsistente(T0 + 61 * MIN);
    expect(correos(c)).toHaveLength(1);
    expect(negocioGet("SELECT 1 FROM alerts WHERE type = 'portal_assistant_notice_failed' AND workspace_id = ? AND resolved_at IS NULL", c.ws.id)).toBeUndefined();
  });

  it('con el máximo de partida, el texto dice que deja de contestar y que no se cobra nada', () => {
    const t = textoAvisoAsistente({ nombre: 'Web', incluidas: 1000, tope: 1000, precio_cents: 5 }, 'incluidas100', 1000, '2027-01', 'Nubimio');
    expect(t.paragraphs.join(' ')).toContain('hasta el 1 de febrero');
    expect(t.paragraphs.join(' ')).toContain('No se cobra ninguna conversación adicional');
  });
});

describe('cierre del mes', () => {
  it('las adicionales entran una sola vez en la factura del ciclo acabado', async () => {
    const c = await caso();
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'cliente', c.dueno.id, T0);
    poner(c, '2027-01-10', 1650);
    await avisosAsistente(T0);
    // Cambiarlo ya en febrero no altera lo de enero.
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 1000, 'cliente', c.dueno.id, FEBRERO - MIN);
    expect(cerrarMeses(T0)).toBe(0);
    expect(cerrarMeses(FEBRERO)).toBe(1);
    expect(cerrarMeses(FEBRERO)).toBe(0);
    expect(mesCerrado(c)).toMatchObject({ mes: '2027-01', contadas: 1650, tope: 2000, adicionales: 650, cobradas: 650, motivo_sin_cobro: null });
    const inv = generateCycleDraft(c.ws, { start: Date.UTC(2027, 0, 1), end: Date.UTC(2027, 1, 1) })!;
    const lineas = JSON.parse(inv.lines) as { label: string; amountCents: number }[];
    expect(lineas).toHaveLength(1);
    expect(lineas[0]).toMatchObject({ label: 'Asistente con IA: conversaciones adicionales de enero de 2027', amountCents: 3250 });
    expect(inv.total_cents).toBe(3933);
  });

  it('sin el aviso del 80 % de su máximo, no se cobra nada de lo adicional', async () => {
    const c = await caso();
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'cliente', c.dueno.id, T0);
    poner(c, '2027-01-10', 1700);
    smtp.fallar = true;
    await avisosAsistente(T0);
    cerrarMeses(FEBRERO);
    expect(mesCerrado(c)).toMatchObject({ adicionales: 700, cobradas: 0, motivo_sin_cobro: 'sin_aviso' });
    expect(listPendingCharges(c.ws.id)).toHaveLength(0);
  });

  it('si el cliente baja su máximo con el 80 % del nuevo ya superado, se cobra con los avisos que tocaban', async () => {
    const c = await caso();
    const [p, w] = [c.ids.projectId, c.ids.workspaceId];
    cambiarTope(p, w, 3000, 'cliente', c.dueno.id, T0);
    poner(c, '2027-01-10', 2500);
    await avisosAsistente(T0);
    // El 31 a las 23:58: ya no hay repaso que envíe otro aviso antes del cierre.
    cambiarTope(p, w, 2000, 'cliente', c.dueno.id, FEBRERO - 7 * 60 * MIN - 2 * MIN);
    await vi.waitFor(() => expect(correos(c).at(-1)!.subject).toContain('nuevo máximo de conversaciones'));
    expect(correos(c).at(-1)!.text).toContain('75,00 € + IVA');
    expect(negocioGet('SELECT anterior, nuevo, contadas, max_cents FROM asistente_topes ORDER BY id DESC LIMIT 1')).toEqual({ anterior: 3000, nuevo: 2000, contadas: 2500, max_cents: 5000 });
    cerrarMeses(FEBRERO);
    expect(mesCerrado(c)).toMatchObject({ tope: 2000, adicionales: 1500, cobradas: 1500, motivo_sin_cobro: null });
  });

  it('bajar el máximo no salva un aviso que tocaba y no salió, tampoco hasta lo incluido', async () => {
    for (const nuevo of [2000, 1000]) {
      const c = await caso();
      cambiarTope(c.ids.projectId, c.ids.workspaceId, 3000, 'cliente', c.dueno.id, T0);
      poner(c, '2027-01-10', 2500);
      cambiarTope(c.ids.projectId, c.ids.workspaceId, nuevo, 'cliente', c.dueno.id, T0 + MIN);
      cerrarMeses(FEBRERO);
      expect(mesCerrado(c)).toMatchObject({ adicionales: 1500, cobradas: 0, motivo_sin_cobro: 'sin_aviso' });
    }
  });

  it('si lo baja la administración, el aviso del máximo nuevo hace falta', async () => {
    const c = await caso();
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 3000, 'cliente', c.dueno.id, T0);
    poner(c, '2027-01-10', 1700);
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'administracion', admin.id, T0 + MIN);
    cerrarMeses(FEBRERO);
    expect(mesCerrado(c)).toMatchObject({ cobradas: 0, motivo_sin_cobro: 'sin_aviso' });
  });

  it('por debajo de ese 80 %, las adicionales se cobran sin ese aviso; dentro de lo incluido, nada', async () => {
    const c = await caso();
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 3000, 'cliente', c.dueno.id, T0);
    poner(c, '2027-01-10', 1200);
    const d = await caso();
    poner(d, '2027-01-10', 1000);
    cerrarMeses(FEBRERO);
    expect(listPendingCharges(c.ws.id)).toMatchObject([{ qty: 200, unit_cents: 5 }]);
    expect(mesCerrado(d)).toMatchObject({ adicionales: 0, cobradas: 0, motivo_sin_cobro: null });
    expect(listPendingCharges(d.ws.id)).toHaveLength(0);
  });

  it('el recuento se borra pasados los años y queda el máximo vigente', async () => {
    const c = await caso();
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'cliente', c.dueno.id, T0);
    poner(c, '2027-01-10', 10);
    poner(c, '2027-03-01', 10);
    cerrarMeses(Date.UTC(2027, 3, 2));
    expect(purgarRecuento('2027-02-15')).toBe(1);
    expect(negocioAll('SELECT mes FROM asistente_meses')).toEqual([{ mes: '2027-03' }]);
    expect(negocioAll('SELECT nuevo FROM asistente_topes')).toEqual([{ nuevo: 2000 }]);
  });
});

describe('apagado de fábrica', () => {
  it('no se activa, no se aumenta el máximo, no se avisa y no se cobra', async () => {
    const c = await caso();
    cambiarTope(c.ids.projectId, c.ids.workspaceId, 2000, 'cliente', c.dueno.id, T0);
    encenderAsistente(false);
    const otro = await caso(false);
    expect(() => activarAsistente(otro.project, admin.id)).toThrow(/desactivado/);
    expect(() => cambiarTope(c.ids.projectId, c.ids.workspaceId, 3000, 'cliente', c.dueno.id)).toThrow(/no se puede aumentar/);
    poner(c, '2027-01-10', 1700);
    await avisosAsistente(T0);
    cerrarMeses(FEBRERO);
    expect(correos(c)).toHaveLength(0);
    expect(mesCerrado(c)).toMatchObject({ cobradas: 0, motivo_sin_cobro: 'apagado' });
    // Reducir el gasto siempre se puede.
    expect(cambiarTope(c.ids.projectId, c.ids.workspaceId, 1000, 'cliente', c.dueno.id)).toBe(2000);
  });
});

describe('sin cobrar dos veces', () => {
  it('exige la IA incluida para activarlo y no deja facturarla aparte mientras esté activo', async () => {
    const c = await caso(false);
    setProjectAiIncluded(c.project, false);
    expect(() => activarAsistente(c.project, admin.id)).toThrow(/dos veces/);
    setProjectAiIncluded(c.project, true, 1500);
    activarAsistente(c.project, admin.id);
    expect(() => setProjectAiIncluded(c.project, false)).toThrow(/se cobra por conversaciones/);
    desactivarAsistente(c.ids.projectId, c.ids.workspaceId);
    expect(registrarMensaje(c.ids)).toEqual({ responder: false, motivo: 'inactivo' });
    expect(setProjectAiIncluded(c.project, false).incluida).toBe(0);
  });
});

describe('rutas', () => {
  it('la web pregunta y confirma con la clave de su proyecto, y nada más', async () => {
    const c = await caso();
    const h = { authorization: `Bearer ${c.clave}` };
    const r = await call('POST', '/gw/asistente/mensajes', h, {});
    expect(r).toMatchObject({ status: 200, json: { responder: true } });
    const { conversacion, mensaje } = r.json;
    expect((await call('POST', '/gw/asistente/respuestas', h, { conversacion, mensaje, resultado: 'ok' })).json).toEqual({ registrada: true });
    expect(vistaAsistente(asistentesDeCuenta(c.ws.id)[0]).contadas).toBe(1);
    // Ni el proyecto ni el texto se aceptan en el cuerpo.
    expect((await call('POST', '/gw/asistente/mensajes', h, { projectId: 'otro' })).status).toBe(400);
    expect((await call('POST', '/gw/asistente/mensajes', h, { texto: 'hola' })).status).toBe(400);
    expect((await call('POST', '/gw/asistente/mensajes', {}, {})).status).toBe(401);
    expect((await call('POST', '/gw/asistente/mensajes', { authorization: `Bearer ${portalKey}` }, {})).status).toBe(401);
  });

  it('en el panel, solo la administración activa y cambia; el propietario lo ve', async () => {
    const c = await caso(false);
    ownerCookie = `skyway_token=${signToken(c.dueno.id)}`;
    const dueno = { cookie: ownerCookie, 'sec-fetch-site': 'same-origin' };
    const url = `/api/projects/${c.project.id}/asistente`;
    expect((await call('POST', url, dueno)).status).toBe(403);
    expect((await call('PUT', '/api/asistente/ajustes', dueno, { activo: true })).status).toBe(403);
    expect((await call('POST', url, comoAdmin())).json.asistente).toMatchObject({ activo: true, incluidas: 1000, tope: 1000, contadas: 0, detenido: false });
    expect((await call('PUT', `${url}/tope`, dueno, { conversaciones: 2000 })).status).toBe(403);
    expect((await call('PUT', `${url}/tope`, comoAdmin(), { conversaciones: 2000 })).json.asistente.tope).toBe(2000);
    expect((await call('GET', url, dueno)).json.asistente.tope).toBe(2000);
    const otro = await caso();
    expect((await call('GET', `/api/projects/${otro.project.id}/asistente`, dueno)).status).toBe(403);
    expect((await call('DELETE', url, comoAdmin())).json.asistente.activo).toBe(false);
    expect((await call('PUT', '/api/asistente/ajustes', comoAdmin(), { activo: false })).json).toEqual({ activo: false });
  });

  it('en el Área de clientes, el propietario ve lo suyo y elige su máximo', async () => {
    const c = await caso();
    const otro = await caso();
    poner(c, `${mesDe(Date.now())}-01`, 3);
    const h = { authorization: `Bearer ${portalKey}`, 'x-portal-user': c.dueno.id };
    const url = `/api/portal/accounts/${c.ws.id}/asistentes`;
    const r = await call('GET', url, h);
    expect(r.json.asistentes).toHaveLength(1);
    expect(r.json.asistentes[0]).toMatchObject({
      id: c.project.id, contadas: 3, tope: 1000, ampliable: true,
      topes: [{ conversaciones: 1000, maxCents: 0 }, { conversaciones: 2000, maxCents: 5000 }, { conversaciones: 3000, maxCents: 10000 }],
    });
    expect((await call('PUT', `${url}/${c.project.id}/tope`, h, { conversaciones: 3000 })).json.asistente.tope).toBe(3000);
    expect((await call('PUT', `${url}/${c.project.id}/tope`, h, { conversaciones: 9 })).json.code).toBe('invalid_limit');
    expect((await call('PUT', `${url}/${otro.project.id}/tope`, h, { conversaciones: 2000 })).status).toBe(404);
    expect((await call('GET', `/api/portal/accounts/${otro.ws.id}/asistentes`, h)).status).toBe(403);
    expect((await call('GET', `${url}?mes=2027-13`, h)).status).toBe(400);
  });
});
