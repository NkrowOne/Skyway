/**
 * Ninguna petición se queda sin aviso (`requests.ts`, `captacionrespuestas.ts`,
 * `avisoseguro.ts`): el correo que falla, el reinicio a mitad, la petición que
 * llega dos veces, las respuestas por correo y el buzón que no se puede leer.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Json = any;

const correo = vi.hoisted(() => ({ enviados: [] as { subject: string; text: string }[], fallar: false, espera: null as Promise<void> | null }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: { subject: string; text: string }) => {
      if (correo.espera) await correo.espera;
      if (correo.fallar) throw new real.MailError('servidor caído');
      correo.enviados.push(msg);
    },
  };
});

import { _reiniciarAvisos } from '../src/avisoseguro';
import { atenderRespuesta, respuestasCaptacionTick } from '../src/captacionrespuestas';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, guardarCaptacionOportunidad, initDb, listAlerts, negocioAll, negocioGet, negocioRun, setSetting } from '../src/db';
import { listarPendientes } from '../src/pendientes';
import { cifrarSecreto } from '../src/registrador';
import { REQUEST_MAIL_INTERVAL_MS, _resetRequestMailThrottle, createRequest, deleteRequest, solicitudesTick, updateRequest } from '../src/requests';

const HORA = 3_600_000;
const base = { kind: 'change' as const, source: 'web_form' as const, name: 'Ana', company: 'PRUEBA Taller', email: 'ana@cliente.test', message: 'Cambiad el horario.' };

/** Lo que llega a Telegram y lo que hay en el buzón. */
const telegram: string[] = [];
const buzon: { id: string; de: string; at: number }[] = [];
let buzonFalla = false;

const respira = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const abiertas = (tipo: string) => listAlerts({ openOnly: true }).filter((a) => a.type === tipo);
const correoSmtp = (si: boolean) => setSmtpSettings(si ? { host: 'smtp.test', port: 587, user: 'u', pass: 'p', from: 'hola@nubimio.test' } as never : { host: '', user: '', pass: '', from: '' } as never);

beforeAll(() => {
  initDb();
  setBillingProfile({ ...DEFAULT_PROFILE, email: 'admin@nubimio.test' });
  setSetting('alertTelegramToken', 'token-de-prueba');
  setSetting('alertTelegramChat', '1');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (entrada: string | URL, init?: RequestInit) => {
      const url = String(entrada);
      if (url.startsWith('https://api.telegram.org/')) {
        telegram.push((JSON.parse(String(init?.body)) as Json).text);
        return Response.json({ ok: true });
      }
      if (buzonFalla) return new Response('no', { status: 503 });
      if (url.endsWith('/.well-known/jmap')) return Response.json({ apiUrl: 'https://mail.example.com/jmap/', primaryAccounts: { 'urn:ietf:params:jmap:mail': 'c' } });
      const methodResponses = ((JSON.parse(String(init?.body)) as Json).methodCalls as [string, Json, string][]).map(([m, , tag]) => {
        if (m === 'Mailbox/query') return [m, { ids: ['inbox'] }, tag];
        if (m === 'Email/query') return [m, { ids: [] }, tag];
        const list = buzon.map((c) => ({
          id: c.id,
          from: [{ email: c.de }],
          to: [{ email: 'soporte@nubimio.test' }],
          subject: 'ASUNTO PRIVADO',
          receivedAt: new Date(c.at).toISOString(),
          textBody: [{ partId: '1' }],
          bodyValues: { 1: { value: 'TEXTO PRIVADO' } },
          'header:Authentication-Results:asText:all': ['mail.example.com; dmarc=pass'],
        }));
        return [m, { list }, tag];
      });
      return Response.json({ methodResponses });
    }),
  );
});

beforeEach(() => {
  negocioRun('DELETE FROM requests');
  negocioRun('DELETE FROM captacion_respuestas');
  negocioRun('DELETE FROM alerts');
  for (const uso of ['captacion', 'soporte']) setSetting(`captacion.buzon.${uso}`, null);
  correo.enviados.length = 0;
  correo.fallar = false;
  correo.espera = null;
  telegram.length = 0;
  buzon.length = 0;
  buzonFalla = false;
  correoSmtp(true);
  _resetRequestMailThrottle();
  _reiniciarAvisos();
});

afterAll(() => {
  _resetRequestMailThrottle();
  closeDb();
  vi.unstubAllGlobals();
});

describe('una petición nueva', () => {
  it('caso normal: un correo con el mensaje, y no se repite en las pasadas siguientes', async () => {
    createRequest({ ...base, externalId: 'pet-normal-1' });
    await respira();
    expect(correo.enviados).toHaveLength(1);
    expect(correo.enviados[0].text).toContain('Cambiad el horario.');
    _resetRequestMailThrottle();
    await solicitudesTick();
    expect(correo.enviados).toHaveLength(1);
  });

  it('llega dos veces: una petición y un correo', async () => {
    const a = createRequest({ ...base, externalId: 'pet-doble-01' });
    const b = createRequest({ ...base, externalId: 'pet-doble-01' });
    expect(b).toEqual({ id: a.id, created: false });
    await respira();
    expect(correo.enviados).toHaveLength(1);
  });

  it('el correo falla: avisa por otro canal sin datos del cliente y lo repite hasta que sale', async () => {
    correo.fallar = true;
    createRequest(base);
    await respira();
    expect(correo.enviados).toHaveLength(0);
    expect(telegram).toHaveLength(1);
    expect(telegram[0]).not.toContain('Ana');
    expect(telegram[0]).not.toContain('Taller');
    expect(abiertas('aviso_sin_correo')).toHaveLength(1);
    // Sigue caído: no repite el otro aviso.
    _resetRequestMailThrottle();
    await solicitudesTick(Date.now() + HORA);
    expect(telegram).toHaveLength(1);
    correo.fallar = false;
    await solicitudesTick(Date.now() + 3 * HORA);
    expect(correo.enviados).toHaveLength(1);
    expect(abiertas('aviso_sin_correo')).toHaveLength(0);
  });

  it('con el correo caído espera cada vez más entre intentos', async () => {
    correo.fallar = true;
    createRequest(base);
    await respira();
    const fallos = () => negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'request_email_failed'")!.n;
    const antes = fallos();
    await solicitudesTick(Date.now() + 60_000);
    expect(fallos()).toBe(antes);
    await solicitudesTick(Date.now() + HORA);
    expect(fallos()).toBe(antes + 1);
  });

  it('sin correo configurado avisa por el otro canal, y el correo sale cuando se configura', async () => {
    correoSmtp(false);
    createRequest(base);
    await respira();
    expect(telegram).toHaveLength(1);
    correoSmtp(true);
    await solicitudesTick(Date.now() + HORA);
    expect(correo.enviados).toHaveLength(1);
  });

  it('Skyway se reinicia antes de enviar: el correo sale en la pasada siguiente', async () => {
    createRequest(base);
    await respira();
    createRequest({ ...base, company: 'PRUEBA Segunda' }); // espera los dos minutos del agrupado
    _resetRequestMailThrottle(); // el reinicio: se pierde la memoria
    _reiniciarAvisos();
    await solicitudesTick();
    expect(correo.enviados).toHaveLength(2);
    expect(correo.enviados[1].subject).toContain('PRUEBA Segunda');
  });

  it('una petición que entra mientras se envía otra no se pierde ni se duplica', async () => {
    let soltar = (): void => undefined;
    correo.espera = new Promise((r) => (soltar = r));
    createRequest(base);
    await respira();
    createRequest({ ...base, company: 'PRUEBA Segunda' });
    void solicitudesTick();
    correo.espera = null;
    soltar();
    await respira();
    _resetRequestMailThrottle();
    await solicitudesTick();
    expect(correo.enviados.map((c) => c.subject.includes('Segunda'))).toEqual([false, true]);
  });

  it('datos extremos: 150 de golpe con el texto máximo salen agrupadas, sin perder ninguna', async () => {
    for (let i = 0; i < 150; i++) createRequest({ ...base, company: `PRUEBA ${i} ${'ñ'.repeat(140)}`, subject: 'x'.repeat(200), message: `<b>${'€'.repeat(4990)}</b>` });
    await respira(50);
    expect(REQUEST_MAIL_INTERVAL_MS).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) {
      _resetRequestMailThrottle();
      await solicitudesTick();
    }
    expect(correo.enviados.length).toBeLessThanOrEqual(3);
    expect(negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM requests WHERE aviso_at IS NULL')!.n).toBe(0);
  });

  it('la que ya se ha atendido o suprimido no genera un correo atrasado', async () => {
    correo.fallar = true;
    const a = createRequest(base);
    const b = createRequest(base);
    await respira();
    updateRequest(a.id, { status: 'in_progress' });
    deleteRequest(b.id);
    correo.fallar = false;
    _resetRequestMailThrottle();
    await solicitudesTick(Date.now() + HORA);
    expect(correo.enviados).toHaveLength(0);
    expect(abiertas('aviso_sin_correo')).toHaveLength(0);
  });

  it('el cliente vuelve a escribir después de cerrada la petición: es una nueva y avisa', async () => {
    const a = createRequest({ ...base, externalId: 'pet-cerrada-1' });
    await respira();
    updateRequest(a.id, { status: 'done' });
    const b = createRequest({ ...base, externalId: 'pet-cerrada-2', message: 'Sigue igual.' });
    expect(b.created).toBe(true);
    _resetRequestMailThrottle();
    await solicitudesTick();
    expect(correo.enviados).toHaveLength(2);
    expect((await listarPendientes({ ahora: Date.now() })).pendientes.some((p) => p.id === `solicitud:${b.id}`)).toBe(true);
  });
});

describe('las respuestas por correo', () => {
  const conectar = (uso: 'captacion' | 'soporte') =>
    setSetting(
      `captacion.buzon.${uso}`,
      JSON.stringify({ sessionUrl: 'https://mail.example.com/.well-known/jmap', usuario: 'u', buzon: `${uso}@nubimio.test`, clave: cifrarSecreto('c'), mailboxId: 'm', appPasswordId: 'a' }),
    );

  it('un correo a soporte avisa por correo una vez, sin el texto ni la dirección', async () => {
    conectar('soporte');
    buzon.push({ id: 's1', de: 'ana@cliente.test', at: Date.now() - 1000 });
    await respuestasCaptacionTick();
    await respuestasCaptacionTick();
    expect(correo.enviados).toHaveLength(1);
    const todo = JSON.stringify(correo.enviados[0]);
    expect(todo).toContain('soporte');
    for (const privado of ['ana@cliente.test', 'PRIVADO']) expect(todo).not.toContain(privado);
  });

  it('un segundo mensaje avisa otra vez aunque el primero siga sin atender', async () => {
    conectar('soporte');
    buzon.push({ id: 's1', de: 'ana@cliente.test', at: Date.now() - 2000 });
    await respuestasCaptacionTick();
    buzon.push({ id: 's2', de: 'ana@cliente.test', at: Date.now() - 1000 });
    await respuestasCaptacionTick();
    expect(correo.enviados).toHaveLength(2);
  });

  it('la respuesta de un negocio lleva su nombre; varias a la vez, un solo correo', async () => {
    guardarCaptacionOportunidad({ slug: 'taller-prueba', id_fuente: 'osm:1', nombre: 'PRUEBA Taller Sur', estado: 'presentada', datos: JSON.stringify({ correo: 'sur@taller-prueba.es' }) });
    conectar('captacion');
    buzon.push({ id: 'c1', de: 'sur@taller-prueba.es', at: Date.now() - 3000 });
    await respuestasCaptacionTick();
    expect(correo.enviados[0].subject).toContain('PRUEBA Taller Sur');
    buzon.push({ id: 'c2', de: 'otro@desconocido.test', at: Date.now() - 2000 }, { id: 'c3', de: 'mas@desconocido.test', at: Date.now() - 1000 });
    await respuestasCaptacionTick();
    expect(correo.enviados).toHaveLength(2);
  });

  it('si el correo falla, avisa por otro canal y lo repite; atendida, no', async () => {
    conectar('soporte');
    correo.fallar = true;
    buzon.push({ id: 's1', de: 'ana@cliente.test', at: Date.now() - 2000 });
    await respuestasCaptacionTick();
    expect(telegram).toHaveLength(1);
    correo.fallar = false;
    await respuestasCaptacionTick(Date.now() + HORA);
    expect(correo.enviados).toHaveLength(1);
    correo.fallar = true;
    buzon.push({ id: 's2', de: 'ana@cliente.test', at: Date.now() - 1000 });
    await respuestasCaptacionTick(Date.now() + HORA);
    for (const f of negocioAll<{ id: string }>('SELECT id FROM captacion_respuestas')) atenderRespuesta(f.id);
    correo.fallar = false;
    await respuestasCaptacionTick(Date.now() + 3 * HORA);
    expect(correo.enviados).toHaveLength(1);
    expect(abiertas('aviso_sin_correo')).toHaveLength(0);
  });

  it('siguen en «Pendiente» hasta que se atienden, y a los dos días son urgentes', async () => {
    conectar('soporte');
    buzon.push({ id: 's1', de: 'ana@cliente.test', at: Date.now() - 1000 });
    await respuestasCaptacionTick();
    const deCorreo = async (ahora: number) => (await listarPendientes({ ahora })).pendientes.find((p) => p.tipo === 'respuestas_sin_atender');
    expect(await deCorreo(Date.now())).toMatchObject({ gravedad: 'atencion', titulo: '1 mensaje de correo sin atender' });
    expect(await deCorreo(Date.now() + 49 * HORA)).toMatchObject({ gravedad: 'urgente' });
    atenderRespuesta(negocioAll<{ id: string }>('SELECT id FROM captacion_respuestas')[0].id);
    expect(await deCorreo(Date.now())).toBeUndefined();
  });

  it('un buzón que no se puede leer durante más de una hora avisa una vez y se cierra al volver', async () => {
    conectar('soporte');
    buzonFalla = true;
    await respuestasCaptacionTick();
    expect(abiertas('captacion_buzon_sin_leer')).toHaveLength(0); // un corte breve no molesta
    await respuestasCaptacionTick(Date.now() + 2 * HORA);
    await respuestasCaptacionTick(Date.now() + 3 * HORA);
    expect(abiertas('captacion_buzon_sin_leer')).toHaveLength(1);
    expect(telegram).toHaveLength(1);
    buzonFalla = false;
    await respuestasCaptacionTick(Date.now() + 4 * HORA);
    expect(abiertas('captacion_buzon_sin_leer')).toHaveLength(0);
  });
});
