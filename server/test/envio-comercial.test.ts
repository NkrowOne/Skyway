/**
 * El freno de los correos a negocios (`enviocomercial.ts`), con los buzones y el DNS
 * de mentira: qué lo detiene, quién lo reanuda, cuántos caben y qué ocurre si algo no
 * se puede comprobar o se corta a la mitad.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { savePortalSettings } from '../src/brandmail';
import { hashCaptacion } from '../src/captacionauth';
import { firmaEnvio, huellaRobinson } from '../src/captacionbajas';
import { closeDb, createWorkspaceRow, getCaptacionOportunidad, getSetting, guardarCaptacionOportunidad, initDb, insertCaptacionKey, insertGestionKey, listAlerts, listUsers, negocioAll, negocioRun, setSetting } from '../src/db';
import { envioComercialTick } from '../src/enviocomercial';
import { detenerEnvio, vigilarCorreo, vigilarDevuelto } from '../src/enviocomercialparadas';
import { ENTRE_CORREOS_MS, maximoPorProveedor, topesDe } from '../src/enviocomercialtopes';
import { ponerEnEspera, quitarEspera } from '../src/espera';
import { crearSesionGestion, hashGestion } from '../src/gestionauth';
import { consultarListas, invertir } from '../src/listasbloqueo';
import { randomToken } from '../src/util';
import { dnsFalso, reiniciarDns } from './dnsfake';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const MIN = 60_000;
const DIA = 86_400_000;
/** Un martes laborable: diez a la semana y cinco al día, desde el servidor aparte. */
const MARTES = Date.parse('2027-01-12T10:00:00Z');
const IP = '203.0.113.10';
/** La del servidor aparte, el único que envía. */
const IP_APARTE = '198.51.100.7';
const ZONAS = ['zen.spamhaus.org', 'bl.spamcop.net', 'b.barracudacentral.org'];

let app: FastifyInstance;
let cookie = '';
let clave = '';
let tokenApi = '';
let gestion: Record<string, string> = {};

interface Falso {
  id: string;
  de: string;
  asunto: string;
  texto: string;
  at: number;
  auto: string | null;
  carpeta?: 'inbox' | 'junk';
  tipo?: string;
  adjuntos?: { tipo: string; texto: string }[];
  /** Lo que apunta nuestro servidor sobre el remitente. */
  autenticacion?: string;
}
const blobs = new Map<string, string>();
/** Cuántas descargas fallan antes de responder. */
let descargasRotas = 0;
let descargas = 0;
const buzones = new Map<string, Falso[]>();
const caidos = new Set<string>();
let n = 0;
const llega = (buzon: string, c: Partial<Falso>) => {
  const correo = { id: `m${++n}`, de: 'info@bar-1.es', asunto: 'Re: Propuesta', texto: '', at: Date.now(), auto: null, ...c };
  buzones.set(buzon, [...(buzones.get(buzon) ?? []), correo]);
  return correo;
};
const vuelve = (slug: string, c: Partial<Falso> = {}) =>
  llega('hola@nubimio.test', { de: 'mailer-daemon@mail.example.com', asunto: 'Failed to deliver message', texto: `<info@${slug}.es> (host with code 550 (5.1.1) 'User unknown')`, auto: 'auto-generated', ...c });
const retrasa = (slug: string, c: Partial<Falso> = {}) => vuelve(slug, { asunto: 'Warning: Delay in message delivery', texto: `<info@${slug}.es> 4.7.0`, ...c });

async function jmapFalso(url: string, init?: RequestInit): Promise<Response> {
  const [buzon] = Buffer.from(new Headers(init?.headers).get('authorization')?.replace('Basic ', '') ?? '', 'base64').toString().split(':');
  if (caidos.has(buzon)) return new Response('{}', { status: 503 });
  if (url.endsWith('/.well-known/jmap')) return Response.json({ apiUrl: 'https://mail.example.com/jmap/', downloadUrl: 'https://mail.example.com/descarga/{accountId}/{blobId}/{name}?type={type}', primaryAccounts: { 'urn:ietf:params:jmap:mail': 'c' } });
  if (url.includes('/descarga/')) {
    descargas++;
    if (descargasRotas > 0 && descargasRotas--) return new Response('', { status: 503 });
    return new Response(blobs.get(url.split('/descarga/')[1].split('/')[1]) ?? '');
  }
  let vistos: Falso[] = [];
  return Response.json({
    methodResponses: (JSON.parse(String(init?.body)).methodCalls as [string, Json, string][]).map(([metodo, args, tag]) => {
      if (metodo === 'Mailbox/query') return [metodo, { ids: [args.filter.role] }, tag];
      if (metodo === 'Email/query') {
        vistos = (buzones.get(buzon) ?? []).filter((c) => (c.carpeta ?? 'inbox') === args.filter.inMailbox && c.at >= Date.parse(args.filter.after)).slice(args.position, args.position + args.limit);
        return [metodo, { ids: vistos.map((c) => c.id) }, tag];
      }
      const list = vistos.map((c) => ({
        id: c.id,
        from: [{ email: c.de }],
        subject: c.asunto,
        receivedAt: new Date(c.at).toISOString(),
        textBody: [{ partId: '1' }],
        bodyValues: { 1: { value: c.texto } },
        'header:Auto-Submitted:asText': c.auto,
        'header:Content-Type:asText': c.tipo,
        'header:Authentication-Results:asText:all': c.autenticacion ? [c.autenticacion] : [],
        attachments: (c.adjuntos ?? []).map((a, i) => {
          blobs.set(`${c.id}-${i}`, a.texto);
          return { blobId: `${c.id}-${i}`, type: a.tipo, size: a.texto.length };
        }),
      }));
      return [metodo, { list }, tag];
    }),
  });
}

async function call(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({ method, url, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' }, payload: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.statusCode, body: r.body, headers: r.headers, json: (r.body ? r.json() : null) as Json };
}
const admin = () => ({ cookie, ...SAME_ORIGIN });
const conClave = () => ({ authorization: `Bearer ${clave}` });
const pedir = (slug: string, servidor = 'nuevo', dominio = `${slug}.es`) => call('POST', '/api/captacion/envio/permiso', conClave(), { slug, dominio, ...(servidor ? { servidor } : {}) });
/** Como la orden de envío, que espera entre un correo y otro. */
const permiso = (slug: string, servidor?: string) => {
  vi.setSystemTime(Date.now() + ENTRE_CORREOS_MS);
  return pedir(slug, servidor);
};
const estado = async () => (await call('GET', '/api/captacion/envio?comprobar=1', conClave())).json;
const publico = async () => (await call('GET', '/api/public/envio-comercial', {})).json;
const codigos = (r: { json: Json }) => r.json.motivos?.map((m: Json) => m.code);
const causas = () => negocioAll<{ causa: string }>('SELECT causa FROM envio_comercial_paradas ORDER BY desde, causa').map((f) => f.causa);
const reanudar = (paradas: string[], conformes: string[] = [], quien: Record<string, string> = admin()) =>
  call('POST', '/api/captacion-admin/envio/reanudar', quien, { paradas, nota: 'Se ha contestado y no se le escribe más.', conformes });
const vivas = async (): Promise<string[]> => (await call('GET', '/api/captacion-admin/envio', admin())).json.paradas.map((p: Json) => p.id);
/** Lo que hace `maquetas enviar` cuando el correo ha salido. */
const presentada = (slug: string, at = Date.now()) => negocioRun("UPDATE captacion_oportunidades SET estado = 'presentada', presentada_at = ? WHERE slug = ?", at, slug);
const listasLimpias = () => {
  reiniciarDns();
  for (const z of ZONAS) dnsFalso.a.set(`2.0.0.127.${z}`, ['127.0.0.2']);
  dnsFalso.a.set('dbltest.com.dbl.spamhaus.org', ['127.0.1.2']);
  for (let i = 1; i <= 60; i++) dnsFalso.mx.set(`bar-${i}.es`, [{ exchange: `mx.hosting-${i}.example`, priority: 10 }]);
};

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: MARTES });
  initDb();
  setSetting('serverIp', IP);
  vi.stubGlobal('fetch', vi.fn((url: string | URL, init?: RequestInit) => (String(url).startsWith('https://mail.example.com/') ? jmapFalso(String(url), init) : fakeFetch(url as string, init as never))));
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  cookie = String(setup.headers['set-cookie']).split(';')[0];
  tokenApi = (await call('POST', '/api/tokens', admin(), { name: 'Agente' })).json.token;
  expect((await call('PUT', '/api/mailway/config', admin(), { baseUrl: MW_BASE, token: MW_TOKEN })).status).toBe(200);
  savePortalSettings({ supportEmail: 'hola@nubimio.test' });
  mw.clients.push({ id: 'cli_n', name: 'Nubimio', slug: 'nubimio', externalRef: null, suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: 'dom_n', clientId: 'cli_n', domain: 'nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
  for (const localPart of ['hola', 'respuestas', 'soporte']) {
    mw.mailboxes.push({ id: `mbx_${localPart}`, domainId: 'dom_n', domain: 'nubimio.test', localPart, email: `${localPart}@nubimio.test`, displayName: '', quotaMb: 1024, status: 'active', usedBytes: 0 });
  }
  clave = `skc_${randomToken(24)}`;
  insertCaptacionKey({ name: 'Envíos', key_hash: hashCaptacion(clave), prefix: clave.slice(0, 12), created_by: null, expires_at: MARTES + 300 * DIA, lee_respuestas: 0 });
  const secreto = `skg_${randomToken(24)}`;
  const quien = listUsers()[0];
  const fila = insertGestionKey({ name: 'Panel', key_hash: hashGestion(secreto), prefix: secreto.slice(0, 12), created_by: quien.id });
  gestion = { authorization: `Bearer ${secreto}`, 'x-gestion-session': crearSesionGestion(fila, quien).session };
  listasLimpias();
});

afterAll(async () => {
  await app.close();
  closeDb();
  vi.useRealTimers();
});

beforeEach(() => {
  vi.setSystemTime(MARTES);
  buzones.clear();
  caidos.clear();
  listasLimpias();
  for (const t of ['envio_comercial_paradas', 'envio_comercial_permisos', 'captacion_envio', 'captacion_respuestas', 'captacion_oportunidades', 'captacion_bajas', 'lista_robinson', 'alerts']) negocioRun(`DELETE FROM ${t}`);
  // Hasta dónde se leyó cada buzón: la prueba anterior pudo adelantar el reloj.
  for (const uso of ['envio', 'captacion', 'soporte']) {
    const a = getSetting(`captacion.buzon.${uso}`);
    if (a) setSetting(`captacion.buzon.${uso}`, JSON.stringify({ ...JSON.parse(a), hasta: null }));
  }
  setSetting('envio_comercial.listas', null);
  setSetting('envio_comercial.servidor_nuevo', IP_APARTE);
  for (let i = 1; i <= 60; i++) guardarCaptacionOportunidad({ slug: `bar-${i}`, id_fuente: `x:${i}`, nombre: `Bar ${i}`, estado: 'maqueta', datos: JSON.stringify({ correo: `info@bar-${i}.es` }) });
});

describe('los topes', () => {
  it('ni fines de semana, ni festivos, ni las semanas sin envío, ni antes de empezar', () => {
    for (const dia of ['2026-12-23', '2027-01-06', '2027-01-09', '2027-01-10', '2027-03-19', '2027-03-24']) expect(topesDe(dia), dia).toBeNull();
    expect(topesDe('2027-01-04')).toEqual({ principal: { dia: 0, semana: 0 }, nuevo: { dia: 5, semana: 5 }, total: 5 });
  });

  it('sin la conformidad de Ciberseguridad no pasa de veinte a la semana, llegue la fecha que llegue', () => {
    for (let d = Date.parse('2027-01-04'); d < Date.parse('2028-06-01'); d += DIA) {
      const t = topesDe(new Date(d).toISOString().slice(0, 10));
      if (t) expect(t.total).toBeLessThanOrEqual(20);
    }
  });

  it('con ella, los pasos de Ventas y el techo del presidente', () => {
    expect(topesDe('2027-02-08', {}, 90)).toEqual({ principal: { dia: 0, semana: 0 }, nuevo: { dia: 10, semana: 40 }, total: 40 });
    expect(topesDe('2027-05-03', {}, 90)).toEqual({ principal: { dia: 0, semana: 0 }, nuevo: { dia: 18, semana: 90 }, total: 90 });
  });

  it('un paso menos tras dos devueltos y la mitad tras un retraso, sin llegar nunca a cero', () => {
    expect(topesDe('2027-01-12', { pasosMenos: 1 })!.total).toBe(5);
    expect(topesDe('2027-01-12', { pasosMenos: 9 })!.total).toBe(5);
    expect(topesDe('2027-01-19', { mitad: true })).toEqual({ principal: { dia: 0, semana: 0 }, nuevo: { dia: 4, semana: 7 }, total: 7 });
  });

  it('el servidor principal no envía ninguno en ningún paso', () => {
    for (let d = Date.parse('2027-01-04'); d < Date.parse('2028-06-01'); d += DIA) {
      const t = topesDe(new Date(d).toISOString().slice(0, 10), {}, 90);
      if (t) expect(t.principal).toEqual({ dia: 0, semana: 0 });
    }
  });

  it('la mitad del día al mismo servicio de correo, y uno siempre cabe', () => {
    expect([1, 2, 3, 5, 9, 15].map(maximoPorProveedor)).toEqual([1, 1, 1, 2, 4, 7]);
  });
});

describe('las listas de bloqueo', () => {
  const estadoDe = async (objetivo: string) => (await consultarListas([objetivo])).map((r) => r.estado);

  it('limpia, en la lista o sin respuesta: en la duda, nunca limpia', async () => {
    expect(await estadoDe(IP)).toEqual(['limpia', 'limpia', 'limpia']);
    dnsFalso.a.set(`10.113.0.203.${ZONAS[1]}`, ['127.0.0.2']);
    expect(await estadoDe(IP)).toEqual(['limpia', 'en_lista', 'limpia']);
    // Spamhaus rechaza a quien pregunta desde un DNS compartido; otro contesta a cualquier nombre.
    dnsFalso.a.set(`10.113.0.203.${ZONAS[0]}`, ['127.255.255.254']);
    dnsFalso.a.set(`10.113.0.203.${ZONAS[1]}`, ['198.51.100.1']);
    // Y si no reconoce ni su propio valor de prueba, no está contestando.
    dnsFalso.a.delete(`2.0.0.127.${ZONAS[2]}`);
    expect(await estadoDe(IP)).toEqual(['sin_respuesta', 'sin_respuesta', 'sin_respuesta']);
    expect(await estadoDe('web.nubimio.test')).toEqual(['limpia']);
  });

  it('pregunta primero a los servidores de la lista y, si no le contestan, al DNS del servidor', async () => {
    dnsFalso.ns.set('spamhaus.org', ['ns.spamhaus.org']);
    dnsFalso.a.set('ns.spamhaus.org', ['192.0.2.53']);
    dnsFalso.autoritativo.a.set(`10.113.0.203.${ZONAS[0]}`, ['127.0.0.4']);
    expect((await estadoDe(IP))[0]).toBe('en_lista');
    expect(dnsFalso.servidores[0]).toEqual(['192.0.2.53']);
    dnsFalso.autoritativo.a.set(`2.0.0.127.${ZONAS[0]}`, []);
    expect((await estadoDe(IP))[0]).toBe('limpia');
  });

  it('una IPv6 se pregunta cifra a cifra', () => {
    expect(invertir('2001:db8::1')).toBe('1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2');
    expect(invertir('::1')).toBe(`1${'.0'.repeat(31)}`);
  });
});

describe('qué correo es una queja', () => {
  const es = (texto: string, asunto = 'Re: Propuesta', automatico = false, deNegocio = true) => {
    negocioRun('DELETE FROM envio_comercial_paradas');
    vigilarCorreo('captacion', { id: `q${++n}`, de: 'info@bar-1.es', asunto, texto, automatico } as never, deNegocio);
    return negocioAll<{ conforme: string | null }>('SELECT conforme FROM envio_comercial_paradas')[0] ?? null;
  };

  it.each([
    'Esto es SPAM, no me escriban más.',
    'Dejad de molestar.',
    '¿Quién os ha dado mi correo?',
    'Nunca he autorizado que me escribáis',
    'Me habéis escrito sin mi consentimiento.',
    'Llegó a la carpeta de correo no deseado.',
    'Este correo es spam. Dejad de escribirme.',
    'Buenos días:\n\nEste mensaje no lo he pedido, es spam.',
    'En cumplimiento de la ley, exijo que dejéis de enviarme spam',
    'Hola.\nGracias por escribir.\nDe acuerdo con la normativa, exijo que dejéis de molestarme.\nAviso legal: datos personales.',
    'No me interesa.\n\nEste correo y el de la semana pasada son spam.',
    'No he pedido esto',
    'No lo hemos solicitado',
    'No hemos pedido ninguna web',
    'Yo no os he pedido nada',
    'Nadie os ha pedido esto',
    'No me molestéis más',
    'Qué poca vergüenza, habéis copiado mi web y mis fotos.',
    'Esto no es legal.',
    'Incumplís el RGPD',
    'Es una estafa.',
    'Me parece una falta de respeto.',
    'No he solicitado publicidad no deseada',
  ])('%s', (texto) => expect(es(texto)).toEqual({ conforme: null }));

  // Todo Skyway espera mientras se lee un correo: 400 KB de lo mismo tienen que leerse al instante.
  it.each(['<', 'á ', ' ', '\n', 'abogad', 'blocked ', 'a.', '5.7.', 'no he ', '\u0301'])('un correo enorme de «%s» no detiene Skyway', (f) => {
    const antes = performance.now();
    es(f.repeat(400_000 / f.length));
    vigilarDevuelto({ id: `g${++n}`, de: 'mailer-daemon@x.es', asunto: '', texto: f.repeat(400_000 / f.length) } as never);
    expect(performance.now() - antes).toBeLessThan(1_000);
  });

  it.each([
    'Voy a poner una denuncia',
    'Os denunciaré ante la AEPD.',
    'Lo he pasado a mi abogado',
    'Tomaré acciones legales',
    'Este correo es ilegal y voy a denunciaros a la AEPD',
    'Conforme a la LSSI, os voy a denunciar',
    'Te informamos de que hemos puesto una denuncia',
    'De acuerdo con la LSSI, necesitáis mi permiso',
    'No, gracias.\n\nLes informamos de que hemos presentado una denuncia por el tratamiento de nuestros datos personales.',
    'No, gracias.\nAviso legal: voy a denunciar.',
  ])('la ve antes Legal: %s', (texto) => expect(es(texto)).toEqual({ conforme: 'legal' }));

  it.each([
    'Me interesa, ¿cuánto cuesta el dominio?',
    'No, gracias.',
    'No he pedido presupuesto a otros, me interesa.',
    'No me molesta, contadme más.',
    'BAJA',
    'Ahora no nos interesa, quizá más adelante.',
    'Perfecto, llamadme.\n\nAviso legal: puede presentar una reclamación ante la Agencia Española de Protección de Datos.',
    'Gracias.\n\nEste mensaje es confidencial. Si lo ha recibido por error, queda prohibida su difusión sin autorización; se podrán emprender acciones legales.',
    'Adelante.\n\nEn cumplimiento del RGPD le informamos de que puede denunciar ante la AEPD (www.aepd.es).',
    'Adelante.\n\nEste correo electrónico y sus adjuntos son confidenciales. Su uso sin autorización es ilegal.',
    'Sí, contadme más.\nBar Uno\n\nLe informamos de que sus datos personales\nse tratan según el Reglamento 2016/679 y puede reclamar ante la AEPD.',
    'Hola, sí.\n\nEn cumplimiento del RGPD le informamos de que sus datos personales serán tratados por Bar Uno. Puede presentar una reclamación ante la AEPD.',
    'Vale.\n\nThis e-mail and any attachments are confidential. Unauthorised use may lead to denuncia.',
  ])('no lo es: %s', (texto) => expect(es(texto)).toBeNull());

  it('una respuesta automática no, un informe de abuso sí; y de un cliente, solo el informe', () => {
    expect(es('Estoy de vacaciones. Mi abogado contesta en mi ausencia.', 'Fuera de la oficina', true)).toBeNull();
    expect(es('This is an email abuse report for an email message received from IP 203.0.113.10', 'complaint about message from 203.0.113.10', true)).toEqual({ conforme: null });
    expect(es('Me llega mucho spam a mi buzón', 'Ayuda', false, false)).toBeNull();
    expect(es('Feedback-Type: abuse', 'FW: Email Feedback Report', false, false)).toEqual({ conforme: null });
  });

  it('un rechazo por reputación, no uno por dirección equivocada', () => {
    const rechazo = (texto: string) => {
      negocioRun('DELETE FROM envio_comercial_paradas');
      vigilarDevuelto({ id: `d${++n}`, asunto: 'Failed to deliver message', texto } as never);
      return causas().length === 1;
    };
    expect(rechazo('550 5.7.1 Service unavailable; client host [203.0.113.10] blocked using zen.spamhaus.org')).toBe(true);
    expect(rechazo('550-5.7.26 This mail has been blocked because the sender is unauthenticated')).toBe(true);
    expect(rechazo('554 Message rejected as spam by Content Filtering.')).toBe(true);
    expect(rechazo("550 (5.1.1) 'User unknown'")).toBe(false);
    expect(rechazo('552 5.2.2 Mailbox full')).toBe(false);
    expect(rechazo("failed to lookup 'dominio-que-no-existe.invalid': no MX record found.")).toBe(false);
  });
});

describe('pedir permiso', () => {
  it('sin los tres buzones conectados no se sabe si hay quejas: no sale nada', async () => {
    const r = await permiso('bar-1');
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('envio_detenido');
    expect(codigos(r)).toEqual(['sin_comprobar', 'sin_comprobar', 'sin_comprobar']);
    for (const [uso, buzon] of [['envio', 'hola'], ['captacion', 'respuestas'], ['soporte', 'soporte']]) {
      expect((await call('POST', `/api/captacion-admin/buzones/${uso}/conectar`, admin(), { buzon: `${buzon}@nubimio.test` })).status).toBe(200);
    }
    expect((await permiso('bar-1')).json).toEqual({ ok: true, dia: '2027-01-12', quedan: 4, esperaMs: ENTRE_CORREOS_MS, firma: firmaEnvio('bar-1') });
  });

  it('cuenta por día y por semana; repetir el mismo negocio no gasta otro', async () => {
    for (let i = 1; i <= 5; i++) expect((await permiso(`bar-${i}`)).json.quedan).toBe(5 - i);
    // Un corte entre el permiso y el envío: la orden vuelve a pedir el último.
    expect((await permiso('bar-5')).json).toMatchObject({ ok: true, quedan: 0 });
    const r = await permiso('bar-6');
    expect(codigos(r)).toEqual(['tope']);
    expect(r.json.error).toContain('5 de 5 hoy');
    vi.setSystemTime(MARTES + DIA);
    for (let i = 6; i <= 10; i++) expect((await permiso(`bar-${i}`)).status).toBe(200);
    vi.setSystemTime(MARTES + 2 * DIA);
    expect((await permiso('bar-11')).json.error).toContain('10 de 10 esta semana');
    vi.setSystemTime(MARTES + 7 * DIA);
    expect((await permiso('bar-11')).status).toBe(200);
  });

  it('con el permiso, la consulta de la Lista Robinson de ese negocio se conserva como prueba; sin él, no', async () => {
    for (const [i, correo] of ['info@bar-1.es', 'info@bar-2.es'].entries())
      negocioRun('INSERT INTO lista_robinson (id, huella, inscrito, comprobante, consultada_at) VALUES (?, ?, 0, ?, ?)', `rob_${i}`, huellaRobinson(correo), 'x', MARTES - DIA);
    expect((await permiso('bar-1')).status).toBe(200);
    expect(negocioAll<{ id: string }>('SELECT id FROM lista_robinson WHERE usada_at IS NOT NULL')).toEqual([{ id: 'rob_0' }]);
  });

  it('cinco órdenes a la vez para el último hueco: sale una', async () => {
    for (let i = 1; i <= 4; i++) await permiso(`bar-${i}`);
    vi.setSystemTime(Date.now() + ENTRE_CORREOS_MS);
    const r = await Promise.all([5, 6, 7, 8, 9].map((i) => pedir(`bar-${i}`)));
    expect(r.filter((x) => x.status === 200)).toHaveLength(1);
  });

  it('entre dos correos, tres minutos por servidor; el corte de uno no hace esperar', async () => {
    expect((await permiso('bar-1')).status).toBe(200);
    vi.setSystemTime(Date.now() + 60_000);
    const r = await pedir('bar-2');
    expect(codigos(r)).toEqual(['pausa']);
    expect(r.json.error).toContain('faltan 120 segundos');
    expect((await pedir('bar-1')).status).toBe(200);
  });

  it('la mitad del día al mismo servicio de correo, aunque cada negocio tenga su dominio', async () => {
    dnsFalso.mx.set('bar-1.es', [{ exchange: 'ASPMX.L.GOOGLE.COM.', priority: 1 }]);
    dnsFalso.mx.set('gmail.com', [{ exchange: 'alt1.gmail-smtp-in.l.google.com', priority: 10 }, { exchange: 'gmail-smtp-in.l.google.com', priority: 5 }]);
    dnsFalso.mx.set('bar-3.es', [{ exchange: 'aspmx2.googlemail.com', priority: 1 }]);
    dnsFalso.mx.set('bar-4.es', [{ exchange: 'bar4-es.mail.protection.outlook.com', priority: 0 }]);
    expect((await permiso('bar-1')).status).toBe(200);
    vi.setSystemTime(Date.now() + ENTRE_CORREOS_MS);
    expect((await pedir('bar-2', undefined, 'gmail.com')).status).toBe(200);
    const r = await permiso('bar-3');
    expect(codigos(r)).toEqual(['reparto']);
    expect(r.json.error).toContain('Google');
    expect((await permiso('bar-4')).status).toBe(200);
    vi.setSystemTime(MARTES + DIA);
    expect((await permiso('bar-3')).status).toBe(200);
  });

  it('a un dominio que no recibe correo no se le escribe; si el DNS no contesta, tampoco', async () => {
    dnsFalso.mx.delete('bar-1.es');
    expect((await permiso('bar-1')).json).toMatchObject({ code: 'sin_correo', error: expect.stringContaining('bar-1.es') });
    dnsFalso.mx.set('bar-1.es', [{ exchange: '', priority: 0 }]);
    expect((await permiso('bar-1')).json.code).toBe('sin_correo');
    dnsFalso.fallan.add('MX:bar-1.es');
    expect(codigos(await permiso('bar-1'))).toEqual(['sin_comprobar']);
  });

  it('lo enviado sin pedir permiso también cuenta, y una vez', async () => {
    for (let i = 1; i <= 4; i++) presentada(`bar-${i}`);
    await permiso('bar-5');
    presentada('bar-5');
    expect((await estado()).servidores.nuevo).toMatchObject({ puede: false, enviados: { dia: 5, semana: 5 }, quedan: 0 });
  });

  it('un solo correo por negocio, y a quien pidió la baja, ninguno', async () => {
    presentada('bar-1');
    expect((await permiso('bar-1')).json.code).toBe('ya_presentada');
    negocioRun("UPDATE captacion_oportunidades SET no_contactar = 1 WHERE slug = 'bar-2'");
    expect((await permiso('bar-2')).json.code).toBe('baja');
    expect((await pedir('bar-999', undefined, 'bar-1.es')).status).toBe(404);
    expect((await pedir('../bar', undefined, 'bar-1.es')).status).toBe(400);
    expect((await pedir('bar-3', undefined, 'info@bar-3.es')).status).toBe(400);
  });

  it('una baja o una queja que llega justo antes corta ese correo', async () => {
    expect((await permiso('bar-1')).status).toBe(200);
    llega('respuestas@nubimio.test', { de: 'info@bar-2.es', asunto: 'BAJA' });
    expect((await permiso('bar-2')).json.code).toBe('baja');
    expect((await permiso('bar-3')).status).toBe(200);
    llega('hola@nubimio.test', { de: 'info@bar-1.es', texto: 'Esto es spam' });
    const r = await permiso('bar-4');
    expect(codigos(r)).toContain('detenido');
    expect(await publico()).toEqual({ estado: 'detenido' });
  });

  it('una respuesta que nadie ha leído espera; leída, ya no', async () => {
    llega('respuestas@nubimio.test', { de: 'info@bar-1.es', texto: 'Tengo una duda sobre el precio' });
    expect(codigos(await permiso('bar-2'))).toEqual(['sin_leer']);
    negocioRun('UPDATE captacion_respuestas SET atendida_at = 1');
    expect((await permiso('bar-2')).status).toBe(200);
  });

  it('la IA reconoce una queja sin ninguna palabra clave', async () => {
    llega('respuestas@nubimio.test', { de: 'info@bar-1.es', texto: 'Qué falta de respeto.' });
    await estado();
    negocioRun("UPDATE captacion_respuestas SET ia_estado = 'hecha', categoria = 'queja'");
    await envioComercialTick();
    expect(causas()).toEqual(['queja']);
  });

  describe('una queja que no lleva ninguna palabra conocida (Auditoría, A-34)', () => {
    const HOLA = 'hola@nubimio.test';
    const RESPUESTAS = 'respuestas@nubimio.test';
    const SOPORTE = 'soporte@nubimio.test';
    const deBaja = (slug: string) => negocioAll<Json>('SELECT no_contactar FROM captacion_oportunidades WHERE slug = ?', slug)[0].no_contactar === 1;

    it.each([
      [RESPUESTAS, 'No me escribáis más. Menuda desfachatez la vuestra.'],
      [RESPUESTAS, 'Dadme de baja de esa página que habéis hecho con mis fotos'],
    ])('con la baja, %s: «%s»', async (buzon, texto) => {
      llega(buzon, { de: 'info@bar-1.es', texto });
      const r = await permiso('bar-2');
      expect(codigos(r)).toEqual(['sin_leer']);
      expect(r.json.error).toContain('un mensaje sin leer: puede ser una queja');
      // La baja no espera a que nadie la lea.
      expect(deBaja('bar-1')).toBe(true);
    });

    it('al buzón de envío no llega la IA: la baja queda registrada y no detiene los demás envíos', async () => {
      llega(HOLA, { de: 'info@bar-1.es', texto: 'No me escribáis más. Menuda desfachatez la vuestra.' });
      expect((await permiso('bar-2')).status).toBe(200);
      expect(deBaja('bar-1')).toBe(true);
    });

    it.each(['No nos interesa. Quitad ahora mismo esa web con mis fotos.', 'No, gracias. Y la próxima vez, preguntad antes.'])(
      'un «no» con algo más no es una baja hasta que se lee (A-33), pero hace esperar: «%s»',
      async (texto) => {
        llega(RESPUESTAS, { de: 'info@bar-1.es', texto });
        expect(codigos(await permiso('bar-2'))).toEqual(['sin_leer']);
        expect(deBaja('bar-1')).toBe(false);
      },
    );

    it('leída: si era una queja, se detiene; si solo era una baja, sigue', async () => {
      llega(RESPUESTAS, { de: 'info@bar-1.es', texto: 'No me escribáis más. Menuda desfachatez la vuestra.' });
      await estado();
      negocioRun("UPDATE captacion_respuestas SET ia_estado = 'hecha', categoria = 'queja'");
      expect(codigos(await permiso('bar-2'))).toEqual(['detenido']);
      negocioRun('DELETE FROM envio_comercial_paradas');
      negocioRun("UPDATE captacion_respuestas SET categoria = 'baja', atendida_at = 1");
      expect((await permiso('bar-2')).status).toBe(200);
    });

    it.each([
      'Dadme de baja, por favor. Gracias.',
      'Hola:\n\nNo me interesa, gracias por escribir.\n\nUn saludo',
      'No me escribáis más.\n\nEnviado desde mi iPhone',
      'No.',
      'Buenas tardes,\nno, gracias.\nAtentamente,',
      'Quiero darme de baja de vuestra lista de correo.',
      'No nos interesa.\n\nAviso legal: este mensaje y sus adjuntos son confidenciales.',
      'Muchas gracias, pero no.',
    ])('una baja que no dice nada más no hace esperar: «%s»', async (texto) => {
      llega(RESPUESTAS, { de: 'info@bar-1.es', texto });
      expect((await permiso('bar-2')).status).toBe(200);
      expect(deBaja('bar-1')).toBe(true);
    });

    it('lo que se deja a una persona no detiene los envíos a los demás negocios', async () => {
      llega(SOPORTE, { de: 'info@bar-1.es', texto: 'Habéis usado mi web sin preguntar a nadie.' });
      llega(SOPORTE, { de: 'cliente@otro-sitio.es', texto: 'Necesito cambiar el horario.' });
      expect((await permiso('bar-2')).json.error).toContain('2 mensajes sin leer: pueden ser una queja');
      negocioRun("UPDATE captacion_respuestas SET ia_estado = 'a_mano', ia_motivo = 'delicada'");
      expect((await permiso('bar-2')).status).toBe(200);
    });

    it('un mensaje al buzón de envío deja su aviso y no detiene los demás envíos; una queja, sí', async () => {
      llega(HOLA, { de: 'info@bar-1.es', texto: 'He recibido el correo.' });
      expect((await permiso('bar-2')).status).toBe(200);
      const aviso = listAlerts({ openOnly: true }).find((a) => a.dedupe_key === 'captacion:envio:persona:bar-1')!;
      expect(aviso.message).toContain('Los envíos a los demás negocios continúan');
      llega(HOLA, { de: 'info@bar-1.es', texto: 'Esto es spam, dejad de molestar.' });
      expect(codigos(await permiso('bar-3'))).toContain('detenido');
    });

    it('un correo a un cliente que vuelve por la reputación del servidor también detiene', async () => {
      llega(SOPORTE, { de: 'mailer-daemon@mx.example', asunto: 'Undelivered Mail Returned to Sender', texto: '550 5.7.1 Service unavailable; client host [203.0.113.10] blocked using zen.spamhaus.org' });
      expect(codigos(await permiso('bar-2'))).toContain('detenido');
      expect(causas()).toEqual(['reputacion']);
    });
  });

  it('el servidor aparte: sin su dirección no envía; con ella, sus topes, y la suya también se consulta', async () => {
    setSetting('envio_comercial.servidor_nuevo', null);
    expect(codigos(await permiso('bar-1'))).toEqual(['sin_servidor']);
    expect((await call('PUT', '/api/captacion-admin/envio/servidor-nuevo', admin(), { ip: 'servidor.example' })).status).toBe(400);
    expect((await call('PUT', '/api/captacion-admin/envio/servidor-nuevo', admin(), { ip: IP_APARTE })).status).toBe(200);
    expect((await permiso('bar-1')).json).toMatchObject({ ok: true, quedan: 4 });
    dnsFalso.a.set(`7.100.51.198.${ZONAS[2]}`, ['127.0.0.2']);
    vi.setSystemTime(MARTES + 20 * MIN);
    // La dirección de uno detiene a los dos.
    expect(codigos(await permiso('bar-3', 'principal'))).toEqual(['detenido', 'solo_aparte']);
    expect(causas()).toEqual(['lista']);
  });

  it('desde el servidor principal no sale ninguno, y se dice por qué', async () => {
    expect(codigos(await permiso('bar-1', 'principal'))).toEqual(['solo_aparte']);
    const e = await estado();
    expect(e.servidores.principal).toMatchObject({ puede: false, quedan: 0, tope: { dia: 0, semana: 0 } });
    expect(e.servidores.principal.motivos).toEqual([{ code: 'solo_aparte', texto: 'Los correos a negocios salen solo del servidor de correos comerciales.' }]);
    expect(e.servidores.nuevo).toMatchObject({ puede: true, quedan: 5 });
  });
});

describe('lo que no se puede comprobar es un «no»', () => {
  it('un buzón que no contesta, y se recupera al volver', async () => {
    caidos.add('soporte@nubimio.test');
    expect((await estado()).servidores.nuevo.motivos).toEqual([expect.objectContaining({ code: 'sin_comprobar', texto: expect.stringContaining('buzón general') })]);
    // No es una parada: nadie tiene que reanudar nada.
    expect(await publico()).toEqual({ estado: 'en_marcha' });
    caidos.clear();
    expect((await permiso('bar-1')).status).toBe(200);
  });

  it('una lista que no contesta, y se vuelve a preguntar en la petición siguiente', async () => {
    dnsFalso.fallan.add(`2.0.0.127.${ZONAS[2]}`);
    const r = await permiso('bar-1');
    expect(codigos(r)).toEqual(['sin_comprobar']);
    expect(r.json.error).toContain('Barracuda');
    dnsFalso.fallan.clear();
    expect((await permiso('bar-1')).status).toBe(200);
  });

  it('sin la dirección del servidor', async () => {
    setSetting('serverIp', null);
    expect(codigos(await permiso('bar-1'))).toEqual(['sin_comprobar']);
    setSetting('serverIp', IP);
  });
});

describe('correos devueltos y retrasos', () => {
  it('uno: no sale ninguno más ese día', async () => {
    presentada('bar-1');
    vuelve('bar-1');
    expect(codigos(await permiso('bar-2'))).toEqual(['devuelto_hoy']);
    vi.setSystemTime(MARTES + DIA);
    expect((await permiso('bar-2')).status).toBe(200);
  });

  it('dos de los últimos cuarenta: una semana, un paso menos, y se reanuda sin que nadie lo pida', async () => {
    for (let i = 1; i <= 5; i++) presentada(`bar-${i}`, MARTES - 60 * MIN);
    vuelve('bar-1');
    vuelve('bar-2');
    expect((await estado()).paradas).toEqual([expect.objectContaining({ causa: 'devueltos', hasta: MARTES + 7 * DIA })]);
    // La alerta dice la fecha como se lee, no «2027-01-19».
    expect(listAlerts({ openOnly: true }).find((x) => x.type === 'envio_comercial')!.message).toBe(
      'Se han devuelto dos de los últimos cuarenta correos. El envío seguirá detenido hasta el 19 de enero de 2027.',
    );
    expect(await publico()).toEqual({ estado: 'detenido' });
    vi.setSystemTime(MARTES + 7 * DIA - 10 * MIN);
    expect(codigos(await permiso('bar-6'))).toEqual(['detenido']);
    vi.setSystemTime(MARTES + 7 * DIA + MIN);
    const e = await estado();
    expect(e.detenido).toBe(false);
    // Esa semana tocaban quince; con un paso menos, diez.
    expect(e.servidores.nuevo).toMatchObject({ puede: true, tope: { dia: 5, semana: 10 } });
    expect(e.servidores.principal.tope).toEqual({ dia: 0, semana: 0 });
    expect(listAlerts({ openOnly: true }).filter((a) => a.type === 'envio_comercial')).toEqual([]);
  });

  it('dos, pero con cuarenta correos después del primero: no', async () => {
    presentada('bar-1', MARTES - 20 * DIA);
    vuelve('bar-1', { at: MARTES - 19 * DIA });
    for (let i = 2; i <= 41; i++) presentada(`bar-${i}`, MARTES - 10 * DIA + i * MIN);
    vuelve('bar-2', { at: MARTES - 9 * DIA });
    // La primera lectura no llega tan atrás: se apuntan como si se hubieran leído entonces.
    for (const [slug, at] of [['bar-1', MARTES - 19 * DIA], ['bar-2', MARTES - 9 * DIA]] as const) {
      negocioRun("INSERT INTO captacion_envio (id, jmap_id, tipo, slug, recibida_at, created_at) VALUES (?, ?, 'rebote', ?, ?, ?)", `cen_${slug}`, `x_${slug}`, slug, at, at);
    }
    expect((await estado()).detenido).toBe(false);
  });

  it('un retraso: el día, y la mitad la semana siguiente; en dos días distintos, todo', async () => {
    retrasa('bar-1');
    expect(codigos(await permiso('bar-2'))).toEqual(['retraso_hoy']);
    vi.setSystemTime(MARTES + DIA);
    expect((await permiso('bar-2')).status).toBe(200);
    vi.setSystemTime(MARTES + 7 * DIA);
    expect((await estado()).servidores.nuevo.tope).toEqual({ dia: 4, semana: 7 });
    retrasa('bar-3');
    expect((await estado()).paradas).toEqual([expect.objectContaining({ causa: 'retrasos', conforme: 'ciberseguridad', hasta: null })]);
  });

  it('la devolución de nuestro propio servidor, sin comprobación, no cuenta como correo nuestro: detiene igual', async () => {
    presentada('bar-1');
    vuelve('bar-1', { de: 'mailer-daemon@nubimio.test', texto: '<info@bar-1.es> 550 5.7.1 blocked using zen.spamhaus.org' });
    expect((await estado()).paradas).toEqual([expect.objectContaining({ causa: 'reputacion' })]);
  });

  it('un rechazo por reputación detiene todo desde el primero', async () => {
    presentada('bar-1');
    vuelve('bar-1', { texto: '<info@bar-1.es> 550 5.7.1 blocked using zen.spamhaus.org' });
    expect((await estado()).paradas).toEqual([expect.objectContaining({ causa: 'reputacion', conforme: 'ciberseguridad' })]);
  });
});

describe('informes de abuso (ARF)', () => {
  const comprobado = (dominio: string) => `mail.example.com; dmarc=pass header.from=${dominio}`;
  /** Como los de Microsoft: sin decir quién, con las cabeceras «X-» del original. */
  /** La cabecera que conserva el proveedor: lleva la firma que dio el permiso. */
  const ref = (slug: string, intento = slug) => `X-Envio-Ref: propuesta-${intento}.${firmaEnvio(slug)}`;
  const informe = (cabeceras: string, c: Partial<Falso> = {}, buzon = 'soporte@nubimio.test') =>
    llega(buzon, {
      de: 'staff@hotmail.com',
      autenticacion: comprobado('hotmail.com'),
      asunto: 'Email Feedback Report',
      texto: 'This is an email abuse report.',
      tipo: 'multipart/report; report-type=feedback-report; boundary="x"',
      adjuntos: [
        { tipo: 'message/feedback-report', texto: 'Feedback-Type: abuse\r\nUser-Agent: JMRP\r\nVersion: 1\r\n' },
        { tipo: 'message/rfc822', texto: `From: Nubimio <hola@web.nubimio.test>\r\nTo: Undisclosed Recipients <x>\r\n${cabeceras}\r\nSubject: Una web\r\n\r\nX-Envio-Ref: propuesta-bar-9` },
      ],
      ...c,
    });
  const deBaja = (slug: string) => !!getCaptacionOportunidad(slug)!.no_contactar;
  const filas = () => negocioAll<{ slug: string | null; atendida_at: number | null }>("SELECT slug, atendida_at FROM captacion_respuestas WHERE uso = 'soporte'");

  beforeAll(async () => {
    // Ya los conecta «pedir permiso»; solo si se ejecuta este bloque por separado.
    for (const [uso, buzon] of [['envio', 'hola'], ['captacion', 'respuestas'], ['soporte', 'soporte']]) {
      if (getSetting(`captacion.buzon.${uso}`)) continue;
      expect((await call('POST', `/api/captacion-admin/buzones/${uso}/conectar`, admin(), { buzon: `${buzon}@nubimio.test` })).status).toBe(200);
    }
  });
  beforeEach(() => {
    descargasRotas = 0;
    descargas = 0;
  });

  it('detiene el envío y da de baja al negocio, también si llega a no deseados', async () => {
    presentada('bar-1');
    informe(ref('bar-1'), { carpeta: 'junk' });
    await estado();
    await estado();
    expect(causas()).toEqual(['queja']);
    expect(deBaja('bar-1')).toBe(true);
    expect(filas()).toEqual([{ slug: 'bar-1', atendida_at: null }]);
  });

  it('el «-2» del segundo intento no confunde el negocio', async () => {
    presentada('bar-12');
    informe(ref('bar-12', 'bar-12-2'));
    await estado();
    expect(deBaja('bar-12')).toBe(true);
    expect(deBaja('bar-1')).toBe(false);
  });

  it('solo con la dirección se une al negocio y la baja la decide una persona', async () => {
    presentada('bar-4');
    informe('X-HmXmrOriginalRecipient: info@bar-4.es');
    await estado();
    expect(deBaja('bar-4')).toBe(false);
    expect(filas()).toEqual([{ slug: 'bar-4', atendida_at: null }]);
  });

  it.each([
    ['sin firma', () => 'X-Envio-Ref: propuesta-bar-3'],
    ['con la firma de otro negocio', () => `X-Envio-Ref: propuesta-bar-3.${firmaEnvio('bar-4')}`],
  ])('un informe %s no da de baja a nadie', async (_, cabecera) => {
    presentada('bar-3');
    informe(cabecera());
    await estado();
    expect(causas()).toEqual(['queja']);
    expect(deBaja('bar-3')).toBe(false);
    expect(filas()).toEqual([{ slug: 'bar-3', atendida_at: null }]);
  });

  it('el permiso da la firma del negocio', async () => {
    expect((await permiso('bar-1')).json.firma).toBe(firmaEnvio('bar-1'));
    expect(firmaEnvio('bar-1')).toMatch(/^[0-9a-f]{16}$/);
    expect(firmaEnvio('bar-2')).not.toBe(firmaEnvio('bar-1'));
  });

  it('en el buzón de captación conserva el negocio, queda pendiente y no cuenta como respuesta', async () => {
    presentada('bar-3');
    informe(ref('bar-3'), { de: 'abuse@otro.example', autenticacion: comprobado('otro.example'), auto: 'auto-generated' }, 'respuestas@nubimio.test');
    await estado();
    expect(negocioAll("SELECT slug, tipo, atendida_at FROM captacion_respuestas WHERE uso = 'captacion'")).toEqual([{ slug: 'bar-3', tipo: 'respuesta', atendida_at: null }]);
    expect(getCaptacionOportunidad('bar-3')!.estado).toBe('presentada');
  });

  it('de un negocio al que no se ha escrito solo detiene, sin leer el cuerpo del original', async () => {
    presentada('bar-9');
    informe(ref('bar-2'));
    await estado();
    expect(causas()).toEqual(['queja']);
    expect([deBaja('bar-2'), deBaja('bar-9')]).toEqual([false, false]);
    expect(filas()).toEqual([{ slug: null, atendida_at: null }]);
  });

  it.each([
    ['otro dominio, aunque esté comprobado', 'abuse@otro.example', comprobado('otro.example')],
    ['una cuenta cualquiera de hotmail.com', 'alguien@hotmail.com', comprobado('hotmail.com')],
    ['sin comprobar el remitente', 'staff@hotmail.com', undefined],
  ])('un informe de %s detiene, pero la baja la decide una persona', async (_, de, autenticacion) => {
    presentada('bar-3');
    informe(ref('bar-3'), { de, autenticacion });
    await estado();
    expect(causas()).toEqual(['queja']);
    expect(deBaja('bar-3')).toBe(false);
    expect(filas()).toEqual([{ slug: 'bar-3', atendida_at: null }]);
  });

  it('a un cliente no se le da de baja por un informe', async () => {
    presentada('bar-5');
    negocioRun("UPDATE captacion_oportunidades SET estado = 'aceptada' WHERE slug = 'bar-5'");
    presentada('bar-6');
    createWorkspaceRow('Bar 6', { billing_email: 'info@bar-6.es' });
    informe(ref('bar-5'));
    informe(ref('bar-6'));
    await estado();
    expect([deBaja('bar-5'), deBaja('bar-6')]).toEqual([false, false]);
    expect(filas().map((x) => x.slug).sort()).toEqual(['bar-5', 'bar-6']);
  });

  it('de cada informe se leen tres partes como mucho y el principio de cada una', async () => {
    presentada('bar-3');
    const relleno = `X-Relleno: ${'a'.repeat(70_000)}\r\n${ref('bar-3')}`;
    informe('', { adjuntos: Array.from({ length: 40 }, () => ({ tipo: 'message/rfc822', texto: relleno })) });
    await estado();
    expect(descargas).toBe(3);
    expect(causas()).toEqual(['queja']);
    expect(deBaja('bar-3')).toBe(false);
  });

  it('una descarga que falla se repite en la misma pasada', async () => {
    presentada('bar-3');
    informe(ref('bar-3'));
    descargasRotas = 1;
    await estado();
    expect(deBaja('bar-3')).toBe(true);
  });

  it('si no se puede descargar, detiene, lo deja a una persona y sigue con el correo siguiente', async () => {
    presentada('bar-3');
    informe(ref('bar-3'), { at: Date.now() - 2000 });
    llega('soporte@nubimio.test', { de: 'ana@otro.example', asunto: 'Una pregunta', texto: '¿Tenéis horario de verano?' });
    descargasRotas = 1000;
    await estado();
    expect(descargas).toBe(6);
    expect(causas()).toEqual(['queja']);
    expect(deBaja('bar-3')).toBe(false);
    expect(filas()).toEqual([{ slug: null, atendida_at: null }, { slug: null, atendida_at: null }]);
  });

  it('con el remitente falso no da de baja a nadie', async () => {
    const falso = 'mail.example.com; dmarc=fail header.from=hotmail.com';
    presentada('bar-3');
    presentada('bar-4');
    informe(ref('bar-3'), { carpeta: 'junk', autenticacion: falso });
    await estado();
    expect(causas()).toEqual([]);
    expect(deBaja('bar-3')).toBe(false);
    // En la bandeja de entrada sí detiene, como cualquier queja, pero tampoco da de baja.
    informe(ref('bar-4'), { autenticacion: falso });
    await estado();
    expect(causas()).toEqual(['queja']);
    expect(deBaja('bar-4')).toBe(false);
  });
});

describe('detener y reanudar', () => {
  const detener = (quien: Record<string, string>, causa = 'proveedor', detalle?: string) => call('POST', '/api/captacion/envio/detener', quien, { causa, ...(detalle ? { detalle } : {}) });

  it('detiene la clave, el panel o la persona; reanuda solo la persona con su sesión', async () => {
    for (const quien of [conClave(), gestion, admin()]) expect((await detener(quien, 'otra')).status).toBe(200);
    const ids = await vivas();
    expect(ids).toHaveLength(3);
    expect((await reanudar(ids, [], conClave())).status).toBeGreaterThanOrEqual(401);
    expect((await reanudar(ids, [], { authorization: `Bearer ${tokenApi}` })).json.code).toBe('requiere_persona');
    expect((await reanudar(ids, [], {})).status).toBe(401);
    expect(await vivas()).toHaveLength(3);
    expect((await reanudar(ids, [], gestion)).status).toBe(200);
    expect(await publico()).toEqual({ estado: 'en_marcha' });
    expect((await reanudar(ids)).json.code).toBe('no_detenido');
    expect((await permiso('bar-1')).status).toBe(200);
  });

  it('se reanudan más de cien avisos a la vez', async () => {
    for (let i = 0; i < 130; i++) detenerEnvio({ causa: 'queja', clave: `queja:soporte:r${i}` });
    const ids = await vivas();
    expect(ids).toHaveLength(130);
    expect((await reanudar(ids)).status).toBe(200);
    expect(await publico()).toEqual({ estado: 'en_marcha' });
  });

  it('con un aviso de un proveedor hace falta la conformidad de Legal, y una nota', async () => {
    await detener(conClave());
    const ids = await vivas();
    expect((await reanudar(ids)).json).toMatchObject({ code: 'falta_conformidad', error: expect.stringContaining('Legal') });
    expect((await call('POST', '/api/captacion-admin/envio/reanudar', admin(), { paradas: ids, nota: 'ya está', conformes: ['legal'] })).status).toBe(400);
    expect((await reanudar(ids, ['legal'])).status).toBe(200);
    expect(negocioAll<{ n: number }>("SELECT count(*) AS n FROM audit_log WHERE action IN ('envio_comercial_detenido', 'envio_comercial_reanudado')")[0].n).toBeGreaterThanOrEqual(2);
  });

  it('un aviso de netcup cierra el servidor principal para siempre; el otro puede seguir con Legal', async () => {
    const netcup = (confirmado?: boolean) => call('POST', '/api/captacion/envio/detener', admin(), { causa: 'netcup', ...(confirmado ? { confirmado } : {}) });
    expect((await netcup()).json.code).toBe('confirmar');
    expect(await publico()).toEqual({ estado: 'en_marcha' });
    expect((await netcup(true)).status).toBe(200);
    expect(await publico()).toEqual({ estado: 'detenido' });
    const ids = await vivas();
    expect((await reanudar(ids)).json.code).toBe('falta_conformidad');
    expect((await reanudar(ids, ['legal'])).status).toBe(200);
    expect(await publico()).toEqual({ estado: 'en_marcha' });
    vi.setSystemTime(MARTES + 63 * DIA);
    setSetting('envio_comercial.servidor_nuevo', '198.51.100.7');
    const e = await estado();
    expect(e.principalCerrado).toBe(true);
    expect(e.servidores.principal.motivos.map((m: Json) => m.code)).toEqual(['cerrado', 'solo_aparte']);
    expect(e.servidores.nuevo.puede).toBe(true);
    expect(codigos(await permiso('bar-1', 'principal'))).toEqual(['cerrado', 'solo_aparte']);
    expect((await permiso('bar-1')).status).toBe(200);
  });

  it('una clave detiene por netcup, pero cerrar el principal para siempre es de una persona', async () => {
    const r = await call('POST', '/api/captacion/envio/detener', conClave(), { causa: 'netcup', confirmado: true });
    expect(r.json).toEqual({ ok: true, causa: 'proveedor' });
    const e = await estado();
    expect(e.detenido).toBe(true);
    expect(e.principalCerrado).toBe(false);
    expect((await reanudar(await vivas())).json.code).toBe('falta_conformidad');
  });

  it('un correo de netcup que habla de abuso detiene los dos; sus facturas, no', async () => {
    llega('soporte@nubimio.test', { de: 'billing@netcup.de', asunto: 'Ihre Rechnung / Your invoice', texto: 'Invoice 1234' });
    expect((await estado()).detenido).toBe(false);
    llega('soporte@nubimio.test', { de: 'abuse@netcup.de', asunto: 'Abuse message concerning your server', texto: 'We received a complaint' });
    const e = await estado();
    expect(e.paradas).toEqual([expect.objectContaining({ causa: 'proveedor', conforme: 'legal' })]);
    // Cerrarlo para siempre lo decide quien lee el aviso.
    expect(e.principalCerrado).toBe(false);
  });

  it('una parada con fecha no se acorta', async () => {
    for (const i of [1, 2]) presentada(`bar-${i}`);
    vuelve('bar-1');
    vuelve('bar-2');
    const [p] = (await estado()).paradas;
    expect(p.causa).toBe('devueltos');
    expect((await reanudar([p.id])).json.code).toBe('no_detenido');
    await detener(conClave(), 'otra');
    expect((await reanudar(await vivas())).status).toBe(200);
    expect(await vivas()).toEqual([p.id]);
  });

  it('una parada que llega con la página abierta no se levanta sin verla', async () => {
    await detener(conClave(), 'otra');
    const ids = await vivas();
    await detener(conClave(), 'prueba');
    expect((await reanudar(ids)).json.code).toBe('parada_nueva');
    expect(await vivas()).toHaveLength(2);
  });

  it('la misma queja no vuelve a detener después de reanudar; otra, sí', async () => {
    llega('respuestas@nubimio.test', { de: 'info@bar-1.es', texto: 'Sois unos spam' });
    await estado();
    negocioRun("UPDATE captacion_respuestas SET atendida_at = 1, ia_estado = 'hecha', categoria = 'queja'");
    expect((await reanudar(await vivas())).status).toBe(200);
    expect((await permiso('bar-2')).status).toBe(200);
    llega('respuestas@nubimio.test', { de: 'info@bar-2.es', texto: 'Dejad de molestar' });
    expect(codigos(await permiso('bar-3'))).toContain('detenido');
  });

  it('una sola alerta por parada, sin quién escribió ni qué dijo', async () => {
    llega('respuestas@nubimio.test', { de: 'info@bar-1.es', texto: 'Voy a llamar a mi abogado, secreto' });
    await estado();
    await estado();
    const avisos = listAlerts({ openOnly: true }).filter((a) => a.type === 'envio_comercial');
    expect(avisos).toHaveLength(1);
    expect(avisos[0].severity).toBe('critical');
    expect(JSON.stringify([avisos, negocioAll('SELECT * FROM envio_comercial_paradas'), await estado()])).not.toMatch(/@|secreto|bar-1/i);
    await reanudar(await vivas(), ['legal']);
    expect(listAlerts({ openOnly: true }).filter((a) => a.type === 'envio_comercial')).toEqual([]);
  });
});

describe('la pregunta del servidor aparte', () => {
  it('sin clave, una sola palabra y sin caché', async () => {
    const r = await call('GET', '/api/public/envio-comercial', {});
    expect(r.status).toBe(200);
    expect(r.body).toBe('{"estado":"en_marcha"}');
    expect(r.headers['cache-control']).toBe('no-store');
    await call('POST', '/api/captacion/envio/detener', admin(), { causa: 'queja', detalle: 'secreto' });
    expect((await call('GET', '/api/public/envio-comercial?comprobar=1', {})).body).toBe('{"estado":"detenido"}');
  });

  it('un servidor en espera contesta «detenido»: no lee las bajas ni los correos devueltos', async () => {
    expect(await publico()).toEqual({ estado: 'en_marcha' });
    ponerEnEspera('restauracion');
    expect(await publico()).toEqual({ estado: 'detenido' });
    quitarEspera();
    expect(await publico()).toEqual({ estado: 'en_marcha' });
  });

  it('lo que escribe una persona no lo ven los agentes', async () => {
    await call('POST', '/api/captacion/envio/detener', gestion, { causa: 'otra', detalle: 'Ha llamado Marta PRUEBA' });
    expect(JSON.stringify(await estado())).not.toContain('Marta');
    expect((await call('GET', '/api/captacion-admin/envio', gestion)).json.paradas[0].detalle).toBe('Ha llamado Marta PRUEBA');
  });

  it('lo demás exige una clave', async () => {
    for (const url of ['/api/captacion/envio', '/api/captacion-admin/envio']) expect((await call('GET', url, {})).status).toBe(401);
    expect((await call('POST', '/api/captacion/envio/permiso', gestion, { slug: 'bar-1', dominio: 'bar-1.es' })).status).toBe(403);
    expect((await call('PUT', '/api/captacion-admin/envio/servidor-nuevo', conClave(), { ip: IP })).status).toBeGreaterThanOrEqual(401);
  });
});

describe('la tarea periódica', () => {
  it('mira las listas cada seis horas aunque nadie envíe, y avisa una vez al día', async () => {
    await envioComercialTick();
    const primera = getSetting('envio_comercial.listas');
    expect(primera).toContain(IP);
    dnsFalso.a.set(`10.113.0.203.${ZONAS[0]}`, ['127.0.0.4']);
    vi.setSystemTime(MARTES + 60 * MIN);
    await envioComercialTick();
    expect(getSetting('envio_comercial.listas')).toBe(primera);
    vi.setSystemTime(MARTES + 6 * 60 * MIN);
    await envioComercialTick();
    vi.setSystemTime(MARTES + 12 * 60 * MIN);
    await envioComercialTick();
    expect(causas()).toEqual(['lista']);
    // Reanudar no basta mientras la dirección siga en la lista.
    await reanudar(await vivas(), ['ciberseguridad']);
    expect(codigos(await permiso('bar-1'))).toContain('detenido');
  });
});

// Al final: el límite se cuenta por dirección y las demás pruebas detienen desde la misma.
it('detener tiene un límite de peticiones: cada una deja una parada y una alerta', async () => {
  vi.setSystemTime(MARTES + 90 * DIA);
  const r: number[] = [];
  for (let i = 0; i < 12; i++) r.push((await call('POST', '/api/captacion/envio/detener', conClave(), { causa: 'otra' })).status);
  expect(r).toEqual([...Array(10).fill(200), 429, 429]);
});
