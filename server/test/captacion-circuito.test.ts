/**
 * De la oportunidad al cliente: presupuesto, respuestas de los buzones (solo
 * lectura), embudo y cierre. El servidor JMAP es un doble que apunta qué
 * métodos se le piden; Docker está sustituido y lo que se borra se comprueba.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => ({ disponible: true, borrados: [] as string[] }));
vi.mock('../src/docker/client', async (original) => ({
  ...(await original<typeof import('../src/docker/client')>()),
  dockerAvailable: vi.fn(async () => docker.disponible),
}));
vi.mock('../src/purge', async (original) => ({
  ...(await original<typeof import('../src/purge')>()),
  purgeService: vi.fn(async (_p: unknown, s: { id: string; slug: string }) => {
    docker.borrados.push(s.slug);
    (await import('../src/db')).deleteService(s.id);
    return { volumes: [], images: 0, backups: 0, warnings: [] };
  }),
}));

import { buildApp } from '../src/app';
import { savePortalSettings } from '../src/brandmail';
import { hashCaptacion } from '../src/captacionauth';
import { huellaBaja } from '../src/captacionbajas';
import { cierreCaptacionTick } from '../src/captacioncircuito';
import { METODOS_LECTURA, correoSinAtender, pideBaja, respuestasCaptacionTick } from '../src/captacionrespuestas';
import {
  closeDb,
  createProduct,
  createProject,
  createService,
  createWorkspaceRow,
  existeCaptacionBaja,
  getCaptacionOportunidad,
  getSetting,
  guardarCaptacionOportunidad,
  initDb,
  listProducts,
  insertCaptacionKey,
  listAlerts,
  listAudit,
  negocioAll,
  negocioRun,
  setSetting,
  updateProduct,
  updateWorkspace,
} from '../src/db';
import { paradasVivas } from '../src/enviocomercialparadas';
import { RUTAS_GESTION } from '../src/gestionauth';
import { enviarPresupuestoPendiente, getQuote, reenviarPresupuesto, registrarEnvio } from '../src/quotes';
import { randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

type Json = any;
const DIA = 86_400_000;
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let adminCookie = '';
let claveLee = '';
let claveSinPermiso = '';
let maquetas = '';
const admin = () => ({ cookie: adminCookie, ...SAME_ORIGIN });
const con = (clave: string) => ({ authorization: `Bearer ${clave}` });

async function call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, body: r.body, json: r.json() as Json };
}

// ---------- el buzón ----------

interface CorreoFalso {
  nombre?: string;
  id: string;
  buzon: string;
  de: string;
  asunto: string;
  texto: string;
  at: number;
  auto?: string;
  dmarc?: boolean;
  para?: string[];
  /** El mismo mensaje en dos buzones lleva el mismo. */
  mensaje?: string;
  /** A qué mensaje contesta; sin indicarlo, a una propuesta nuestra. */
  refs?: string[];
  /** Otras cabeceras, con el nombre que pide JMAP. */
  cabeceras?: Record<string, string>;
}
const jmap = { correos: [] as CorreoFalso[], metodos: [] as string[], caido: false };

async function jmapFalso(url: string, init?: RequestInit): Promise<Response> {
  if (jmap.caido) return new Response('{}', { status: 503 });
  const usuario = Buffer.from(String((init?.headers as Record<string, string>).Authorization).slice(6), 'base64').toString().split(':')[0];
  if (url.endsWith('/.well-known/jmap')) {
    return Response.json({ apiUrl: 'https://mail.example.com/jmap/', primaryAccounts: { 'urn:ietf:params:jmap:mail': usuario } });
  }
  let ids: string[] = [];
  const out = (JSON.parse(String(init?.body)).methodCalls as [string, Json, string][]).map(([metodo, args, tag]) => {
    jmap.metodos.push(metodo);
    if (metodo === 'Mailbox/query') return [metodo, { ids: ['inbox'] }, tag];
    if (metodo === 'Email/query') {
      ids = jmap.correos
        .filter((c) => c.buzon === usuario && c.at >= Date.parse(args.filter.after))
        .sort((a, b) => a.at - b.at)
        .slice(args.position, args.position + args.limit)
        .map((c) => c.id);
      return [metodo, { ids }, tag];
    }
    const pedidos: string[] = args.ids ?? ids;
    const list = jmap.correos
      .filter((c) => c.buzon === usuario && pedidos.includes(c.id))
      .map((c) => ({
        id: c.id,
        from: [{ email: c.de, name: c.nombre }],
        to: (c.para ?? []).map((email) => ({ email })),
        subject: c.asunto,
        receivedAt: new Date(c.at).toISOString(),
        messageId: [`${c.mensaje ?? c.id}@cliente.es`],
        references: c.refs ?? ['propuesta@web.nubimio.test'],
        ...c.cabeceras,
        hasAttachment: false,
        textBody: [{ partId: '1' }],
        htmlBody: [],
        bodyValues: { 1: { value: c.texto } },
        'header:Authentication-Results:asText:all': [c.dmarc === false ? 'mail.example.com; dmarc=fail' : 'mail.example.com; dmarc=pass'],
        'header:Auto-Submitted:asText': c.auto ?? null,
      }));
    return [metodo, { list }, tag];
  });
  return Response.json({ methodResponses: out });
}

const RESPUESTAS = 'respuestas@nubimio.test';
const SOPORTE = 'soporte@nubimio.test';
let n = 0;
const llega = (c: Partial<CorreoFalso> & { de: string }): string => {
  const id = `m${++n}`;
  jmap.correos.push({ id, buzon: RESPUESTAS, asunto: 'Re: Su web', texto: 'Me interesa, ¿hablamos?', at: Date.now() - 1000, ...c });
  return id;
};

function oportunidad(slug: string, estado: string, datos: Record<string, unknown> = {}, presentadaHace?: number) {
  guardarCaptacionOportunidad({ slug, id_fuente: `osm:${slug}`, nombre: `Negocio ${slug}`, estado, datos: JSON.stringify({ correo: `hola@${slug}.es`, ...datos }) });
  if (presentadaHace !== undefined) negocioRun('UPDATE captacion_oportunidades SET presentada_at = ? WHERE slug = ?', Date.now() - presentadaHace, slug);
}
const maqueta = (slug: string) =>
  createService(maquetas, `maqueta-${slug}`, `maqueta-${slug}`, 'image', { image: 'nginx', port: 80, staticSite: {}, domains: [`${slug}.propuestas.nubimio.test`] }).id;
/** `createProduct` no guarda lo que activa ni la cuota aplazada: van aparte, como en la ruta. */
function producto(p: Parameters<typeof createProduct>[0]) {
  const { provision, first_charge_months } = p;
  const row = createProduct(p);
  updateProduct(row.id, { ...(provision ? { provision } : {}), first_charge_months: first_charge_months ?? 0 });
  return row;
}
const estado = (slug: string) => getCaptacionOportunidad(slug)!.estado;
const pendientes = async (extra = '') => (await call('GET', `/api/captacion/respuestas${extra}`, con(claveLee))).json.respuestas as Json[];

beforeAll(async () => {
  initDb();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string | URL, init?: RequestInit) => (String(url).startsWith('https://mail.example.com/') ? jmapFalso(String(url), init) : fakeFetch(url as string, init as never))),
  );
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  adminCookie = String(setup.headers['set-cookie']).split(';')[0];
  expect((await call('PUT', '/api/mailway/config', admin(), { baseUrl: MW_BASE, token: MW_TOKEN })).status).toBe(200);
  savePortalSettings({ supportEmail: 'hola@nubimio.test' });
  mw.clients.push({ id: 'cli_n', name: 'Nubimio', slug: 'nubimio', externalRef: null, suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: 'dom_n', clientId: 'cli_n', domain: 'nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
  for (const localPart of ['respuestas', 'soporte']) {
    mw.mailboxes.push({ id: `mbx_${localPart}`, domainId: 'dom_n', domain: 'nubimio.test', localPart, email: `${localPart}@nubimio.test`, displayName: '', quotaMb: 1024, status: 'active', usedBytes: 0 });
  }
  const clave = (name: string, lee: number) => {
    const secreto = `skc_${randomToken(24)}`;
    insertCaptacionKey({ name, key_hash: hashCaptacion(secreto), prefix: secreto.slice(0, 12), created_by: null, expires_at: Date.now() + DIA, lee_respuestas: lee });
    return secreto;
  };
  claveLee = clave('Atención', 1);
  claveSinPermiso = clave('Prospección', 0);
  maquetas = createProject('Maquetas', 'maquetas').id;
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  docker.disponible = true;
  docker.borrados.length = 0;
  jmap.caido = false;
});

describe('presupuesto de una oportunidad', () => {
  const crear = (slug: string, body: Json = {}) => call('POST', `/api/captacion-admin/oportunidades/${slug}/presupuesto`, admin(), body);

  it('sin los productos en el catálogo lo dice y no crea nada', async () => {
    oportunidad('pack', 'maqueta', { telefono: '600 000 000', direccion: 'Calle Mayor, 1' });
    const r = await crear('pack');
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('catalogo_incompleto');
  });

  it('Pack: alta y renovación aplazada, con los datos del negocio y su maqueta', async () => {
    producto({ name: 'Pack Arranque', price_cents: 12000, interval: 'one_off', provision: '{"kind":"web"}' });
    producto({ name: 'Dominio nuevo', price_cents: 2000, interval: 'one_off', provision: '{"kind":"domain"}' });
    producto({ name: 'Renovación Pack Arranque', price_cents: 3000, interval: 'yearly', first_charge_months: 12 });
    const r = await crear('pack', { dominioNuevo: true });
    expect(r.status, r.body).toBe(201);
    const q = getQuote(r.json.quote.id)!;
    expect(q).toMatchObject({ status: 'draft', customer_name: 'Negocio pack', email: 'hola@pack.es', phone: '600 000 000', address: 'Calle Mayor, 1', propuesta_slug: 'pack' });
    expect(JSON.parse(q.lines).map((l: Json) => [l.unitCents, l.period, l.firstChargeMonths ?? 0])).toEqual([
      [12000, 'once', 0],
      [2000, 'once', 0],
      [3000, 'yearly', 12],
    ]);
  });

  it('pulsar dos veces devuelve el mismo; con el anterior cancelado, uno nuevo', async () => {
    const uno = await crear('pack');
    expect(uno.status).toBe(200);
    expect(uno.json.creado).toBe(false);
    negocioRun("UPDATE quotes SET status = 'cancelled' WHERE id = ?", uno.json.quote.id);
    const otro = await crear('pack');
    expect(otro.status).toBe(201);
    expect(otro.json.quote.id).not.toBe(uno.json.quote.id);
  });

  it('«Solo correo»: alta y buzones desde el primer año, con sus condiciones y no las de la web', async () => {
    oportunidad('gmail', 'nueva', { correo: 'negocio@gmail.com', web: 'https://gmail-negocio.es', segmento: 'A' });
    producto({ name: 'Solo correo Básico: alta', price_cents: 4900, interval: 'one_off' });
    const buzon = producto({ name: 'Solo correo: buzón al año', price_cents: 1500, interval: 'yearly', first_charge_months: 12, provision: '{"kind":"mailboxes"}' });
    const mal = await crear('gmail', { oferta: 'correo', buzones: 3 });
    expect(mal.json.code).toBe('catalogo_incompleto');
    updateProduct(buzon.id, { first_charge_months: 0 });
    await call('PUT', '/api/quotes/settings', admin(), { defaultTerms: 'La web de 120 €.' });
    const r = await crear('gmail', { oferta: 'correo', buzones: 3 });
    expect(r.status, r.body).toBe(201);
    const q = getQuote(r.json.quote.id)!;
    expect(JSON.parse(q.lines).map((l: Json) => [l.qty, l.unitCents, l.period])).toEqual([
      [1, 4900, 'once'],
      [3, 1500, 'yearly'],
    ]);
    expect(q.terms).toContain('buzones de 2 GB, por 15 € + IVA cada uno al año');
    expect(q.terms).not.toContain('120 €');
    expect((await crear('gmail', { oferta: 'correo', buzones: 6 })).status).toBe(400);
  });

  it('si cada terminación tiene su precio, hay que elegirla', async () => {
    const general = listProducts(true).find((p) => JSON.parse(p.provision ?? '{}').kind === 'domain')!;
    updateProduct(general.id, { active: 0 });
    producto({ name: 'Dominio nuevo .es', category: 'dominio', billing_model: 'subscription', price_cents: 1200, interval: 'yearly', tax_rate: 21, provision: '{"kind":"domain","extension":"es"}' } as never);
    oportunidad('con-es', 'presentada');
    expect((await crear('con-es', { dominioNuevo: true })).json.code).toBe('falta_extension');
    expect((await call('GET', '/api/captacion-admin/embudo', admin())).json.preciosDominio).toEqual([{ extension: 'es', priceCents: 1200, anual: true }]);
    const r = await crear('con-es', { dominioNuevo: true, extension: 'es' });
    expect(r.status, r.body).toBe(201);
    const lineas = (id: string) => JSON.parse(getQuote(id)!.lines).map((l: Json) => [l.unitCents, l.period, !!l.firstYearOnAccept]);
    expect(lineas(r.json.quote.id)).toContainEqual([1200, 'yearly', true]);
    oportunidad('correo-es', 'presentada');
    const c = await crear('correo-es', { oferta: 'correo', buzones: 1, dominioNuevo: true, extension: 'es' });
    expect(c.status, c.body).toBe(201);
    // Las condiciones de Legal con dominio: cambian los puntos 2, 4 y 5 y siguen los once.
    const terms = getQuote(c.json.quote.id)!.terms!;
    expect(terms).toContain('Nubimio registra cada dominio que usted elija');
    expect(terms).not.toMatch(/que ya son suyos|ni el registro o la renovación/);
    // Numeradas y seguidas; la de cambios de precio va detrás de la de renovación, con su número y «bis».
    const numeros = terms.split('\n\n').map((x) => x.split('.')[0]);
    expect(numeros.filter((x) => !x.endsWith(' bis'))).toEqual(Array.from({ length: 11 }, (_, i) => String(i + 1)));
    expect(numeros.filter((x) => x.endsWith(' bis'))).toHaveLength(1);
    expect(terms.length).toBeLessThan(8000);
    expect(lineas(c.json.quote.id)).toEqual([[4900, 'once', false], [1500, 'yearly', true], [1200, 'yearly', true]]);
    updateProduct(general.id, { active: 1 });
  });

  it('un dominio que el cliente traslada lleva sus condiciones y nunca compra otro', async () => {
    const com = producto({ name: 'Dominio .com', category: 'dominio', billing_model: 'subscription', price_cents: 2000, interval: 'yearly', tax_rate: 21, provision: '{"kind":"domain","extension":"com"}' } as never);
    for (const s of ['traslado-es', 'traslado-com']) oportunidad(s, 'presentada');
    expect((await call('GET', '/api/captacion-admin/embudo', admin())).json.admiteTraslado).toBe(true);
    expect((await crear('traslado-es', { oferta: 'correo', buzones: 1, dominioTrasladado: true })).json.code).toBe('falta_extension');
    expect((await crear('traslado-es', { oferta: 'correo', buzones: 1, dominioTrasladado: true, dominioNuevo: true, extension: 'es' })).json.code).toBe('dominio_dudoso');
    expect((await crear('traslado-es', { oferta: 'pack', dominioTrasladado: true, extension: 'es' })).json.code).toBe('traslado_con_web');
    const pedir = async (slug: string, extension: string) => {
      const r = await crear(slug, { oferta: 'correo', buzones: 2, dominioTrasladado: true, extension });
      expect(r.status, r.body).toBe(201);
      const q = getQuote(r.json.quote.id)!;
      return { q, dominio: JSON.parse(q.lines).at(-1) as Json };
    };
    // Un .es no se paga hasta que caduque; un .com, al trasladarlo, con el precio del catálogo.
    const es = await pedir('traslado-es', 'es');
    expect(es.dominio).toMatchObject({ label: 'Traslado del dominio .es', description: '12 € + IVA al año, a partir de la fecha de caducidad actual del dominio.', unitCents: 0, period: 'once' });
    expect(es.q.notes_internal).toContain('45 días o menos');
    const c = await pedir('traslado-com', 'com');
    expect(c.dominio).toMatchObject({ label: 'Traslado del dominio .com, con un año de renovación', unitCents: com.price_cents, period: 'once' });
    for (const { q, dominio } of [es, c]) {
      expect(dominio.productId ?? null).toBeNull();
      expect(dominio.provision ?? null).toBeNull();
      expect(q.terms).toContain('El dominio ya es suyo y seguirá siéndolo. Usted lo traslada a Nubimio');
      expect(q.terms).not.toMatch(/Nubimio registra cada dominio|también el primer año\. Ese precio/);
    }
    updateProduct(com.id, { active: 0 });
  });

  it('un negocio de baja o que no existe no tiene presupuesto', async () => {
    oportunidad('no-escribir', 'presentada');
    await call('POST', '/api/captacion/bajas', admin(), { slug: 'no-escribir' });
    expect((await crear('no-escribir')).json.code).toBe('baja');
    expect((await crear('no-existe')).status).toBe(404);
  });

  it('la clave de captación no crea presupuestos ni ve el embudo; la de gestión, sí', async () => {
    expect((await call('POST', '/api/captacion-admin/oportunidades/pack/presupuesto', con(claveLee), {})).status).toBe(403);
    expect((await call('GET', '/api/captacion-admin/embudo', con(claveLee))).status).toBe(403);
    expect(RUTAS_GESTION.has('GET /api/captacion-admin/embudo')).toBe(true);
    expect(RUTAS_GESTION.has('GET /api/captacion/respuestas')).toBe(false);
    expect((await call('GET', '/api/captacion-admin/respuestas', con(claveLee))).status).toBe(403);
    expect([...RUTAS_GESTION].some((r) => r.includes('ai/interna') || r.includes('captacion-admin/buzones') || r.includes('captacion-admin/keys'))).toBe(false);
  });
});

describe('buzones de captación y soporte', () => {
  it('solo se conectan con la sesión del navegador y la contraseña no sale ni se guarda en claro', async () => {
    expect((await call('POST', '/api/captacion-admin/buzones/captacion/conectar', con(claveLee), { buzon: RESPUESTAS })).status).toBe(403);
    for (const [uso, buzon] of [['captacion', RESPUESTAS], ['soporte', SOPORTE]]) {
      const r = await call('POST', `/api/captacion-admin/buzones/${uso}/conectar`, admin(), { buzon });
      expect(r.status, r.body).toBe(200);
      const clave = mw.appPasswords.find((a) => a.mailboxId === `mbx_${uso === 'captacion' ? 'respuestas' : 'soporte'}` && !a.revokedAt)!;
      const secreto = `ContraseñaDeAplicacion-Secreta-${clave.id}`;
      expect(r.body).not.toContain(secreto);
      expect(getSetting(`captacion.buzon.${uso}`)).not.toContain(secreto);
      expect(r.json.buzones.find((b: Json) => b.uso === uso)).toMatchObject({ buzon, error: null });
    }
  });

  it('una clave sin el permiso no lee ni marca', async () => {
    for (const [m, url] of [['GET', '/api/captacion/respuestas'], ['POST', '/api/captacion/respuestas/x/atendida'], ['POST', '/api/captacion/oportunidades/pack/respondio']] as const) {
      const r = await call(m, url, con(claveSinPermiso), m === 'POST' ? {} : undefined);
      expect(r.status, url).toBe(403);
      expect(r.json.code).toBe('captacion_sin_permiso');
    }
    expect((await call('GET', '/api/captacion/oportunidades', con(claveSinPermiso))).status).toBe(200);
  });

  it('une la respuesta a su oportunidad, avisa una vez y la da por atendida', async () => {
    oportunidad('ruiz', 'presentada', {}, DIA);
    llega({ de: 'Hola@Ruiz.es', texto: 'Me interesa.\n\nEl lun, 21 dic 2026, Nubimio escribió:\n> Su web' });
    const [r] = await pendientes();
    expect(r).toMatchObject({ slug: 'ruiz', tipo: 'respuesta', lectura: 'pendiente', resumen: null });
    expect(JSON.stringify(r)).not.toMatch(/hola@ruiz\.es|Me interesa|Negocio/);
    expect(getCaptacionOportunidad('ruiz')!.respondio_at).not.toBeNull();
    await respuestasCaptacionTick();
    const avisos = () => listAlerts({ openOnly: true }).filter((a) => a.type === 'captacion_respuesta' && a.dedupe_key !== 'captacion:respuestas-ia');
    expect(avisos()).toHaveLength(1);
    expect(JSON.stringify(avisos())).not.toContain('Me interesa');
    expect((await call('POST', `/api/captacion/respuestas/${r.id}/atendida`, con(claveLee), {})).status).toBe(200);
    expect(await pendientes()).toHaveLength(0);
    expect(avisos()).toHaveLength(0);
  });

  it('otra persona del mismo dominio también cuenta; un correo gratuito igual en dos negocios, no', async () => {
    oportunidad('taller', 'presentada', { correo: 'info@taller.es', web: 'https://www.taller.es' }, DIA);
    oportunidad('gemelo-a', 'presentada', { correo: 'gemelos@gmail.com' }, DIA);
    oportunidad('gemelo-b', 'presentada', { correo: 'gemelos@gmail.com' }, DIA);
    llega({ de: 'juan@taller.es' });
    llega({ de: 'gemelos@gmail.com' });
    const r = await pendientes();
    expect(r.map((x) => [x.slug, x.tipo])).toEqual([
      ['taller', 'respuesta'],
      [null, 'sin_identificar'],
    ]);
    await call('POST', `/api/captacion/respuestas/${r[0].id}/atendida`, con(claveLee), {});
    await call('POST', `/api/captacion/respuestas/${r[1].id}/atendida`, con(claveLee), { slug: 'gemelo-b' });
    expect(getCaptacionOportunidad('gemelo-b')!.respondio_at).not.toBeNull();
    expect(getCaptacionOportunidad('gemelo-a')!.respondio_at).toBeNull();
  });

  it('una baja por correo se registra sola: la oportunidad, sus correos y su dominio', async () => {
    oportunidad('bar', 'presentada', { correo: 'info@bar.es', web: 'https://bar.es' }, DIA);
    llega({ de: 'info@bar.es', asunto: 'baja', texto: '', dmarc: false });
    expect(await pendientes()).toHaveLength(0);
    expect(getCaptacionOportunidad('bar')).toMatchObject({ estado: 'descartada', no_contactar: 1 });
    expect(existeCaptacionBaja('correo', huellaBaja('correo', 'info@bar.es'))).toBe(true);
    expect(existeCaptacionBaja('dominio', huellaBaja('dominio', 'bar.es'))).toBe(true);
    expect(JSON.stringify(listAudit({ limit: 50 }))).not.toContain('info@bar.es');
  });

  it('un aviso automático no cuenta como respuesta', async () => {
    oportunidad('vacaciones', 'presentada', {}, DIA);
    llega({ de: 'hola@vacaciones.es', auto: 'auto-replied', texto: 'Estamos de vacaciones.' });
    expect(await pendientes()).toHaveLength(0);
    expect(getCaptacionOportunidad('vacaciones')!.respondio_at).toBeNull();
  });

  it('soporte se ve aparte: pedir la baja de un buzón no es pedir que no se le escriba', async () => {
    llega({ de: 'hola@vacaciones.es', buzon: SOPORTE, asunto: 'baja', texto: 'Quiero la baja de un buzón' });
    const r = await pendientes();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ uso: 'soporte', tipo: 'soporte', slug: 'vacaciones' });
    expect(getCaptacionOportunidad('vacaciones')).toMatchObject({ no_contactar: 0, respondio_at: null });
    await call('POST', `/api/captacion/respuestas/${r[0].id}/atendida`, con(claveLee), {});
  });

  it('solo se piden métodos de lectura', () => {
    expect(jmap.metodos.length).toBeGreaterThan(5);
    expect([...new Set(jmap.metodos)].sort()).toEqual([...METODOS_LECTURA].sort());
    expect([...METODOS_LECTURA].some((m) => /set|import|copy|submission/i.test(m))).toBe(false);
  });

  it('con el buzón caído la lista lo dice y guarda el motivo', async () => {
    llega({ de: 'nadie@desconocido.es' });
    await respuestasCaptacionTick();
    jmap.caido = true;
    const r = await call('GET', '/api/captacion/respuestas', con(claveLee));
    expect(r.status).toBe(200);
    expect(r.json.buzones[0].error).toMatch(/503/);
    expect((await call('GET', '/api/captacion-admin/buzones', admin())).json.buzones[0].error).toMatch(/503/);
  });

  it('una pregunta sobre la propia baja o sobre sus datos no suaviza el «no»; cualquier otra, sí', () => {
    for (const t of [
      'No me interesa. ¿Me confirmáis que ya no me vais a escribir?', 'No, gracias. ¿De dónde habéis sacado mi correo?', 'No me interesa, ¿quién os ha dado mi correo?',
      'No estamos interesados. ¿Me borráis de la lista?', 'No, gracias. ¿Podéis dejar de escribirme?', 'No me interesa. ¿Me dais de baja, por favor?',
      'No me interesa. ¿Me lo confirmáis?', 'No nos interesa. ¿Podéis quitarnos de la lista?', 'No, gracias. ¿No me vais a escribir más, verdad?', 'No me escribáis más, ¿vale?',
    ]) expect(pideBaja('Re: Su web', t), t).toBe(true);
    for (const t of [
      'No me interesa. ¿Cuánto cuesta el correo?', 'No me interesa, ¿hacéis tarjetas?', 'No, gracias. ¿Me confirmáis el precio del correo?', 'No me interesa la web. ¿Me confirmáis si hacéis tarjetas?',
      'No, gracias. ¿De dónde habéis sacado mi correo? ¿Y cuánto cuesta el dominio?', 'No me interesa. ¿Me podéis dar de baja el dominio que tengo con vosotros?',
      'No me escribáis a este correo, ¿podéis escribirme al otro?', 'No vuelvan a escribir a este correo, ¿pueden enviarme la propuesta al de la oficina?',
    ]) expect(pideBaja('Re: Su web', t), t).toBe(false);
  });

  // Las frases son de la Auditoría del 23-12-2026: de 39 formas de decir que no, se reconocían 9.
  it('reconoce un «no» cortés, y a un interesado nunca lo toma por una baja', () => {
    for (const t of [
      'Nada, gracias.', 'Que no.', 'No, muchas gracias.', 'Va a ser que no.', 'Gracias pero no.', 'Lo siento, pero no.', 'No, no y no.', 'No quiero nada.', 'No necesitamos web.',
      'No queremos cambiar de web.', 'Ya tenemos quien nos lleva la web.', 'Estamos contentos con la que tenemos.', 'No es para nosotros.', 'Lo hemos hablado y no vamos a seguir.',
      'Hemos decidido no hacerlo.', 'Declinamos la oferta, un saludo.', 'No ens interessa, gràcies.', "No m'interessa, moltes gràcies.", 'Non nos interesa, grazas.', 'Ez zaigu interesatzen, eskerrik asko.',
      'No me molestéis más.', 'No insistáis.', 'Sacadme de esta lista.', 'Borradme.', 'Olvidadme.', 'Olvidaos de nosotros, por favor.',
      'Buenos días:\n\nMuchas gracias por el trabajo. No necesitamos web.\n\nUn saludo,\nAna López\nBar López · 910 000 000', 'No, muchas gracias. No me llaméis.', 'Gracias, pero no. ¿Me confirmáis la baja?',
    ]) expect(pideBaja('Re: Su web', t), t).toBe(true);
    for (const t of [
      // Quedan para la IA o una persona: no son rotundos, dicen otra cosa o son una queja.
      'Gracias, de momento no nos hace falta.', 'No lo vemos.', 'No queremos cambiar nada.', 'Esto es spam.', 'No he pedido esto.', 'No tenemos presupuesto para esto, gracias.', 'Imposible, cerramos en enero.',
      'No necesitamos web. El correo sí.', 'No, muchas gracias. Solo el correo.', 'Ya tenemos quien nos lleva la web. Es muy caro, contadme.', 'Gracias, pero no. Somos el restaurante de la plaza, el bar es el de al lado y a ellos les gustaría.',
      'No necesitamos web. Tenemos una de hace diez años. Se ve mal. Llamadme.', 'Que no, que no hace falta cambiar nada: me vale así.', 'No, si me parece bien. ¿Qué tengo que firmar?', 'No. Espera, sí: ¿puede ser con pago en dos veces?',
      'No tengo web y me vendría bien. ¿Cuánto tarda?', 'No, no tenemos correo propio. ¿Eso cuánto es?', 'No quiero perder la oportunidad, contadme más.', 'No está nada mal. ¿Qué incluye?', 'No me disgusta. Llamadme.', 'No es mala idea.',
      'Nos interesa, pero no queremos pagar por adelantado.', 'No quiero la página de reservas, el resto me gusta.', 'No nos gusta el color, pero la web está muy bien.', 'No me escribáis a este correo, usad info@bar.example, que es donde lo miro. Me interesa.',
      'Ya tenemos web pero está muy vieja, me gusta la vuestra.', 'No gracias al anterior informático estamos así. ¿Podéis ayudarnos?', 'No me interesa pagar mensualidades. ¿Es pago único?', 'De momento no tengo tiempo, llamadme en enero.',
      'No necesitamos nada más, está perfecta. Queremos contratarla.', 'No quiero nada raro, solo la web. ¿Precio final?', 'No contestéis hoy, mañana lo hablo con mi socio y os digo que sí.', 'No puedo abrir el enlace.',
      'No es para mí. Es para mi hermano, que tiene el bar.', 'No es para nosotros. Os paso con la dueña.', 'No me molestéis por la mañana, mejor por la tarde.', 'Borradme el teléfono fijo de la web y adelante.', 'Sacadme de esta duda: ¿lleva IVA?',
    ]) expect(pideBaja('Re: Su web', t), t).toBe(false);
    // Un mensaje enorme no detiene el servidor.
    const antes = Date.now();
    for (const t of ['gracias '.repeat(20_000) + 'x', 'no ' + 'gracias '.repeat(20_000) + 'x', 'no '.repeat(20_000) + 'x', 'no necesitamos web ' + 'un saludo '.repeat(20_000) + 'x',
      ...['a@', '@', ' ', '1 ', '(', 'Ana ', 'un ', '. ', 'no. ', '\n ', 'correo ', '910 ', 'confirm '].map((s) => `No, gracias.\nUn saludo\n${s.repeat(50_000)}x`), 'no gracias '.repeat(15_000) + 'x', 'gracias por todo '.repeat(10_000) + 'x', 'no. '.repeat(40_000) + 'x', 'confirm '.repeat(20_000) + 'x',
    ]) pideBaja('Re: Su web', t);
    expect(Date.now() - antes).toBeLessThan(2000);
  });

  // Auditoría, 23-12-2026 (A-33): con una lista de palabras que «salvan» el mensaje siempre faltaba alguna.
  it('un «no» solo da de baja si se conoce todo lo que lo acompaña: quien dice que sí no pierde su propuesta', () => {
    for (const t of [
      'No nos hace falta cambiar nada. Está genial.', 'No hace falta cambiar nada, nos la quedamos.', 'No hace falta. La cogemos tal cual.', 'No necesito nada. La compro.',
      'No necesitamos nada. Aceptamos la propuesta.', 'No, gracias. La versión con reservas está bien así. Aceptamos.', 'No quiero nada. Bueno, los 200 euros me parecen bien, seguimos.',
      'No queremos web nueva. Correo sí.', 'No necesitamos web. El correo con nuestro dominio, sí que nos vendría bien.', 'No nos hace falta web.\nCorreo profesional sí.',
      'No necesito web. Tengo que cambiar el correo.', 'No queremos cambiar de web. El correo lo cambiaríamos.', 'Ya tenemos quien nos lleva la web. El correo nos da problemas.',
      'Ya tenemos quien nos lleva la web. Le paso vuestro mensaje.', 'Ya tenemos quien nos lleva la web. Se lo reenvío, a ver qué dice.',
      'Estamos contentos con nuestra web. El correo no nos funciona.', 'Estoy contenta con mi web actual. La vuestra está mejor hecha.',
      'No es para nosotros. Es para la tienda de mi hermana, que no tiene web.', 'No es para mí. Os paso el correo de mi socio.', 'No, gracias a vosotros. Empezamos el lunes.',
      'No, gracias. A vosotros. Cuándo empezamos', 'Lo siento, no. He tardado en contestar. Aceptamos.', 'No, no. No me molesta. Seguid.', 'No no. Al contrario, muy bien.',
      'Mejor no. Mejor la segunda opción.', 'Que no. Que la de la portada verde.', 'Que no se vea el teléfono. El resto, bien.',
      'No vamos a seguir con la empresa actual. Contratamos con vosotros.', 'No vamos a seguir. Con la empresa anterior. Con vosotros empezamos en enero.',
      'Hemos decidido no seguir con nuestro proveedor. Hacemos la web con vosotros.', 'Lo hemos hablado y no vamos a contratarlo. Este mes. En febrero sí.',
      'Lo hemos hablado y no vamos a hacerlo hasta febrero.', 'Lo hemos pensado y no vamos a seguir hasta ver el contrato.', 'Declinamos la oferta. El correo solo lo contratamos.',
      'No insistáis. Ya he firmado.', 'No nos interesa. El dominio .com. Con el .es vale.', 'No gracias, prefiero transferencia', 'No, gracias. Prefiero pagar por transferencia.',
      'No, gracias. Con tres páginas llega.', 'No gracias\nLa foto de portada cambiadla y listo', 'No quiero la propuesta en PDF. En la web la he leído y vale.',
      'No quiero la oferta de correo. La web la contrato.', 'No quiero otra web. Esta misma.', 'No quiero otra propuesta. Esta vale, firmamos.', 'No necesito otra propuesta. Con esta seguimos.',
      'No necesitamos otra web. Con esta es suficiente, seguid.', 'No me hace falta otra web. La que habéis hecho está muy bien.', 'No me hacen falta. Las fotos ya las tengo.',
      'No nos hace falta nada. Está todo. Procedemos.', 'No quiero nada. De lo que pone en opcionales. Lo básico.',
      'Olvidaos de mí. Hablad con mi mujer, que es la que lleva la tienda: 600 000 000.', 'Olvidaos de nosotros. Es broma, la web está muy bien.', 'Molestad cuando queráis. Interesada.',
      'Non me interesa. O correo. A web, si.', 'No ens interessa. El correu. La web, sí.', 'No, gracias, ya he visto el precio. Vale.', 'Lo siento, no. Hoy no. Mañana os contesto.',
      'No. Todavía no he podido verla. Esta semana la miro.', 'No gracias. De momento. En marzo lo vemos.', 'No nos interesa. Ahora. En verano, puede.',
      'No nos hace falta ahora. Después de Semana Santa hablamos.', 'Gracias, no. Ahora mismo estamos de reforma. Abrimos en marzo.', 'No voy a seguir con Movistar. Con vosotros, vale.',
      'No, gracias. Un saludo. Firmamos el lunes.', 'No, gracias. Un saludo.\nFirmamos', 'No. Feliz año. Empezamos el 7', 'No, gracias. Felices fiestas. Nos la quedamos.',
      'No necesitamos nada más. Un saludo', 'No, gracias.\nAna López\nEl correo sí nos interesa', 'No, gracias.\nAna López\nPD: el correo sí', 'No, gracias.\nUn saludo\nP.D. Llamadme en marzo',
      'No, gracias. No me llaméis por la tarde.', 'No, gracias. No me escribáis a este correo, mejor a info@bar.es', 'No, gracias. Confirmadme el precio.', 'NO GRACIAS\nACEPTO LA PROPUESTA',
      'No, gracias\nAcepto', 'No, gracias\nVale', 'No. Vale.', 'No. Perfecto así.', 'No, gracias. Ya tenemos web y queremos cambiarla.', 'Estamos contentos con la web. No necesitamos nada.',
      'Estamos contentos con la web.', 'Gracias por la propuesta. Nos la quedamos.', 'Gracias por la propuesta.', 'Muchas gracias por el trabajo.', 'Ya tenemos web.', 'No quiero otra propuesta.',
      'No, gracias. Un saludo, Marta. Firmamos.', 'No, gracias. Un saludo y hablamos el lunes', 'No nos interesa el correo. La web sí. Un saludo', 'No, gracias. 200 euros me parece bien.',
      'No nos interesa. Un saludo\nAna\nPasaos el martes por el bar', 'No, gracias. Os llamo yo.', 'no. la quiero', 'No. Gracias a vosotros', 'No me interesa la oferta. Me interesa la web.',
      'No interesado en el correo, web sí', 'Perdona, no. Si.', 'No, gracias. Disculpad, me equivoqué de correo.', 'No, gracias. Enviado desde mi iPhone. La web sí.',
      'No gracias.\n\nEnviado desde mi iPhone\n\n¿Y si solo quiero el correo?', 'No, gracias.\nEnviado desde mi iPhone\nPerdón, sí que la quiero',
      'No, gracias.\n\nAna López\nEnviado desde mi iPhone\nLa compro', 'No, gracias.\nEnviado desde mi iPhone, pero la quiero', 'No, gracias.\n\nUn saludo\nEste correo sí me interesa',
      'No, gracias.\nSaludos\nLa información me ha gustado', 'No, gracias.\nCompro La Web', 'No, gracias.\nContrato Firmado', 'No gracias\nBuena Idea',
    ]) expect(pideBaja('Re: Propuesta de web para Bar Prueba', t), t).toBe(false);
    for (const t of [
      'No insistas más, por favor.', 'Muchas gracias, pero no.', 'No, gracias. Ya tenemos web. Un saludo, Marta. Bar Prueba. Calle Mayor 1.',
      'Buenos días:\n\nMuchas gracias por vuestro interés, pero no nos hace falta.\n\nUn saludo,\nPepe', 'Hola, no nos interesa. Gracias por pensar en nosotros.', 'No quiero web',
      'No quiero ninguna web, gracias', 'Buenas tardes, hemos decidido no contratarlo. Gracias.', 'No, no me interesa nada.', 'Quitadme de esta lista.', 'Saquenme de su lista', 'No molesten más',
      'No nos molestéis más, por favor.', 'Olvídate de mí.', 'Bórreme', 'Eliminadme, por favor.', 'Rechazo la propuesta.', 'Rechazamos su oferta. Gracias.', 'Moltes gràcies, però no.',
      'Eskerrik asko, baina ez.', 'Non, grazas.', 'No, gràcies.', 'No me hace falta, gracias', 'No nos hace falta ninguna web',
      'No, no y no.', 'No. Gracias.', 'No, gracias. Felices fiestas.', 'No nos interesa. Feliz año, Carmen', 'Hola Eduardo, no nos interesa, gracias.',
      'Buenos días Eduardo:\n\nNo nos interesa.\n\nSaludos cordiales\n\nCarmen Ruiz\nGerente', 'No, gracias.\nAna López',
      'No, gracias\n\nAna López\nBar López\nTel. 910 000 000\nwww.barlopez.es\ninfo@barlopez.es\n\nAVISO LEGAL: si no es el destinatario, elimine este mensaje.',
      'No nos interesa. Ya tenemos web. Gracias.', 'Hola. Gracias por la propuesta. No nos interesa. Un saludo', 'Os lo agradezco, pero no.', 'Lo siento, no me interesa.',
      'Lo sentimos, no estamos interesados. Saludos.', 'Gracias por pensar en nosotros, pero no nos hace falta. Un abrazo', 'No, gracias, ya tenemos web', 'No gracias.\n\nEnviado desde mi iPhone',
      'Estamos contentos con nuestra web actual, gracias', 'No nos interesa. Un saludo, Marta Ramos', 'No, gracias.\nUn saludo\nMarta\n28901 Getafe',
    ]) expect(pideBaja('Re: Propuesta de web para Bar Prueba', t), t).toBe(true);
  });

  it('distingue una baja de lo que no lo es', () => {
    for (const t of ['Baja', 'baja.', 'Por favor, quiero darme de baja', 'Hola, no me escriban más', 'No quiero recibir más correos', 'Dennos de baja, gracias']) expect(pideBaja('Re: Su web', t), t).toBe(true);
    for (const t of ['Me interesa', 'No quiero darme de baja', '¿Puedo darme de baja cuando quiera?', 'No me queda claro el precio', 'La baja de precio me interesa', 'No nos viene bien hoy, llámenos mañana']) {
      expect(pideBaja('Re: Su web', t), t).toBe(false);
    }
    expect(pideBaja('baja', '')).toBe(true);
    expect(pideBaja('Re: baja temporada', 'Hola')).toBe(false);
    for (const t of [
      'Baja por favor\n\nEnviado desde mi iPhone', 'Hola\nQuiero darme de baja, gracias.', 'Buenos días:\n\nNo me escriban más.', 'Rogamos no nos envíen más publicidad.',
      'No volváis a escribirme.', 'Quitadme de vuestra lista, por favor.', 'Bórrenme de su lista.', 'Dejen de enviarme correos.', 'STOP', 'No me interesa, gracias.',
      'Soy del Bar López. No me escribáis más.', 'No estamos interesados. Un saludo.', 'No, gracias.', 'Les ruego que no me contacten.', 'Borren mis datos.',
      'No deseo recibir más correos suyos.', 'No quiero publicidad', 'No vuelvan a escribir a este correo.', 'BAJA BAJA BAJA', 'Dejen de molestar.',
      'Not interested, please remove me.', 'No quiero saber nada de esto, no me escribáis.', 'Ya tenemos web, no nos interesa.', 'No nos interesa la web, gracias por escribir.',
      'Paso, gracias.', 'No.\n\nEnviado desde mi iPhone', 'No, gracias.\n\nObtener Outlook para Android', 'No me interesa.\n\nAviso legal: este mensaje es confidencial.', 'No, gracias.\nEnviado desde mi iPhone\n\nAna López\nTel. 910 000 000',
      'No, gracias.\n\nUn saludo,\nMarta\n\nEste mensaje es confidencial y va dirigido solo a su destinatario. Si no lo es usted, avise.',
      'No quiero más correos.', 'Basta ya de correos.', 'No me interesa en absoluto.', 'No necesitamos nada, gracias.', 'Quite mi dirección de su lista, por favor.',
      'Le agradecería que no me escribiera más.', 'No nos interesa ninguna web.', 'Déjenme en paz.', 'No me manden propaganda.', 'Estoy harto de estos correos, no quiero recibir ninguno.',
    ]) expect(pideBaja('Re: Su web', t), t).toBe(true);
    for (const t of [
      'No me escriban a este correo, escriban a ventas.', 'No me interesa el blog, pero sí la web.', 'No me interesa el alojamiento. ¿Cuánto cuesta solo el diseño?',
      'No me interesa de momento, quizá más adelante.', 'No, gracias, pero quiero preguntar el precio.', '¿Qué pasa si no me interesa?', 'Quiero la baja de un buzón.',
      'Quiero una web para mi bar. No quiero recibir pedidos por ella.',
      'No vuelvan a escribir a este correo. Escriban a info@bar.es', 'No quiero publicidad en mi web.', 'No quiero saber nada de diseño, hacedlo como veáis.',
      'Ya tenemos web, ¿cuánto cuesta renovarla?', 'Paso mañana por la oficina.',
      'No. Escribidme en marzo.',
      'No quiero más de una página, ¿qué precio tiene?', 'No necesitamos correo, pero la web sí.', 'No necesitamos nada más, publicadla.', 'Basta con una página para mí.',
      'Quitad mi dirección de la web.', 'Dejadme en paz hasta septiembre, que es temporada alta.', 'No quiero publicidad en la web, ¿la vuestra lleva?', 'No me interesa en absoluto la tienda, solo la web.',
      'No nos interesa la web de ejemplo así, cambiad las fotos y hablamos.', 'Les agradecería que no me llamaran antes de las diez.',
      'Me interesa.\n\nUn saludo\n\nAviso legal: si no es el destinatario, elimine este mensaje. Puede solicitar la baja de sus datos.',
    ]) expect(pideBaja('Re: Su web', t), t).toBe(false);
  });
});

describe('respuestas que no encajan solas', () => {
  it('una baja de una dirección desconocida no se cierra: queda hasta que se indica el negocio', async () => {
    oportunidad('lopez', 'presentada', { correo: 'bar.lopez@gmail.com' }, DIA);
    llega({ de: 'pepe.lopez@gmail.com', texto: 'Soy del Bar López. No me escribáis más.' });
    const r = (await pendientes()).find((x) => x.tipo === 'baja')!;
    expect(r).toMatchObject({ slug: null });
    expect(getCaptacionOportunidad('lopez')!.no_contactar).toBe(0);
    const detalle = await call('GET', `/api/captacion-admin/respuestas/${r.id}`, admin());
    expect(detalle.json.negocios).toContainEqual({ slug: 'lopez', nombre: 'Negocio lopez' });
    expect((await call('POST', `/api/captacion-admin/respuestas/${r.id}/negocio`, admin(), { slug: 'lopez' })).status).toBe(200);
    expect(getCaptacionOportunidad('lopez')).toMatchObject({ no_contactar: 1, estado: 'descartada' });
    expect(existeCaptacionBaja('correo', huellaBaja('correo', 'bar.lopez@gmail.com'))).toBe(true);
    expect((await pendientes()).some((x) => x.id === r.id)).toBe(false);
    // Ya asignada: no se cambia de negocio.
    expect((await call('POST', `/api/captacion-admin/respuestas/${r.id}/negocio`, admin(), { slug: 'lopez' })).status).toBe(409);
  });

  it('indicar el negocio de quien contesta desde otra dirección cuenta como respuesta y sigue pendiente', async () => {
    oportunidad('fonda', 'presentada', { correo: 'fonda.perez@gmail.com' }, DIA);
    llega({ de: 'juan.perez@gmail.com', texto: 'Soy de la Fonda Pérez, me interesa.' });
    const r = (await pendientes()).filter((x) => x.slug === null).at(-1)!;
    expect((await call('POST', `/api/captacion-admin/respuestas/${r.id}/negocio`, admin(), { slug: 'fonda' })).status).toBe(200);
    expect(getCaptacionOportunidad('fonda')!.respondio_at).not.toBeNull();
    expect((await pendientes()).find((x) => x.id === r.id)).toMatchObject({ tipo: 'respuesta', slug: 'fonda' });
    await call('POST', `/api/captacion/respuestas/${r.id}/atendida`, con(claveLee), {});
  });

  it('la baja escrita al buzón de soporte por un negocio con propuesta se registra y sigue pendiente', async () => {
    oportunidad('pie', 'presentada', {}, DIA);
    llega({ de: 'hola@pie.es', buzon: SOPORTE, texto: 'Buenos días:\n\nNo me escriban más.' });
    const r = (await pendientes()).find((x) => x.slug === 'pie')!;
    expect(r).toMatchObject({ uso: 'soporte', tipo: 'soporte' });
    expect(getCaptacionOportunidad('pie')!.no_contactar).toBe(1);
    await call('POST', `/api/captacion/respuestas/${r.id}/atendida`, con(claveLee), {});
  });

  it('«Borradme» da de baja al llegar y queda para una persona, porque también pide que se supriman sus datos', async () => {
    oportunidad('borradme', 'presentada', {}, DIA);
    llega({ de: 'hola@borradme.es', texto: 'Borradme.' });
    const r = (await pendientes()).find((x) => x.slug === 'borradme')!;
    expect(r).toMatchObject({ tipo: 'baja' });
    expect(negocioAll<Json>('SELECT ia_estado, ia_motivo FROM captacion_respuestas WHERE id = ?', r.id)).toEqual([{ ia_estado: 'a_mano', ia_motivo: 'datos' }]);
    expect(getCaptacionOportunidad('borradme')!.no_contactar).toBe(1);
    await call('POST', `/api/captacion/respuestas/${r.id}/atendida`, con(claveLee), {});
    negocioRun("DELETE FROM captacion_oportunidades WHERE slug = 'borradme'");
  });

  it('una ausencia sin Auto-Submitted no cuenta como respuesta', async () => {
    oportunidad('ausente', 'presentada', {}, DIA);
    llega({ de: 'hola@ausente.es', asunto: 'Respuesta automática: Su web', texto: 'Estaré fuera hasta el lunes.' });
    llega({ de: 'hola@ausente.es', asunto: 'Automatic reply: Su web', texto: 'Out of office.' });
    expect((await pendientes()).some((x) => x.slug === 'ausente')).toBe(false);
    expect(getCaptacionOportunidad('ausente')!.respondio_at).toBeNull();
  });

  it('un falso banco que pide confirmar datos va a «Spam», sin plazo; una petición de verdad sigue pendiente', async () => {
    const texto = 'Confirme sus datos o su cuenta quedará restringida. Puede ejercer sus derechos de protección de datos.';
    const malo = llega({ de: 'lauren@web.sendat.test', nombre: 'CaixaBank', buzon: SOPORTE, asunto: 'Aviso de seguridad', texto, refs: [] });
    const bueno = llega({ de: 'ana@otra.test', nombre: 'Ana Santander', buzon: SOPORTE, asunto: 'Mis datos', texto: 'Quiero que borréis mis datos personales.', refs: [] });
    await respuestasCaptacionTick();
    const fila = (id: string) => negocioAll<Json>('SELECT categoria, atendida_at, ia_motivo, tipo, uso FROM captacion_respuestas WHERE jmap_id = ?', id)[0];
    const [falso, real] = [fila(malo), fila(bueno)];
    expect(falso).toMatchObject({ categoria: 'spam', ia_motivo: null });
    expect(falso.atendida_at).not.toBeNull();
    expect(real).toMatchObject({ atendida_at: null, ia_motivo: 'datos' });
    // Fuera, para que no cuenten en el cierre de las propuestas, que se prueba después.
    jmap.correos = jmap.correos.filter((c) => c.id !== malo && c.id !== bueno);
    negocioRun('DELETE FROM captacion_respuestas WHERE jmap_id IN (?, ?)', malo, bueno);
  });
});

describe('correos automáticos', () => {
  const fila = (jmapId: string) => negocioAll<Json>('SELECT id, tipo, ia_motivo, atendida_at, enviada_at FROM captacion_respuestas WHERE jmap_id = ?', jmapId)[0];
  const propios: string[] = [];
  const nuevo = (c: Partial<CorreoFalso> & { de: string }) => {
    const id = llega({ asunto: 'Novedades', refs: [], ...c });
    propios.push(id);
    return id;
  };
  // Lo que queda pendiente aquí no cuenta en el cierre de las propuestas, que se prueba después.
  afterAll(() => {
    jmap.correos = jmap.correos.filter((c) => !propios.includes(c.id));
    for (const id of propios) negocioRun('DELETE FROM captacion_respuestas WHERE jmap_id = ?', id);
  });
  const AVISO = [
    '<!--[if !mso]><!-->',
    'Revisa tu cuenta. Consulta cómo tratamos tus datos personales en la política de privacidad.',
    '<!--<![endif]-->',
    'Has recibido este aviso para informarte de un cambio importante en tu cuenta.',
    '',
    'Has recibido este aviso para informarte de un cambio importante en tu cuenta.',
  ].join('\n');

  it('un aviso, un boletín o un correo ajeno van a «Automáticas», sin plazo ni respuesta', async () => {
    const aviso = nuevo({ de: 'noreply-accounts@avisos.example', asunto: 'Alerta de seguridad', texto: AVISO });
    const boletin = nuevo({ de: 'ofertas@proveedor.example', texto: 'Este mes, descuentos. Protección de datos: puede darse de baja.', cabeceras: { 'header:List-Unsubscribe': '<https://proveedor.example/baja>' } });
    const ajeno = nuevo({ de: 'comercial@agencia.example', asunto: 'Posicionamiento para su empresa', texto: 'Le ofrecemos salir el primero en el buscador.' });
    expect((await pendientes()).filter((r) => r.de?.endsWith('.example'))).toEqual([]);
    for (const id of [aviso, boletin, ajeno]) expect(fila(id)).toMatchObject({ tipo: 'automatica', ia_motivo: null, atendida_at: expect.any(Number) });
    const detalle = (await call('GET', `/api/captacion-admin/respuestas/${fila(aviso).id}`, admin())).json;
    expect(detalle).toMatchObject({ automatico: true, puedeEnviar: false });
    expect(detalle.correo.texto).not.toContain('<!--');
    expect(detalle.correo.texto.match(/cambio importante/g)).toHaveLength(1);
    const envio = await call('POST', `/api/captacion-admin/respuestas/${fila(aviso).id}/enviar`, admin(), { asunto: 'Re: Alerta', cuerpo: 'Hola' });
    expect(envio.status, envio.body).toBeGreaterThanOrEqual(400);
  });

  it('una solicitud de datos, una respuesta o quien pregunta por la propuesta siguen pendientes', async () => {
    const datos = nuevo({ de: 'persona@particular.example', asunto: 'Mis datos', texto: 'Quiero que borréis mis datos personales.' });
    const porAsunto = nuevo({ asunto: 'Re: Su web', de: 'otra@particular.example', refs: [], texto: 'No entiendo lo que me enviáis.' });
    const porReferencia = nuevo({ de: 'tercera@particular.example', texto: 'No entiendo lo que me enviáis.', refs: ['x@web.nubimio.test'] });
    const porPropuesta = nuevo({ de: 'cuarta@particular.example', asunto: 'Consulta', texto: 'He visto la propuesta. ¿Me llamáis?' });
    const lista = nuevo({ de: 'quinta@particular.example', asunto: 'Mis datos', texto: 'Solicito el acceso a mis datos personales.', cabeceras: { 'header:List-Id': '<grupo.particular.example>' } });
    const soporte = nuevo({ de: 'vecino@particular.example', buzon: SOPORTE, asunto: 'Precio', texto: 'Buenos días, ¿cuánto cuesta una web?' });
    await pendientes();
    expect(fila(datos)).toMatchObject({ tipo: 'sin_identificar', ia_motivo: 'datos', atendida_at: null });
    expect(fila(lista)).toMatchObject({ tipo: 'sin_identificar', ia_motivo: 'datos', atendida_at: null });
    for (const id of [porAsunto, porReferencia, porPropuesta]) expect(fila(id)).toMatchObject({ tipo: 'sin_identificar', atendida_at: null });
    expect(fila(soporte)).toMatchObject({ tipo: 'soporte', atendida_at: null });
  });

  it('un aviso de una administración no se aparta nunca: trae plazo', async () => {
    const captacion = nuevo({ de: 'noreply@notificaciones.seg-social.es', asunto: 'Notificación', texto: 'Tiene una notificación disponible.', auto: 'auto-generated' });
    const soporte = nuevo({ de: 'no-responder@correo.aepd.es', buzon: SOPORTE, asunto: 'Traslado', texto: 'Se le traslada una reclamación.', cabeceras: { 'header:Precedence:asText': 'bulk' } });
    await pendientes();
    expect(fila(captacion)).toMatchObject({ tipo: 'sin_identificar', atendida_at: null });
    expect(fila(soporte)).toMatchObject({ tipo: 'soporte', atendida_at: null });
  });

  it('el aviso de un proveedor queda pendiente sin plazo de datos, y su boletín no', async () => {
    const cobro = nuevo({ de: 'no-reply@notify.cloudflare.com', buzon: SOPORTE, asunto: 'Pago rechazado', texto: 'No se ha podido cobrar. Consulta cómo tratamos tus datos personales.' });
    const boletin = nuevo({ de: 'news@cloudflare.com', buzon: SOPORTE, texto: 'Novedades del mes.', cabeceras: { 'header:List-Unsubscribe': '<https://cloudflare.com/baja>' } });
    await pendientes();
    expect(fila(cobro)).toMatchObject({ tipo: 'soporte', ia_motivo: null, atendida_at: null });
    expect(fila(boletin)).toMatchObject({ tipo: 'automatica' });
  });

  it('en soporte, un boletín sale de pendientes y una devolución o lo que llega a privacidad@ se queda', async () => {
    const boletin = nuevo({ de: 'ofertas@proveedor.example', buzon: SOPORTE, texto: 'Aviso de privacidad y protección de datos.', cabeceras: { 'header:List-Unsubscribe': '<mailto:baja@proveedor.example>' } });
    const rebote = nuevo({ de: 'mailer-daemon@particular.example', buzon: SOPORTE, asunto: 'Undelivered Mail Returned to Sender', texto: 'No se ha podido entregar.' });
    const privacidad = nuevo({ de: 'no-reply@autoridad.example', buzon: SOPORTE, para: ['privacidad@nubimio.test'], texto: 'Le trasladamos una reclamación sobre datos personales.' });
    await pendientes();
    expect(fila(boletin)).toMatchObject({ tipo: 'automatica', ia_motivo: null });
    expect(fila(rebote)).toMatchObject({ tipo: 'soporte', atendida_at: null });
    expect(fila(privacidad)).toMatchObject({ tipo: 'soporte', ia_motivo: 'datos', atendida_at: null });
  });

  it('lo automático ya guardado se aparta una vez, sin borrarlo ni contestarlo, y se dice cuántos eran', async () => {
    const id = nuevo({ de: 'notifications@plataforma.example', asunto: 'Aviso', texto: 'Condiciones sobre tus datos personales.' });
    await pendientes();
    // Como lo dejaba la versión anterior.
    negocioRun("UPDATE captacion_respuestas SET tipo = 'sin_identificar', ia_motivo = 'datos', atendida_at = NULL WHERE jmap_id = ?", id);
    setSetting('captacion.automaticos_apartados.captacion', '');
    const antes = mw.calls.filter((p) => p.path === '/v1/send').length;
    await respuestasCaptacionTick();
    expect(fila(id)).toMatchObject({ tipo: 'automatica', ia_motivo: null, atendida_at: expect.any(Number), enviada_at: null });
    expect(listAlerts({ openOnly: true }).find((a) => a.dedupe_key === 'captacion:automaticos:captacion')?.title).toBe('1 correo automático apartado de Respuestas');
    expect(mw.calls.filter((p) => p.path === '/v1/send')).toHaveLength(antes);
  });
});

describe('correos nuestros', () => {
  it('de cualquier dirección de nuestro dominio, comprobada, no queda pendiente; sin comprobar o reenviado con datos, sí', async () => {
    const texto = 'Quiero que borréis mis datos personales.';
    const nuestro = llega({ de: 'eduardo@web.nubimio.test', buzon: SOPORTE, asunto: 'Prueba', texto, refs: [] });
    const falso = llega({ de: 'eduardo@nubimio.test', buzon: SOPORTE, asunto: 'Mis datos', texto, refs: [], dmarc: false });
    const reenviado = llega({ de: 'otra@nubimio.test', buzon: SOPORTE, asunto: 'Para ti', texto: `---------- Forwarded message ---------\n${texto}`, refs: [] });
    const parecido = llega({ de: 'ana@falsonubimio.test', buzon: SOPORTE, asunto: 'Mis datos', texto, refs: [] });
    const formulario = llega({ de: 'avisos@nubimio.test', buzon: SOPORTE, asunto: 'Solicitud desde la web', texto, refs: [], cabeceras: { replyTo: [{ email: 'ana@particular.example' }] as unknown as string } });
    await respuestasCaptacionTick();
    const fila = (id: string) => negocioAll<Json>('SELECT atendida_at, ia_motivo FROM captacion_respuestas WHERE jmap_id = ?', id)[0];
    expect(fila(nuestro).atendida_at).not.toBeNull();
    expect(fila(nuestro).ia_motivo).toBeNull();
    for (const [n, id] of Object.entries({ falso, reenviado, parecido, formulario })) expect(fila(id), n).toMatchObject({ atendida_at: null, ia_motivo: 'datos' });

    // La pasada única quita la marca a lo nuestro que ya estaba cerrado.
    negocioRun("UPDATE captacion_respuestas SET atendida_at = 1, ia_motivo = 'datos' WHERE jmap_id = ?", nuestro);
    setSetting('captacion.correos_de_casa2.soporte', '');
    await respuestasCaptacionTick();
    expect(fila(nuestro).ia_motivo).toBeNull();
    const ids = [nuestro, falso, reenviado, parecido, formulario];
    jmap.correos = jmap.correos.filter((c) => !ids.includes(c.id));
    negocioRun('DELETE FROM captacion_respuestas WHERE jmap_id IN (?, ?, ?, ?, ?)', ...ids);
  });

  it('uno enviado desde una dirección nuestra no queda pendiente, no abre plazo y no pasa por la IA', async () => {
    llega({ de: SOPORTE, buzon: SOPORTE, asunto: 'Prueba', texto: 'Quiero que borréis mis datos personales.' });
    await respuestasCaptacionTick();
    const f = negocioAll<Json>('SELECT tipo, atendida_at, ia_motivo FROM captacion_respuestas ORDER BY rowid DESC LIMIT 1')[0];
    expect(f).toMatchObject({ tipo: 'automatica', ia_motivo: null });
    expect(f.atendida_at).not.toBeNull();
  });
});

describe('cierre', () => {
  const atenderTodo = async () => {
    for (const r of await pendientes()) await call('POST', `/api/captacion/respuestas/${r.id}/atendida`, con(claveLee), {});
  };

  it('con el buzón sin leer o un correo sin identificar no se cierra ninguna', async () => {
    oportunidad('callado', 'presentada', {}, 61 * DIA);
    maqueta('callado');
    jmap.caido = true;
    await respuestasCaptacionTick();
    await cierreCaptacionTick();
    expect(estado('callado')).toBe('presentada');
    jmap.caido = false;
    await respuestasCaptacionTick();
    await cierreCaptacionTick();
    expect(estado('callado')).toBe('presentada');
    expect(docker.borrados).toEqual([]);
  });

  it('a los 60 días sin respuesta pasa a rechazada y se retira la maqueta; las demás siguen', async () => {
    await atenderTodo();
    oportunidad('reciente', 'presentada', {}, 59 * DIA);
    oportunidad('contesto', 'presentada', {}, 70 * DIA);
    await call('POST', '/api/captacion/oportunidades/contesto/respondio', con(claveLee), {});
    oportunidad('con-presupuesto', 'presentada', {}, 70 * DIA);
    await call('POST', '/api/captacion-admin/oportunidades/con-presupuesto/presupuesto', admin(), {});
    for (const s of ['reciente', 'contesto', 'con-presupuesto']) maqueta(s);
    docker.disponible = false;
    await cierreCaptacionTick();
    expect(estado('callado')).toBe('rechazada');
    expect(docker.borrados).toEqual([]);
    docker.disponible = true;
    await cierreCaptacionTick();
    expect(docker.borrados).toEqual(['maqueta-callado']);
    expect(['reciente', 'contesto', 'con-presupuesto'].map(estado)).toEqual(['presentada', 'presentada', 'presentada']);
  });

  it('rechazada a mano: su maqueta no se toca', async () => {
    oportunidad('a-mano', 'rechazada');
    maqueta('a-mano');
    await cierreCaptacionTick();
    expect(docker.borrados).toEqual([]);
  });

  it('con el presupuesto aceptado pasa a aceptada; la maqueta se retira solo con la web ya publicada', async () => {
    negocioRun("UPDATE quotes SET status = 'accepted' WHERE propuesta_slug = 'con-presupuesto'");
    await cierreCaptacionTick();
    expect(estado('con-presupuesto')).toBe('aceptada');
    expect(docker.borrados).toEqual([]);
    const web = createService(createProject('Web', 'web-cliente').id, 'Web', 'web', 'image', { image: 'nginx', port: 80, staticSite: {}, domains: [] }).id;
    negocioRun(
      `INSERT INTO altas_web (id, workspace_id, quote_id, propuesta_slug, negocio, modo, estado, servicio_id, token_hash, created_at, updated_at)
       VALUES ('alw_1', 'w', 'q', 'con-presupuesto', 'N', 'propio', 'publicando', ?, 'h', 1, 1)`,
      web,
    );
    await cierreCaptacionTick();
    expect(docker.borrados).toEqual([]);
    negocioRun("UPDATE altas_web SET estado = 'hecho' WHERE id = 'alw_1'");
    await cierreCaptacionTick();
    expect(docker.borrados).toEqual(['maqueta-con-presupuesto']);
    expect(getSetting('captacion.buzon.captacion')).not.toBeNull();
  });

  it('un negocio de baja: se cancela su presupuesto abierto y se retira su maqueta; la de un cliente, no', async () => {
    docker.borrados.length = 0;
    oportunidad('dijo-no', 'presentada', {}, DIA);
    maqueta('dijo-no');
    await call('POST', '/api/captacion-admin/oportunidades/dijo-no/presupuesto', admin(), {});
    negocioRun("UPDATE quotes SET status = 'sent', version = 1 WHERE propuesta_slug = 'dijo-no'");
    oportunidad('ya-cliente', 'presentada', {}, DIA);
    maqueta('ya-cliente');
    updateWorkspace(createWorkspaceRow('Ya cliente').id, { billing_email: 'Hola@ya-cliente.es' });
    for (const slug of ['dijo-no', 'ya-cliente']) await call('POST', '/api/captacion/bajas', con(claveLee), { slug });
    await cierreCaptacionTick();
    expect(docker.borrados).toEqual(['maqueta-dijo-no']);
    expect(negocioAll<Json>("SELECT status FROM quotes WHERE propuesta_slug = 'dijo-no'")).toEqual([{ status: 'cancelled' }]);
    negocioRun("DELETE FROM quotes WHERE propuesta_slug = 'dijo-no'");
    negocioRun("DELETE FROM captacion_oportunidades WHERE slug IN ('dijo-no', 'ya-cliente')");
  });

  it('embudo: cuenta por dónde ha pasado cada una y no enseña la ficha entera', async () => {
    const r = await call('GET', '/api/captacion-admin/embudo', admin());
    const pasos = Object.fromEntries(r.json.embudo.pasos.map((p: Json) => [p.id, p.total]));
    expect(pasos.captadas).toBe(r.json.oportunidades.length);
    expect(pasos).toMatchObject({ presupuesto: 7, aceptadas: 1, publicadas: 1 });
    expect(r.json.embudo.bajas).toBe(4);
    const o = Object.fromEntries(r.json.oportunidades.map((x: Json) => [x.slug, x]));
    expect(o.reciente).toMatchObject({ maquetaUrl: 'https://reciente.propuestas.nubimio.test', ofertaSugerida: 'pack', quote: null });
    expect(o.gmail).toMatchObject({ ofertaSugerida: 'correo', quote: { status: 'draft' } });
    expect(o['con-presupuesto'].alta).toEqual({ id: 'alw_1', estado: 'hecho' });
    expect(o.reciente.datos).toBeUndefined();
  });

  it('el buzón de clientes es opcional, y lo que llega a él se trata como soporte, aparte del general', async () => {
    const usos = async () => (await call('GET', '/api/captacion/respuestas', con(claveLee))).json.buzones.map((b: Json) => b.uso);
    expect(await usos()).toEqual(['captacion', 'soporte']);
    expect((await call('GET', '/api/captacion-admin/buzones', admin())).json.buzones.map((b: Json) => b.uso)).toEqual(['captacion', 'soporte', 'clientes', 'envio']);
    mw.mailboxes.push({ id: 'mbx_clientes', domainId: 'dom_n', domain: 'nubimio.test', localPart: 'clientes', email: 'clientes@nubimio.test', displayName: '', quotaMb: 1024, status: 'active', usedBytes: 0 });
    expect((await call('POST', '/api/captacion-admin/buzones/clientes/conectar', admin(), { buzon: 'clientes@nubimio.test' })).status).toBe(200);
    expect(await usos()).toEqual(['captacion', 'soporte', 'clientes']);
    // De un cliente: hasta que se atienda, no se le cobra con la tarjeta guardada.
    const cuenta = createWorkspaceRow('Ana cliente', { billing_email: 'Ana@Cliente.es' }).id;
    expect(correoSinAtender(cuenta)).toBe(false);
    // El mismo identificador en dos buzones son dos mensajes.
    const id = llega({ de: 'ana@cliente.es', buzon: SOPORTE, texto: 'Una consulta.' });
    llega({ id, de: 'ana@cliente.es', buzon: 'clientes@nubimio.test', asunto: 'baja', texto: 'Quiero la baja de un buzón', para: ['web@nubimio.test'] });
    const r = (await pendientes()).filter((x) => x.slug === null && x.tipo === 'soporte');
    expect(r.map((x) => x.uso).sort()).toEqual(['clientes', 'soporte']);
    expect(correoSinAtender(cuenta)).toBe(true);
    expect(existeCaptacionBaja('correo', huellaBaja('correo', 'ana@cliente.es'))).toBe(false);
    for (const x of r) await call('POST', `/api/captacion/respuestas/${x.id}/atendida`, con(claveLee), {});
    expect(correoSinAtender(cuenta)).toBe(false);
  });

  it('la copia en el buzón general de la respuesta de un negocio no se cuenta dos veces', async () => {
    mw.domains.push({ id: 'dom_w', clientId: 'cli_n', domain: 'web.nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
    mw.mailboxes.push({ id: 'mbx_w', domainId: 'dom_w', domain: 'web.nubimio.test', localPart: 'respuestas', email: 'respuestas@web.nubimio.test', displayName: '', quotaMb: 1024, status: 'active', usedBytes: 0 });
    expect((await call('POST', '/api/captacion-admin/buzones/captacion/conectar', admin(), { buzon: 'respuestas@web.nubimio.test' })).status).toBe(200);
    oportunidad('copia', 'presentada', {}, DIA);
    const suyas = async () => (await pendientes()).filter((x) => x.slug === 'copia').map((x) => x.uso).sort();
    const para = ['propuestas@web.nubimio.test'];
    llega({ de: 'hola@copia.es', buzon: 'respuestas@web.nubimio.test', para, mensaje: 'copia-1' });
    llega({ de: 'hola@copia.es', buzon: SOPORTE, para, mensaje: 'copia-1' });
    expect(await suyas()).toEqual(['captacion']);
    // Dirigido también al buzón general, o a él solo: es un mensaje suyo.
    llega({ de: 'hola@copia.es', buzon: SOPORTE, para: [...para, SOPORTE] });
    llega({ de: 'hola@copia.es', buzon: SOPORTE });
    expect(await suyas()).toEqual(['captacion', 'soporte', 'soporte']);
    // Con ese dominio en el «Para», pero sin que haya llegado a captación: una queja a abuse@ no se da por atendida.
    llega({ de: 'abuse@proveedor.example', buzon: SOPORTE, para: ['abuse@web.nubimio.test'], asunto: 'Abuse report', texto: 'Feedback-Type: abuse' });
    expect((await pendientes()).filter((x) => x.uso === 'soporte' && x.slug === null)).toHaveLength(1);
    expect(paradasVivas(Date.now()).map((p) => p.causa)).toContain('queja');
    // Sin poder leer el de captación, nada se da por copia.
    await call('DELETE', '/api/captacion-admin/buzones/captacion', admin());
    llega({ de: 'hola@copia.es', buzon: SOPORTE, para });
    expect(await suyas()).toEqual(['captacion', 'soporte', 'soporte', 'soporte']);
  });

  it('quitar un buzón revoca su contraseña', async () => {
    const r = await call('DELETE', '/api/captacion-admin/buzones/soporte', admin());
    expect(r.json.sinRevocar).toEqual([]);
    expect(mw.appPasswords.filter((a) => a.mailboxId === 'mbx_soporte' && !a.revokedAt)).toHaveLength(0);
  });
});


describe('continuidad de las propuestas comerciales', () => {
  it('una baja conserva la historia, cierra el borrador y no entrega ni vuelve a preparar propuestas', async () => {
    oportunidad('ciclo-borrador', 'presentada');
    oportunidad('ciclo-previo', 'presentada');
    oportunidad('ciclo-contrato', 'presentada');
    const crear = (slug: string) => call('POST', `/api/captacion-admin/oportunidades/${slug}/presupuesto`, admin(), {});
    const borrador = await crear('ciclo-borrador');
    const previo = await crear('ciclo-previo');
    const contrato = await crear('ciclo-contrato');
    expect(contrato.status).toBe(201);
    const contratoId = contrato.json.quote.id;
    negocioRun("UPDATE quotes SET status = 'accepted' WHERE id = ?", contratoId);
    expect((await call('POST', '/api/captacion/bajas', admin(), { slug: 'ciclo-contrato' })).status).toBe(200);
    const historico = await crear('ciclo-contrato');
    expect(historico.status).toBe(200);
    expect(historico.json.quote.id).toBe(contratoId);
    expect(borrador.status).toBe(201);
    expect(previo.status).toBe(201);
    const id = borrador.json.quote.id;
    const previoId = previo.json.quote.id;
    registrarEnvio(getQuote(previoId)!, { automatico: true }, 'prueba');
    const antes = getQuote(previoId)!;
    expect(antes.envio_pendiente).toBeGreaterThan(0);
    for (const slug of ['ciclo-borrador', 'ciclo-previo']) {
      expect((await call('POST', '/api/captacion/bajas', admin(), { slug })).status).toBe(200);
      expect((await crear(slug)).json.code).toBe('baja');
    }
    const denegada = await call('POST', `/api/quotes/${id}/send`, admin(), { sendEmail: false });
    expect(denegada.status, denegada.body).toBe(409);
    expect(denegada.json.code).toBe('baja');
    expect(getQuote(id)!.version).toBe(0);
    expect((await reenviarPresupuesto(getQuote(previoId)!)).ok).toBe(false);
    await enviarPresupuestoPendiente(previoId);
    expect(getQuote(previoId)!.envio_pendiente).toBe(0);
    expect(getQuote(previoId)!.version).toBe(antes.version);
    await cierreCaptacionTick();
    expect(getQuote(id)!.status).toBe('cancelled');
    expect(getQuote(previoId)!.status).toBe('cancelled');
    expect(getQuote(contratoId)!.status).toBe('accepted');
    expect(negocioAll('SELECT version FROM quote_versions WHERE quote_id = ?', previoId)).toEqual([{ version: antes.version }]);
    // Repetir la pasada no elimina el borrador ni el historial del presupuesto previo.
    await cierreCaptacionTick();
    expect(getQuote(id)).toBeTruthy();
    expect(getQuote(previoId)).toBeTruthy();
  });
});
