/**
 * La clave de los agentes (`ska_`): quién la crea, qué abre y dónde se para. Lo
 * que puede leer de un cliente se prueba con datos marcados en
 * `aislamiento-rutas.test.ts`.
 */
import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/ratelimit', async (o) => ({ ...(await o<object>()), rateLimit: () => async () => undefined }));

import { guardarSecreto } from '../src/ajustessecretos';
import { AGENTES_DIAS, RUTAS_AGENTES, RUTAS_CONSULTA, TODAS_LAS_RUTAS } from '../src/agentesauth';
import { crearEsquemaAgentes } from '../src/agentesesquema';
import { vistaAlerta, vistaDespliegue, vistaFactura } from '../src/agentesvistas';
import { buildApp } from '../src/app';
import { DEFAULT_PROFILE, getBillingProfile, setBillingProfile } from '../src/company';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createDeployment, createProduct, createProject, createService, createUser, createWorkspaceRow, getService, getSetting, initDb, insertApiToken, negocioAll, negocioRun, setEnv, setSetting, updateDeployment, updateWorkspace } from '../src/db';
import { ORDENES } from '../src/ordenes';
import { saveQuoteSettings } from '../src/quotes';
import { guardarAjustesRegistrador } from '../src/registrador';
import { guardarRemitente } from '../src/remitente';
import { guardarAjustesRespuestas } from '../src/respuestascorreo';
import type { AlertRow, DeploymentRow, InvoiceRow, ProjectRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { configDeWebSubida } from '../src/webestatica';

type Json = any;
type Metodo = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Cabeceras = Record<string, string>;

const MISMO_SITIO = { 'sec-fetch-site': 'same-origin' };
const DOMINIO = 'muestras.test';
let app: FastifyInstance;
const registradas = new Set<string>();
let sesion: Cabeceras;
let sesionCliente: Cabeceras;
let tokenAdmin: Cabeceras;
let agente: Cabeceras;
let claveId = '';
let propio: ProjectRow;
let ajeno: ProjectRow;
let servicioAjeno = '';

async function pedir(method: Metodo, url: string, headers: Cabeceras, body?: unknown) {
  const binario = Buffer.isBuffer(body);
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    payload: body === undefined ? undefined : binario ? body : JSON.stringify(body),
  });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, json, texto: r.body, headers: r.headers };
}

const crear = (datos: object = {}, cabeceras = sesion) =>
  pedir('POST', '/api/agentes-admin/keys', cabeceras, { name: 'PRUEBA', projectId: propio.id, dominio: DOMINIO, ...datos });
const revocar = (id: string) => pedir('DELETE', `/api/agentes-admin/keys/${id}`, sesion);

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const ws = createWorkspaceRow('Cliente SL', {});
  createUser('dueno@cliente.test', hashPassword('secreto123'), 'owner', ws.id);
  propio = createProject('Webs de muestra', 'webs-de-muestra');
  ajeno = createProject('Cliente', 'cliente', null, ws.id);
  servicioAjeno = createService(ajeno.id, 'web', 'web', 'git', { repoUrl: 'https://github.com/Nubimio/Cliente', branch: 'main', port: 3000, domains: ['cliente.test'] } as never).id;
  app = buildApp();
  app.addHook('onRoute', (r) => {
    for (const m of [r.method].flat()) if (m !== 'HEAD') registradas.add(`${m} ${r.url}`);
  });
  await app.ready();
  const entrar = async (email: string): Promise<Cabeceras> => {
    const r = await pedir('POST', '/api/auth/login', MISMO_SITIO, { email, password: 'secreto123' });
    return { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...MISMO_SITIO };
  };
  sesion = await entrar(admin.email);
  sesionCliente = await entrar('dueno@cliente.test');
  const sky = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'hilos', token_hash: hashApiToken(sky), prefix: sky.slice(0, 12), expires_at: null });
  tokenAdmin = { authorization: `Bearer ${sky}` };
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('crear y revocar', () => {
  it('solo la crea un administrador con la sesión del navegador, y el secreto sale una vez', async () => {
    expect((await crear({}, tokenAdmin)).status).toBe(403);
    expect((await crear({}, sesionCliente)).status).toBe(403);
    const r = await crear();
    expect(r.status).toBe(201);
    expect(r.json.secret).toMatch(/^ska_[0-9a-f]{48}$/);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(Math.round((r.json.key.expiresAt - r.json.key.createdAt) / 86_400_000)).toBe(AGENTES_DIAS);
    agente = { authorization: `Bearer ${r.json.secret}` };
    claveId = r.json.key.id;
    const lista = await pedir('GET', '/api/agentes-admin/keys', sesion);
    expect(lista.json.keys).toHaveLength(1);
    expect(lista.texto).not.toContain(r.json.secret);
    expect(JSON.stringify(negocioAll('SELECT * FROM agentes_keys'))).not.toContain(r.json.secret);
  });

  it('solo admite un proyecto propio con webs subidas, y su dominio', async () => {
    expect((await crear({ projectId: ajeno.id })).json.code).toBe('proyecto_no_admitido');
    expect((await crear({ projectId: 'prj_no_existe' })).json.code).toBe('proyecto_no_admitido');
    expect((await crear({ dominio: 'test' })).json.code).toBe('dominio_no_valido');
    expect((await crear({ dominio: null })).json.code).toBe('dominio_no_valido');
  });

  it('no deja más de tres activas', async () => {
    const ids = [(await crear()).json.key.id, (await crear()).json.key.id];
    expect((await crear()).json.code).toBe('too_many_keys');
    for (const id of ids) expect((await revocar(id)).status).toBe(200);
  });

  it('revocada o caducada deja de valer, y no se usa la sesión que viaje con ella', async () => {
    const r = await crear();
    const clave = { ...sesion, authorization: `Bearer ${r.json.secret}` };
    expect((await pedir('GET', '/api/agentes', clave)).status).toBe(200);
    negocioRun('UPDATE agentes_keys SET expires_at = ? WHERE id = ?', Date.now() - 1, r.json.key.id);
    expect((await pedir('GET', '/api/agentes', clave)).json.code).toBe('agentes_key_invalid');
    negocioRun('UPDATE agentes_keys SET expires_at = ? WHERE id = ?', Date.now() + 1e6, r.json.key.id);
    await revocar(r.json.key.id);
    expect((await pedir('GET', '/api/agentes', clave)).json.code).toBe('agentes_key_invalid');
    expect((await pedir('GET', '/api/projects', clave)).json.code).toBe('agentes_key_invalid');
    // En ninguna de sus rutas, tampoco en las de la captación, los encargos y los vídeos.
    for (const r of Object.keys(TODAS_LAS_RUTAS)) {
      const [m, url] = r.split(' ') as [Metodo, string];
      const x = await pedir(m, url.replace(/:\w+/g, 'x'), clave);
      expect([x.status, x.json.code], r).toEqual([401, 'agentes_key_invalid']);
    }
  });
});

describe('perfil de solo consulta', () => {
  const nueva = (datos: object = {}, cabeceras = sesion) => crear({ name: 'Integración de consulta', perfil: 'consulta', projectId: null, dominio: null, ...datos }, cabeceras);

  it('migra una tabla anterior sin alterar las claves existentes', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE agentes_keys (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
        prefix TEXT NOT NULL, project_id TEXT, dominio TEXT, created_by TEXT,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
      )`);
      db.prepare('INSERT INTO agentes_keys (id, name, key_hash, prefix, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run('akey_antes', 'Anterior', 'hash', 'ska_prueba', 1, 1234);
      crearEsquemaAgentes(db);
      crearEsquemaAgentes(db);
      expect(db.prepare('SELECT * FROM agentes_keys').get()).toMatchObject({ id: 'akey_antes', key_hash: 'hash', expires_at: 1234, perfil: 'operacion' });
      expect(() => db.prepare("UPDATE agentes_keys SET perfil = 'otro'").run()).toThrow();
    } finally {
      db.close();
    }
  });

  it('requiere sesión de administración y no vincula proyecto ni releva un token', async () => {
    expect((await nueva({}, tokenAdmin)).status).toBe(403);
    expect((await nueva({}, sesionCliente)).status).toBe(403);
    expect((await nueva({ projectId: propio.id, dominio: DOMINIO })).json.code).toBe('perfil_consulta');
    expect((await nueva({ sustituye: 'token-no-relevar' })).json.code).toBe('perfil_consulta');
    expect((await nueva({ perfil: 'inventado' })).status).toBe(400);
  });

  it('anuncia solo la lista efectiva; la clave anterior sigue con operación y no revela secretos', async () => {
    const r = await nueva();
    expect(r.status).toBe(201);
    expect(r.json.key).toMatchObject({ perfil: 'consulta', projectId: null, dominio: null });
    expect(r.headers['cache-control']).toBe('no-store');
    const consulta = { authorization: `Bearer ${r.json.secret}` };
    try {
      const resumen = await pedir('GET', '/api/agentes', consulta);
      expect(resumen.status).toBe(200);
      expect(resumen.json.clave.perfil).toBe('consulta');
      expect(resumen.json.webs).toEqual({ proyecto: null, dominio: null });
      expect(Object.keys(resumen.json.rutas).sort()).toEqual([...RUTAS_CONSULTA].sort());
      expect(resumen.texto).not.toContain(r.json.secret);
      expect(resumen.texto).not.toContain('key_hash');
      const anterior = (await pedir('GET', '/api/agentes', agente)).json;
      expect(anterior.clave.perfil).toBe('operacion');
      expect(anterior.rutas).toEqual(TODAS_LAS_RUTAS);
      const lista = await pedir('GET', '/api/agentes-admin/keys', sesion);
      expect(lista.json.keys.find((k: Json) => k.id === r.json.key.id).perfil).toBe('consulta');
      expect(lista.json.rutasConsulta.map((x: Json) => x.ruta).sort()).toEqual([...RUTAS_CONSULTA].sort());
      expect(lista.texto).not.toContain(r.json.secret);
      expect((await pedir('GET', '/api/agentes/Estado', consulta)).status).toBe(403);
      await revocar(r.json.key.id);
      expect((await pedir('GET', '/api/agentes', consulta)).status).toBe(401);
    } finally {
      await revocar(r.json.key.id);
    }
  });

  it('todas las rutas de escritura y las lecturas fuera de su lista se deniegan, también con cookie de administrador', async () => {
    const r = await nueva();
    expect(r.status).toBe(201);
    const consulta = { ...sesion, authorization: `Bearer ${r.json.secret}` };
    const permite = new Set<string>(RUTAS_CONSULTA);
    try {
      for (const ruta of RUTAS_CONSULTA) {
        expect(ruta.startsWith('GET '), ruta).toBe(true);
        expect(registradas.has(ruta), ruta).toBe(true);
      }
      for (const ruta of Object.keys(TODAS_LAS_RUTAS).filter((x) => !permite.has(x))) {
        const [m, url] = ruta.split(' ') as [Metodo, string];
        const x = await pedir(m, url.replace(/:\w+/g, 'x'), consulta, m === 'GET' || m === 'DELETE' ? undefined : {});
        expect([x.status, x.json.code], ruta).toEqual([403, 'agentes_route_forbidden']);
      }
      for (const url of ['/api/projects', '/api/agentes-admin/keys', '/api/users', '/api/auth/me', '/api/ai/gateway/lifecycle', '/api/ai/gateway/config', '/api/cloudflare/config', '/api/cloudflare/records', `/api/services/${servicioAjeno}/env`]) {
        expect((await pedir('GET', url, consulta)).json.code, url).toBe('agentes_route_forbidden');
      }
      expect((await app.inject({ method: 'HEAD', url: '/api/agentes/estado', headers: consulta })).statusCode).toBe(403);
      expect((await pedir('GET', '/api/agentes/servicios?repo=Nubimio/Cliente', consulta)).json.code).toBe('agentes_route_forbidden');
      for (const url of ['/api/health', '/api/ai/gateway/lifecycle/summary', '/api/cloudflare/diagnostic/summary', '/api/agentes/estado', '/api/agentes/conexiones', '/api/agentes/configuracion', '/api/agentes/planes', '/api/agentes/catalogo', '/api/agentes/pendientes', '/api/agentes/presupuestos', '/api/agentes/facturas', '/api/agentes/servicios', '/api/agentes/solicitudes', '/api/agentes/altas', '/api/agentes/trabajos', '/api/agentes/actividad']) {
        expect((await pedir('GET', url, consulta)).status, url).toBe(200);
      }
    } finally {
      await revocar(r.json.key.id);
    }
  }, 60_000);

  it('Cloudflare abre solo el resumen exacto al perfil consulta, sin nombres ni otras rutas', async () => {
    const r = await nueva();
    expect(r.status).toBe(201);
    const consulta = { authorization: `Bearer ${r.json.secret}` };
    const anterior = process.env.SKYWAY_CLOUDFLARE_DIAGNOSTIC_ZONE;
    try {
      process.env.SKYWAY_CLOUDFLARE_DIAGNOSTIC_ZONE = 'zona-propia.test';
      const x = await pedir('GET', '/api/cloudflare/diagnostic/summary', consulta);
      expect(x.status).toBe(200);
      expect(x.json).toEqual({ estado: 'token_no_configurado' });
      expect(x.headers['cache-control']).toBe('no-store');
      expect((await pedir('GET', '/api/cloudflare/diagnostic/summary', agente)).json.code).toBe('agentes_route_forbidden');
      for (const [m,url] of [['GET','/api/cloudflare/config'],['GET','/api/cloudflare/records'],['POST','/api/cloudflare/test'],['PUT','/api/cloudflare/config']] as const) {
        expect((await pedir(m,url,consulta)).json.code).toBe('agentes_route_forbidden');
      }
    } finally {
      if (anterior === undefined) delete process.env.SKYWAY_CLOUDFLARE_DIAGNOSTIC_ZONE;
      else process.env.SKYWAY_CLOUDFLARE_DIAGNOSTIC_ZONE = anterior;
      await revocar(r.json.key.id);
    }
  });

  it('omite contactos, condiciones, nombres propios y productos archivados de las consultas', async () => {
    const r = await nueva();
    expect(r.status).toBe(201);
    const consulta = { authorization: `Bearer ${r.json.secret}` };
    const anterior = getBillingProfile();
    const marcador = 'dato-privado-de-prueba';
    const remitenteAnterior = getSetting('remitente');
    const presupuestosAnteriores = getSetting('quotes');
    const productos: string[] = [];
    try {
      setBillingProfile({ ...DEFAULT_PROFILE, tradeName: marcador, email: `${marcador}@example.test`, companyName: marcador, address: marcador, taxId: marcador });
      guardarRemitente({ titular: marcador, nif: marcador, direccion: marcador, correo: `${marcador}@example.test`, whatsapp: marcador });
      saveQuoteSettings({ defaultTerms: marcador });
      const activo = createProduct({ name: marcador, description: marcador, category: 'custom', active: 1 });
      const archivado = createProduct({ name: marcador, category: 'custom', archived: 1 });
      productos.push(activo.id, archivado.id);
      const config = await pedir('GET', '/api/agentes/configuracion', consulta);
      expect(config.status).toBe(200);
      expect(config.texto).not.toContain(marcador);
      expect(config.json).not.toHaveProperty('remitente');
      expect(config.json.presupuestos).not.toHaveProperty('condiciones');
      const catalogo = await pedir('GET', '/api/agentes/catalogo', consulta);
      expect(catalogo.status).toBe(200);
      expect(catalogo.texto).not.toContain(marcador);
      expect(catalogo.json.productos.some((p: Json) => p.id === activo.id)).toBe(true);
      expect(catalogo.json.productos.some((p: Json) => p.id === archivado.id)).toBe(false);
      // El perfil original conserva su formato y su acceso.
      expect((await pedir('GET', '/api/agentes/catalogo', agente)).texto).toContain(marcador);
    } finally {
      setBillingProfile(anterior);
      setSetting('remitente', remitenteAnterior);
      setSetting('quotes', presupuestosAnteriores);
      for (const id of productos) negocioRun('DELETE FROM catalog_products WHERE id = ?', id);
      await revocar(r.json.key.id);
    }
  });
});

describe('la lista', () => {
  it('cada ruta de la lista existe, y cada ruta de los agentes está en la lista', () => {
    for (const r of Object.keys(TODAS_LAS_RUTAS)) expect(registradas, r).toContain(r);
    const delFichero = [...registradas].filter((r) => /\/api\/agentes(\/|$)/.test(r));
    expect(delFichero.filter((r) => !(r in RUTAS_AGENTES))).toEqual([]);
  });

  it('nada fuera de ella: ni crear otra clave, ni variables, consola, ficheros o registros de la aplicación', async () => {
    for (const [m, url] of [
      ['POST', '/api/agentes-admin/keys'],
      ['GET', `/api/services/${servicioAjeno}/env`],
      ['PATCH', `/api/services/${servicioAjeno}`],
      ['GET', `/api/services/${servicioAjeno}/logs`],
      ['GET', '/api/projects'],
      ['GET', '/api/users'],
      ['GET', '/api/portal/accounts'],
    ] as const) {
      const r = await pedir(m, url, { ...sesion, ...agente }, m === 'GET' ? undefined : {});
      expect(r.status, url).toBe(403);
      expect(r.json.code, url).toBe('agentes_route_forbidden');
    }
  });

  it('sus rutas no admiten a nadie más', async () => {
    for (const quien of [sesion, sesionCliente, tokenAdmin, MISMO_SITIO]) {
      expect((await pedir('GET', '/api/agentes/cuentas', quien)).json.code).toBe('agentes_key_required');
    }
  });

  it('un fallo no enseña el mensaje original', async () => {
    const r = await pedir('POST', '/api/agentes/catalogo', { ...agente, 'content-type': 'application/json' }, Buffer.from('{"nombre": "secreto-del-cuerpo"'));
    expect(r.status).toBe(400);
    expect(r.texto).not.toContain('secreto-del-cuerpo');
    expect(r.json.code).toBe('agentes_error');
  });
});

describe('ajustes del negocio', () => {
  /** Todos los datos del titular, las cuentas y las claves llevan «oculto». */
  const PERFIL = {
    ...DEFAULT_PROFILE, tradeName: 'Marca', email: 'hola@marca.test', paymentTermsDays: 7,
    companyName: 'Titular oculto', taxId: 'NIF-oculto', address: 'Calle oculta-oculto', phone: 'tel-oculto',
    iban: 'IBAN-oculto', bic: 'BIC-oculto', bankName: 'banco-oculto', accountHolder: 'cuenta-oculto', footer: 'pie-oculto',
  };
  const leer = async () => pedir('GET', '/api/agentes/configuracion', agente);

  it('dice si los datos del titular están y coinciden, nunca cuáles son', async () => {
    setBillingProfile(PERFIL);
    expect((await leer()).json.titular).toEqual({
      nombre: { puesto: true, igualEnElRemitente: true },
      nif: { puesto: true, igualEnElRemitente: true },
      direccion: { puesto: true, igualEnElRemitente: true },
    });
    guardarRemitente({ titular: 'Titular oculto', nif: 'otro-oculto', direccion: '', correo: 'hola@marca.test', whatsapp: '' });
    setBillingProfile({ ...PERFIL, address: '' });
    const { titular } = (await leer()).json;
    expect(titular.nif.igualEnElRemitente).toBe(false);
    expect(titular.direccion.puesto).toBe(false);
  });

  it('no enseña cuentas, claves ni datos del titular', async () => {
    setBillingProfile(PERFIL);
    guardarSecreto('stripeSecretKey', 'sk_live_oculto');
    guardarAjustesRegistrador({ dondominio: { usuario: 'usuario-oculto', clave: 'clave-oculto' }, cloudflare: { accountId: 'cuenta-oculto', token: 'token-oculto' } });
    guardarAjustesRespuestas({ sessionUrl: 'https://oculto.test/jmap', usuario: 'usuario-oculto', buzon: 'oculto@marca.test', clave: 'clave-oculto' });
    saveQuoteSettings({ notifyEmail: 'avisos-oculto@marca.test' });
    const r = await leer();
    expect(r.status).toBe(200);
    expect(r.texto).not.toContain('oculto');
    expect(r.json.marca).toEqual({ nombre: 'Marca', correo: 'hola@marca.test', whatsapp: '' });
    expect(r.json.conexiones).toMatchObject({ respuestas: true, cloudflare: true, dondominio: true, stripe: { claveSecreta: true, webhook: false } });
  });

  it('sin conexión con Mailway, los planes de correo salen vacíos y no como error', async () => {
    const r = await pedir('GET', '/api/agentes/planes', agente);
    expect(r.status).toBe(200);
    expect(r.json.planesDeCorreo).toBeNull();
  });
});

describe('las webs propias', () => {
  let web = '';

  it('crea una web en un subdominio del dominio de la clave, y en ninguno más', async () => {
    const r = await pedir('POST', '/api/agentes/webs', agente, { nombre: 'maqueta-prueba', subdominio: 'prueba' });
    expect(r.status, r.texto).toBe(201);
    expect(r.json.web.dominios).toContain(`prueba.${DOMINIO}`);
    web = r.json.web.id;
    for (const malo of [{ subdominio: 'www' }, { subdominio: 'a.b' }, { subdominio: 'cliente.test' }, { subdominio: '' }, { subdominio: 'otra', domains: ['cliente.test'] }, { subdominio: 'otra', redirecciones: [] }]) {
      expect((await pedir('POST', '/api/agentes/webs', agente, { nombre: 'otra', ...malo })).status, JSON.stringify(malo)).toBe(400);
    }
    expect((await pedir('POST', '/api/agentes/webs', agente, { nombre: 'maqueta-prueba', subdominio: 'otra' })).json.code).toBe('nombre_ocupado');
    expect((await pedir('POST', '/api/agentes/webs', agente, { nombre: 'otra', subdominio: 'prueba' })).json.code).toBe('dominio_ocupado');
  });

  it('sube, lista y retira archivos, también un JSON', async () => {
    const subir = (ruta: string, texto: string) => pedir('PUT', `/api/agentes/webs/${web}/archivos?ruta=${encodeURIComponent(ruta)}`, agente, Buffer.from(texto));
    expect((await subir('index.html', '<h1>PRUEBA</h1>')).status).toBe(201);
    expect((await subir('datos/lista.json', '{"a":1}')).status).toBe(201);
    expect((await subir('../fuera.html', 'x')).status).toBe(400);
    expect((await pedir('POST', `/api/agentes/webs/${web}/archivos/eliminar`, agente, { rutas: ['datos/lista.json'] })).json.eliminados).toBe(1);
    const r = await pedir('GET', `/api/agentes/webs/${web}`, agente);
    expect(r.json.archivos.map((f: Json) => f.path)).toEqual(['index.html']);
    expect(r.json.sinPublicar).toBe(true);
    expect((await pedir('POST', `/api/agentes/webs/${web}/publicar`, agente)).status).toBe(202);
  });

  it('no alcanza el servicio de un cliente', async () => {
    for (const [m, resto] of [['GET', ''], ['PUT', '/archivos?ruta=index.html'], ['POST', '/publicar'], ['POST', '/detener'], ['DELETE', '?confirmar=web']] as const) {
      expect((await pedir(m, `/api/agentes/webs/${servicioAjeno}${resto}`, agente, m === 'PUT' ? Buffer.from('x') : undefined)).json.code, resto).toBe('web_no_encontrada');
    }
    expect(getService(servicioAjeno)).toBeTruthy();
  });

  it('pide el nombre para eliminar', async () => {
    expect((await pedir('DELETE', `/api/agentes/webs/${web}?confirmar=otra`, agente)).json.code).toBe('confirmacion');
    // Con el nombre bueno llega hasta Docker, que en las pruebas no está: no se elimina nada.
    expect((await pedir('DELETE', `/api/agentes/webs/${web}?confirmar=maqueta-prueba`, agente)).status).toBe(503);
  });

  it('deja de abrirlas si el proyecto pasa a un cliente o recibe otro tipo de servicio', async () => {
    const abre = async () => (await pedir('GET', `/api/agentes/webs/${web}`, agente)).status === 200;
    expect(await abre()).toBe(true);
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', ajeno.workspace_id, propio.id);
    expect(await abre()).toBe(false);
    expect((await pedir('POST', '/api/agentes/webs', agente, { nombre: 'nueva', subdominio: 'nueva' })).json.code).toBe('agentes_sin_proyecto');
    negocioRun('UPDATE projects SET workspace_id = NULL WHERE id = ?', propio.id);
    expect(await abre()).toBe(true);
    const base = createService(propio.id, 'datos', 'datos', 'database', { template: 'postgres', version: '16' } as never);
    expect(await abre()).toBe(false);
    expect((await pedir('GET', '/api/agentes/webs', agente)).json.webs).toEqual([]);
    negocioRun('DELETE FROM services WHERE id = ?', base.id);
  });
});

describe('los servicios de un cliente', () => {
  it('se buscan por su repositorio, sin que la respuesta lo diga', async () => {
    const r = await pedir('GET', '/api/agentes/servicios?repo=nubimio/cliente', agente);
    expect(r.json.servicios.map((s: Json) => s.id)).toEqual([servicioAjeno]);
    expect(r.json.servicios[0].cuenta).toBe(ajeno.workspace_id);
    expect(r.texto).not.toMatch(/github|cliente\.test|Cliente/);
    expect((await pedir('GET', '/api/agentes/servicios?repo=nubimio/otro', agente)).json.servicios).toEqual([]);
  });

  it('despliega la rama configurada: ni un commit elegido ni un servicio que no sea de repositorio', async () => {
    const desplegar = (id: string, cuerpo: object) => pedir('POST', `/api/agentes/servicios/${id}/desplegar`, agente, cuerpo);
    expect((await desplegar(servicioAjeno, { commit: 'a'.repeat(40) })).status).toBe(400);
    const subida = createService(ajeno.id, 'subida', 'subida', 'image', configDeWebSubida({}, []));
    expect((await desplegar(subida.id, {})).json.code).toBe('not_git');
    const r = await desplegar(servicioAjeno, {});
    expect(r.status).toBe(202);
    expect(r.json.despliegue).toMatchObject({ servicio: servicioAjeno, disparador: 'manual' });
    const actores = negocioAll<{ actor: string }>("SELECT actor FROM audit_log WHERE action = 'service_deploy'").map((a) => a.actor);
    expect(actores).toEqual(['agentes:PRUEBA']);
  });
});

describe('el registro de un despliegue', () => {
  const registroDe = async (logs: string) => {
    const d = createDeployment(servicioAjeno, 'manual');
    updateDeployment(d.id, { logs });
    const r = await pedir('GET', `/api/agentes/despliegues/${d.id}/registro`, agente);
    expect(r.status).toBe(200);
    return r.json.registro as string;
  };

  it('sale sin las variables del servicio ni la contraseña de la base a la que se conecta', async () => {
    const base = createService(ajeno.id, 'Datos', 'datos', 'database', { template: 'postgres', version: '16' } as never);
    setEnv(base.id, { POSTGRES_PASSWORD: 'clavebase99', DATABASE_URL: 'postgres://app:clavebase99@datos:5432/app' });
    setEnv(servicioAjeno, { TOKEN_X: 'valorOpaco123456', DATABASE_URL: '${{Datos.DATABASE_URL}}' });
    const registro = await registroDe('usando valorOpaco123456\npostgres://app:clavebase99@datos:5432/app\nla contraseña es clavebase99\nerror en server.js:12');
    expect(registro).not.toMatch(/valorOpaco|clavebase99/);
    expect(registro).toContain('error en server.js:12');
    negocioRun('DELETE FROM services WHERE id = ?', base.id);
    setEnv(servicioAjeno, {});
  });

  it('sale sin correos, teléfonos, NIF ni IP públicas, y conserva lo que sirve para corregirlo', async () => {
    const registro = await registroDe(
      ['de ana.garcia@cliente.test y peña@año.es desde 85.54.12.9 y 2a02:9130:80::1f', 'tel 612345678, +34 612 34 56 78, 91 123 45 67, +44 20 7946 0958', 'NIF 12345678Z y X1234567L', '2026-12-22T22:17:29.123Z connect ECONNREFUSED 172.18.0.5:5432', 'npm error typescript@5.0.4 std::vector 1797978255050 a1b2c3d4e5f6'].join('\n'),
    );
    expect(registro).not.toMatch(/garcia|peña|85\.54|9130|612|7946|91 123|12345678Z|X1234567L/);
    for (const util of ['2026-12-22T22:17:29.123Z', '172.18.0.5:5432', 'typescript@5.0.4', 'std::vector', '1797978255050', 'a1b2c3d4e5f6']) expect(registro).toContain(util);
  });

  it('una línea de cientos de miles de caracteres no bloquea el panel', async () => {
    for (const linea of ['a'.repeat(400_000), '1.'.repeat(200_000), 'ab:'.repeat(130_000), '6 '.repeat(200_000), 'clave'.repeat(80_000), 'token-'.repeat(66_000), 'eyJabcdefghij.'.repeat(28_000)]) {
      const inicio = performance.now();
      await registroDe(linea);
      expect(performance.now() - inicio, linea.slice(0, 6)).toBeLessThan(2000);
    }
  });
});

describe('una cuenta con la web parada por impago', () => {
  const acciones = async () => {
    const d = createDeployment(servicioAjeno, 'manual');
    updateDeployment(d.id, { status: 'success', image_tag: 'imagen:1' });
    const codigos = [];
    for (const ruta of [`servicios/${servicioAjeno}/reiniciar`, `servicios/${servicioAjeno}/desplegar`, `despliegues/${d.id}/volver`]) {
      codigos.push((await pedir('POST', `/api/agentes/${ruta}`, agente)).json.code);
    }
    return codigos;
  };
  const corte = (objetivo: string) =>
    negocioRun('INSERT OR REPLACE INTO cortes_impago (workspace_id, objetivo, web_hecho, correo_hecho, correo_clientes, created_at, updated_at) VALUES (?, ?, 1, 1, ?, 1, 1)', ajeno.workspace_id, objetivo, '[]');
  const PARADA = ['cuenta_suspendida', 'cuenta_suspendida', 'cuenta_suspendida'];

  it('no se pone en marcha con esta clave, aunque la cuenta siga activa', async () => {
    corte('suspendido');
    expect(await acciones()).toEqual(PARADA);
    corte('activo');
    expect(await acciones()).not.toContain('cuenta_suspendida');
    negocioRun('DELETE FROM cortes_impago');
  });

  it('tampoco si la cuenta no está activa', async () => {
    updateWorkspace(ajeno.workspace_id!, { status: 'suspended' });
    expect(await acciones()).toEqual(PARADA);
    updateWorkspace(ajeno.workspace_id!, { status: 'active' });
  });
});

describe('las órdenes del servidor', () => {
  const pedirOrden = (accion: string, pieza: string) => pedir('POST', '/api/agentes/ordenes', agente, { accion, pieza, motivo: 'PRUEBA de la lista de órdenes' });

  it('son una lista propia: una orden nueva de Skyway no se abre a la clave', async () => {
    const abiertas = ['actualizar skyway', 'actualizar mailway', 'reiniciar skyway', 'reiniciar traefik', 'reiniciar mailway', 'activar parches'];
    const piezas = ['skyway', 'traefik', 'mailway', 'servidor', 'parches', 'traslado', 'constructor'];
    for (const accion of [...Object.keys(ORDENES), 'desactivar', 'constructor']) {
      for (const pieza of piezas) {
        const { json } = await pedirOrden(accion, pieza);
        // Las admitidas llegan hasta el servidor, que en las pruebas no atiende órdenes.
        expect(json.code, `${accion} ${pieza}`).toBe(abiertas.includes(`${accion} ${pieza}`) ? 'ordenes_no_instaladas' : 'orden_no_permitida');
      }
    }
  });
});

describe('las vistas', () => {
  it('un texto que no tiene la forma de su campo no sale', () => {
    const despliegue = { id: 'dpl_1', service_id: 's', status: 'success', trigger: 'Ana García', commit_sha: 'ana@cliente.test', commit_msg: 'Ana', created_at: 1 } as DeploymentRow;
    expect(JSON.stringify(vistaDespliegue(despliegue))).not.toMatch(/Ana|ana@/);
    const alerta = { id: 'alr_1', type: 'Web de Ana', severity: 'warning', title: 'Ana', message: 'Ana', ts: 1 } as AlertRow;
    expect(JSON.stringify(vistaAlerta(alerta, null))).not.toContain('Ana');
    const factura = { id: 'inv_1', number: 'Ana García', invoice_type: 'normal', status: 'issued', currency: 'euros de Ana', client_name: 'Ana', total_cents: 1 } as InvoiceRow;
    expect(JSON.stringify(vistaFactura(factura, 1, null, false))).not.toContain('Ana');
    for (const numero of ['PRE-2026-0001', 'FAC20260012', 'FRA-0001', 'R-2026-0001']) {
      expect(vistaFactura({ ...factura, number: numero }, 1, null, false).numero).toBe(numero);
    }
  });
});

describe('el relevo del token anterior', () => {
  const datos = async () => (await pedir('GET', '/api/agentes-admin/keys', sesion)).json;

  it('dice qué rutas usan todavía un token de administrador, sin identificadores, y no cuenta la sesión', async () => {
    for (let i = 0; i < 3; i++) await pedir('GET', `/api/services/${servicioAjeno}?clave=valor`, tokenAdmin);
    await pedir('GET', '/api/users', sesion);
    const uso = (await datos()).usoDeTokens;
    expect(uso.filter((u: Json) => u.ruta === 'GET /api/services/:id')).toEqual([{ token: 'hilos', ruta: 'GET /api/services/:id', ultima: expect.any(Number) }]);
    expect(uso.map((u: Json) => u.ruta)).not.toContain('GET /api/users');
    expect(JSON.stringify(uso)).not.toMatch(/admin@|clave=/);
  });

  it('el token sustituido caduca en una semana, y nunca más tarde de lo que ya tenía', async () => {
    const token = (await datos()).tokens[0];
    expect((await crear({ sustituye: 'tok_no_existe' })).json.code).toBe('token_no_encontrado');
    const r = await crear({ sustituye: token.id });
    const dias = (ts: number) => (ts - Date.now()) / 86_400_000;
    expect(dias(r.json.caducaAnterior)).toBeCloseTo(7, 1);
    expect((await pedir('GET', '/api/projects', tokenAdmin)).status).toBe(200);
    negocioRun('UPDATE api_tokens SET expires_at = ? WHERE id = ?', Date.now() + 86_400_000, token.id);
    await revocar(r.json.key.id);
    const otra = await crear({ sustituye: token.id });
    expect(dias(otra.json.caducaAnterior)).toBeCloseTo(1, 1);
    await revocar(otra.json.key.id);
    negocioRun('UPDATE api_tokens SET expires_at = ? WHERE id = ?', Date.now() - 1, token.id);
    expect((await pedir('GET', '/api/projects', tokenAdmin)).status).toBe(401);
  });

  it('la clave queda con su último uso', async () => {
    expect((await datos()).keys.find((k: Json) => k.id === claveId).lastUsedAt).toBeGreaterThan(0);
  });
});
