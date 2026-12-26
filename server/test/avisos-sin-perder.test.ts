/**
 * Ninguna petición se queda sin aviso (`requests.ts`, `captacionrespuestas.ts`,
 * `avisoseguro.ts`): el correo que falla, el reinicio a mitad, la petición que
 * llega dos veces, las respuestas por correo y el buzón que no se puede leer.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Json = any;
type Correo = { to: string; subject: string; text: string; html: string; headers?: Record<string, string> };

const correo = vi.hoisted(() => ({ enviados: [] as Correo[], fallar: false, espera: null as Promise<void> | null }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: Correo) => {
      if (correo.espera) await correo.espera;
      if (correo.fallar) throw new real.MailError('servidor caído');
      correo.enviados.push(msg);
    },
  };
});

import { _reiniciarAvisos } from '../src/avisoseguro';
import { notifyAdmin, sendBrandMail } from '../src/brandmail';
import { FilaRespuesta, atenderRespuesta, pideDerechosDeDatos, respuestasCaptacionTick } from '../src/captacionrespuestas';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, guardarCaptacionOportunidad, initDb, listAlerts, negocioAll, negocioGet, negocioRun, setSetting } from '../src/db';
import { listarPendientes } from '../src/pendientes';
import { cifrarSecreto } from '../src/registrador';
import { enviarResumenDiario } from '../src/resumendiario';
import { REQUEST_MAIL_INTERVAL_MS, _resetRequestMailThrottle, createRequest, deleteRequest, solicitudesTick, updateRequest } from '../src/requests';

const HORA = 3_600_000;
const base = { kind: 'change' as const, source: 'web_form' as const, name: 'Ana', company: 'PRUEBA Taller', email: 'ana@cliente.test', message: 'Cambiad el horario.' };

/** Lo que llega a Telegram y lo que hay en cada buzón (sin `en`, en todos). */
const telegram: string[] = [];
type Uso = 'captacion' | 'soporte' | 'clientes';
const buzon: { id: string; de: string; at: number; en?: Uso; jmap?: Json }[] = [];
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
        const usuario = Buffer.from(String((init?.headers as Record<string, string>).Authorization).slice(6), 'base64').toString().split(':')[0];
        const list = buzon.filter((c) => !c.en || c.en === usuario).map((c) => ({
          id: c.id,
          from: [{ email: c.de }],
          to: [{ email: 'soporte@nubimio.test' }],
          subject: 'ASUNTO PRIVADO',
          receivedAt: new Date(c.at).toISOString(),
          textBody: [{ partId: '1' }],
          bodyValues: { 1: { value: 'TEXTO PRIVADO' } },
          'header:Authentication-Results:asText:all': ['mail.example.com; dmarc=pass'],
          ...c.jmap,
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
  for (const uso of ['captacion', 'soporte', 'clientes']) setSetting(`captacion.buzon.${uso}`, null);
  correo.enviados.length = 0;
  correo.fallar = false;
  correo.espera = null;
  telegram.length = 0;
  buzon.length = 0;
  buzonFalla = false;
  setBillingProfile({ ...DEFAULT_PROFILE, email: 'admin@nubimio.test' });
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
    expect(b).toEqual({ id: a.id, created: false, numero: a.numero });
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

const conectar = (uso: Uso, direccion = `${uso}@nubimio.test`) =>
  setSetting(
    `captacion.buzon.${uso}`,
    JSON.stringify({ sessionUrl: 'https://mail.example.com/.well-known/jmap', usuario: uso, buzon: direccion, clave: cifrarSecreto('c'), mailboxId: 'm', appPasswordId: 'a' }),
  );

describe('las respuestas por correo', () => {
  it('un correo al buzón de clientes avisa por correo una vez, sin el texto ni la dirección', async () => {
    conectar('clientes');
    buzon.push({ id: 's1', de: 'ana@cliente.test', at: Date.now() - 1000 });
    await respuestasCaptacionTick();
    await respuestasCaptacionTick();
    expect(correo.enviados).toHaveLength(1);
    const todo = JSON.stringify(correo.enviados[0]);
    expect(todo).toContain('buzón de clientes');
    for (const privado of ['ana@cliente.test', 'PRIVADO']) expect(todo).not.toContain(privado);
  });

  it('lo que ya está en el buzón general no se avisa: ni lo suyo ni lo de captación que también ha llegado allí', async () => {
    const correoDe = (id: string, en: Uso, de: string, at: number, para: string, mensaje = id) =>
      buzon.push({ id, en, de, at, jmap: { subject: 'Re: ASUNTO PRIVADO', to: [{ email: para }], messageId: [`${mensaje}@negocio.test`] } });
    const [HOLA, ALIAS, DIRECTA] = ['hola@nubimio.test', 'propuestas@web.nubimio.test', 'respuestas@web.nubimio.test'];
    const esperan = () => negocioAll<{ jmap_id: string }>('SELECT jmap_id FROM captacion_respuestas WHERE atendida_at IS NULL ORDER BY recibida_at').map((f) => f.jmap_id);
    conectar('captacion', DIRECTA);
    conectar('soporte', HOLA);
    const at = Date.now() - 60_000;
    correoDe('g1', 'soporte', 'ana@cliente.test', at, HOLA);
    correoDe('c1', 'captacion', 'uno@negocio.test', at + 1000, ALIAS, 'uno');
    correoDe('g2', 'soporte', 'uno@negocio.test', at + 1000, ALIAS, 'uno');
    // Llegó mientras se leían los buzones: el general, en esta pasada, y el de captación, en la siguiente.
    correoDe('g3', 'soporte', 'dos@negocio.test', at + 2000, ALIAS, 'dos');
    await respuestasCaptacionTick();
    correoDe('c3', 'captacion', 'dos@negocio.test', at + 2000, ALIAS, 'dos');
    await respuestasCaptacionTick();
    await respuestasCaptacionTick(Date.now() + 2 * HORA);
    expect(correo.enviados).toHaveLength(0);
    expect(esperan().sort()).toEqual(['c1', 'c3', 'g1', 'g3']);
    // Directa al buzón de captación, o por el alias sin que haya llegado al general: se avisa.
    correoDe('c4', 'captacion', 'tres@negocio.test', at + 3000, DIRECTA);
    correoDe('c5', 'captacion', 'cuatro@negocio.test', at + 4000, ALIAS);
    await respuestasCaptacionTick();
    expect(correo.enviados).toHaveLength(1);
    expect(correo.enviados[0].subject).toContain('2 mensajes nuevos');
  });

  it('un segundo mensaje avisa otra vez aunque el primero siga sin atender', async () => {
    conectar('clientes');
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
    const contesta = { subject: 'Re: ASUNTO PRIVADO' };
    buzon.push({ id: 'c2', de: 'otro@desconocido.test', at: Date.now() - 2000, jmap: contesta }, { id: 'c3', de: 'mas@desconocido.test', at: Date.now() - 1000, jmap: contesta });
    await respuestasCaptacionTick();
    expect(correo.enviados).toHaveLength(2);
  });

  it('si el correo falla, avisa por otro canal y lo repite; atendida, no', async () => {
    conectar('clientes');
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
    conectar('clientes');
    buzon.push({ id: 's1', de: 'ana@cliente.test', at: Date.now() - 1000 });
    await respuestasCaptacionTick();
    const deCorreo = async (ahora: number) => (await listarPendientes({ ahora })).pendientes.find((p) => p.tipo === 'respuestas_sin_atender');
    expect(await deCorreo(Date.now())).toMatchObject({ gravedad: 'atencion', titulo: '1 mensaje de correo sin atender' });
    expect(await deCorreo(Date.now() + 49 * HORA)).toMatchObject({ gravedad: 'urgente' });
    atenderRespuesta(negocioAll<{ id: string }>('SELECT id FROM captacion_respuestas')[0].id);
    expect(await deCorreo(Date.now())).toBeUndefined();
  });

  it('un buzón que no se puede leer durante más de una hora avisa una vez y se cierra al volver', async () => {
    conectar('clientes');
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

describe('los avisos de Skyway que llegan a un buzón que él mismo lee', () => {
  const PROPIA = 'hola@nubimio.test';
  let n = 0;
  /** Entrega en el buzón un correo que ha enviado Skyway, como hace el servidor de correo: con los saltos cambiados y sin comprobar al remitente. */
  const entregar = (c: Correo, cambios: Json = {}, de = PROPIA): string => {
    const id = `p${++n}`;
    buzon.push({
      id,
      de,
      en: 'soporte',
      at: Date.now() - 10_000 + n,
      jmap: {
        to: [{ email: c.to }],
        subject: c.subject,
        messageId: [`${id}@nubimio.test`],
        textBody: [{ partId: '1', type: 'text/plain' }],
        htmlBody: [{ partId: '2', type: 'text/html' }],
        attachments: [{ type: 'image/png', cid: 'marca' }],
        bodyValues: { 1: { value: `${c.text.replace(/\n/g, '\r\n')}\r\n` }, 2: { value: c.html } },
        'header:Authentication-Results:asText:all': [],
        'header:X-Skyway-Aviso:asText': c.headers?.['X-Skyway-Aviso'] ?? null,
        ...cambios,
      },
    });
    return id;
  };
  const fila = (jmapId: string) => negocioGet<FilaRespuesta>('SELECT * FROM captacion_respuestas WHERE jmap_id = ?', jmapId)!;
  const LEGAL = { subject: '«Contrato de protección de datos»: vigente la versión 1.2', heading: 'Vigente la versión 1.2 de «Contrato de protección de datos»', paragraphs: ['Es la que aceptan los clientes desde ahora.'] };
  const avisoPropio = async (): Promise<Correo> => {
    await notifyAdmin({ ...LEGAL, soloSkyway: true });
    return correo.enviados.pop()!;
  };

  beforeEach(() => {
    // El caso real: la administración recibe sus avisos en el buzón general, y escriben al de clientes.
    setBillingProfile({ ...DEFAULT_PROFILE, email: PROPIA });
    conectar('soporte', PROPIA);
    conectar('clientes');
    setSetting('captacion.avisos_anteriores.soporte', '1');
    negocioRun('DELETE FROM avisos_propios');
    negocioRun('DELETE FROM mail_log');
  });

  it('un cliente escribe: un aviso, que al llegar al buzón no genera otro', async () => {
    buzon.push({ id: 'cliente', de: 'ana@cliente.test', en: 'clientes', at: Date.now() - 60_000 });
    for (let i = 0; i < 5; i++) {
      const antes = correo.enviados.length;
      await respuestasCaptacionTick(Date.now() + i * HORA);
      for (const c of correo.enviados.slice(antes)) entregar(c);
    }
    expect(correo.enviados).toHaveLength(1);
    expect(fila('cliente').atendida_at).toBeNull();
    expect(negocioAll('SELECT id FROM captacion_respuestas WHERE atendida_at IS NULL')).toHaveLength(1);
  });

  it('tampoco si la marca se pierde por el camino: queda pendiente, sin otro correo', async () => {
    buzon.push({ id: 'cliente', de: 'ana@cliente.test', en: 'clientes', at: Date.now() - 60_000 });
    for (let i = 0; i < 5; i++) {
      const antes = correo.enviados.length;
      await respuestasCaptacionTick(Date.now() + i * HORA);
      for (const c of correo.enviados.slice(antes)) entregar(c, { 'header:X-Skyway-Aviso:asText': null });
    }
    expect(correo.enviados).toHaveLength(1);
    expect(negocioAll('SELECT id FROM captacion_respuestas WHERE atendida_at IS NULL')).toHaveLength(2);
  });

  it('el aviso propio nace atendido, sin alerta y sin contar como petición de datos', async () => {
    const c = await avisoPropio();
    expect(pideDerechosDeDatos({ asunto: 'Borrad mis datos', texto: c.text, para: [] })).toBe(true);
    const local = entregar(c);
    await respuestasCaptacionTick();
    expect(fila(local)).toMatchObject({ tipo: 'automatica', ia_estado: null, ia_motivo: null });
    expect(fila(local).atendida_at).not.toBeNull();
    const fuera = entregar(await avisoPropio(), { 'header:Authentication-Results:asText:all': ['mail.example.com; dmarc=pass'] });
    await respuestasCaptacionTick();
    expect(fila(fuera).atendida_at).not.toBeNull();
    expect(abiertas('captacion_respuesta')).toHaveLength(0);
    expect(correo.enviados).toHaveLength(0);
  });

  it('el mismo texto queda pendiente si algo no cuadra', async () => {
    const PETICION = 'Quiero que borréis mis datos personales.';
    const casos: Record<string, (c: Correo) => string> = {
      'sin la marca': (c) => entregar(c, { 'header:X-Skyway-Aviso:asText': null }),
      'marca inventada': (c) => entregar(c, { 'header:X-Skyway-Aviso:asText': 'a'.repeat(32) }),
      'remitente que no pasa la comprobación': (c) => entregar(c, { 'header:Authentication-Results:asText:all': ['mail.example.com; dmarc=fail'] }),
      'resultado puesto por otro servidor': (c) => entregar(c, { 'header:Authentication-Results:asText:all': ['otro.example.com; dmarc=pass'] }),
      'otra dirección': (c) => entregar(c, {}, 'ana@cliente.test'),
      'otro asunto': (c) => entregar({ ...c, subject: PETICION }),
      'texto cambiado': (c) => entregar({ ...c, text: `${PETICION}\n${c.text}` }),
      'HTML cambiado': (c) => entregar({ ...c, html: c.html.replace('</body>', `${PETICION}</body>`) }),
      'cuerpo a medias': (c) => entregar(c, { bodyValues: { 1: { value: c.text }, 2: { value: c.html, isTruncated: true } } }),
      'con un documento adjunto': (c) => entregar(c, { attachments: [{ type: 'application/pdf', name: 'peticion.pdf' }] }),
      'recibido semanas después': (c) => entregar(c, { receivedAt: new Date(Date.now() + 20 * 24 * HORA).toISOString() }),
    };
    for (const [caso, llega] of Object.entries(casos)) {
      const id = llega(await avisoPropio());
      await respuestasCaptacionTick();
      expect(fila(id).atendida_at, caso).toBeNull();
    }
    expect(abiertas('captacion_respuesta')).toHaveLength(1);
  });

  it('cada marca vale una vez: una copia reenviada queda pendiente', async () => {
    const c = await avisoPropio();
    const [a, b] = [entregar(c), entregar(c)];
    await respuestasCaptacionTick();
    expect(fila(a).atendida_at).not.toBeNull();
    expect(fila(b).atendida_at).toBeNull();
  });

  it('una «Solicitud nueva» que pide borrar datos queda pendiente, con su plazo', async () => {
    createRequest({ ...base, message: 'Quiero que borréis mis datos personales.' });
    await respira();
    const c = correo.enviados[0];
    expect(c.text).toContain('borréis mis datos');
    expect(c.headers).toBeUndefined();
    const id = entregar(c);
    await respuestasCaptacionTick();
    expect(fila(id)).toMatchObject({ atendida_at: null, ia_motivo: 'datos' });
  });

  it('un correo que reenvía el propietario con esa petición queda pendiente, con su plazo', async () => {
    const id = entregar({ to: PROPIA, subject: 'RV: consulta', text: '---------- Mensaje reenviado\nSolicito la supresión de mis datos personales.', html: '' }, { htmlBody: [] });
    await respuestasCaptacionTick();
    expect(fila(id)).toMatchObject({ atendida_at: null, ia_motivo: 'datos' });
    expect(abiertas('captacion_respuesta')).toHaveLength(1);
  });

  it('una dirección nuestra falsificada desde fuera avisa por correo como cualquier otro mensaje', async () => {
    entregar({ to: 'clientes@nubimio.test', subject: 'Hola', text: 'Una pregunta', html: '' }, { 'header:Authentication-Results:asText:all': ['mail.example.com; dmarc=fail'] });
    buzon.at(-1)!.en = 'clientes';
    await respuestasCaptacionTick();
    expect(correo.enviados).toHaveLength(1);
  });

  it('repetir un envío con su clave lleva la misma cabecera, o Mailway lo rechazaría', async () => {
    const m = { ...LEGAL, to: PROPIA, internal: true, soloSkyway: true };
    for (const idempotencyKey of ['k1', 'k1', 'k2']) await sendBrandMail({ ...m, idempotencyKey });
    const [a, b, c] = correo.enviados.map((x) => x.headers!['X-Skyway-Aviso']);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  it('el resumen diario da cifras y el plazo de los datos, sin nada escrito por un cliente, y no queda pendiente', async () => {
    createRequest({ ...base, subject: 'Baja y borrado', message: 'Quiero que borréis mis datos personales.' });
    await respira();
    correo.enviados.length = 0;
    expect(await enviarResumenDiario(new Date(), { forzar: true })).toMatchObject({ enviado: true });
    const c = correo.enviados[0];
    for (const ajeno of ['Ana', 'PRUEBA Taller', 'Baja y borrado', 'borréis']) expect(`${c.subject}${c.text}${c.html}`).not.toContain(ajeno);
    expect(c.text).toMatch(/1 solicitud de privacidad sin responder.* Fecha límite/);
    // Aunque perdiera la marca, no se contaría a sí mismo al día siguiente.
    expect(pideDerechosDeDatos({ asunto: c.subject, texto: c.text, para: [] })).toBe(false);
    const id = entregar(c);
    await respuestasCaptacionTick();
    expect(fila(id).atendida_at).not.toBeNull();
    // La solicitud original sigue pendiente.
    expect((await listarPendientes({ ahora: Date.now() })).pendientes.some((p) => p.tipo === 'solicitud_sin_contestar' || p.id.startsWith('solicitud:'))).toBe(true);
  });

  it('una sola vez, cierra los avisos anteriores a la marca y deja constancia; lo demás no se toca', async () => {
    await notifyAdmin(LEGAL);
    const viejo = { ...correo.enviados.pop()!, headers: undefined };
    const antiguo = (c: Correo, enRegistro: boolean, cambios: Json = {}): string => {
      const id = entregar(c, cambios);
      negocioRun("INSERT INTO captacion_respuestas (id, uso, jmap_id, tipo, recibida_at, created_at, ia_estado, ia_motivo, aviso_at) VALUES (?, 'soporte', ?, 'soporte', ?, 1, 'a_mano', 'datos', 1)", `crp_${id}`, id, Date.now() - 5000);
      if (enRegistro) negocioRun("INSERT INTO mail_log (id, ts, kind, to_addr, subject, transport, status, message_id) VALUES (?, 1, 'admin_notice', ?, ?, 'mailway', 'sent', ?)", `ml_${id}`, PROPIA, c.subject, `<${id}@nubimio.test>`);
      return id;
    };
    const propio = antiguo(viejo, true);
    const quedan = [
      antiguo(viejo, false),
      antiguo(viejo, true, { 'header:Authentication-Results:asText:all': ['mail.example.com; dmarc=fail'] }),
      antiguo({ ...viejo, subject: 'Solicitud nueva: Ana' }, true),
      antiguo({ ...viejo, subject: 'Resumen diario: 2 asuntos pendientes' }, true),
      antiguo({ ...viejo, text: 'Otro texto' }, true),
    ];
    setSetting('captacion.avisos_anteriores.soporte', null);
    await respuestasCaptacionTick();
    expect(fila(propio).atendida_at).not.toBeNull();
    for (const id of quedan) expect(fila(id).atendida_at).toBeNull();
    expect(negocioAll("SELECT id FROM audit_log WHERE action = 'captacion_aviso_propio'")).toHaveLength(1);
    const otro = antiguo(viejo, true);
    await respuestasCaptacionTick();
    expect(fila(otro).atendida_at).toBeNull();
  });
});
