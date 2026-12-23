/**
 * Los correos devueltos, con un buzón JMAP de mentira: qué es un rebote, de qué
 * negocio es una propuesta devuelta (`captacionrebotes.ts`) y a qué cliente no le
 * ha llegado un aviso (`correosdevueltos.ts`).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { savePortalSettings } from '../src/brandmail';
import { hashCaptacion } from '../src/captacionauth';
import { avisoSinRecibir } from '../src/avisosimpago';
import { rebotesTick } from '../src/captacionrebotes';
import { respuestasCaptacionTick } from '../src/captacionrespuestas';
import { tipoDeEntrega } from '../src/correosdevueltos';
import { closeDb, createWorkspaceRow, existeCaptacionBaja, getCaptacionOportunidad, getSetting, guardarCaptacionOportunidad, initDb, insertCaptacionKey, listAlerts, negocioAll, negocioRun } from '../src/db';
import { huellaBaja } from '../src/captacionbajas';
import { randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const ENVIO = 'hola@nubimio.test';
let app: FastifyInstance;
let cookie = '';
let clave = '';
let sinPermiso = '';

interface Falso {
  id: string;
  de: string;
  asunto: string;
  texto: string;
  at: number;
  auto: string | null;
}
const buzon = { correos: [] as Falso[], caido: false, lecturas: 0, espera: null as Promise<void> | null };
let n = 0;
const llega = (c: Partial<Falso>) => void buzon.correos.push({ id: `e${++n}`, de: 'mailer-daemon@mail.example.com', asunto: 'Failed to deliver message', texto: '', at: Date.now(), auto: 'auto-generated', ...c });

async function jmapFalso(url: string, init?: RequestInit): Promise<Response> {
  if (buzon.caido) return new Response('{}', { status: 503 });
  if (url.endsWith('/.well-known/jmap')) return Response.json({ apiUrl: 'https://mail.example.com/jmap/', primaryAccounts: { 'urn:ietf:params:jmap:mail': 'c' } });
  const metodos = JSON.parse(String(init?.body)).methodCalls as [string, Json, string][];
  if (metodos[0][0] === 'Email/query') {
    buzon.lecturas++;
    await buzon.espera;
  }
  let vistos: Falso[] = [];
  return Response.json({
    methodResponses: metodos.map(([metodo, args, tag]) => {
      if (metodo === 'Mailbox/query') return [metodo, { ids: ['inbox'] }, tag];
      if (metodo === 'Email/query') {
        vistos = buzon.correos.filter((c) => c.at >= Date.parse(args.filter.after)).slice(args.position, args.position + args.limit);
        return [metodo, { ids: vistos.map((c) => c.id) }, tag];
      }
      const list = vistos.map((c) => ({
        id: c.id,
        from: c.de ? [{ email: c.de }] : [],
        subject: c.asunto,
        receivedAt: new Date(c.at).toISOString(),
        textBody: [{ partId: '1' }],
        bodyValues: { 1: { value: c.texto } },
        'header:Auto-Submitted:asText': c.auto,
      }));
      return [metodo, { list }, tag];
    }),
  });
}

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({ method, url, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' }, payload: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.statusCode, body: r.body, json: r.json() as Json };
}
const admin = () => ({ cookie, ...SAME_ORIGIN });
const rebotes = async (desde = Date.now() - 60_000) => (await call('GET', `/api/captacion/rebotes?desde=${desde}`, { authorization: `Bearer ${clave}` })).json;
const conectar = () => call('POST', '/api/captacion-admin/buzones/envio/conectar', admin(), { buzon: ENVIO });

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn((url: string | URL, init?: RequestInit) => (String(url).startsWith('https://mail.example.com/') ? jmapFalso(String(url), init) : fakeFetch(url as string, init as never))));
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  cookie = String(setup.headers['set-cookie']).split(';')[0];
  expect((await call('PUT' as 'POST', '/api/mailway/config', admin(), { baseUrl: MW_BASE, token: MW_TOKEN })).status).toBe(200);
  savePortalSettings({ supportEmail: 'hola@nubimio.test' });
  mw.clients.push({ id: 'cli_n', name: 'Nubimio', slug: 'nubimio', externalRef: null, suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: 'dom_n', clientId: 'cli_n', domain: 'nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
  mw.mailboxes.push({ id: 'mbx_hola', domainId: 'dom_n', domain: 'nubimio.test', localPart: 'hola', email: ENVIO, displayName: '', quotaMb: 1024, status: 'active', usedBytes: 0 });
  const nueva = (lee: number) => {
    const s = `skc_${randomToken(24)}`;
    insertCaptacionKey({ name: `Clave ${lee}`, key_hash: hashCaptacion(s), prefix: s.slice(0, 12), created_by: null, expires_at: Date.now() + 86_400_000, lee_respuestas: lee });
    return s;
  };
  clave = nueva(1);
  sinPermiso = nueva(0);
  for (const slug of ['bar-uno', 'bar-dos']) guardarCaptacionOportunidad({ slug, id_fuente: `x:${slug}`, nombre: `Bar ${slug}`, estado: 'presentada', datos: JSON.stringify({ correo: `info@${slug}.es`, web: `https://${slug}.es` }) });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  buzon.correos = [];
  buzon.caido = false;
  buzon.espera = null;
  negocioRun('DELETE FROM captacion_envio');
});

describe('qué es un correo devuelto', () => {
  const de = (asunto: string, texto = '', remitente = 'mailer-daemon@mail.example.com', automatico = true) => tipoDeEntrega({ de: remitente, asunto, texto, automatico });

  it('los avisos de los servidores más usados', () => {
    expect(de('Failed to deliver message', "<info@bar-uno.es> (host 'mx.bar-uno.es' rejected command 'RCPT TO' with code 550 (5.1.1) 'User unknown')")).toBe('rebote');
    expect(de('Undeliverable: Propuesta de web', '', 'MicrosoftExchange329e@bar.es')).toBe('rebote');
    expect(de('Delivery Status Notification (Failure)')).toBe('rebote');
    expect(de('Undelivered Mail Returned to Sender')).toBe('rebote');
    expect(de('No se puede entregar: Propuesta', '', 'postmaster@bar.es')).toBe('rebote');
    expect(de('Warning: Temporary and permanent failures during message delivery')).toBe('rebote');
    // Agotados los intentos, el código es el del último, temporal.
    expect(de('Failed to deliver message', 'with code 451 (4.7.1)')).toBe('rebote');
    // Copiado de un Stalwart 1.3.1 real, con un dominio que no existe: no lleva ningún código.
    expect(de('Failed to deliver message', "<info@dominio-que-no-existe.invalid> (failed to lookup 'dominio-que-no-existe.invalid': no MX record found.)")).toBe('rebote');
  });

  it('un retraso no lo es, y en la duda sí', () => {
    expect(de('Warning: Delay in message delivery', 'with code 550')).toBe('retraso');
    expect(de('Delivery Status Notification (Delay)')).toBe('retraso');
    expect(de('Delivery Status Notification', '4.7.0 Try again later')).toBe('retraso');
    expect(de('Delivery Status Notification', 'host 5.4.10.20: 450 4.2.1 mailbox busy')).toBe('retraso');
    expect(de('Delivery Status Notification', '4.7.0, 5.1.1')).toBe('rebote');
    expect(de('Aviso')).toBe('rebote');
  });

  it('lo demás no habla de una entrega', () => {
    expect(de('Successfully delivered message')).toBeNull();
    expect(de('Respuesta automática: fuera de la oficina', 'Vuelvo el 550', 'info@bar-uno.es')).toBeNull();
    expect(de('Re: Propuesta de web', 'Me interesa', 'info@bar-uno.es', false)).toBeNull();
  });
});

describe('GET /api/captacion/rebotes', () => {
  it('sin buzón conectado no se sabe nada; con él, lee en ese momento', async () => {
    expect(await rebotes()).toEqual({ buzon: { leidoAt: null, error: null }, rebotes: [], retrasos: [] });
    const r = await conectar();
    expect(r.status).toBe(200);
    expect(r.json.buzones.map((b: Json) => [b.uso, b.buzon])).toEqual([['captacion', null], ['soporte', null], ['clientes', null], ['envio', ENVIO]]);
    // Solo lee: no se crea ninguna clave para enviar desde él.
    expect(r.json.buzones[3].puedeEnviar).toBe(false);
    expect(mw.apiKeys ?? []).toHaveLength(0);
    const antes = Date.now();
    expect((await rebotes()).buzon.leidoAt).toBeGreaterThanOrEqual(antes);
  });

  it('dice qué negocio y cuándo, sin direcciones ni textos, y una sola vez', async () => {
    llega({ texto: 'Your message could not be delivered:\r\n\r\n<info@bar-uno.es> (host with code 550 (5.1.1))' });
    llega({ asunto: 'Warning: Delay in message delivery', texto: '<info@bar-dos.es> 4.7.0' });
    llega({ texto: 'info@desconocido.example, secreto' });
    const r = await rebotes();
    expect(r.rebotes.map((x: Json) => x.slug)).toEqual(['bar-uno', null]);
    expect(r.retrasos.map((x: Json) => x.slug)).toEqual(['bar-dos']);
    expect((await rebotes()).rebotes).toHaveLength(2);
    expect(JSON.stringify([r, negocioAll('SELECT * FROM captacion_envio')])).not.toMatch(/@|secreto/);
    expect(listAlerts({ limit: 50 }).filter((a) => a.type === 'captacion_rebote').map((a) => a.title)).toContain('Correo de propuesta devuelto (Bar bar-uno)');
  });

  it('un rebote algo anterior a la hora anotada del envío también cuenta; los de otros días, no', async () => {
    llega({ at: Date.now() - 60_000 });
    llega({ at: Date.now() - 3 * 3_600_000 });
    expect((await rebotes(Date.now())).rebotes).toHaveLength(1);
  });

  it('si el buzón no responde, lo dice', async () => {
    buzon.caido = true;
    expect((await rebotes()).buzon.error).toBeTruthy();
    buzon.caido = false;
    expect((await rebotes()).buzon.error).toBeNull();
  });

  it('una consulta durante otra lectura espera y vuelve a leer', async () => {
    let seguir = () => {};
    buzon.espera = new Promise((r) => (seguir = r));
    buzon.lecturas = 0;
    const primera = rebotesTick();
    await vi.waitFor(() => expect(buzon.lecturas).toBe(1));
    const segunda = rebotes();
    llega({});
    seguir();
    await primera;
    expect((await segunda).rebotes).toHaveLength(1);
    expect(buzon.lecturas).toBe(2);
  });

  it('vale la clave que envía, sin permiso para leer respuestas; exige una fecha', async () => {
    const con = (s: string) => ({ authorization: `Bearer ${s}` });
    llega({ texto: '<info@bar-uno.es> (550 5.1.1 User unknown)' });
    const r = await call('GET', '/api/captacion/rebotes?desde=1', con(sinPermiso));
    expect(r.status).toBe(200);
    // Con esa clave no se ve nada de lo que dice el correo.
    expect(r.json.rebotes).toEqual([{ slug: 'bar-uno', recibidaAt: expect.any(Number) }]);
    expect(JSON.stringify(r.json)).not.toMatch(/@|\b550\b/);
    expect((await call('GET', '/api/captacion/respuestas', con(sinPermiso))).json.code).toBe('captacion_sin_permiso');
    expect((await call('GET', '/api/captacion/rebotes', con(clave))).status).toBe(400);
    expect((await call('GET', '/api/captacion/rebotes?desde=ayer', con(clave))).status).toBe(400);
  });
});

describe('quien escribe a ese buzón', () => {
  it('una baja se registra y una respuesta avisa; el correo propio y el automático, no', async () => {
    llega({ de: 'info@bar-dos.es', asunto: 'BAJA', texto: '', auto: null });
    llega({ de: 'info@bar-uno.es', asunto: 'Re: Propuesta', texto: 'Me interesa', auto: null });
    llega({ de: ENVIO, asunto: 'Propuesta de web', auto: null });
    llega({ de: 'info@bar-uno.es', asunto: 'Fuera de la oficina', auto: 'auto-replied' });
    expect((await rebotes()).rebotes).toEqual([]);
    expect(existeCaptacionBaja('correo', huellaBaja('correo', 'info@bar-dos.es'))).toBe(true);
    expect(getCaptacionOportunidad('bar-uno')!.respondio_at).not.toBeNull();
    expect(listAlerts({ limit: 50 }).some((a) => a.title === 'Mensaje en el buzón de envío de propuestas (Bar bar-uno)')).toBe(true);
    expect(negocioAll<{ tipo: string }>('SELECT tipo FROM captacion_envio ORDER BY jmap_id').map((f) => f.tipo).sort()).toEqual(['automatica', 'baja', 'persona']);
  });

  it('una baja de quien no se sabe qué negocio es se registra y, además, avisa', async () => {
    const sinNombre = () => listAlerts({ limit: 50 }).some((a) => a.title === 'Mensaje en el buzón de envío de propuestas');
    expect(sinNombre()).toBe(false);
    llega({ de: 'encargada@otro-dominio.es', asunto: 'BAJA', texto: '', auto: null });
    await rebotes();
    expect(existeCaptacionBaja('correo', huellaBaja('correo', 'encargada@otro-dominio.es'))).toBe(true);
    expect(sinNombre()).toBe(true);
  });

  it('el panel de Nubimio sigue viendo solo sus dos buzones, y al desconectar se deja de leer', async () => {
    const r = await call('GET', '/api/captacion/respuestas', { authorization: `Bearer ${clave}` });
    expect(r.json.buzones.map((b: Json) => b.uso)).toEqual(['captacion', 'soporte']);
    expect((await call('DELETE', '/api/captacion-admin/buzones/envio', admin())).json.sinRevocar).toEqual([]);
    expect(getSetting('captacion.buzon.envio')).toBeNull();
    expect((await rebotes()).buzon.leidoAt).toBeNull();
  });
});

describe('un correo a un cliente que vuelve sin entregar', () => {
  const DIA = 86_400_000;
  const DIRECCION = 'panaderia@cliente.example';
  let cuenta = '';
  const sale = (id: string, asunto: string, hace: number, extra: { kind?: string; a?: string; cuenta?: string | null } = {}) =>
    negocioRun(
      "INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status) VALUES (?, ?, ?, ?, ?, ?, 'mailway', 'sent')",
      id,
      Date.now() - hace,
      extra.cuenta === undefined ? cuenta : extra.cuenta,
      extra.kind ?? 'renewal_reminder',
      extra.a ?? DIRECCION,
      asunto,
    );
  const vuelve = (c: Partial<Falso> = {}) => llega({ texto: `Your message could not be delivered to <${DIRECCION}> (550 5.1.1 User unknown)`, ...c });
  const devueltos = () => negocioAll<{ id: string }>("SELECT id FROM mail_log WHERE devuelto_at IS NOT NULL AND status = 'failed' ORDER BY id").map((f) => f.id);
  const pendientes = async () => (await call('GET', '/api/pendientes', admin())).json.pendientes.filter((p: Json) => p.grupo === 'correo');
  const mensajes = () => negocioAll<{ tipo: string; atendida_at: number | null }>("SELECT tipo, atendida_at FROM captacion_respuestas WHERE uso = 'soporte' ORDER BY recibida_at");

  beforeAll(async () => {
    cuenta = createWorkspaceRow('Panadería de prueba').id;
    expect((await call('POST', '/api/captacion-admin/buzones/soporte/conectar', admin(), { buzon: ENVIO })).status).toBe(200);
  });
  beforeEach(() => {
    negocioRun('DELETE FROM mail_log');
    negocioRun('DELETE FROM captacion_respuestas');
  });

  it('el aviso de un dominio queda en «Pendiente», con su cuenta, sin otro mensaje de soporte y una sola vez', async () => {
    sale('ml_antiguo', 'Tu factura', 2 * DIA, { kind: 'invoice' });
    sale('ml_dominio', 'Tu dominio caduca el 3 de enero', 3 * DIA);
    // Mayúsculas en el registro y el asunto dentro del aviso: es el del dominio aunque no sea el último.
    negocioRun('UPDATE mail_log SET to_addr = upper(to_addr)');
    vuelve({ texto: `<${DIRECCION}> 550 5.1.1\nSubject: Tu dominio caduca el 3 de enero` });
    await respuestasCaptacionTick();
    await respuestasCaptacionTick();
    expect(devueltos()).toEqual(['ml_dominio']);
    expect(mensajes()).toEqual([{ tipo: 'automatica', atendida_at: expect.any(Number) }]);
    const [p, ...mas] = await pendientes();
    expect(mas).toEqual([]);
    expect(p).toMatchObject({ tipo: 'correo_devuelto', gravedad: 'urgente', titulo: 'Correo devuelto: Panadería de prueba', cuenta: { id: cuenta }, enlace: `/workspaces/${cuenta}`, omitible: true });
    expect(p.detalle).toContain('«Tu dominio caduca el 3 de enero»');
    expect(JSON.stringify(p)).not.toContain('@');
    // El correo sí sale: uno devuelto no dice que el envío esté parado.
    expect(p.titulo).not.toContain('no se está enviando');
  });

  it('se quita al revisarlo y vuelve con otra devolución; también, cuando el aviso sale a la dirección corregida', async () => {
    sale('ml_a', 'Primer aviso', 2 * DIA, { kind: 'invoice_overdue' });
    vuelve({ at: Date.now() - 300_000 });
    await respuestasCaptacionTick();
    const [p] = await pendientes();
    expect((await call('POST', '/api/pendientes/omitir', admin(), { id: p.id, omitido: true })).status).toBe(200);
    expect(await pendientes()).toEqual([]);
    sale('ml_b', 'Segundo aviso', 3_600_000, { kind: 'invoice_overdue' });
    vuelve();
    await respuestasCaptacionTick();
    const [q] = await pendientes();
    expect(q.detalle).toMatch(/«Segundo aviso».* no ha llegado al destinatario\. Tampoco ha llegado otro anterior\. Contacta/);
    sale('ml_c', 'Segundo aviso', 0, { kind: 'invoice_overdue', a: 'nuevo@cliente.example' });
    expect(await pendientes()).toEqual([]);
  });

  it('si por esa devolución espera un corte por impago, lo dice', async () => {
    sale('ml_corte', 'Factura pendiente de pago', DIA, { kind: 'invoice_overdue' });
    negocioRun('UPDATE workspaces SET dunning_stage = 1 WHERE id = ?', cuenta);
    negocioRun(
      "INSERT INTO avisos_impago (workspace_id, etapa, invoice_id, intento_en, enviado_en, limite_en, correo_id) VALUES (?, 1, 'fac_1', ?, ?, ?, 'ml_corte')",
      cuenta,
      Date.now() - DIA,
      Date.now() - DIA,
      Date.now() + 13 * DIA,
    );
    expect(avisoSinRecibir(cuenta, 1)).toBeNull();
    vuelve();
    await respuestasCaptacionTick();
    expect(avisoSinRecibir(cuenta, 1)).toBe('devuelto');
    expect((await pendientes())[0]).toMatchObject({ gravedad: 'urgente', detalle: expect.stringMatching(/La suspensión por impago queda en espera\.$/) });
    negocioRun('UPDATE workspaces SET dunning_stage = 0 WHERE id = ?', cuenta);
    negocioRun('DELETE FROM avisos_impago');
  });

  it('no se fía de cualquiera: un retraso, una persona, un envío antiguo, un aviso interno o una dirección desconocida no anotan nada', async () => {
    sale('ml_viejo', 'Tu dominio', 30 * DIA);
    sale('ml_interno', 'Aviso', DIA, { kind: 'admin_notice', cuenta: null, a: 'yo@nubimio.example' });
    sale('ml_otro', 'Tu factura', DIA, { a: 'otra@cliente.example' });
    vuelve();
    vuelve({ asunto: 'Warning: Delay in message delivery', texto: '<otra@cliente.example> 4.7.0' });
    vuelve({ de: 'otra@cliente.example', asunto: 'Mensaje no entregado', texto: 'otra@cliente.example no recibe nada', auto: null });
    vuelve({ texto: '<yo@nubimio.example> 550 5.1.1' });
    await respuestasCaptacionTick();
    expect(devueltos()).toEqual([]);
    // Siguen siendo mensajes que lee una persona.
    expect(mensajes().map((m) => [m.tipo, m.atendida_at])).toEqual(Array(4).fill(['soporte', null]));
  });

  it('sin cuenta (un presupuesto a quien aún no es cliente) lleva a los envíos y no repite la dirección', async () => {
    sale('ml_p', 'Tu presupuesto', DIA, { kind: 'quote', cuenta: null });
    vuelve();
    await respuestasCaptacionTick();
    expect(await pendientes()).toMatchObject([{ titulo: 'Correo devuelto', gravedad: 'atencion', cuenta: null, enlace: '/settings#correo' }]);
    expect(JSON.stringify(await pendientes())).not.toContain('@');
  });
});
