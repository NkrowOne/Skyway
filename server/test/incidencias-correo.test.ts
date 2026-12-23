/**
 * Lo que Mailway detecta (motor parado, IP en una lista negra, DNS roto) tiene
 * que llegar a los avisos de Skyway y a sus canales, una vez, y cerrarse solo.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardarSecreto } from '../src/ajustessecretos';
import { destinoDeAlerta } from '../src/alertasdestino';
import { closeDb, initDb, listAlerts, negocioGet, negocioRun, resolveAlert, setSetting } from '../src/db';
import { leerIncidenciasCorreo } from '../src/incidenciascorreo';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

const MINUTO = 60_000;
const HORA = 60 * MINUTO;
const AHORA = Date.now();

const enviados: string[] = [];
const incidencia = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  severity: 'critical',
  type: 'engine_down',
  clientId: null,
  title: 'El servidor de correo no responde',
  message: 'Si está detenido, no se entrega ni se envía correo.',
  remedy: 'En el servidor, comprueba que está en marcha.',
  createdAt: AHORA - 5 * MINUTO,
  resolvedAt: null,
  ...extra,
});
const abiertas = () => listAlerts({ openOnly: true, limit: 200 });
const cuantas = () => negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM alerts WHERE resolved_at IS NULL')!.n;
/** El envío va en segundo plano: se deja que termine. */
const leer = async (ahora = AHORA) => {
  await leerIncidenciasCorreo(ahora);
  await new Promise((r) => setTimeout(r, 5));
};

beforeAll(() => {
  initDb();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (entrada: string | URL | Request, init: RequestInit = {}) => {
      const url = String(entrada instanceof Request ? entrada.url : entrada);
      if (url.startsWith(MW_BASE)) return fakeFetch(url, init as never);
      enviados.push(String(JSON.parse(String(init.body)).text));
      return Response.json({ ok: true });
    }),
  );
});
beforeEach(async () => {
  negocioRun('DELETE FROM alerts');
  guardarSecreto('mailway.token', MW_TOKEN);
  setSetting('mailway.baseUrl', MW_BASE);
  setSetting('mailway.cuenta', null);
  guardarSecreto('alertTelegramToken', '123456:token-del-canal');
  setSetting('alertTelegramChat', '42');
  mw.down = false;
  mw.reject401 = null;
  mw.incidencias = [];
  await leer();
  enviados.length = 0;
});
afterAll(() => {
  closeDb();
  vi.unstubAllGlobals();
});

describe('incidencias del correo', () => {
  it('una abierta avisa una vez, lleva a Mailway y se cierra con ella', async () => {
    mw.incidencias = [incidencia(1)];
    await leer();
    await leer(AHORA + 2 * MINUTO);
    expect(abiertas()).toMatchObject([{ severity: 'critical', type: 'correo_incidencia', title: 'El servidor de correo no responde', explanation: 'En el servidor, comprueba que está en marcha.' }]);
    expect(destinoDeAlerta(abiertas()[0])).toBe('/cuenta/mailway');
    expect(enviados).toHaveLength(1);
    expect(enviados[0]).toContain('no se entrega ni se envía correo');

    mw.incidencias = [];
    await leer(AHORA + 4 * MINUTO);
    expect(abiertas()).toEqual([]);
    expect(enviados[1]).toContain('Resuelto: El servidor de correo no responde');
  });

  it('un corte de menos de dos minutos y las informativas no avisan', async () => {
    mw.incidencias = [incidencia(1, { createdAt: AHORA - MINUTO }), incidencia(2, { severity: 'info', title: 'ejemplo.es está listo para el cambio' })];
    await leer();
    expect(abiertas()).toEqual([]);
    // Si sigue, avisa.
    await leer(AHORA + 2 * MINUTO);
    expect(abiertas()).toHaveLength(1);
  });

  it('la que cierra una persona no vuelve, y otra caída sí avisa', async () => {
    mw.incidencias = [incidencia(1)];
    await leer();
    resolveAlert(abiertas()[0].id);
    await leer(AHORA + 48 * HORA);
    expect(abiertas()).toEqual([]);
    mw.incidencias = [incidencia(2)];
    await leer();
    expect(abiertas()).toHaveLength(1);
    // Un Mailway restaurado repite el número con otra fecha.
    mw.incidencias = [incidencia(1, { createdAt: AHORA - 3 * MINUTO })];
    await leer();
    expect(abiertas()).toHaveLength(1);
    expect(enviados.filter((t) => !t.includes('Resuelto'))).toHaveLength(3);
  });

  it('no saca direcciones de correo, y de un cliente solo el título', async () => {
    mw.incidencias = [
      incidencia(1, { severity: 'warning', clientId: 'cli_1', title: 'No se ha podido terminar el cambio de usuario de ana.perez@clinica.example', message: 'El buzón de Ana Pérez no responde.', remedy: 'Llama a Ana.' }),
      incidencia(2, { message: 'Falla «hola@ejemplo.es». Revisa <otra@ejemplo.es>.', remedy: 'Entra con hola@ejemplo.es.' }),
    ];
    await leer();
    const todo = JSON.stringify(abiertas()) + enviados.join();
    expect(todo).not.toMatch(/@|Ana/);
    expect(todo).toContain('No se ha podido terminar el cambio de usuario de un buzón');
    expect(todo).toContain('Falla «un buzón». Revisa <un buzón>.');
  });

  it('un fallo general: todas en la lista, cinco mensajes y las críticas primero', async () => {
    const muchas = Array.from({ length: 60 }, (_, n) => incidencia(n + 1, { severity: 'warning', clientId: `cli_${n}`, title: `El DNS de cliente${n}.example ha dejado de ser correcto` }));
    mw.incidencias = [...muchas, incidencia(99)];
    await leer();
    expect(abiertas()).toHaveLength(61);
    expect(enviados).toHaveLength(5);
    expect(enviados[0]).toContain('El servidor de correo no responde');
  });

  it('lo que ya llevaba días abierto se ve, sin mensaje', async () => {
    mw.incidencias = [incidencia(1, { createdAt: AHORA - 72 * HORA })];
    await leer();
    expect(abiertas()).toHaveLength(1);
    expect(enviados).toEqual([]);
  });

  it('con la lista llena no cierra las que no ve', async () => {
    mw.incidencias = [incidencia(1)];
    await leer();
    mw.incidencias = Array.from({ length: 200 }, (_, n) => incidencia(n + 1000, { severity: 'warning', title: `Aviso ${n}` }));
    await leer();
    expect(cuantas()).toBe(201);
  });

  it('sin respuesta no cierra nada y, a la hora, lo dice; al volver, se cierra', async () => {
    mw.incidencias = [incidencia(1)];
    await leer();
    mw.down = true;
    await leer(AHORA + MINUTO);
    await leer(AHORA + 59 * MINUTO);
    expect(abiertas()).toHaveLength(1);
    await leer(AHORA + 62 * MINUTO);
    await leer(AHORA + 64 * MINUTO);
    expect(abiertas().map((a) => a.title).sort()).toEqual(['El servidor de correo no responde', 'No se pueden leer las incidencias del correo']);
    expect(enviados).toHaveLength(2);
    mw.down = false;
    await leer(AHORA + 66 * MINUTO);
    expect(abiertas().map((a) => a.title)).toEqual(['El servidor de correo no responde']);
  });

  it.each([['otra forma', { a: 1 }], ['nada', null], ['un texto', 'hola']])('una respuesta rara (%s) no cierra lo abierto', async (_, rara) => {
    mw.incidencias = [incidencia(1)];
    await leer();
    mw.incidencias = rara;
    await leer();
    expect(abiertas()).toHaveLength(1);
  });

  it('una entrada sin sentido se salta y las demás siguen', async () => {
    mw.incidencias = [null, 'x', {}, incidencia(1, { title: '' }), incidencia(2, { id: 'dos' }), incidencia(3, { message: null, remedy: undefined }), incidencia(4, { title: 'x'.repeat(5000) })];
    await leer();
    expect(abiertas()).toHaveLength(2);
    expect(Math.max(...abiertas().map((a) => a.title.length))).toBe(600);
  });

  it('un texto enorme no detiene el panel', async () => {
    mw.incidencias = [incidencia(1, { message: 'a'.repeat(200_000), remedy: 'ana@x.es '.repeat(20_000) })];
    const antes = performance.now();
    await leer();
    expect(performance.now() - antes).toBeLessThan(1000);
    expect(JSON.stringify(abiertas())).not.toContain('@');
  });

  it.each([
    ['sin Mailway conectado', () => guardarSecreto('mailway.token', null)],
    ['en el Skyway que solo cuida el servidor del correo', () => setSetting('mailway.cuenta', 'no')],
  ])('%s no pregunta y cierra lo que quedara', async (_, preparar) => {
    mw.incidencias = [incidencia(1)];
    await leer();
    preparar();
    mw.calls.length = 0;
    await leer();
    expect(mw.calls).toEqual([]);
    expect(abiertas()).toEqual([]);
  });
});
