/**
 * Exportación de los datos de una cuenta (RGPD 1): qué lleva el ZIP y qué no,
 * quién puede pedirlo y bajarlo, cuándo caduca y la prueba de la entrega.
 */
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; details?: { label: string; value: string }[]; kind?: string }[] }));
vi.mock('../src/brandmail', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/brandmail')>();
  return {
    ...real,
    canSendMail: () => true,
    sendBrandMail: async (m: { to: string; subject: string }) => {
      correo.enviados.push(m);
      return { ok: true as const };
    },
    notifyAdmin: async () => undefined,
  };
});
vi.mock('../src/correo', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/correo')>();
  return { ...real, mailReady: () => true };
});

/** Copias de bases simuladas: escriben un fichero de verdad en la carpeta de copias del servicio. */
const copias = vi.hoisted(() => ({ hechas: [] as string[], bytes: null as number | null }));
vi.mock('../src/backups', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/backups')>();
  const { config } = await import('../src/config');
  return {
    ...real,
    createBackup: async (_p: unknown, s: { id: string }) => {
      const file = 'postgres-prueba-copia.sql.gz';
      const ruta = path.join(config.dataDir, 'backups', s.id, file);
      fs.mkdirSync(path.dirname(ruta), { recursive: true });
      fs.writeFileSync(ruta, 'VOLCADO');
      copias.hechas.push(ruta);
      return { file, size: copias.bytes ?? 7, createdAt: 1 };
    },
  };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import {
  closeDb,
  createInvoice,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  initDb,
  insertApiToken,
  listAudit,
  negocioGet,
  negocioRun,
  updateWorkspace,
} from '../src/db';
import {
  DIAS_EXPORTACION,
  ExportacionRow,
  MAX_BYTES_COPIA_BASE,
  carpetaExportaciones,
  esFicheroSensible,
  esperarExportaciones,
  exportacionesTick,
  mensajeSinCodigos,
  rutaExportacion,
} from '../src/exportaciones';
import { archivarDocumento, subirDocumento } from '../src/documentos';
import { carpetaContenido } from '../src/sitios';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { leerEntradaZip, leerIndiceZip } from '../src/zip';

type Json = any;
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };

let app: FastifyInstance;
let adminCookie = '';
let adminToken: Record<string, string>;
let portalKey = '';
let wsA: WorkspaceRow;
let wsB: WorkspaceRow;
let ownerA: UserRow;
let memberA: UserRow;
let ownerB: UserRow;

async function call(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* binario */
  }
  return { status: r.statusCode, json, headers: r.headers, raw: r };
}

const adminSession = () => ({ cookie: adminCookie, ...SAME_ORIGIN });
const como = (u: UserRow) => ({ authorization: `Bearer ${portalKey}`, 'x-portal-user': u.id });

async function loginCookie(email: string, password: string): Promise<string> {
  const r = await call('POST', '/api/auth/login', SAME_ORIGIN, { email, password });
  expect(r.status).toBe(200);
  const set = r.headers['set-cookie'];
  return (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
}

/** Abre un ZIP guardado y devuelve sus entradas como texto (o Buffer). */
async function abrirZip(ruta: string): Promise<Map<string, Buffer>> {
  const fh = await fs.promises.open(ruta, 'r');
  try {
    const tam = (await fh.stat()).size;
    const out = new Map<string, Buffer>();
    for (const e of await leerIndiceZip(fh, tam, 10_000)) out.set(e.nombre, await leerEntradaZip(fh, tam, e, 50 * 1024 ** 2));
    return out;
  } finally {
    await fh.close();
  }
}

function fila(id: string): ExportacionRow {
  return negocioGet<ExportacionRow>('SELECT * FROM exportaciones WHERE id = ?', id)!;
}

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  adminToken = { authorization: `Bearer ${secret}` };
  wsA = createWorkspaceRow('Panadería Ñandú');
  updateWorkspace(wsA.id, { billing_tax_id: '12345678Z', billing_address: 'Calle Mayor 1', notes: 'NOTA-INTERNA-SECRETA' });
  wsB = createWorkspaceRow('Cliente B');
  ownerA = createUser('duena@a.test', hashPassword('secreto123'), 'owner', wsA.id);
  memberA = createUser('miembro@a.test', hashPassword('secreto123'), 'member', wsA.id);
  ownerB = createUser('dueno@b.test', hashPassword('secreto123'), 'owner', wsB.id);

  // Factura emitida y un borrador (que no debe ir).
  const base = { period_start: Date.now() - 30 * 86_400_000, period_end: Date.now(), currency: 'EUR', subtotal_cents: 10000, tax_cents: 2100, tax_rate: 21 };
  createInvoice({
    ...base,
    workspace_id: wsA.id,
    status: 'issued',
    number: 'F-0001',
    total_cents: 12100,
    issued_at: Date.now(),
    lines: JSON.stringify([{ label: 'Web corporativa', kind: 'custom', qty: 1, unitCents: 10000, amountCents: 10000 }]),
    locked: 1,
  });
  createInvoice({ ...base, workspace_id: wsA.id, status: 'draft', total_cents: 500, lines: '[]', notes: 'BORRADOR-SECRETO' });

  // Una web subida con dos ficheros y un servicio de repositorio.
  const proyecto = createProject('Web de la panadería', 'web-panaderia', null, wsA.id);
  const web = createService(proyecto.id, 'Portada', 'portada', 'image', { image: 'nginx:1.27.0', port: 80, domains: ['panaderia.test'], staticSite: { redirecciones: [{ desde: '/pan.php', hacia: '/' }] } } as never);
  fs.mkdirSync(path.join(carpetaContenido(web.id), 'css'), { recursive: true });
  fs.writeFileSync(path.join(carpetaContenido(web.id), 'index.html'), '<h1>Pan</h1>');
  fs.writeFileSync(path.join(carpetaContenido(web.id), 'css', 'estilo.css'), 'h1{color:red}');
  for (const [ruta, texto] of [
    ['.env', 'SECRETO-ENV'],
    ['config/.env.production', 'SECRETO-ENV-PROD'],
    ['.envrc', 'SECRETO-ENVRC'],
    ['.env-prod', 'SECRETO-ENV-GUION'],
    ['claves/servidor.pem', 'SECRETO-PEM'],
    ['claves/tls.KEY', 'SECRETO-KEY'],
    ['.git/config', 'SECRETO-GIT'],
  ]) {
    fs.mkdirSync(path.dirname(path.join(carpetaContenido(web.id), ruta)), { recursive: true });
    fs.writeFileSync(path.join(carpetaContenido(web.id), ruta), texto);
  }
  createService(proyecto.id, 'Datos', 'datos', 'database', { template: 'postgres' } as never);
  createService(proyecto.id, 'Tienda', 'tienda', 'git', {
    repoUrl: 'https://github.com/ejemplo/tienda',
    branch: 'main',
    domains: [],
  } as never);
  negocioRun("INSERT INTO env_vars (service_id, key, value) VALUES (?, 'CLAVE_SECRETA', 'VALOR-DE-VARIABLE-SECRETO')", web.id);

  // Solicitud con nota interna, conversación de WhatsApp y aceptación del contrato.
  negocioRun(
    "INSERT INTO requests (id, kind, status, source, workspace_id, name, email, subject, message, notes, created_at, updated_at) VALUES ('req_1', 'support', 'new', 'portal', ?, 'Ana', 'duena@a.test', 'Cambiar horario', 'Abrimos a las 8', 'NOTA-DE-SOLICITUD-SECRETA', 1, 1)",
    wsA.id,
  );
  negocioRun(
    "INSERT INTO whatsapp_conversations (id, wa_id, workspace_id, nombre_perfil, created_at, updated_at) VALUES ('wac_1', '34600000000', ?, 'Ana', 1, 1)",
    wsA.id,
  );
  negocioRun(
    "INSERT INTO whatsapp_messages (id, conversation_id, wa_id, direccion, autor, tipo, texto, created_at) VALUES ('wam_1', 'wac_1', '34600000000', 'in', 'cliente', 'text', 'Hola, ¿abrís mañana?', 2)",
  );
  negocioRun(
    "INSERT INTO whatsapp_messages (id, conversation_id, wa_id, direccion, autor, tipo, texto, forma, created_at) VALUES ('wam_4', 'wac_1', '34600000000', 'out', 'bot', 'botones', 'Elige', '{\"botones\":[\"Ver los servicios\"]}', 2)",
  );
  // Una nota de la cuenta y otra de cuando el número era de otra.
  for (const [id, cuenta, texto] of [['wan_1', wsA.id, 'Prefiere las tardes'], ['wan_2', wsB.id, 'NOTA-DE-OTRA-CUENTA']]) {
    negocioRun("INSERT INTO whatsapp_notas (id, conversation_id, workspace_id, texto, autor, created_at) VALUES (?, 'wac_1', ?, ?, 'admin@nubimio.test', 4)", id, cuenta, texto);
  }
  // El código de verificación y un PIN que el cliente escribió en el chat.
  for (const [id, texto] of [['wam_2', '482 913'], ['wam_3', 'PIN: 77341']]) {
    negocioRun(
      "INSERT INTO whatsapp_messages (id, conversation_id, wa_id, direccion, autor, tipo, texto, created_at) VALUES (?, 'wac_1', '34600000000', 'in', 'cliente', 'text', ?, 3)",
      id,
      texto,
    );
  }
  negocioRun(
    "INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, ip, ua, via, nombre) VALUES ('acl_1', ?, 'encargo', '1', 'https://nubimio.test/contrato-encargo', 3, '203.0.113.7', 'Firefox', 'portal', 'Ana')",
    wsA.id,
  );

  negocioRun(
    `INSERT INTO altas_web (id, workspace_id, quote_id, negocio, dominio, token_hash, token_enc, estado, ultimo_error, buzones, buzones_creados, aviso_legal, created_at, updated_at)
     VALUES ('alt_1', ?, 'quo_alta', 'Horno Ana', 'horno.test', 'HASH-SECRETO', 'ENLACE-SECRETO', 'atencion', 'MOTIVO-INTERNO', '["info"]', '[{"id":"mbx_1","email":"info@horno.test","enlace":"CONFIG-SECRETA"}]', '{"domicilio":"Calle Mayor 1"}', 3, 3)`,
    wsA.id,
  );

  // Un documento que el cliente ve y otro que no.
  const actor = { nombre: 'admin@test.local', userId: null, ip: '', ua: '' };
  const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
  const visto = await subirDocumento({ workspaceId: wsA.id, tipo: 'otro', titulo: 'Acuerdo firmado', notas: 'NOTA-INTERNA-SECRETA', pdf }, actor);
  archivarDocumento(visto.id, true, actor);
  await subirDocumento({ workspaceId: wsA.id, tipo: 'otro', titulo: 'BORRADOR-SECRETO', pdf }, actor);

  app = buildApp();
  await app.ready();
  adminCookie = await loginCookie('admin@test.local', 'secreto123');
  const k = await call('POST', '/api/portal-admin/keys', adminSession(), { name: 'Nubimio' });
  expect(k.status).toBe(200);
  portalKey = k.json.key;
  await call('PUT', '/api/portal-admin/settings', adminSession(), { publicUrl: 'https://www.nubimio.test/', brandName: 'Nubimio' });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('quién puede pedir y bajar una exportación', () => {
  it('un token sky_ no puede (hace falta la sesión del navegador)', async () => {
    expect((await call('POST', `/api/workspaces/${wsA.id}/exportaciones`, adminToken)).status).toBe(403);
    expect((await call('GET', `/api/workspaces/${wsA.id}/exportaciones`, adminToken)).status).toBe(403);
  });

  it('un miembro no propietario y el propietario de otra cuenta no pueden', async () => {
    expect((await call('POST', `/api/portal/accounts/${wsA.id}/exportaciones`, como(memberA))).status).toBe(403);
    expect((await call('POST', `/api/portal/accounts/${wsA.id}/exportaciones`, como(ownerB))).status).toBe(403);
    expect((await call('GET', `/api/portal/accounts/${wsA.id}/exportaciones`, como(ownerB))).status).toBe(403);
  });

  it('la clave del panel de Nubimio (skg_) no abre estas rutas', async () => {
    const r = await call('POST', `/api/workspaces/${wsA.id}/exportaciones`, { authorization: 'Bearer skg_' + '0'.repeat(48) });
    expect(r.status).toBe(401);
  });
});

describe('exportación pedida por el propietario', () => {
  let id = '';
  let zip: Map<string, Buffer>;

  beforeAll(async () => {
    const r = await call('POST', `/api/portal/accounts/${wsA.id}/exportaciones`, como(ownerA));
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    expect(r.json.exportacion.estado).toBe('preparando');
    id = r.json.exportacion.id;
    await esperarExportaciones();
    zip = await abrirZip(rutaExportacion(id)!);
  });

  it('queda lista, con huella, tamaño y caducidad a 7 días, y el fichero en 0600', async () => {
    const e = fila(id);
    expect(e.estado).toBe('lista');
    expect(e.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(e.bytes).toBe(fs.statSync(rutaExportacion(id)!).size);
    expect(e.expires_at! - e.lista_at!).toBe(DIAS_EXPORTACION * 86_400_000);
    expect(fs.statSync(rutaExportacion(id)!).mode & 0o777).toBe(0o600);
    expect(path.dirname(rutaExportacion(id)!)).toBe(carpetaExportaciones());
  });

  it('lleva los datos de la cuenta, la factura emitida con su PDF, la web y el resto', () => {
    const cuenta = JSON.parse(zip.get('cuenta.json')!.toString());
    expect(cuenta).toMatchObject({ name: 'Panadería Ñandú', taxId: '12345678Z', address: 'Calle Mayor 1', ofertas: { estado: 'sin_informar', fecha: null } });
    expect(cuenta.equipo.map((p: { email: string }) => p.email).sort()).toEqual(['duena@a.test', 'miembro@a.test']);
    const facturas = JSON.parse(zip.get('facturas.json')!.toString());
    expect(facturas).toHaveLength(1);
    expect(facturas[0].number).toBe('F-0001');
    expect(zip.get('facturas/factura-F-0001.pdf')!.subarray(0, 5).toString()).toBe('%PDF-');
    expect(zip.get('web/Web-de-la-panaderia/Portada/index.html')!.toString()).toBe('<h1>Pan</h1>');
    expect(zip.get('web/Web-de-la-panaderia/Portada.redirecciones.csv')!.toString()).toContain('"/pan.php";"/";"301"');
    expect(zip.get('web/Web-de-la-panaderia/Portada/css/estilo.css')!.toString()).toBe('h1{color:red}');
    expect(zip.get('web/Web-de-la-panaderia/Tienda/REPOSITORIO.txt')!.toString()).toContain('https://github.com/ejemplo/tienda');
    expect(JSON.parse(zip.get('solicitudes.json')!.toString())[0]).toMatchObject({ asunto: 'Cambiar horario', mensaje: 'Abrimos a las 8' });
    expect(JSON.parse(zip.get('whatsapp.json')!.toString()).conversaciones[0].mensajes[0].texto).toBe('Hola, ¿abrís mañana?');
    expect(JSON.parse(zip.get('whatsapp.json')!.toString()).conversaciones[0].notas).toEqual([{ texto: 'Prefiere las tardes', fecha: 4 }]);
    expect(JSON.parse(zip.get('aceptaciones.json')!.toString())[0]).toMatchObject({ documento: 'encargo', ip: '203.0.113.7' });
    const altas = zip.get('altas.json')!.toString();
    expect(JSON.parse(altas)).toMatchObject([{ negocio: 'Horno Ana', dominio: 'horno.test', direccionesIndicadas: ['info'], buzonesCreados: ['info@horno.test'], avisoLegal: { domicilio: 'Calle Mayor 1' } }]);
    expect(altas).not.toMatch(/SECRET|INTERNO/);
    const documentos = JSON.parse(zip.get('documentos.json')!.toString());
    expect(documentos.map((d: { titulo: string }) => d.titulo)).toEqual(['Acuerdo firmado']);
    expect(zip.get(`documentos/${documentos[0].referencia}-acuerdo-firmado.pdf`)!.subarray(0, 5).toString()).toBe('%PDF-');
    expect(zip.has('servicios.json')).toBe(true);
    expect(zip.has('actividad.json')).toBe(true);
    expect(zip.get('correo/LEEME.txt')!.toString()).toContain('buzones por separado');
  });

  it('el LEEME explica para qué se usan los datos y enlaza la privacidad (art. 15.1)', () => {
    const leeme = zip.get('LEEME.txt')!.toString();
    expect(leeme).toContain('Finalidad, destinatarios y plazo de conservación de tus datos');
    expect(leeme).toContain('https://www.nubimio.test/privacidad');
  });

  it('nunca lleva lo interno ni secretos: notas, borradores, valores de variables ni otra cuenta', () => {
    const todo = [...zip.values()].map((b) => b.toString('latin1')).join('\n');
    for (const secreto of ['NOTA-INTERNA-SECRETA', 'BORRADOR-SECRETO', 'NOTA-DE-SOLICITUD-SECRETA', 'VALOR-DE-VARIABLE-SECRETO', 'dueno@b.test', 'password', '$scrypt']) {
      expect(todo, secreto).not.toContain(secreto);
    }
  });

  it('whatsapp.json lleva también los botones que acompañaban a un mensaje', () => {
    const mensajes = JSON.parse(zip.get('whatsapp.json')!.toString()).conversaciones[0].mensajes;
    expect(mensajes.find((m: Json) => m.tipo === 'botones')).toMatchObject({ texto: 'Elige', forma: { botones: ['Ver los servicios'] } });
    expect(mensajes[0]).not.toHaveProperty('forma');
  });

  it('whatsapp.json no lleva códigos de verificación ni PIN', () => {
    const wa = zip.get('whatsapp.json')!.toString();
    expect(wa).not.toMatch(/482\s*913/);
    expect(wa).not.toContain('77341');
    expect(wa.match(/\[código omitido\]/g)).toHaveLength(2);
    // Un mensaje normal con cifras se conserva: es un dato del cliente.
    expect(mensajeSinCodigos('Mi teléfono es 600000000')).toBe('Mi teléfono es 600000000');
    expect(mensajeSinCodigos('28901')).toBe('28901');
  });

  it('servicios.json solo lleva nombre, clase, estado y dominios: ni variables ni configuración', () => {
    const servicios = JSON.parse(zip.get('servicios.json')!.toString()).flatMap((p: Json) => p.services);
    expect(servicios).toHaveLength(3);
    for (const s of servicios) expect(Object.keys(s).sort()).toEqual(['domains', 'id', 'kind', 'name', 'status']);
    const crudo = zip.get('servicios.json')!.toString();
    expect(crudo).not.toContain('CLAVE_SECRETA');
    expect(crudo).not.toContain('VALOR-DE-VARIABLE-SECRETO');
  });

  it('de una web subida no salen .env, claves ni .git, y el LEEME lo dice', () => {
    const nombres = [...zip.keys()];
    expect(nombres.filter((n) => n.startsWith('web/') && esFicheroSensible(n))).toEqual([]);
    const todo = [...zip.values()].map((b) => b.toString('latin1')).join('\n');
    expect(todo).not.toMatch(/SECRETO-(ENV|PEM|KEY|GIT)/);
    expect(zip.get('LEEME.txt')!.toString()).toContain('no se incluyen 7 ficheros de claves');
  });

  it('la copia temporal de cada base va en el ZIP y se borra del servidor', () => {
    expect(zip.get('bases/Web-de-la-panaderia/Datos/postgres-prueba-copia.sql.gz')!.toString()).toBe('VOLCADO');
    expect(copias.hechas).toHaveLength(1);
    expect(fs.existsSync(copias.hechas[0])).toBe(false);
  });

  it('avisa al propietario, de usted, con la fecha en que caduca', () => {
    const aviso = correo.enviados.find((m) => m.kind === 'access_export');
    expect(aviso?.to).toBe('duena@a.test');
    expect(aviso?.details?.map((d) => d.label)).toContain('Disponible hasta');
  });

  it('el propietario lo descarga en flujo, sin caché, y queda anotado', async () => {
    const r = await call('GET', `/api/portal/accounts/${wsA.id}/exportaciones/${id}/descarga`, como(ownerA));
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/zip');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.raw.rawPayload.length).toBe(fila(id).bytes);
    expect(fila(id).descargada_at).not.toBeNull();
    expect(listAudit({ limit: 50 }).some((a) => a.action === 'portal_exportacion_descargada')).toBe(true);
  });

  it('el propietario de otra cuenta no la descarga ni por su id', async () => {
    const r = await call('GET', `/api/portal/accounts/${wsB.id}/exportaciones/${id}/descarga`, como(ownerB));
    expect(r.status).toBe(404);
  });

  it('el cliente puede pedir una cada 24 horas', async () => {
    const r = await call('POST', `/api/portal/accounts/${wsA.id}/exportaciones`, como(ownerA));
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('export_too_soon');
  });

  it('al caducar se borra el ZIP y queda la fila como prueba; la descarga da 410', async () => {
    await exportacionesTick(Date.now() + (DIAS_EXPORTACION + 1) * 86_400_000);
    expect(fs.existsSync(rutaExportacion(id)!)).toBe(false);
    const e = fila(id);
    expect(e.estado).toBe('caducada');
    expect(e.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect((await call('GET', `/api/portal/accounts/${wsA.id}/exportaciones/${id}/descarga`, como(ownerA))).status).toBe(410);
  });
});

describe('exportación pedida por la administración', () => {
  it('con sesión la pide, la lista y la baja; sin tope de 24 horas', async () => {
    const r = await call('POST', `/api/workspaces/${wsA.id}/exportaciones`, adminSession());
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    await esperarExportaciones();
    const lista = await call('GET', `/api/workspaces/${wsA.id}/exportaciones`, adminSession());
    expect(lista.json.exportaciones[0]).toMatchObject({ id: r.json.exportacion.id, estado: 'lista' });
    const d = await call('GET', `/api/workspaces/${wsA.id}/exportaciones/${r.json.exportacion.id}/descarga`, adminSession());
    expect(d.status).toBe(200);
    // La descarga de la administración no cuenta como entrega al cliente.
    expect(fila(r.json.exportacion.id).descargada_at).toBeNull();
  });

  it('la copia temporal se borra también si la base es demasiado grande o no se puede leer', async () => {
    const pedir = async () => {
      copias.hechas.length = 0;
      const r = await call('POST', `/api/workspaces/${wsA.id}/exportaciones`, adminSession());
      expect(r.status, JSON.stringify(r.json)).toBe(202);
      await esperarExportaciones();
      expect(copias.hechas).toHaveLength(1);
      expect(fs.existsSync(copias.hechas[0])).toBe(false);
      return (await abrirZip(rutaExportacion(r.json.exportacion.id)!)).get('LEEME.txt')!.toString();
    };
    copias.bytes = MAX_BYTES_COPIA_BASE + 1;
    expect(await pedir()).toContain('más de 500 MB');
    copias.bytes = null;
    const real = fs.promises.readFile;
    const leer = vi.spyOn(fs.promises, 'readFile').mockImplementation(((ruta: never, ...resto: never[]) =>
      String(ruta).includes(`${path.sep}backups${path.sep}`) ? Promise.reject(new Error('disco')) : real(ruta, ...resto)) as never);
    try {
      expect(await pedir()).toContain('No se ha podido copiar la base de datos');
    } finally {
      leer.mockRestore();
    }
  });

  it('una preparación interrumpida por un reinicio queda en error al pasar el tick', async () => {
    negocioRun(
      "INSERT INTO exportaciones (id, workspace_id, estado, pedida_por, via, created_at) VALUES ('exp_colgada01', ?, 'preparando', 'x', 'admin', 1)",
      wsB.id,
    );
    await exportacionesTick();
    expect(fila('exp_colgada01')).toMatchObject({ estado: 'error' });
  });
});
