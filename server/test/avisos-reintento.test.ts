/**
 * Un aviso que no sale a la primera se repite por el mismo canal (`alerts.ts`).
 * El 23-12-2026, con las webs sin entrada, Telegram no contestó en 6 segundos y
 * los primeros avisos graves no llegaron.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardarSecreto } from '../src/ajustessecretos';
import { fireAlert } from '../src/alerts';
import { closeDb, initDb, listAudit, setSetting } from '../src/db';

const enviados: string[] = [];
let responder: (url: string) => Promise<Response>;
const canal = (url: string) => (url.includes('telegram') ? 'telegram' : 'discord');
const sinRespuesta = () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
const bien = async () => new Response('{}');
const fallosAnotados = () => listAudit({ limit: 100 }).filter((a) => a.action === 'alert_dispatch_failed').length;
let n = 0;
const avisar = () => fireAlert({ severity: 'critical', type: 'prueba', title: 'Entrada de las webs parada', message: 'PRUEBA', dedupeKey: `prueba:${n++}` });

beforeAll(() => {
  initDb();
  guardarSecreto('alertTelegramToken', '1:PRUEBA');
  setSetting('alertTelegramChat', '1');
  setSetting('alertDiscordUrl', 'https://discord.test/x');
});
afterAll(() => closeDb());
beforeEach(() => {
  enviados.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal('fetch', (url: string) => {
    enviados.push(canal(url));
    return responder(url);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('un aviso que no sale a la primera', () => {
  it('se repite solo por el canal que ha fallado, hasta que llega', async () => {
    let veces = 0;
    responder = (url) => (canal(url) === 'telegram' && ++veces < 3 ? sinRespuesta() : bien());
    const antes = fallosAnotados();
    avisar();
    await vi.advanceTimersByTimeAsync(0);
    expect(enviados.sort()).toEqual(['discord', 'telegram']);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(enviados.sort()).toEqual(['discord', 'telegram', 'telegram', 'telegram']);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(enviados).toHaveLength(4);
    expect(fallosAnotados()).toBe(antes);
  });

  it('una clave rechazada no se repite: queda en Actividad a la primera', async () => {
    responder = (url) => (canal(url) === 'telegram' ? Promise.resolve(new Response('{}', { status: 401 })) : bien());
    const antes = fallosAnotados();
    avisar();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(enviados.sort()).toEqual(['discord', 'telegram']);
    expect(fallosAnotados()).toBe(antes + 1);
  });

  it('si no llega tras tres repeticiones, lo deja y queda en Actividad', async () => {
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    responder = (url) => (canal(url) === 'telegram' ? sinRespuesta() : bien());
    const antes = fallosAnotados();
    avisar();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(enviados.filter((c) => c === 'telegram')).toHaveLength(4);
    expect(fallosAnotados()).toBe(antes + 1);
  });
});
