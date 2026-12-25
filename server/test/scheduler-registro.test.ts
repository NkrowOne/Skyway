import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { signToken } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, getSetting, initDb, negocioAll, negocioRun, setSetting } from '../src/db';
import { fijarFetchQontoParaPruebas, guardarClaveQonto } from '../src/qonto';
import { leerCobros } from '../src/scheduler';
import { repasarPagosStripe } from '../src/routes/billing';
import { sincronizarQonto } from '../src/transferencias';
import { RegistroScheduler, registroScheduler, TICK_SCHEDULER_MS, type TareaScheduler } from '../src/schedulerregistro';
import { hashPassword } from '../src/util';

const MINUTO = 60_000;
const COMIENZO = 1_800_000_000_000;
let ahora = COMIENZO;
let app: FastifyInstance;
let admin: Record<string, string>;
let miembro: Record<string, string>;
let propietario: Record<string, string>;
const reloj = () => ahora;
const resumen = (r: RegistroScheduler, id: TareaScheduler) => r.resumen().tareas.find((t) => t.tarea === id)!;
const alertas = (id: TareaScheduler) =>
  negocioAll<{ title: string; message: string; resolved_at: number | null }>(
    'SELECT title, message, resolved_at FROM alerts WHERE dedupe_key = ?',
    `system:scheduler:${id}`,
  );
const abiertas = (id: TareaScheduler) => alertas(id).filter((a) => a.resolved_at === null);

beforeAll(async () => {
  initDb();
  const sesion = (email: string, rol: 'admin' | 'member' | 'owner') => {
    const user = createUser(email, hashPassword('clave-de-prueba-1'), rol);
    return { cookie: `skyway_token=${signToken(user.id)}`, 'sec-fetch-site': 'same-origin' };
  };
  admin = sesion('administrador@prueba.test', 'admin');
  miembro = sesion('miembro@prueba.test', 'member');
  propietario = sesion('propietario@prueba.test', 'owner');
  app = buildApp();
  await app.ready();
});

beforeEach(() => {
  ahora = COMIENZO;
  negocioRun("DELETE FROM settings WHERE key LIKE 'scheduler.registro.%'");
  negocioRun("DELETE FROM alerts WHERE dedupe_key LIKE 'system:scheduler:%'");
});

afterAll(async () => {
  vi.unstubAllGlobals();
  fijarFetchQontoParaPruebas(null);
  await app.close();
  closeDb();
});

describe('registro durable y estado de cada tarea', () => {
  it('conserva último fin, éxito y duración tras cerrar y abrir SQLite; no inventa éxito al omitir', async () => {
    const uno = new RegistroScheduler('arranque-uno', reloj, () => false);
    uno.inicializar();
    expect(resumen(uno, 'copia_panel')).toMatchObject({
      estado: 'never', ultimoInicio: null, ultimoFin: null, ultimoExito: null,
      siguienteComprobacion: COMIENZO + TICK_SCHEDULER_MS,
    });
    await uno.ejecutar('copia_panel', async () => {
      ahora += 1500;
      return { estado: 'success' };
    });
    expect(resumen(uno, 'copia_panel')).toMatchObject({
      estado: 'success', ultimoInicio: COMIENZO, ultimoFin: ahora,
      ultimoExito: ahora, duracionMs: 1500, siguienteComprobacion: ahora + TICK_SCHEDULER_MS,
    });
    const exito = ahora;
    closeDb();
    initDb();
    ahora += TICK_SCHEDULER_MS;
    const dos = new RegistroScheduler('arranque-dos', reloj, () => false);
    dos.inicializar();
    expect(resumen(dos, 'copia_panel')).toMatchObject({ ultimoExito: exito, duracionMs: 1500 });
    await dos.ejecutar('copia_panel', () => ({ estado: 'skipped', motivo: 'not_due' }));
    expect(resumen(dos, 'copia_panel')).toMatchObject({ estado: 'skipped', omision: 'not_due', ultimoExito: exito });
    expect(abiertas('copia_panel')).toHaveLength(0);
  });

  it('reinicios repetidos no aplazan la siguiente comprobación persistida', () => {
    const uno = new RegistroScheduler('arranque-uno', reloj, () => false);
    uno.inicializar();
    const plazo = resumen(uno, 'stripe').siguienteComprobacion;
    ahora += 5 * MINUTO;
    const dos = new RegistroScheduler('arranque-dos', reloj, () => false);
    dos.inicializar();
    expect(resumen(dos, 'stripe').siguienteComprobacion).toBe(plazo);
    ahora += 30 * MINUTO;
    const tres = new RegistroScheduler('arranque-tres', reloj, () => false);
    tres.inicializar();
    tres.comprobar();
    expect(resumen(tres, 'stripe')).toMatchObject({ estado: 'stale', siguienteComprobacion: plazo });
    expect(abiertas('stripe')).toHaveLength(1);
  });

  it('un segundo intento no se solapa, la vigilancia alerta mientras el primero sigue en curso', async () => {
    const r = new RegistroScheduler('arranque', reloj, () => false);
    r.inicializar();
    let terminar!: () => void;
    const bloqueo = new Promise<void>((listo) => { terminar = listo; });
    const primero = r.ejecutar('alta_web', async () => { await bloqueo; return { estado: 'checked' }; });
    const segundo = vi.fn(() => ({ estado: 'success' as const }));
    expect(await r.ejecutar('alta_web', segundo)).toBeUndefined();
    expect(segundo).not.toHaveBeenCalled();
    expect(resumen(r, 'alta_web')).toMatchObject({ estado: 'running', ultimoInicio: COMIENZO, ultimoFin: null });
    ahora += 31 * MINUTO;
    r.comprobar();
    r.comprobar();
    expect(resumen(r, 'alta_web')).toMatchObject({ estado: 'stale', ultimoEstado: 'running', atraso: 'running_timeout', duracionEnCursoMs: 31 * MINUTO });
    expect(abiertas('alta_web')).toHaveLength(1);
    terminar();
    await primero;
    expect(resumen(r, 'alta_web')).toMatchObject({ estado: 'checked', ultimoFin: ahora, duracionMs: 31 * MINUTO, ultimoExito: null });
    expect(abiertas('alta_web')).toHaveLength(0);
  });

  it('un arranque nuevo marca la ejecución interrumpida y un resultado anterior no pisa la revisión nueva', async () => {
    const primero = new RegistroScheduler('arranque-a', reloj, () => false);
    primero.inicializar();
    let terminar!: () => void;
    const bloqueo = new Promise<void>((listo) => { terminar = listo; });
    const perdida = primero.ejecutar('copia_panel', async () => { await bloqueo; return { estado: 'failed', error: 'failure' }; });
    closeDb();
    initDb();
    ahora += MINUTO;
    const segundo = new RegistroScheduler('arranque-b', reloj, () => false);
    segundo.inicializar();
    segundo.comprobar();
    expect(resumen(segundo, 'copia_panel')).toMatchObject({
      estado: 'interrupted', ultimoInicio: COMIENZO, ultimoFin: null, ultimoExito: null, error: 'interrupted',
    });
    expect(abiertas('copia_panel')).toHaveLength(1);
    await segundo.ejecutar('copia_panel', () => ({ estado: 'success' }));
    terminar();
    await perdida;
    expect(resumen(segundo, 'copia_panel')).toMatchObject({ estado: 'success', error: null, ultimoExito: ahora });
    expect(abiertas('copia_panel')).toHaveLength(0);
  });

  it('el error se guarda y avisa sin texto ajeno; al recuperar se cierra la misma alerta', async () => {
    const r = new RegistroScheduler('arranque', reloj, () => false);
    r.inicializar();
    const privado = 'TOKEN-DE-PRUEBA-NO-PUBLICABLE';
    await r.ejecutar('qonto', () => { throw new Error(privado); });
    r.comprobar();
    expect(resumen(r, 'qonto')).toMatchObject({ estado: 'failed', error: 'exception', ultimoExito: null });
    expect(abiertas('qonto')).toHaveLength(1);
    expect(JSON.stringify(alertas('qonto')) + getSetting('scheduler.registro.qonto') + JSON.stringify(r.resumen())).not.toContain(privado);
    ahora += MINUTO;
    await r.ejecutar('qonto', () => ({ estado: 'success' }));
    expect(abiertas('qonto')).toHaveLength(0);
    expect(resumen(r, 'qonto')).toMatchObject({ estado: 'success', ultimoExito: ahora, error: null });
  });

  it('no confunde una comprobación omitida o un servidor en espera con un ciclo atrasado', async () => {
    let espera = true;
    const r = new RegistroScheduler('arranque', reloj, () => espera);
    r.inicializar();
    ahora += 40 * MINUTO;
    r.comprobar();
    expect(r.resumen().pausa).toBe('servidor_en_espera');
    expect(abiertas('stripe')).toHaveLength(0);
    espera = false;
    await r.ejecutar('ciclo', () => ({ estado: 'skipped', motivo: 'not_active' }));
    r.comprobar();
    expect(r.resumen().pausa).toBe('sin_actividad');
    expect(abiertas('stripe')).toHaveLength(0);
    await r.ejecutar('ciclo', () => ({ estado: 'checked' }));
    await r.ejecutar('stripe', () => ({ estado: 'skipped', motivo: 'not_configured' }));
    r.comprobar();
    expect(resumen(r, 'stripe')).toMatchObject({ estado: 'skipped', ultimoExito: null, omision: 'not_configured' });
    expect(abiertas('stripe')).toHaveLength(0);
    ahora += 31 * MINUTO;
    r.comprobar();
    expect(resumen(r, 'stripe')).toMatchObject({ estado: 'stale', atraso: 'missed_check' });
    expect(abiertas('stripe')).toHaveLength(1);
  });
});

describe('las lecturas reales del planificador (con servicios externos simulados)', () => {
  it('distingue las integraciones no configuradas de una lectura hecha y de una incompleta', async () => {
    setSetting('qontoLogin', null);
    setSetting('qontoBankAccountId', null);
    setSetting('stripeSecretKey', null);
    await leerCobros(true);
    expect(resumen(registroScheduler, 'qonto')).toMatchObject({ estado: 'skipped', omision: 'not_configured' });
    expect(resumen(registroScheduler, 'stripe')).toMatchObject({ estado: 'skipped', omision: 'not_configured' });

    setSetting('qontoLogin', 'qonto-sintetico');
    guardarClaveQonto('clave-de-prueba');
    setSetting('qontoBankAccountId', 'cuenta-de-prueba');
    setSetting('stripeSecretKey', 'sk_live_sintetica');
    const ws = createWorkspaceRow('Cuenta de prueba');
    negocioRun(
      "INSERT INTO workspace_invoices (id,workspace_id,period_start,period_end,status,created_at,stripe_session_id) VALUES ('f-scheduler',?,1,2,'issued',1,'cs_live_sintetica')",
      ws.id,
    );
    const respuesta = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    fijarFetchQontoParaPruebas(async () => respuesta(200, { transactions: [], meta: { next_page: null } }));
    const stripe = vi.fn(async () => respuesta(200, { id: 'cs_live_sintetica', status: 'open', payment_status: 'unpaid' }));
    vi.stubGlobal('fetch', stripe);
    try {
      await leerCobros(true);
      expect(resumen(registroScheduler, 'qonto')).toMatchObject({ estado: 'success', error: null });
      expect(resumen(registroScheduler, 'stripe')).toMatchObject({ estado: 'success', error: null });
      expect(stripe).toHaveBeenCalled();
      const exito = resumen(registroScheduler, 'stripe').ultimoExito;
      await new Promise((r) => setTimeout(r, 5));
      fijarFetchQontoParaPruebas(async () => respuesta(503, { errors: ['error-de-prueba'] }));
      stripe.mockResolvedValue(respuesta(503, { error: { message: 'error-de-prueba' } }));
      await leerCobros(true);
      expect(resumen(registroScheduler, 'qonto')).toMatchObject({ estado: 'failed', error: 'incomplete' });
      expect(resumen(registroScheduler, 'stripe')).toMatchObject({ estado: 'failed', error: 'incomplete', ultimoExito: exito });
      expect(abiertas('stripe')).toHaveLength(1);

      // Una pasada de Stripe observada queda pendiente mientras otra independiente
      // termina correctamente. El marcador compartido no pertenece a la primera.
      let liberarStripe!: (r: Response) => void;
      stripe.mockImplementationOnce(() => new Promise<Response>((resolve) => { liberarStripe = resolve; }));
      stripe.mockResolvedValue(respuesta(200, { id: 'cs_live_sintetica', status: 'open', payment_status: 'unpaid' }));
      const observada = leerCobros(true);
      await vi.waitFor(() => expect(liberarStripe).toBeTypeOf('function'));
      await repasarPagosStripe();
      liberarStripe(respuesta(503, { error: { message: 'prueba' } }));
      await observada;
      expect(resumen(registroScheduler, 'stripe')).toMatchObject({ estado: 'failed', error: 'incomplete', ultimoExito: exito });

      // Qonto comparte la promesa y repite cuando entra otra petición: el primer
      // pase completo no certifica el segundo cuando un ingreso queda atascado.
      let liberarQonto!: (r: Response) => void;
      const qonto = vi.fn(async () => respuesta(200, { transactions: [
        { id: 'ingreso-atascado-prueba', amount_cents: 500, currency: 'EUR', status: 'completed', side: 'credit',
          reference: 'prueba', updated_at: new Date().toISOString(), settled_at: new Date().toISOString() },
      ], meta: { next_page: null } }));
      qonto.mockImplementationOnce(() => new Promise<Response>((resolve) => { liberarQonto = resolve; }));
      fijarFetchQontoParaPruebas(qonto);
      negocioRun("CREATE TRIGGER prueba_scheduler_ingreso BEFORE INSERT ON qonto_ingresos BEGIN SELECT RAISE(ABORT, 'prueba'); END");
      try {
        const primera = leerCobros(true);
        await vi.waitFor(() => expect(liberarQonto).toBeTypeOf('function'));
        const segunda = sincronizarQonto();
        liberarQonto(respuesta(200, { transactions: [], meta: { next_page: null } }));
        await primera;
        expect(await segunda).toMatchObject({ estadoLectura: 'incompleta', error: null });
        expect(resumen(registroScheduler, 'qonto')).toMatchObject({ estado: 'failed', error: 'incomplete' });
      } finally {
        negocioRun('DROP TRIGGER prueba_scheduler_ingreso');
      }

    } finally {
      fijarFetchQontoParaPruebas(null);
      vi.unstubAllGlobals();
      setSetting('qontoLogin', null);
      setSetting('qontoBankAccountId', null);
      setSetting('stripeSecretKey', null);
    }
  });
});

describe('diagnóstico HTTP de administración', () => {
  it('no se entrega a cliente, miembro, propietario ni visitante; solo devuelve campos operativos', async () => {
    const r = new RegistroScheduler('marca-interna-de-prueba', Date.now, () => false);
    r.inicializar();
    await r.ejecutar('qonto', () => { throw new Error('DATO-PRIVADO-DE-PRUEBA'); });
    const pedir = (headers: Record<string, string> = {}) => app.inject({ method: 'GET', url: '/api/system/scheduler', headers });
    expect((await pedir()).statusCode).toBe(401);
    expect((await pedir(miembro)).statusCode).toBe(403);
    expect((await pedir(propietario)).statusCode).toBe(403);
    const respuesta = await pedir(admin);
    expect(respuesta.statusCode).toBe(200);
    const datos = respuesta.json();
    expect(datos.tareas).toHaveLength(7);
    expect(datos.tareas.find((t: { tarea: string }) => t.tarea === 'qonto')).toMatchObject({ estado: 'failed', error: 'exception' });
    for (const t of datos.tareas) {
      expect(t).not.toHaveProperty('instancia');
      expect(t).not.toHaveProperty('turno');
      expect(t).not.toHaveProperty('cliente');
    }
    expect(respuesta.body).not.toContain('DATO-PRIVADO-DE-PRUEBA');
  });
});
