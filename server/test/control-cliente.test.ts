/**
 * El control del cliente sobre lo suyo (`routes/portalcontrol.ts`) y su clave de
 * alojamiento (`routes/alojamiento.ts`): qué puede hacer, qué no, y que nunca
 * alcanza nada de otra cuenta ni de la plataforma.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const falso = vi.hoisted(() => ({
  correos: [] as any[],
  avisos: [] as any[],
  smtp: true,
  codigo: null as string | null,
  fallo: null as string | null,
  reinicios: [] as string[],
  resultado: { estado: 'hecha' } as any,
  registro: [] as { cursor: string | null; line: string }[],
  contenedor: '',
}));
vi.mock('../src/brandmail', async (o) => ({
  ...(await o<object>()),
  canSendMail: () => falso.smtp,
  sendBrandMail: async (m: any) => (falso.correos.push(m), { ok: true }),
  notifyAdmin: async (n: any) => (falso.avisos.push(n), true),
}));
vi.mock('../src/registrador', async (o) => {
  const real = await o<typeof import('../src/registrador')>();
  return {
    ...real,
    ajustarDnssec: async () => 'quitando',
    obtenerCodigoTraslado: async () => {
      if (falso.fallo) throw new real.RegistradorError(falso.fallo, 'red', true);
      return { codigo: falso.codigo, motivo: falso.codigo ? 'ok' : 'manual_cloudflare' };
    },
  };
});
vi.mock('../src/routes/services', async (o) => ({
  ...(await o<object>()),
  accionManual: async (_req: unknown, _p: unknown, s: { id: string }) => (falso.reinicios.push(s.id), falso.resultado),
}));
vi.mock('../src/docker/client', async (o) => ({ ...(await o<object>()), dockerAvailable: async () => true }));
vi.mock('../src/docker/containers', async (o) => ({
  ...(await o<object>()),
  fetchLogsBefore: async (nombre: string) => ((falso.contenedor = nombre), { lines: falso.registro, hasMore: false }),
}));

import { MAX_CLAVES_ALOJAMIENTO, RUTAS_ALOJAMIENTO } from '../src/alojamientoauth';
import { buildApp } from '../src/app';
import { savePortalSettings } from '../src/brandmail';
import { pedirCodigoTraslado } from '../src/codigotraslado';
import { COMENTARIO_CLIENTE } from '../src/cloudflare';
import { CLOUDFLARE_SETTING } from '../src/cloudflareconfig';
import { guardarSecreto } from '../src/ajustessecretos';
import { closeDb, createDeployment, createProject, createService, createUser, createWorkspaceRow, deleteUser, getWorkspace, initDb, listAudit, negocioAll, negocioRun, revocarCredencialesDeUsuario, setEnv, updateDeployment, updateWorkspace } from '../src/db';
import type { ServiceRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword } from '../src/util';
import { cf, cloudflareFetch, registro, reiniciarCloudflare, zona } from './cloudflarefake';

const SO = { 'sec-fetch-site': 'same-origin' };
const TOKEN = 'token-de-cloudflare-de-prueba-0001';
let app: FastifyInstance;
let clavePortal = '';
let admin: Record<string, string>;
let wsA: WorkspaceRow;
let wsB: WorkspaceRow;
let ownerA: UserRow;
let ownerB: UserRow;
let web: ServiceRow;
let base: ServiceRow;
let webB: ServiceRow;

async function pedir(method: any, url: string, headers: Record<string, string>, payload?: object) {
  const r = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, json: r.json() as any, raw: r.body, headers: r.headers };
}
const comoA = () => ({ authorization: `Bearer ${clavePortal}`, 'x-portal-user': ownerA.id });
const A = (path: string) => `/api/portal/accounts/${wsA.id}${path}`;
const conClave = (secreto: string) => ({ authorization: `Bearer ${secreto}` });
const auditoria = () => JSON.stringify(listAudit({ limit: 500 }));
const nuevaClave = async (o: object = {}) => (await pedir('POST', A('/claves-alojamiento'), comoA(), { nombre: 'programa', ...o })).json as { secreto: string; clave: any };

function dominio(id: string, ws: WorkspaceRow, nombre: string, extra: Record<string, unknown> = {}): void {
  const fila = { id, dominio: nombre, workspace_id: ws.id, registrador: 'dondominio', estado: 'hecho', moneda: 'EUR', dnssec_estado: 'activo', created_at: 1, updated_at: 1, ...extra };
  const k = Object.keys(fila);
  negocioRun(`INSERT INTO registros_dominio (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`, ...(Object.values(fila) as any[]));
}

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', async (entrada: any, init?: any) => {
    const url = new URL(String(entrada?.url ?? entrada));
    return url.hostname === 'api.cloudflare.com' ? cloudflareFetch(url, init) : new Response('{}', { status: 404 });
  });
  createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  wsA = createWorkspaceRow('Taller Alfa');
  wsB = createWorkspaceRow('Bar Beta');
  ownerA = createUser('duena@correo-alfa.test', hashPassword('secreto123'), 'owner', wsA.id);
  ownerB = createUser('dueno@correo-beta.test', hashPassword('secreto123'), 'owner', wsB.id);
  const pA = createProject('Web Alfa', 'web-alfa', null, wsA.id);
  const pB = createProject('Web Beta', 'web-beta', null, wsB.id);
  web = createService(pA.id, 'Web', 'web', 'git', { repoUrl: 'https://github.com/x/y', branch: 'main', port: 3000, domains: ['tienda.alfa.es'] } as any);
  base = createService(pA.id, 'Datos', 'datos', 'database', { template: 'postgres', version: '16' } as any);
  webB = createService(pB.id, 'Web', 'web', 'git', { repoUrl: 'https://github.com/x/z', branch: 'main', port: 3000, domains: [] } as any);
  setEnv(web.id, { CLAVE_INTERNA: 'valor-muy-secreto-123' });
  const d = createDeployment(web.id, 'manual');
  updateDeployment(d.id, { status: 'success', finished_at: Date.now() });
  dominio('dom_a', wsA, 'alfa.es');
  dominio('dom_b', wsB, 'beta.es');
  dominio('dom_sub', wsA, 'fuera.com', { registrador: 'cloudflare', dnssec_estado: 'quitado' });
  guardarSecreto(CLOUDFLARE_SETTING.token, TOKEN);
  app = buildApp();
  await app.ready();
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: SO, payload: { email: 'admin@test.local', password: 'secreto123' } });
  admin = { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...SO };
  clavePortal = (await pedir('POST', '/api/portal-admin/keys', admin, { name: 'web' })).json.key;
});

afterAll(async () => {
  await app.close();
  closeDb();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  Object.assign(falso, { correos: [], avisos: [], smtp: true, codigo: null, fallo: null, reinicios: [], resultado: { estado: 'hecha' }, registro: [], contenedor: '' });
  negocioRun('DELETE FROM alojamiento_keys');
  savePortalSettings({ selfService: { hosting: true, domains: true } });
});

describe('su alojamiento', () => {
  it('ve sus servicios sin nada interno y ninguno de otra cuenta', async () => {
    const r = await pedir('GET', A('/servicios'), comoA());
    expect(r.status, r.raw).toBe(200);
    expect(r.json.servicios.map((s: any) => [s.nombre, s.clase, s.gestionable])).toEqual([
      ['Web', 'web', true],
      ['Datos', 'database', false],
    ]);
    expect(r.raw).not.toMatch(/skyway-|github|CLAVE_INTERNA|valor-muy-secreto|Beta/);
  });

  it('reinicia su web y queda escrito quién ha sido', async () => {
    const r = await pedir('POST', A(`/servicios/${web.id}/reiniciar`), comoA());
    expect(r.status, r.raw).toBe(200);
    expect(falso.reinicios).toEqual([web.id]);
    expect(auditoria()).toContain('portal_service_restarted');
    const actividad = await pedir('GET', A('/activity'), comoA());
    expect(actividad.raw).toContain('Servicio reiniciado');
  });

  it('ni una base de datos, ni un servicio de otra cuenta, ni con la cuenta suspendida', async () => {
    expect((await pedir('POST', A(`/servicios/${base.id}/reiniciar`), comoA())).json.code).toBe('database_not_allowed');
    expect((await pedir('GET', A(`/servicios/${base.id}/registro`), comoA())).json.code).toBe('database_not_allowed');
    expect((await pedir('POST', A(`/servicios/${webB.id}/reiniciar`), comoA())).status).toBe(404);
    expect((await pedir('GET', A(`/servicios/${webB.id}/registro`), comoA())).status).toBe(404);
    updateWorkspace(wsA.id, { status: 'suspended' });
    expect((await pedir('POST', A(`/servicios/${web.id}/reiniciar`), comoA())).json.code).toBe('account_suspended');
    updateWorkspace(wsA.id, { status: 'active' });
    expect(falso.reinicios).toEqual([]);
  });

  it('mientras se publica una versión no se reinicia', async () => {
    const d = createDeployment(web.id, 'manual');
    updateDeployment(d.id, { status: 'building' });
    const s = (await pedir('GET', A('/servicios'), comoA())).json.servicios[0];
    expect(s).toMatchObject({ estado: 'publicando', gestionable: false });
    updateDeployment(d.id, { status: 'success', finished_at: Date.now() });
  });

  it('un fallo de Docker no enseña el nombre del contenedor', async () => {
    falso.resultado = { estado: 'fallo', error: 'No such container: skyway-web-alfa-web' };
    const r = await pedir('POST', A(`/servicios/${web.id}/reiniciar`), comoA());
    expect(r.status).toBe(502);
    expect(r.raw).not.toContain('skyway-');
  });

  it('el registro sale sin secretos ni datos de los visitantes', async () => {
    falso.registro = [
      { cursor: '2026-12-25T10:00:00.000000000Z', line: 'arranca con valor-muy-secreto-123' },
      { cursor: '2026-12-25T10:00:01.000000000Z', line: 'pedido de ana@gmail.com desde 88.12.3.4, tel. 612345678' },
      { cursor: '2026-12-25T10:00:02.000000000Z', line: `${'x'.repeat(1995)}valor-muy-secreto-123` },
    ];
    const r = await pedir('GET', A(`/servicios/${web.id}/registro`), comoA());
    expect(r.status, r.raw).toBe(200);
    expect(falso.contenedor).toContain('web-alfa');
    expect(r.json.lineas).toHaveLength(3);
    expect(r.json.lineas[0].at).toBe(Date.parse('2026-12-25T10:00:00Z'));
    expect(r.raw).not.toMatch(/valor|ana@|88\.12|612345678/);
  });

  it('la administración puede desactivarlo: solo queda consultar y revocar', async () => {
    const { clave } = await nuevaClave();
    savePortalSettings({ selfService: { hosting: false } });
    expect((await pedir('GET', A('/servicios'), comoA())).json.gestion).toBe(false);
    for (const [m, url, b] of [
      ['POST', `/servicios/${web.id}/reiniciar`, undefined],
      ['GET', `/servicios/${web.id}/registro`, undefined],
      ['POST', '/claves-alojamiento', { nombre: 'x' }],
      ['POST', `/claves-alojamiento/${clave.id}/renovar`, undefined],
    ] as const) {
      expect((await pedir(m, A(url), comoA(), b)).json.code, url).toBe('self_service_disabled');
    }
    expect((await pedir('DELETE', A(`/claves-alojamiento/${clave.id}`), comoA())).status).toBe(200);
  });
});

describe('clave de alojamiento', () => {
  it('el secreto sale una vez: ni en la lista, ni en la base, ni en la auditoría, ni en el correo', async () => {
    const { secreto, clave } = await nuevaClave({ reiniciar: true, dias: 30 });
    expect(secreto).toMatch(/^skl_[0-9a-f]{48}$/);
    expect(clave).toMatchObject({ nombre: 'programa', reiniciar: true, estado: 'active' });
    expect(falso.correos.map((c) => c.to)).toEqual([ownerA.email]);
    const lista = await pedir('GET', A('/claves-alojamiento'), comoA());
    for (const texto of [lista.raw, auditoria(), JSON.stringify(falso.correos), JSON.stringify(negocioAll('SELECT * FROM alojamiento_keys'))]) expect(texto).not.toContain(secreto);
  });

  it('solo ve y reinicia lo de su cuenta', async () => {
    const { secreto } = await nuevaClave({ reiniciar: true });
    const r = await pedir('GET', '/api/alojamiento/servicios', conClave(secreto));
    expect(r.json.servicios.map((s: any) => s.id)).toEqual([web.id, base.id]);
    expect((await pedir('POST', `/api/alojamiento/servicios/${webB.id}/reiniciar`, conClave(secreto))).status).toBe(404);
    expect((await pedir('POST', `/api/alojamiento/servicios/${base.id}/reiniciar`, conClave(secreto))).status).toBe(409);
    expect((await pedir('POST', `/api/alojamiento/servicios/${web.id}/reiniciar`, conClave(secreto))).status).toBe(200);
    expect(falso.reinicios).toEqual([web.id]);
  });

  it('sin su permiso no reinicia', async () => {
    const { secreto } = await nuevaClave();
    expect((await pedir('POST', `/api/alojamiento/servicios/${web.id}/reiniciar`, conClave(secreto))).json.code).toBe('alojamiento_read_only');
    expect(falso.reinicios).toEqual([]);
  });

  it('no abre ninguna otra ruta, tampoco con la sesión de un administrador al lado', async () => {
    const { secreto } = await nuevaClave({ reiniciar: true });
    expect([...RUTAS_ALOJAMIENTO]).toEqual(['GET /api/alojamiento/servicios', 'POST /api/alojamiento/servicios/:id/reiniciar']);
    for (const [m, url] of [['GET', '/api/projects'], ['GET', `/api/services/${web.id}`], ['GET', '/api/auth/me'], ['POST', `/api/services/${web.id}/restart`], ['GET', A('/servicios')], ['GET', '/api/agentes/servicios']] as const) {
      const r = await pedir(m, url, { ...admin, ...conClave(secreto) });
      expect([401, 403], url).toContain(r.status);
    }
    // Y sus rutas no las abre nadie más.
    for (const h of [admin, comoA(), {}]) expect((await pedir('GET', '/api/alojamiento/servicios', h as any)).status).toBe(401);
  });

  it('renovarla corta la anterior en el momento', async () => {
    const { secreto, clave } = await nuevaClave({ dias: 30 });
    const r = await pedir('POST', A(`/claves-alojamiento/${clave.id}/renovar`), comoA());
    expect(r.status, r.raw).toBe(200);
    expect(r.json.secreto).not.toBe(secreto);
    expect((await pedir('GET', '/api/alojamiento/servicios', conClave(secreto))).status).toBe(401);
    expect((await pedir('GET', '/api/alojamiento/servicios', conClave(r.json.secreto))).status).toBe(200);
    expect(Math.round((r.json.clave.caduca - Date.now()) / 86_400_000)).toBe(30);
    expect((await pedir('GET', A('/claves-alojamiento'), comoA())).json.claves).toHaveLength(1);
  });

  it('revocada, caducada o sin la persona que la creó, deja de valer', async () => {
    const a = await nuevaClave();
    await pedir('DELETE', A(`/claves-alojamiento/${a.clave.id}`), comoA());
    expect((await pedir('GET', '/api/alojamiento/servicios', conClave(a.secreto))).status).toBe(401);
    expect((await pedir('POST', A(`/claves-alojamiento/${a.clave.id}/renovar`), comoA())).json.code).toBe('hosting_key_inactive');
    const b = await nuevaClave();
    negocioRun('UPDATE alojamiento_keys SET expires_at = ? WHERE id = ?', Date.now() - 1, b.clave.id);
    expect((await pedir('GET', '/api/alojamiento/servicios', conClave(b.secreto))).status).toBe(401);
    const socio = createUser('socio@correo-alfa.test', hashPassword('secreto123'), 'owner', wsA.id);
    const c = (await pedir('POST', A('/claves-alojamiento'), { ...comoA(), 'x-portal-user': socio.id }, { nombre: 'del socio' })).json;
    negocioRun("UPDATE users SET role = 'member' WHERE id = ?", socio.id);
    expect((await pedir('GET', '/api/alojamiento/servicios', conClave(c.secreto))).status).toBe(401);
    deleteUser(socio.id);
    expect(negocioAll('SELECT id FROM alojamiento_keys WHERE id = ?', c.clave.id)).toEqual([]);
  });

  it('al recuperar la cuenta, las claves de quien la recupera dejan de valer', async () => {
    const c = await nuevaClave();
    expect((await pedir('GET', '/api/alojamiento/servicios', conClave(c.secreto))).status).toBe(200);
    revocarCredencialesDeUsuario(ownerA.id);
    expect((await pedir('GET', '/api/alojamiento/servicios', conClave(c.secreto))).status).toBe(401);
  });

  it('un máximo por cuenta, y la de otra cuenta no existe', async () => {
    const primera = await nuevaClave();
    for (let i = 1; i < MAX_CLAVES_ALOJAMIENTO; i++) await nuevaClave();
    expect((await pedir('POST', A('/claves-alojamiento'), comoA(), { nombre: 'otra' })).json.code).toBe('hosting_key_limit');
    const deB = { authorization: `Bearer ${clavePortal}`, 'x-portal-user': ownerB.id };
    const B = `/api/portal/accounts/${wsB.id}/claves-alojamiento/${primera.clave.id}`;
    expect((await pedir('DELETE', B, deB)).status).toBe(404);
    expect((await pedir('POST', `${B}/renovar`, deB)).status).toBe(404);
    expect((await pedir('GET', '/api/alojamiento/servicios', conClave(primera.secreto))).status).toBe(200);
  });
});

describe('llevarse el dominio', () => {
  const pide = (id: string, confirmar: string) => pedir('POST', A(`/dominios/${id}/codigo-traslado`), comoA(), { confirmar });

  it('el código va por correo al titular y no sale en la respuesta', async () => {
    falso.codigo = 'ES-CODIGO-1';
    const r = await pide('dom_a', 'ALFA.es');
    expect(r.status, r.raw).toBe(200);
    expect(r.json).toEqual({ estado: 'enviado', correo: 'd••@correo-alfa.test' });
    expect(falso.correos).toHaveLength(1);
    expect(falso.correos[0].to).toBe(ownerA.email);
    expect(falso.correos[0].details).toContainEqual({ label: 'Código', value: 'ES-CODIGO-1' });
    // Tenía DNSSEC: se retira y se le dice cuánto esperar.
    expect(JSON.stringify(falso.correos[0].paragraphs)).toContain('48 horas');
    expect(auditoria()).not.toContain('ES-CODIGO-1');
  });

  it('con una sesión robada no se llevan el dominio: ni por el correo de facturación ni por un buzón de la cuenta', async () => {
    falso.codigo = 'ES-CODIGO-3';
    updateWorkspace(wsA.id, { billing_email: 'ladron@fuera.test' });
    const socio = createUser('socio@correo-gamma.test', hashPassword('secreto123'), 'owner', wsA.id);
    expect((await pide('dom_a', 'alfa.es')).json).toEqual({ estado: 'enviado', correo: 'd••@correo-alfa.test' });
    expect(falso.correos.map((m) => m.to).sort()).toEqual([ownerA.email, socio.email].sort());
    expect(JSON.stringify(falso.correos.find((m) => m.to === socio.email))).not.toContain('ES-CODIGO-3');
    // El acceso es un buzón de su propio dominio: lo comprueba una persona.
    falso.correos.length = 0;
    negocioRun("UPDATE users SET email = 'info@alfa.es' WHERE id = ?", ownerA.id);
    expect((await pide('dom_a', 'alfa.es')).json).toEqual({ estado: 'en_preparacion' });
    expect(JSON.stringify(falso.correos)).not.toContain('ES-CODIGO-3');
    expect(falso.correos).toHaveLength(2);
    expect(JSON.stringify(falso.avisos)).not.toMatch(/ladron|ES-CODIGO-3/);
    // Ni en uno de otra empresa con el DNS aquí, que se cambia desde la misma sesión.
    negocioRun("UPDATE users SET email = 'info@conectado.net' WHERE id = ?", ownerA.id);
    negocioRun(
      `INSERT INTO altas_web (id, workspace_id, quote_id, negocio, modo, estado, dominio, token_hash, mail_domain_id, servidores_at, created_at, updated_at)
       VALUES ('alta_con', ?, 'q_con', 'Alfa', 'propio', 'hecho', 'conectado.net', 'hash_con', 'md_con', 1, 1, 1)`, wsA.id);
    expect(await pedirCodigoTraslado(getWorkspace(wsA.id)!, 'dom_a')).toEqual({ estado: 'en_preparacion' });
    negocioRun("DELETE FROM altas_web WHERE id = 'alta_con'");
    negocioRun('UPDATE users SET email = ? WHERE id = ?', ownerA.email, ownerA.id);
    updateWorkspace(wsA.id, { billing_email: null });
    deleteUser(socio.id);
  });

  it('ni una deuda, ni la cuenta suspendida, ni el autoservicio apagado lo retienen', async () => {
    falso.codigo = 'ES-CODIGO-2';
    updateWorkspace(wsA.id, { status: 'suspended' });
    savePortalSettings({ selfService: { domains: false } });
    negocioRun("UPDATE registros_dominio SET dominio = 'alfa2.es' WHERE id = 'dom_sub'");
    expect((await pide('dom_sub', 'alfa2.es')).json.estado).toBe('enviado');
    negocioRun("UPDATE registros_dominio SET dominio = 'fuera.com' WHERE id = 'dom_sub'");
    updateWorkspace(wsA.id, { status: 'active' });
  });

  it('si el registrador no lo da, avisa a la administración y lo dice', async () => {
    const r = await pide('dom_sub', 'fuera.com');
    expect(r.json).toEqual({ estado: 'en_preparacion' });
    expect(falso.correos.map((m) => [m.kind, m.to])).toEqual([['domain_transfer_code_notice', ownerA.email]]);
    expect(falso.avisos).toHaveLength(1);
    falso.fallo = 'sin conexión';
    expect((await pide('dom_sub', 'fuera.com')).json).toEqual({ estado: 'en_preparacion' });
  });

  it('pide confirmar, y el de otra cuenta no existe', async () => {
    expect((await pide('dom_a', 'otro.es')).json.code).toBe('confirm_mismatch');
    expect((await pide('dom_b', 'beta.es')).status).toBe(404);
    expect(falso.correos).toEqual([]);
  });
});

describe('cuándo caducan sus dominios', () => {
  it('la fecha del registrador, solo en su cuenta, y sin ella no se dice ninguna', async () => {
    const caduca = Date.UTC(2027, 4, 1);
    negocioRun("UPDATE registros_dominio SET expira_at = ? WHERE id = 'dom_a'", caduca);
    const lista = (await pedir('GET', A('/dominios'), comoA())).json.dominios as { id: string; caduca?: number }[];
    expect(lista.find((d) => d.id === 'dom_a')?.caduca).toBe(caduca);
    negocioRun("UPDATE registros_dominio SET expira_at = NULL WHERE id = 'dom_a'");
    const otra = (await pedir('GET', A('/dominios'), comoA())).json.dominios as { id: string }[];
    expect(otra.find((d) => d.id === 'dom_a')).not.toHaveProperty('caduca');
    expect(otra.some((d) => d.id === 'dom_b')).toBe(false);
  });
});

describe('sus registros DNS', () => {
  const dns = (id = 'dom_a') => A(`/dominios/${id}/dns`);
  const crear = (b: object, id?: string) => pedir('POST', dns(id), comoA(), b);
  let suya: ReturnType<typeof zona>;

  beforeEach(() => {
    reiniciarCloudflare();
    suya = zona('alfa.es');
    const ajena = zona('beta.es');
    cf.tokens.set(TOKEN, { kind: 'user', status: 'active', zoneIds: [suya.id, ajena.id] } as any);
    registro(suya, { type: 'A', name: 'alfa.es', content: '203.0.113.9', comment: 'Skyway' });
    registro(suya, { type: 'CNAME', name: 'shop.alfa.es', content: 'alfa.es', comment: 'Skyway' });
    registro(suya, { type: 'TXT', name: 'alfa.es', content: '"v=spf1 -all"', comment: 'Mailway' });
  });

  it('añade un registro y lo elimina; los de la plataforma, no', async () => {
    const r = await crear({ tipo: 'TXT', valor: 'google-site-verification=abc' });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.registro).toMatchObject({ tipo: 'TXT', nombre: '@', valor: 'google-site-verification=abc', propio: true });
    expect(cf.records.at(-1)).toMatchObject({ comment: COMENTARIO_CLIENTE, proxied: false });
    const lista = (await pedir('GET', dns(), comoA())).json;
    expect(lista.disponible).toBe(true);
    expect(lista.registros.map((x: any) => x.propio)).toEqual([true, false, false, false]);
    expect(lista.registros.find((x: any) => x.valor.startsWith('v=spf1')).valor).toBe('v=spf1 -all');
    for (const x of lista.registros) {
      const d = await pedir('DELETE', `${dns()}/${x.id}`, comoA());
      expect(d.status, `${x.tipo} ${x.nombre}`).toBe(x.propio ? 200 : 409);
    }
    expect(cf.records).toHaveLength(3);
  });

  it('no pisa la web, el correo ni otro registro', async () => {
    for (const b of [
      { tipo: 'A', nombre: '@', valor: '8.8.8.8' },
      { tipo: 'MX', nombre: 'alfa.es', valor: 'mx.otro.com' },
      { tipo: 'TXT', nombre: '@', valor: 'v=spf1 include:otro.com ~all' },
      { tipo: 'TXT', nombre: '@', valor: '"V=SPF1 -all"' },
      { tipo: 'TXT', nombre: '_dmarc', valor: 'v=DMARC1; p=none' },
      { tipo: 'CNAME', nombre: 'www', valor: 'otro.com' },
      { tipo: 'CNAME', nombre: 'WWW.alfa.es.', valor: 'otro.com' },
      { tipo: 'A', nombre: 'shop', valor: '8.8.8.8' },
      { tipo: 'TXT', nombre: 'shop', valor: 'x' },
      // Publicada en la plataforma aunque aún no tenga registro.
      { tipo: 'A', nombre: 'tienda', valor: '8.8.8.8' },
    ]) {
      expect((await crear(b)).status, JSON.stringify(b)).toBe(409);
    }
    expect(cf.records).toHaveLength(3);
  });

  it('rechaza lo que no vale', async () => {
    for (const b of [
      { tipo: 'NS', nombre: 'x', valor: 'ns.otro.com' },
      { tipo: 'A', nombre: 'x', valor: '127.0.0.1' },
      { tipo: 'A', nombre: 'x', valor: '10.0.0.4' },
      { tipo: 'AAAA', nombre: 'x', valor: '::1' },
      { tipo: 'CNAME', nombre: 'x', valor: '8.8.8.8' },
      { tipo: 'CNAME', nombre: 'x', valor: 'x.alfa.es' },
      { tipo: 'CNAME', nombre: '*', valor: 'otro.com' },
      { tipo: 'TXT', nombre: 'x', valor: 'uno\ndos' },
      { tipo: 'TXT', nombre: '../beta.es', valor: 'x' },
      { tipo: 'TXT', nombre: '@', valor: '""v=spf1 include:otro.com ~all""' },
    ]) {
      expect((await crear(b)).status, JSON.stringify(b)).toBe(400);
    }
    expect(cf.records).toHaveLength(3);
  });

  it('un DKIM y un MX de un subdominio sí', async () => {
    expect((await crear({ tipo: 'CNAME', nombre: 'k1._domainkey', valor: 'dkim.envios.com' })).status).toBe(201);
    expect((await crear({ tipo: 'MX', nombre: 'envios', valor: 'mx.envios.com', prioridad: 5 })).status).toBe(201);
    expect(cf.calls.at(-1)!.body).toMatchObject({ name: 'envios.alfa.es', priority: 5 });
  });

  it('nunca escribe en la zona de otro: ni por el dominio, ni por el registro, ni por una zona superior', async () => {
    const deBeta = registro(cf.zones[1], { type: 'TXT', name: 'beta.es', content: 'x', comment: COMENTARIO_CLIENTE });
    expect((await crear({ tipo: 'TXT', valor: 'x' }, 'dom_b')).status).toBe(404);
    expect((await pedir('GET', dns('dom_b'), comoA())).status).toBe(404);
    expect((await pedir('DELETE', `${dns()}/${deBeta.id}`, comoA())).status).toBe(404);
    // «sub.beta.es» registrado a su nombre no da acceso a la zona «beta.es».
    negocioRun("UPDATE registros_dominio SET dominio = 'sub.beta.es' WHERE id = 'dom_sub'");
    expect((await pedir('GET', dns('dom_sub'), comoA())).json).toMatchObject({ disponible: false, registros: [] });
    expect((await crear({ tipo: 'TXT', valor: 'x' }, 'dom_sub')).json.code).toBe('dns_not_available');
    negocioRun("UPDATE registros_dominio SET dominio = 'fuera.com' WHERE id = 'dom_sub'");
    expect(cf.records.filter((r) => r.zoneId === cf.zones[1].id)).toEqual([deBeta]);
  });

  it('dos altas a la vez del mismo nombre: solo entra una', async () => {
    const r = await Promise.all([crear({ tipo: 'CNAME', nombre: 'blog', valor: 'uno.com' }), crear({ tipo: 'CNAME', nombre: 'blog', valor: 'dos.com' })]);
    expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
  });

  it('un fallo de Cloudflare no enseña nada del token, y el interruptor lo apaga', async () => {
    cf.tokens.clear();
    const r = await pedir('GET', dns(), comoA());
    expect(r.status).toBe(502);
    expect(r.raw).not.toMatch(/token|Cloudflare/i);
    savePortalSettings({ selfService: { domains: false } });
    expect((await crear({ tipo: 'TXT', valor: 'x' })).json.code).toBe('self_service_disabled');
  });
});
