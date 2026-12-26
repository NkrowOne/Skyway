/**
 * Documentos y contratos (`documentos.ts`): lo firmado no cambia, solo firma el
 * cliente con su código, un cliente nunca ve lo de otro, los PDF se guardan
 * cifrados y con su huella, y el archivo se busca y se purga a su plazo.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Correo = { to: string; subject: string; details?: { label: string; value: string }[]; attachments?: { filename: string; content: Buffer }[]; paragraphs?: string[] };
const correo = vi.hoisted(() => ({ falla: false, enviados: [] as unknown[], avisos: [] as { subject: string }[] }));
vi.mock('../src/brandmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/brandmail')>()),
  canSendMail: () => true,
  sendBrandMail: async (m: unknown) => {
    if (correo.falla) return { ok: false as const, error: 'sin conexión' };
    correo.enviados.push(m);
    return { ok: true as const };
  },
  notifyAdmin: async (n: { subject: string }) => {
    correo.avisos.push(n);
  },
}));

import { guardarSecreto } from '../src/ajustessecretos';
import { buildApp, ocultarTokensDeRuta } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { config } from '../src/config';
import { closeDb, createUser, createWorkspaceRow, initDb, insertApiToken, insertPortalKey, listAudit, listWorkspaceUsers, negocioAll, negocioGet, negocioRun, updateWorkspace } from '../src/db';
import { CODIGO_INTENTOS, CODIGO_TTL_MS, MAX_PDF_BYTES, conexionDe, documentosTick, errorPdf, firmasDe, getDocumento, leerFichero, registroIntegro, suprimirDocumentos } from '../src/documentos';
import { cuentaConContrato, estadoLegalDe, registrarFinContrato } from '../src/legal';
import { activarLegalWeb, sincronizarLegalWeb } from '../src/legalweb';
import { plantillaDe, rellenar, mismosSubencargados } from '../src/plantillasdocumentos';
import { textoDePagina } from '../src/legaltexto';
import { purgarPlazos } from '../src/plazos';
import { generatePortalKey } from '../src/portalauth';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { guardarAjustesSms } from '../src/verificacionmovil';
import { configurarLegal, cuentaAceptaLegal } from './legal-helper';
import { textoPdf } from './textopdf';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Metodo = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const DIA = 86_400_000;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< >>\n%%EOF\n', 'latin1');
/** Un PNG RGBA con un filtro distinto en cada fila, como los que escribe un editor de imágenes. */
function pngDePrueba(ancho: number, alto: number): Buffer {
  const trozo = (tipo: string, d: Buffer) => {
    const largo = Buffer.alloc(4);
    largo.writeUInt32BE(d.length);
    return Buffer.concat([largo, Buffer.from(tipo, 'latin1'), d, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(ancho, 0);
  ihdr.writeUInt32BE(alto, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const filas = Array.from({ length: alto }, (_, i) => Buffer.concat([Buffer.from([i % 5]), Buffer.alloc(ancho * 4, i)]));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), trozo('IHDR', ihdr), trozo('IDAT', zlib.deflateSync(Buffer.concat(filas))), trozo('IEND', Buffer.alloc(0))]);
}
const PDF_CERTIFICADO = Buffer.from('%PDF-1.4\n<< /Type /Sig /SubFilter /ETSI.CAdES.detached /ByteRange [0 1 2 3] >>\n%%EOF\n', 'latin1');

let app: FastifyInstance;
let ws: WorkspaceRow;
let otra: WorkspaceRow;
let ana: UserRow;
let bruno: UserRow;
let adminCookie = '';
let skyToken = '';
let portalKey = '';

async function call(method: Metodo, url: string, headers: Record<string, string>, body?: unknown) {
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
    /* sin JSON */
  }
  return { status: r.statusCode, json, headers: r.headers, raw: r.rawPayload };
}

const conSesion = () => ({ cookie: adminCookie, ...SAME_ORIGIN });
const portal = (u: UserRow = ana) => ({ authorization: `Bearer ${portalKey}`, 'x-portal-user': u.id, 'x-portal-client-ip': '203.0.113.7', 'x-portal-client-ua': 'Navegador de prueba' });
const base = (w: WorkspaceRow = ws) => `/api/portal/accounts/${w.id}/documentos`;
const FIRMANTE = { nombre: 'Ana García Núñez', nif: '12345678Z', calidad: 'Representante legal' } as const;
const generar = (extra: Record<string, unknown> = {}) =>
  call('POST', '/api/documentos/generar', conSesion(), { workspaceId: ws.id, tipo: 'encargo', ...FIRMANTE, campos: { subencargados: 'Servidor: Ejemplo, Alemania' }, ...extra });

async function pendiente(extra: Record<string, unknown> = {}): Promise<Json> {
  const g = await generar(extra);
  expect(g.status, JSON.stringify(g.json)).toBe(201);
  const e = await call('POST', `/api/documentos/${g.json.documento.id}/enviar`, conSesion(), { firmo: true });
  expect(e.status, JSON.stringify(e.json)).toBe(200);
  return e.json.documento;
}
const ultimo = () => correo.enviados.at(-1) as Correo;
const codigoRecibido = () => ultimo().details!.find((d) => d.label === 'Código')!.value;
const huella = (d: Json, clase = 'original') => d.ficheros.find((f: Json) => f.clase === clase).sha256;
const firmar = (d: Json, codigo: string, extra: Record<string, unknown> = {}) => call('POST', `${base()}/${d.id}/firmar`, portal(), { ...FIRMANTE, codigo, sha256: huella(d), acepto: true, ...extra });

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Titular de Prueba', taxId: '12345678Z', address: 'Calle de Ejemplo, 1\n28001 Madrid', email: 'hola@nubimio.test' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  configurarLegal();
  ws = createWorkspaceRow('Peluquería Ágata');
  updateWorkspace(ws.id, { billing_tax_id: 'B12345674', billing_address: 'Calle Mayor, 1', billing_email: 'ana@cliente.test' });
  otra = createWorkspaceRow('Taller Bruno');
  ana = createUser('ana@cliente.test', hashPassword('secreto123'), 'owner', ws.id);
  bruno = createUser('bruno@cliente.test', hashPassword('secreto123'), 'owner', otra.id);
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();
  const r = await call('POST', '/api/auth/login', SAME_ORIGIN, { email: admin.email, password: 'secreto123' });
  const set = r.headers['set-cookie'];
  adminCookie = (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  correo.falla = false;
  correo.enviados.length = 0;
  correo.avisos.length = 0;
});

describe('plantillas', () => {
  it('rellena campos y casillas, y un campo sin valor es un error', () => {
    expect(rellenar('Hola {{a}}{{#b}}, sí{{/b}}{{^b}}, no{{/b}}.', { a: 'X', b: 'si' })).toBe('Hola X, sí.');
    expect(rellenar('Hola {{a}}{{#b}}, sí{{/b}}{{^b}}, no{{/b}}.', { a: 'X' })).toBe('Hola X, no.');
    expect(() => rellenar('{{falta}}', {})).toThrow('falta');
  });

  it('compara los subencargados con la página, aunque lleve enlaces', () => {
    const pagina = textoDePagina('<main><div data-legal="texto"><p>Escriba a <a href="mailto:a@b.test">a@b.test</a>.</p><h2>Anexo II. Subencargados</h2><ul><li>Uno (Alemania).</li><li>Dos (Francia).</li></ul></div></main>');
    expect(pagina).toContain('Enlaces: mailto:a@b.test');
    expect(mismosSubencargados('- Uno (Alemania).\n- Dos (Francia).', pagina)).toBe(true);
    expect(mismosSubencargados('- Uno (Alemania).', pagina)).toBe(false);
  });

  it('sin datos fiscales del cliente o con un campo vacío no se genera nada', async () => {
    const sinDatos = await generar({ workspaceId: otra.id });
    expect(sinDatos.status).toBe(409);
    expect(sinDatos.json.code).toBe('client_incomplete');
    const vacio = await generar({ campos: {} });
    expect(vacio.status).toBe(400);
    expect(vacio.json.error).toContain('Subencargados');
    expect(negocioAll('SELECT id FROM documentos')).toHaveLength(0);
  });

  it('el anexo se genera con sus apartados', async () => {
    const r = await generar({
      tipo: 'anexo_medida',
      campos: { servicio: 'reserva de citas', presupuesto: 'PRE1', personas: 'clientes', datos: 'nombre', categorias: 'ninguna', proveedores: 'Ejemplo, Alemania, servidor, UE', citas: 'si' },
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const borrado = await call('DELETE', `/api/documentos/${r.json.documento.id}`, conSesion());
    expect(borrado.status).toBe(200);
    expect(fs.readdirSync(path.join(config.dataDir, 'documentos'))).toHaveLength(0);
  });
});

describe('firma en línea', () => {
  it('el justificante dice desde dónde firmó el cliente, nunca quien firma por Nubimio', () => {
    const desde = { ip: '203.0.113.9', ua: 'Navegador' };
    expect(conexionDe({ parte: 'cliente', ...desde })).toEqual(['- **Dirección IP:** 203.0.113.9', '- **Navegador:** Navegador']);
    expect(conexionDe({ parte: 'nubimio', ...desde })).toEqual([]);
  });

  it('de principio a fin: código, firma, justificante, copia por correo y contrato aceptado', async () => {
    const g = await generar();
    const id = g.json.documento.id;
    expect(g.json.documento.referencia).toMatch(/^DOC\d{4}\d{4}$/);
    // Un borrador no existe para el cliente.
    expect((await call('GET', `${base()}/${id}`, portal())).status).toBe(404);
    expect((await call('POST', `/api/documentos/${id}/enviar`, conSesion(), {})).status).toBe(400);
    const e = await call('POST', `/api/documentos/${id}/enviar`, conSesion(), { firmo: true });
    expect(e.json).toMatchObject({ avisado: false, documento: { estado: 'pendiente' } });
    // Sin marcar el aviso no sale ningún correo.
    expect(correo.enviados).toHaveLength(0);
    // El botón abre el documento y el texto dice cómo acceder al Área para las otras formas de firma.
    expect((await call('POST', `/api/documentos/${id}/avisar`, conSesion(), {})).json.avisado).toBe(true);
    expect(JSON.stringify(ultimo())).toContain('con esta dirección de correo, ana@cliente.test');

    const ver = await call('GET', `${base()}/${id}`, portal());
    expect(ver.status).toBe(200);
    expect(ver.json.documento.declaracion).toContain('Peluquería Ágata');
    expect(ver.json.documento.notas).toBeUndefined();
    const pdf = await call('GET', `${base()}/${id}/ficheros/original`, portal());
    expect(pdf.headers['content-disposition']).toContain('attachment');
    expect(crypto.createHash('sha256').update(pdf.raw).digest('hex')).toBe(huella(ver.json.documento));

    expect(cuentaConContrato(ws.id, ['encargo'])).toBe(false);
    const c = await call('POST', `${base()}/${id}/codigo`, portal(), {});
    expect(c.status, JSON.stringify(c.json)).toBe(200);
    expect(c.json.correo).toMatch(/^an•+@cliente\.test$/);
    expect(ultimo().to).toBe('ana@cliente.test');
    const codigo = codigoRecibido();
    expect(ultimo().subject).not.toContain(codigo);
    // El código no queda guardado ni en el registro.
    expect(JSON.stringify([negocioAll('SELECT * FROM documento_codigos'), negocioAll('SELECT * FROM documento_eventos'), listAudit({})])).not.toContain(codigo);

    const f = await firmar(ver.json.documento, codigo);
    expect(f.status, JSON.stringify(f.json)).toBe(200);
    expect(f.json.documento.estado).toBe('firmado');
    expect(f.json.documento.ficheros.map((x: Json) => x.clase)).toEqual(['original', 'justificante']);

    const [nuestra, suya] = firmasDe(id);
    expect(nuestra).toMatchObject({ parte: 'nubimio', metodo: 'sesion', nombre: 'Titular de Prueba', cargo: 'Titular, en su propio nombre' });
    expect(suya).toMatchObject({ parte: 'cliente', metodo: 'codigo', nombre: 'Ana García Núñez', ip: '203.0.113.7', ua: 'Navegador de prueba', correo: 'ana@cliente.test' });
    expect(suya.sha256).toBe(nuestra.sha256);
    expect(suya.codigo_validado_at).toBeGreaterThanOrEqual(suya.codigo_enviado_at!);
    expect(registroIntegro(id)).toBe(true);

    expect(ultimo()).toMatchObject({ to: 'ana@cliente.test', subject: expect.stringContaining('Documento firmado') });
    expect(ultimo().attachments).toHaveLength(2);
    expect(getDocumento(id).copia_pendiente).toBe(0);

    // Vale como el contrato aceptado, sin las condiciones de dominios.
    expect(cuentaConContrato(ws.id, ['encargo'])).toBe(true);
    expect(cuentaConContrato(ws.id)).toBe(false);
    expect(estadoLegalDe(ws.id).find((d) => d.documento === 'encargo')?.aceptada?.version).toBe(plantillaDe('encargo')!.version);

    // Las condiciones de dominios solo se piden a quien tiene un dominio gestionado por Nubimio.
    const dominios = () => estadoLegalDe(ws.id).find((d) => d.documento === 'dominios');
    expect(dominios()).toMatchObject({ aplica: false });
    negocioRun("INSERT INTO registros_dominio (id, dominio, workspace_id, registrador, estado, created_at, updated_at) VALUES ('dom_doc', 'cliente-doc.es', ?, 'dondominio', 'hecho', 1, 1)", ws.id);
    expect(dominios()).toMatchObject({ aplica: true });
    negocioRun("DELETE FROM registros_dominio WHERE id = 'dom_doc'");

    // Un firmado ni se anula ni se borra ni se vuelve a firmar.
    expect((await call('POST', `/api/documentos/${id}/anular`, conSesion(), { motivo: 'prueba' })).status).toBe(409);
    expect((await call('DELETE', `/api/documentos/${id}`, conSesion())).status).toBe(409);
    expect((await firmar(ver.json.documento, codigo)).status).toBe(409);
  });

  it('el código: intentos contados, caduca, no vale para otro documento y uno nuevo anula el anterior', async () => {
    const a = await pendiente();
    const b = await pendiente();
    await call('POST', `${base()}/${a.id}/codigo`, portal(), {});
    const codigo = codigoRecibido();
    const malo = codigo === '000000' ? '111111' : '000000';
    expect((await call('POST', `${base()}/${a.id}/codigo`, portal(), {})).status).toBe(429);
    expect((await firmar(b, codigo)).json.code).toBe('code_expired');
    expect((await firmar(a, codigo, { sha256: '0'.repeat(64) })).json.code).toBe('document_changed');
    expect((await firmar(a, codigo, { acepto: false })).status).toBe(400);
    // Varias a la vez no suman más intentos de los que hay.
    const rs = await Promise.all(Array.from({ length: CODIGO_INTENTOS + 3 }, () => firmar(a, malo)));
    expect(rs.filter((r) => r.json.code === 'code_invalid')).toHaveLength(CODIGO_INTENTOS);
    expect((await firmar(a, codigo)).json.code).toBe('code_expired');

    negocioRun('UPDATE documento_codigos SET enviado_at = enviado_at - 61000 WHERE documento_id = ?', a.id);
    await call('POST', `${base()}/${a.id}/codigo`, portal(), {});
    negocioRun('UPDATE documento_codigos SET expira_at = expira_at - ? WHERE documento_id = ?', CODIGO_TTL_MS, a.id);
    expect((await firmar(a, codigoRecibido())).json.code).toBe('code_expired');
    expect(getDocumento(a.id).estado).toBe('pendiente');
  });

  it('dos firmas a la vez: solo cuenta una', async () => {
    const d = await pendiente();
    await call('POST', `${base()}/${d.id}/codigo`, portal(), {});
    const codigo = codigoRecibido();
    const rs = await Promise.all([1, 2, 3].map(() => firmar(d, codigo)));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(firmasDe(d.id)).toHaveLength(2);
  });

  it('si el correo falla, la firma vale y la copia se reintenta', async () => {
    const d = await pendiente();
    await call('POST', `${base()}/${d.id}/codigo`, portal(), {});
    const codigo = codigoRecibido();
    correo.falla = true;
    expect((await firmar(d, codigo)).status).toBe(200);
    expect(getDocumento(d.id).copia_pendiente).toBe(1);
    await documentosTick(Date.now() + DIA);
    expect(correo.avisos.map((x) => x.subject).join()).toContain('Sin enviar');
    correo.falla = false;
    await documentosTick();
    expect(getDocumento(d.id).copia_pendiente).toBe(0);
    expect(ultimo().attachments).toHaveLength(2);
  });

  it('el cliente puede rechazarlo y se avisa a la administración', async () => {
    const d = await pendiente();
    const r = await call('POST', `${base()}/${d.id}/rechazar`, portal(), { motivo: 'Falta un dato' });
    expect(r.json.documento.estado).toBe('rechazado');
    expect(correo.avisos).toHaveLength(1);
  });
});

describe('el enlace del aviso de firma', () => {
  const sinSesion = (ip = '198.51.100.9') => ({ authorization: `Bearer ${portalKey}`, 'x-portal-client-ip': ip, 'x-portal-client-ua': 'Navegador del correo' });
  const porEnlace = (t: string) => `/api/portal/documentos/by-token/${t}`;
  const abre = (t: string) => call('GET', porEnlace(t), sinSesion());
  const enlaceDelCorreo = () => {
    const url = (ultimo() as Correo & { action: { url: string } }).action.url;
    expect(url).toMatch(/^https:\/\/www\.nubimio\.test\/firmar\?t=[A-Za-z0-9_-]{43}$/);
    return url.split('t=')[1];
  };
  async function conEnlace(): Promise<{ doc: Json; token: string }> {
    const d = await pendiente();
    expect((await call('POST', `/api/documentos/${d.id}/avisar`, conSesion(), {})).json.avisado).toBe(true);
    return { doc: d, token: enlaceDelCorreo() };
  }

  it('abrirlo enseña ese documento, sin firmar, sin gastar el enlace y sin enviar el código', async () => {
    const { doc, token } = await conEnlace();
    const antes = correo.enviados.length;
    const ver = await abre(token);
    expect(ver.status, JSON.stringify(ver.json)).toBe(200);
    expect(ver.json.documento).toMatchObject({ id: doc.id, estado: 'pendiente' });
    expect(ver.json.correo).toMatch(/^an•+@cliente\.test$/);
    expect(ver.json.documento.notas).toBeUndefined();
    const pdf = await call('GET', `${porEnlace(token)}/original`, sinSesion());
    expect(crypto.createHash('sha256').update(pdf.raw).digest('hex')).toBe(huella(ver.json.documento));
    expect((await abre(token)).status).toBe(200);
    expect(correo.enviados.length).toBe(antes);
    expect(getDocumento(doc.id).estado).toBe('pendiente');
    // En la base solo queda la huella, y la entrada queda en la auditoría con la dirección y la IP.
    expect(JSON.stringify(negocioAll('SELECT * FROM documento_enlaces'))).not.toContain(token);
    const apunte = listAudit({}).find((a) => a.action === 'portal_document_link');
    expect(apunte!.detail).toContain('ana@cliente.test');
    expect(apunte!.detail).toContain('198.51.100.9');
    expect(ocultarTokensDeRuta(`${porEnlace(token)}/firmar`)).not.toContain(token);
    // La clave de la web sigue siendo obligatoria.
    expect((await call('GET', porEnlace(token), {})).status).toBe(401);
  });

  it('se firma con el código que llega a esa dirección, y la prueba dice que se entró por el enlace', async () => {
    const { doc, token } = await conEnlace();
    const ver = (await abre(token)).json.documento;
    const c = await call('POST', `${porEnlace(token)}/codigo`, sinSesion(), {});
    expect(c.status, JSON.stringify(c.json)).toBe(200);
    expect(ultimo().to).toBe('ana@cliente.test');
    const f = await call('POST', `${porEnlace(token)}/firmar`, sinSesion(), { ...FIRMANTE, codigo: codigoRecibido(), sha256: huella(ver), acepto: true });
    expect(f.status, JSON.stringify(f.json)).toBe(200);
    expect(f.json.documento.estado).toBe('firmado');
    const suya = firmasDe(doc.id).find((x) => x.parte === 'cliente')!;
    expect(suya).toMatchObject({ metodo: 'codigo', correo: 'ana@cliente.test', ip: '198.51.100.9' });
    expect(suya.enlace_at).toBeGreaterThan(0);
    expect(registroIntegro(doc.id)).toBe(true);
    const justificante = textoPdf(await leerFichero(doc.id, 'justificante'));
    expect(justificante).toContain('enlace personal del aviso');
    expect(justificante).toContain('Enlace del aviso');
    // Firmado, el enlace ya no abre nada.
    expect((await abre(token)).status).toBe(404);
  });

  it('caducado, sustituido, anulado o inventado responde lo mismo, y lo borrado no revive', async () => {
    const { doc, token } = await conEnlace();
    const inventado = await abre('x'.repeat(43));
    expect(inventado.status).toBe(404);
    expect(inventado.json.code).toBe('link_invalid');
    const igual = async (t: string) => {
      const r = await abre(t);
      expect(r.status).toBe(404);
      expect(r.json).toEqual(inventado.json);
      expect((await call('POST', `${porEnlace(t)}/codigo`, sinSesion(), {})).status).toBe(404);
    };
    const avisaDeNuevo = async () => {
      expect((await call('POST', `/api/documentos/${doc.id}/avisar`, conSesion(), {})).json.avisado).toBe(true);
      return enlaceDelCorreo();
    };
    // Un aviso nuevo deja sin valor el anterior.
    let nuevo = await avisaDeNuevo();
    await igual(token);
    expect((await abre(nuevo)).status).toBe(200);
    // Si el correo no sale, el que había sigue valiendo.
    correo.falla = true;
    expect((await call('POST', `/api/documentos/${doc.id}/avisar`, conSesion(), {})).json.avisado).toBe(false);
    correo.falla = false;
    expect((await abre(nuevo)).status).toBe(200);
    // Caducado.
    negocioRun('UPDATE documento_enlaces SET expira_at = ? WHERE documento_id = ?', Date.now() - 1, doc.id);
    await igual(nuevo);
    // Cambia el correo de quien firma, se suspende la cuenta o pide la baja: se borra, y deshacerlo no lo recupera.
    const casos: [hacer: () => void, deshacer: () => void][] = [
      [
        () => negocioRun('UPDATE users SET email = ? WHERE id = ?', 'otra@cliente.test', ana.id),
        () => negocioRun('UPDATE users SET email = ? WHERE id = ?', ana.email, ana.id),
      ],
      [
        () => updateWorkspace(ws.id, { status: 'suspended' }),
        () => updateWorkspace(ws.id, { status: 'active' }),
      ],
      [
        () => negocioRun('INSERT INTO contratos_fin_previsto (workspace_id, fin_at, created_at, pedido_at) VALUES (?, ?, ?, ?)', ws.id, Date.now() + 30 * DIA, Date.now(), Date.now()),
        () => negocioRun('DELETE FROM contratos_fin_previsto WHERE workspace_id = ?', ws.id),
      ],
    ];
    for (const [hacer, deshacer] of casos) {
      nuevo = await avisaDeNuevo();
      expect((await abre(nuevo)).status).toBe(200);
      hacer();
      await igual(nuevo);
      deshacer();
      await igual(nuevo);
    }
    nuevo = await avisaDeNuevo();
    // Anulado.
    await call('POST', `/api/documentos/${doc.id}/anular`, conSesion(), { motivo: 'prueba' });
    await igual(nuevo);
    expect(negocioAll('SELECT * FROM documento_enlaces WHERE documento_id = ?', doc.id)).toHaveLength(0);
  });

  const eventos = async (id: string): Promise<Json[]> => (await call('GET', `/api/documentos/${id}`, conSesion())).json.documento.eventos;
  const otroMinuto = (id: string) => negocioRun('UPDATE documento_codigos SET enviado_at = enviado_at - 61000 WHERE documento_id = ?', id);

  it('con 20 códigos incorrectos el enlace se borra, se avisa y el historial lo cuenta', async () => {
    const { doc, token } = await conEnlace();
    const desde = sinSesion('198.51.100.20');
    const ver = (await abre(token)).json.documento;
    await call('GET', `${porEnlace(token)}/original`, desde);
    let r = { status: 0, json: null as Json };
    for (let n = 0; n < 20 / CODIGO_INTENTOS; n += 1) {
      otroMinuto(doc.id);
      expect((await call('POST', `${porEnlace(token)}/codigo`, desde, {})).status).toBe(200);
      const codigo = codigoRecibido() === '000000' ? '111111' : '000000';
      for (let i = 0; i < CODIGO_INTENTOS; i += 1) {
        r = await call('POST', `${porEnlace(token)}/firmar`, desde, { ...FIRMANTE, codigo, sha256: huella(ver), acepto: true });
      }
    }
    expect([r.status, r.json.code]).toEqual([404, 'link_invalid']);
    expect((await abre(token)).status).toBe(404);
    expect(getDocumento(doc.id).estado).toBe('pendiente');
    expect(correo.avisos.map((a) => a.subject)).toEqual([`Enlace de firma anulado: ${doc.titulo}`]);
    const hechos = await eventos(doc.id);
    expect(hechos.filter((e) => e.tipo === 'codigo_erroneo')).toHaveLength(20);
    expect(hechos.filter((e) => ['codigo_erroneo', 'descargado'].includes(e.tipo)).every((e) => e.detalle.includes('enlace del aviso'))).toBe(true);
    expect(hechos.some((e) => e.tipo === 'enlace_anulado')).toBe(true);
    expect(registroIntegro(doc.id)).toBe(true);
    // El aviso siguiente empieza de cero.
    await call('POST', `/api/documentos/${doc.id}/avisar`, conSesion(), {});
    expect((await abre(enlaceDelCorreo())).status).toBe(200);
  });

  it('admite 10 códigos en total; uno que no sale no cuenta y el undécimo borra el enlace', async () => {
    const { doc, token } = await conEnlace();
    const pide = () => {
      otroMinuto(doc.id);
      return call('POST', `${porEnlace(token)}/codigo`, sinSesion('198.51.100.21'), {});
    };
    const gastados = () => negocioGet<{ codigos: number }>('SELECT codigos FROM documento_enlaces WHERE documento_id = ?', doc.id)!.codigos;
    // El freno por hora se prueba aparte: aquí se parte de nueve ya pedidos.
    negocioRun('UPDATE documento_enlaces SET codigos = 9 WHERE documento_id = ?', doc.id);
    correo.falla = true;
    expect((await pide()).status).toBe(502);
    correo.falla = false;
    expect(gastados()).toBe(9);
    expect((await pide()).status).toBe(200);
    const antes = correo.enviados.length;
    const r = await pide();
    expect([r.status, r.json.code]).toEqual([404, 'link_invalid']);
    expect(correo.enviados).toHaveLength(antes);
    expect(correo.avisos.map((a) => a.subject)).toEqual([`Enlace de firma anulado: ${doc.titulo}`]);
    expect((await abre(token)).status).toBe(404);
  });
});

describe('firma con el código por SMS', () => {
  const sms: { message: string; recipient: { msisdn: string }[] }[] = [];
  let falla = false;
  const verificadoHace = (ms: number) => negocioRun('INSERT OR REPLACE INTO sms_moviles (workspace_id, numero, verificado_at, user_id) VALUES (?, ?, ?, ?)', ws.id, '34612345678', Date.now() - ms, ana.id);
  beforeAll(() => {
    guardarSecreto('sms.labsmobileToken', 'token-de-prueba');
    guardarAjustesSms({ activo: true, usuario: 'prueba@ejemplo.com', remitente: '34600000000', exigirCodigo: true });
  });
  beforeEach(() => {
    sms.length = 0;
    falla = false;
    negocioRun('DELETE FROM sms_envios');
    vi.stubGlobal('fetch', async (_url: string, o: { body: string }) => {
      sms.push(JSON.parse(o.body));
      return new Response(JSON.stringify({ code: falla ? '30' : '0' }), { status: 200 });
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    guardarAjustesSms({ activo: false, usuario: '', remitente: '', exigirCodigo: false });
    negocioRun('DELETE FROM sms_moviles');
  });

  it('llega al móvil verificado, dice qué se firma y la prueba lo recoge', async () => {
    verificadoHace(3 * DIA);
    const d = await pendiente();
    expect((await call('GET', `${base()}/${d.id}`, portal())).json.movil).toBe('612 ••• •••');
    const enviados = correo.enviados.length;
    const r = await call('POST', `${base()}/${d.id}/codigo`, portal(), {});
    expect(r.json.movil).toBe('612 ••• •••');
    expect(correo.enviados).toHaveLength(enviados);
    expect(sms[0].recipient[0].msisdn).toBe('34612345678');
    expect(sms[0].message).toContain(d.referencia);
    expect(sms[0].message.length).toBeLessThanOrEqual(160);
    expect((await firmar(d, /codigo (\d{6})/.exec(sms[0].message)![1])).status).toBe(200);
    expect(firmasDe(d.id).find((f) => f.parte === 'cliente')).toMatchObject({ metodo: 'codigo', movil: '34612345678' });
    const justificante = textoPdf(await leerFichero(d.id, 'justificante'));
    expect(justificante).toContain('SMS');
    expect(justificante).toContain('+34612345678');
  });

  it('va por correo si el móvil se verificó hace menos de 48 horas o si el SMS falla, y la prueba dice por dónde fue', async () => {
    verificadoHace(3_600_000);
    const d = await pendiente();
    expect((await call('POST', `${base()}/${d.id}/codigo`, portal(), {})).json.movil).toBeNull();
    expect(sms).toHaveLength(0);

    verificadoHace(3 * DIA);
    falla = true;
    const otro = await pendiente();
    expect((await call('POST', `${base()}/${otro.id}/codigo`, portal(), {})).json.movil).toBeNull();
    expect(sms).toHaveLength(1);
    expect((await firmar(otro, codigoRecibido())).status).toBe(200);
    expect(firmasDe(otro.id).find((f) => f.parte === 'cliente')).toMatchObject({ movil: '', correo: ana.email });
  });
});

describe('quién puede qué', () => {
  it('un cliente no ve ni toca los documentos de otro', async () => {
    const d = await pendiente();
    for (const [metodo, ruta, cuerpo] of [
      ['GET', '', undefined],
      ['GET', '/ficheros/original', undefined],
      ['POST', '/codigo', {}],
      ['POST', '/firmar', { ...FIRMANTE, codigo: '123456', sha256: huella(d), acepto: true }],
      ['POST', '/rechazar', {}],
      ['POST', '/firmado', { ...FIRMANTE, acepto: true, pdf: PDF.toString('base64') }],
    ] as const) {
      // Con su cuenta y el id ajeno: no existe. Con la cuenta ajena: prohibido.
      expect((await call(metodo, `${base(otra)}/${d.id}${ruta}`, portal(bruno), cuerpo)).status, ruta).toBe(404);
      expect((await call(metodo, `${base()}/${d.id}${ruta}`, portal(bruno), cuerpo)).status, ruta).toBe(403);
    }
    expect((await call('GET', base(otra), portal(bruno))).json.documentos).toEqual([]);
    expect(getDocumento(d.id).estado).toBe('pendiente');
  });

  it('un token de API lee, pero no firma ni cambia nada; la clave del portal no abre el archivo', async () => {
    const g = await generar();
    const token = { authorization: `Bearer ${skyToken}` };
    expect((await call('GET', '/api/documentos', token)).status).toBe(200);
    const r = await call('POST', `/api/documentos/${g.json.documento.id}/enviar`, token, { firmo: true });
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('session_required');
    expect((await call('GET', '/api/documentos', portal())).status).toBe(401);
  });

  it('las firmas y los hechos no se pueden cambiar, y un cambio a mano se nota', async () => {
    const d = await pendiente();
    expect(() => negocioRun("UPDATE documento_firmas SET nombre = 'Otra' WHERE documento_id = ?", d.id)).toThrow('no se modifica');
    expect(() => negocioRun("UPDATE documento_eventos SET actor = 'Otra' WHERE documento_id = ?", d.id)).toThrow('no se modifica');
    const primero = negocioGet<{ id: number }>('SELECT MIN(id) AS id FROM documento_eventos WHERE documento_id = ?', d.id)!.id;
    negocioRun('DELETE FROM documento_eventos WHERE id = ?', primero);
    expect(registroIntegro(d.id)).toBe(false);
  });
});

describe('ficheros', () => {
  it('van cifrados, atados a su documento, y uno tocado no se entrega', async () => {
    const a = await pendiente();
    const b = await pendiente();
    const ruta = (id: string) => path.join(config.dataDir, 'documentos', `${id}-original.enc`);
    const crudo = fs.readFileSync(ruta(a.id));
    expect(crudo.includes('%PDF')).toBe(false);
    fs.writeFileSync(ruta(a.id), fs.readFileSync(ruta(b.id)));
    await expect(leerFichero(a.id, 'original')).rejects.toMatchObject({ code: 'file_damaged' });
    expect((await call('GET', `/api/documentos/${a.id}/ficheros/original`, conSesion())).status).toBe(500);
    fs.writeFileSync(ruta(a.id), crudo);
    expect((await leerFichero(a.id, 'original')).subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('solo se admite un PDF de verdad', async () => {
    expect(errorPdf(PDF)).toBeNull();
    expect(errorPdf(Buffer.from('<html></html>'))).toContain('no es un PDF');
    expect(errorPdf(Buffer.concat([PDF, Buffer.from('/JavaScript %%EOF')]))).toContain('programas');
    expect(errorPdf(Buffer.concat([PDF, Buffer.from('/Encrypt %%EOF')]))).toContain('contraseña');
    expect(errorPdf(Buffer.alloc(MAX_PDF_BYTES + 1))).toContain('10 MB');
    const r = await call('POST', '/api/documentos/subir', conSesion(), { workspaceId: ws.id, tipo: 'otro', titulo: 'Malo', pdf: Buffer.from('hola').toString('base64') });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('invalid_pdf');
  });

  it('un PDF de varios megas cabe', async () => {
    const grande = Buffer.concat([PDF.subarray(0, 9), Buffer.alloc(8 * 1024 * 1024, 0x20), Buffer.from('\n%%EOF\n')]);
    const r = await call('POST', '/api/documentos/subir', conSesion(), { workspaceId: ws.id, tipo: 'otro', titulo: 'Grande', pdf: grande.toString('base64') });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
  });
});

describe('firma con certificado o en papel', () => {
  it('lo que sube el cliente queda por revisar y no vale hasta darlo por bueno', async () => {
    const d = await pendiente();
    const r = await call('POST', `${base()}/${d.id}/firmado`, portal(), { ...FIRMANTE, acepto: true, pdf: PDF_CERTIFICADO.toString('base64') });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.documento.estado).toBe('por_revisar');
    expect(correo.avisos).toHaveLength(1);
    expect(firmasDe(d.id)[1].metodo).toBe('certificado');
    const v = await call('POST', `/api/documentos/${d.id}/revisar`, conSesion(), { valido: true });
    expect(v.json.documento.estado).toBe('firmado');
    expect(ultimo().attachments!.map((a) => a.filename).join()).toContain('-firmado.pdf');
  });

  it('el cliente declara una cosa si lo firma en papel y otra con certificado', async () => {
    const d = await pendiente();
    const { declaracionesSubida } = (await call('GET', `${base()}/${d.id}`, portal())).json.documento;
    expect(declaracionesSubida.papel).toMatch(/copia completa del documento que he firmado\.$/);
    expect(declaracionesSubida.papel).not.toMatch(/electrónic/);
    const cuerpo = { ...FIRMANTE, acepto: true, pdf: PDF.toString('base64') };
    const sinFirma = await call('POST', `${base()}/${d.id}/firmado`, portal(), { ...cuerpo, metodo: 'certificado' });
    expect(sinFirma.json.code).toBe('signature_not_found');
    const r = await call('POST', `${base()}/${d.id}/firmado`, portal(), { ...cuerpo, metodo: 'papel' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(firmasDe(d.id)[1]).toMatchObject({ metodo: 'papel', declaracion: declaracionesSubida.papel });
  });

  it('descartarlo exige el motivo, lo anula y conserva lo recibido', async () => {
    const d = await pendiente();
    await call('POST', `${base()}/${d.id}/firmado`, portal(), { ...FIRMANTE, acepto: true, pdf: PDF.toString('base64') });
    expect((await call('POST', `/api/documentos/${d.id}/revisar`, conSesion(), { valido: false })).status).toBe(400);
    const v = await call('POST', `/api/documentos/${d.id}/revisar`, conSesion(), { valido: false, motivo: 'Está sin firmar' });
    expect(v.json.documento.estado).toBe('anulado');
    expect((await leerFichero(d.id, 'firmado')).equals(PDF)).toBe(true);
  });

  it('la administración archiva un papel firmado, y consta que lo archivó ella', async () => {
    const g = await generar();
    const id = g.json.documento.id;
    const cuerpo = { ...FIRMANTE, metodo: 'papel', pdf: PDF.toString('base64') };
    expect((await call('POST', `/api/documentos/${id}/firmado`, conSesion(), cuerpo)).status).toBe(400);
    const r = await call('POST', `/api/documentos/${id}/firmado`, conSesion(), { ...cuerpo, comprobado: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.documento.estado).toBe('firmado');
    expect(firmasDe(id)[0].declaracion).toContain('archivado por admin@test.local');
    // Tener el papel no manda correos al cliente.
    expect(correo.enviados).toHaveLength(0);
  });
});

describe('archivo', () => {
  it('busca sin tildes, filtra, cuenta por estado y pagina, con las aceptaciones en línea', async () => {
    cuentaAceptaLegal(otra.id);
    const lista = (q: string) => call('GET', `/api/documentos?${q}`, conSesion());
    const todos = (await lista('')).json;
    expect(todos.filas.some((f: Json) => f.clase === 'aceptacion' && f.cliente === 'Taller Bruno')).toBe(true);
    expect(Object.values(todos.estados as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(todos.total);
    const agata = (await lista('q=peluqueria%20AGATA%20proteccion')).json;
    expect(agata.total).toBeGreaterThan(0);
    expect(agata.filas.every((f: Json) => f.workspace_id === ws.id)).toBe(true);
    expect((await lista('q=nunez&estado=firmado')).json.total).toBeGreaterThan(0);
    // Los comodines de SQL se buscan tal cual.
    expect((await lista('q=%25')).json.total).toBe(0);
    const p = (await lista('porPagina=2&pagina=2')).json;
    expect(p.filas).toHaveLength(2);
    expect(p.pagina).toBe(2);
    expect((await lista(`hasta=${Date.now() - DIA}`)).json.total).toBe(0);
    expect((await lista('estado=inventado')).status).toBe(400);
  });

  it('ordena la lista entera, no solo la página, y lo vacío va al final', async () => {
    cuentaAceptaLegal(otra.id);
    const lista = async (q: string) => (await call('GET', `/api/documentos?${q}`, conSesion())).json;
    // Sin pedir nada, lo más reciente primero, y la respuesta dice con qué orden sale.
    const deSiempre = await lista('');
    expect([deSiempre.orden, deSiempre.sentido]).toEqual(['fecha', 'desc']);
    const clientes = (l: Json) => l.filas.map((f: Json) => f.cliente);
    const total = deSiempre.total;
    const alReves = clientes(await lista('internos=0&orden=cliente&sentido=desc&porPagina=100'));
    const alDerecho = clientes(await lista('internos=0&orden=cliente&porPagina=100'));
    expect(new Set(alDerecho).size).toBeGreaterThan(1);
    expect(alDerecho).toEqual([...alDerecho].sort((a, b) => a.localeCompare(b, 'es')));
    expect(alReves).toEqual([...alDerecho].reverse());
    // De dos en dos sale el mismo orden que de una vez.
    const partes = [];
    for (let p = 1; p <= Math.ceil(alDerecho.length / 2); p += 1) partes.push(...clientes(await lista(`internos=0&orden=cliente&porPagina=2&pagina=${p}`)));
    expect(partes).toEqual(alDerecho);
    expect(total).toBeGreaterThanOrEqual(alDerecho.length);
    expect((await call('GET', '/api/documentos?orden=titulo;DROP', conSesion())).status).toBe(400);
    expect((await call('GET', '/api/documentos?orden=fecha&sentido=arriba', conSesion())).status).toBe(400);
  });

  it('un contrato de proveedor es de Nubimio, no de un cliente', async () => {
    const pdf = PDF.toString('base64');
    expect((await call('POST', '/api/documentos/subir', conSesion(), { tipo: 'encargo', pdf })).status).toBe(400);
    expect((await call('POST', '/api/documentos/subir', conSesion(), { workspaceId: ws.id, tipo: 'proveedor', pdf })).status).toBe(400);
    const r = await call('POST', '/api/documentos/subir', conSesion(), { tipo: 'proveedor', titulo: 'Contrato con Ejemplo', pdf });
    expect(r.status).toBe(201);
    const a = await call('POST', `/api/documentos/${r.json.documento.id}/archivar`, conSesion(), { visible: true });
    expect(a.json.documento).toMatchObject({ estado: 'archivado', visible: false });
    expect((await call('GET', '/api/documentos?internos=1', conSesion())).json.total).toBe(1);
  });

  it('la documentación interna va aparte, con su proveedor, su fecha y su vencimiento', async () => {
    const pdf = PDF.toString('base64');
    const datos = { tipo: 'proveedor_datos', tercero: 'Ejemplo Copias, Inc.', titulo: 'Acuerdo de ejemplo', version: '7', pdf };
    expect((await call('POST', '/api/documentos/subir', conSesion(), { ...datos, fecha: '2026-02-30' })).status).toBe(400);
    const d = (await call('POST', '/api/documentos/subir', conSesion(), { ...datos, fecha: '2025-03-04', vence: '2090-01-01' })).json.documento;
    expect(d).toMatchObject({ estado: 'borrador', interno: true, tercero: datos.tercero, fechaDocumento: '2025-03-04', vence: '2090-01-01', workspaceId: null });
    await call('POST', `/api/documentos/${d.id}/archivar`, conSesion(), {});

    // La fecha y la búsqueda son las del documento, no las del día en que se guarda.
    const [fila] = (await call('GET', '/api/documentos?internos=1&q=copias', conSesion())).json.filas;
    expect(fila).toMatchObject({ id: d.id, tercero: datos.tercero, vence: '2090-01-01', fecha: Date.UTC(2025, 2, 4) });
    const clientes = (await call('GET', '/api/documentos?internos=0&porPagina=100', conSesion())).json;
    expect(clientes.filas.length).toBeGreaterThan(0);
    expect(clientes.filas.every((f: Json) => f.workspace_id)).toBe(true);
    // Un cliente no llega a ella por su Área.
    expect((await call('GET', `${base()}/${d.id}`, portal())).status).toBe(404);
  });

  it('avisa una vez de cada vencimiento, 30 días antes, y otra si cambia', async () => {
    const pdf = PDF.toString('base64');
    const d = (await call('POST', '/api/documentos/subir', conSesion(), { tipo: 'proveedor', tercero: 'Ejemplo', titulo: 'Contrato que vence', vence: '2080-06-30', pdf })).json.documento;
    await call('POST', `/api/documentos/${d.id}/archivar`, conSesion(), {});
    const avisos = () => correo.avisos.filter((a) => a.subject.includes('Contrato que vence')).length;
    await documentosTick(Date.UTC(2080, 4, 30, 12));
    expect(avisos()).toBe(0);
    await documentosTick(Date.UTC(2080, 4, 31, 12));
    await documentosTick(Date.UTC(2080, 5, 2, 12));
    expect(avisos()).toBe(1);

    const interno = { tercero: 'Ejemplo', version: '2', fecha: null, vence: new Date().toISOString().slice(0, 10) };
    const r = await call('PATCH', `/api/documentos/${d.id}`, conSesion(), { interno });
    expect(r.json.documento.eventos.at(-1)).toMatchObject({ tipo: 'datos_internos' });
    expect(r.json.documento.registroIntegro).toBe(true);
    expect((await call('GET', '/api/documentos?internos=1&vencen=1', conSesion())).json.filas.map((f: Json) => f.id)).toEqual([d.id]);
    await documentosTick();
    expect(avisos()).toBe(2);
  });

  it('los datos internos no se cambian en el documento de un cliente', async () => {
    const d = (await generar()).json.documento;
    const r = await call('PATCH', `/api/documentos/${d.id}`, conSesion(), { interno: { tercero: 'X', version: '', fecha: null, vence: null } });
    expect(r.status).toBe(409);
    expect(getDocumento(d.id).version).toBe(d.version);
  });

  it('las brechas y las solicitudes de derechos se apuntan, se completan y no se borran', async () => {
    const url = '/api/registros-proteccion';
    expect((await call('GET', `${url}?clase=brecha`, conSesion())).json.registros).toEqual([]);
    expect((await call('GET', `${url}?clase=brecha`, portal())).status).not.toBe(200);
    expect((await call('POST', url, conSesion(), { clase: 'derecho', fecha: 'ayer', hechos: 'Acceso' })).status).toBe(400);
    const r = await call('POST', url, conSesion(), { clase: 'derecho', fecha: '2026-12-01', hechos: 'Acceso a sus datos' });
    expect(r.status).toBe(201);
    const id = r.json.registro.id;
    const c = await call('PATCH', `${url}/${id}`, conSesion(), { fecha: '2026-12-01', hechos: 'Acceso a sus datos', medidas: 'Copia enviada', cerrado: '2026-12-10' });
    expect(c.json.registro).toMatchObject({ medidas: 'Copia enviada', cerrado: '2026-12-10' });
    expect((await call('DELETE', `${url}/${id}`, conSesion())).status).toBe(404);
    expect((await call('GET', `${url}?clase=derecho`, conSesion())).json.registros).toHaveLength(1);
  });

  it('la firma del titular va en lo que firma con su sesión, nunca en el borrador ni con otra persona', async () => {
    const url = '/api/documentos/firma-titular';
    const png = pngDePrueba(40, 50).toString('base64');
    expect((await call('POST', url, conSesion(), { lugar: 'Madrid', png: PDF.toString('base64') })).json.code).toBe('invalid_image');
    const guardada = await call('POST', url, conSesion(), { lugar: 'Madrid', png });
    expect(guardada.status).toBe(201);
    expect((await call('POST', url, conSesion(), { lugar: 'Madrid', png })).json.code).toBe('signature_exists');
    // Ninguna respuesta lleva la imagen, y en el disco está cifrada.
    expect(Object.keys((await call('GET', url, conSesion())).json.firma).sort()).toEqual(['creado_por', 'created_at', 'lugar', 'sha256', 'user_id']);
    expect(fs.readFileSync(path.join(config.dataDir, 'documentos', 'firma-titular.enc')).includes('IHDR')).toBe(false);

    const g = (await generar()).json.documento;
    const borrador = await leerFichero(g.id, 'original');
    expect(borrador.includes('/Firma ')).toBe(false);
    // Dos envíos a la vez: uno firma y el otro se rechaza sin tocar el fichero.
    const [a, b] = await Promise.all([1, 2].map(() => call('POST', `/api/documentos/${g.id}/enviar`, conSesion(), { firmo: true })));
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const enviado = await leerFichero(g.id, 'original');
    expect(enviado.subarray(0, borrador.length).equals(borrador)).toBe(true);
    expect(enviado.includes('/XObject << /Firma ')).toBe(true);
    expect(errorPdf(enviado)).toBeNull();
    expect(registroIntegro(g.id)).toBe(true);
    const nuestra = firmasDe(g.id).find((f) => f.parte === 'nubimio')!;
    expect(nuestra.sha256).toBe(huella((await call('GET', `/api/documentos/${g.id}`, conSesion())).json.documento));
    expect(nuestra.declaracion).toContain('imagen de su firma manuscrita');

    // La firma es de otra persona: el contrato sale sin ella y no dice que la lleve.
    negocioRun("UPDATE firma_titular SET user_id = 'otra'");
    const sin = await pendiente();
    expect((await leerFichero(sin.id, 'original')).includes('/XObject << /Firma ')).toBe(false);
    expect(firmasDe(sin.id)[0].declaracion).not.toContain('manuscrita');

    expect((await call('DELETE', url, { authorization: `Bearer ${skyToken}` })).status).toBe(403);
    expect((await call('DELETE', url, conSesion())).status).toBe(200);
    expect((await call('GET', url, conSesion())).json.firma).toBeNull();
  });

  it('un borrador de otro día no se firma: su cabecera lleva la fecha de la firma', async () => {
    const d = (await generar()).json.documento;
    negocioRun('UPDATE documentos SET created_at = ? WHERE id = ?', Date.now() - DIA, d.id);
    const r = await call('POST', `/api/documentos/${d.id}/enviar`, conSesion(), { firmo: true });
    expect([r.status, r.json.code]).toEqual([409, 'date_outdated']);
    expect(getDocumento(d.id).estado).toBe('borrador');
  });

  it('un token de API prepara y retira el borrador de una plantilla, y nada más', async () => {
    const token = { authorization: `Bearer ${skyToken}` };
    const datos = { workspaceId: ws.id, tipo: 'permiso_web', ...FIRMANTE, campos: { del_negocio: 'del negocio', imagenes: 'imágenes de su web' } };
    const r = await call('POST', '/api/documentos/generar', token, datos);
    expect(r.status).toBe(201);
    const d = r.json.documento;
    expect(d).toMatchObject({ estado: 'borrador', visible: false, firmas: [] });
    // El historial dice que lo ha preparado un token, y el cliente no lo ve.
    expect(d.eventos[0].actor).toContain('(token de API)');
    expect((await call('GET', `${base()}/${d.id}`, portal())).status).toBe(404);
    for (const [ruta, cuerpo] of [
      ['enviar', { firmo: true, avisar: true }],
      ['avisar', {}],
      ['anular', { motivo: 'Prueba' }],
      ['archivar', {}],
      ['firmado', { ...FIRMANTE, metodo: 'papel', comprobado: true, pdf: PDF.toString('base64') }],
      ['revisar', { valido: true }],
    ] as const) {
      expect((await call('POST', `/api/documentos/${d.id}/${ruta}`, token, cuerpo)).json.code, ruta).toBe('session_required');
    }
    expect((await call('PATCH', `/api/documentos/${d.id}`, token, { notas: 'x' })).json.code).toBe('session_required');
    expect(getDocumento(d.id).estado).toBe('borrador');
    expect((await call('DELETE', `/api/documentos/${d.id}`, token)).status).toBe(200);
    // Lo enviado ya no se borra, tampoco con un token.
    const enviado = await pendiente();
    expect((await call('DELETE', `/api/documentos/${enviado.id}`, token)).status).toBe(409);
  });

  it('a una cuenta sin acceso se le da al avisar, solo con el correo que ha visto quien envía', async () => {
    const permiso = async (cuenta: WorkspaceRow) =>
      (await call('POST', '/api/documentos/generar', conSesion(), { workspaceId: cuenta.id, tipo: 'permiso_web', ...FIRMANTE, campos: { del_negocio: 'del negocio', imagenes: 'imágenes de su web' } })).json.documento;
    const enviar = (id: string, cuerpo: Json) => call('POST', `/api/documentos/${id}/enviar`, conSesion(), { firmo: true, ...cuerpo });
    const conCorreo = (nombre: string, billing_email: string) => {
      const w = createWorkspaceRow(nombre, { billing_email });
      updateWorkspace(w.id, { billing_tax_id: '12345678Z', billing_address: 'Calle Mayor 1, 28001 Madrid' });
      return w;
    };
    const sola = conCorreo('Cuenta sin acceso', 'Sola@Ejemplo.es');
    const d = await permiso(sola);
    expect(d.destinatario).toEqual({ correo: 'sola@ejemplo.es', acceso: false });
    // El correo de la ficha cambia con un token entre que se lee y se envía: no se firma ni se da acceso.
    const token = { authorization: `Bearer ${skyToken}` };
    expect((await call('PATCH', `/api/workspaces/${sola.id}`, token, { billingEmail: 'otro@ejemplo.es' })).status).toBe(200);
    const r = await enviar(d.id, { avisar: true, correo: 'sola@ejemplo.es' });
    expect([r.status, r.json.code]).toEqual([409, 'recipient_changed']);
    expect(getDocumento(d.id).estado).toBe('borrador');
    expect(listWorkspaceUsers(sola.id)).toEqual([]);

    // Sin confirmar el correo, o sin avisar, no se da acceso a nadie.
    expect((await enviar((await permiso(sola)).id, { avisar: true })).json.avisado).toBe(false);
    expect((await enviar((await permiso(sola)).id, { avisar: false, correo: 'otro@ejemplo.es' })).status).toBe(200);
    expect(listWorkspaceUsers(sola.id)).toEqual([]);

    const bien = await enviar(d.id, { avisar: true, correo: 'otro@ejemplo.es' });
    expect(bien.json.avisado).toBe(true);
    expect(bien.json.documento.eventos.some((e: Json) => e.tipo === 'acceso_creado')).toBe(true);
    expect(listWorkspaceUsers(sola.id)).toMatchObject([{ email: 'otro@ejemplo.es', role: 'owner' }]);

    // El correo de otra persona no abre una cuenta ajena.
    const ajena = conCorreo('Correo de otra persona', ana.email);
    const otro = await permiso(ajena);
    expect(otro.destinatario).toBeNull();
    expect((await enviar(otro.id, { avisar: true })).json.avisado).toBe(false);
    expect(listWorkspaceUsers(ajena.id)).toEqual([]);
  });

  it('un token de API solo guarda documentación interna', async () => {
    const token = { authorization: `Bearer ${skyToken}` };
    const pdf = PDF.toString('base64');
    const subir = (cuerpo: Json) => call('POST', '/api/documentos/subir', token, { pdf, ...cuerpo });
    expect((await subir({ tipo: 'otro', workspaceId: ws.id })).json.code).toBe('session_required');
    expect((await subir({ tipo: 'empresa', workspaceId: ws.id })).json.code).toBe('session_required');
    const deCliente = (await call('POST', '/api/documentos/subir', conSesion(), { tipo: 'evaluacion', workspaceId: ws.id, pdf })).json.documento;
    expect((await call('POST', `/api/documentos/${deCliente.id}/archivar`, token, {})).status).toBe(403);
    expect((await call('DELETE', `/api/documentos/${deCliente.id}`, token)).status).toBe(403);
    expect((await call('DELETE', `/api/documentos/${deCliente.id}`, conSesion())).status).toBe(200);

    const uno = await subir({ tipo: 'empresa', titulo: 'Alta de ejemplo' });
    expect(uno.status).toBe(201);
    expect((await call('DELETE', `/api/documentos/${uno.json.documento.id}`, token)).status).toBe(200);
    const dos = (await subir({ tipo: 'empresa', titulo: 'Alta de ejemplo' })).json.documento;
    expect((await call('POST', `/api/documentos/${dos.id}/archivar`, token, {})).json.documento.estado).toBe('archivado');
    expect((await call('POST', `/api/documentos/${dos.id}/anular`, token, { motivo: 'Prueba' })).status).toBe(403);
  });

  it('los documentos necesarios salen del caso de la cuenta', async () => {
    const antes = await call('GET', `/api/workspaces/${otra.id}/documentos`, conSesion());
    expect(antes.json.necesarios).toMatchObject([{ tipo: 'encargo', estado: 'hecho' }]);
    const r = await call('PUT', `/api/workspaces/${otra.id}/casos`, conSesion(), { casos: ['salud', 'ia', 'juridico'] });
    expect(r.json.necesarios.map((n: Json) => [n.tipo, n.estado])).toEqual([
      // Una actividad jurídica lo necesita firmado: la casilla no lleva su cláusula.
      ['encargo', 'falta'],
      ['anexo_medida', 'falta'],
      ['evaluacion', 'falta'],
    ]);
  });
});

describe('anexo de servicios a medida', () => {
  const datos = { cliente: 'Ágata', servicio: 'Web', presupuesto: 'P-1', personas: 'clientes', datos: 'nombre', categorias: 'datos de afiliación sindical', proveedores: 'Uno' };
  const texto = (casillas: Record<string, string>) => rellenar(plantillaDe('anexo_medida')!.cuerpo, { ...datos, ...casillas });

  it('la cita se cambia con un enlace privado, y en un centro sanitario con un código', () => {
    const corriente = texto({ citas: 'si' });
    expect(corriente).toContain('enlace privado');
    expect(corriente).toContain('Categorías especiales: ninguna.');
    expect(corriente).not.toContain('código de un solo uso');
    const sanitario = texto({ citas: 'si', salud: 'si' });
    expect(sanitario).toContain('código de un solo uso');
    expect(sanitario).toContain('Categorías especiales: datos de afiliación sindical.');
    expect(sanitario).not.toContain('enlace privado');
    for (const t of [corriente, sanitario, texto({ salud: 'si' })]) expect(t).not.toMatch(/\{\{|\}\}/);
  });
});

describe('anexo del asistente con inteligencia artificial', () => {
  it('se genera con los datos del negocio, sin huecos', async () => {
    const campos = { del_negocio: 'del despacho', asesoramiento: 'asesoramiento jurídico', excluido: 'información de un caso', plazo: 'doce (12) meses' };
    const texto = rellenar(plantillaDe('anexo_asistente')!.cuerpo, campos);
    expect(texto).toContain('datos de contacto del despacho');
    expect(texto).toContain('no constituye asesoramiento jurídico');
    expect(texto).not.toMatch(/\{\{|\}\}/);
    const r = await generar({ tipo: 'anexo_asistente', campos });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
  });
});

describe('aceptación en línea con el contrato por firmar', () => {
  it('no se puede aceptar el general, y las condiciones de dominios van aparte', async () => {
    const d = await pendiente();
    const [encargo, dominios] = estadoLegalDe(ws.id).map((x) => x.version);
    const aceptar = (versions: Record<string, string>) => call('POST', `/api/portal/accounts/${ws.id}/legal/accept`, portal(), { name: 'Ana García', accept: true, versions });
    expect((await aceptar({})).status).toBe(400);
    const r = await aceptar({ encargo, dominios });
    expect([r.status, r.json.code]).toEqual([409, 'contract_pending_signature']);
    expect((await aceptar({ dominios: '0' })).json.code).toBe('legal_changed');
    const solo = await aceptar({ dominios });
    expect(solo.status, JSON.stringify(solo.json)).toBe(200);
    expect(negocioAll("SELECT documento FROM aceptaciones_legales WHERE workspace_id = ?", ws.id)).toEqual([{ documento: 'dominios' }]);
    // Sin contrato por firmar, vuelve a poder aceptarse.
    negocioRun("UPDATE documentos SET estado = 'rechazado' WHERE workspace_id = ? AND estado IN ('pendiente', 'por_revisar')", ws.id);
    expect((await aceptar({ encargo })).status).toBe(200);
    expect(getDocumento(d.id).estado).toBe('rechazado');
    negocioRun('DELETE FROM aceptaciones_legales WHERE workspace_id = ?', ws.id);
  });
});

describe('mensaje para el cliente', () => {
  it('va en el correo de aviso, queda guardado y se repite con él', async () => {
    const id = (await generar()).json.documento.id;
    const mensaje = `Hay un proveedor nuevo.\n\n${'x'.repeat(1500)}`;
    const enviar = (avisar: boolean) => call('POST', `/api/documentos/${id}/enviar`, conSesion(), { firmo: true, avisar, mensaje });
    expect((await enviar(false)).status).toBe(400);
    expect(getDocumento(id).estado).toBe('borrador');
    const r = await enviar(true);
    expect(r.json.avisado).toBe(true);
    expect(JSON.stringify(ultimo())).toContain('Hay un proveedor nuevo.');
    expect(r.json.documento.eventos.find((e: Json) => e.tipo === 'mensaje_cliente').detalle).toBe(mensaje);
    correo.enviados.length = 0;
    await call('POST', `/api/documentos/${id}/avisar`, conSesion(), {});
    expect(JSON.stringify(ultimo())).toContain('Hay un proveedor nuevo.');
  });
});

describe('textos del envío en el borrador', () => {
  const textos = { motivo: 'Usa la cuenta de otro proveedor.', mensaje: 'Hay un proveedor nuevo.' };
  const guardar = (id: string, envio: Json, quien = conSesion()) => call('PATCH', `/api/documentos/${id}`, quien, { envio });

  it('quien prepara el borrador los deja escritos, y se corrigen sin enviarlo', async () => {
    correo.enviados.length = 0;
    const d = (await generar({ envio: textos })).json.documento;
    expect(d.envio).toEqual(textos);
    const nuevo = { motivo: textos.motivo, mensaje: 'Otro texto.' };
    expect((await guardar(d.id, nuevo)).json.documento.envio).toEqual(nuevo);
    expect(getDocumento(d.id).estado).toBe('borrador');
    expect(correo.enviados).toHaveLength(0);
    expect((await guardar(d.id, { mensaje: 'x'.repeat(2001) })).status).toBe(400);
    expect((await guardar(d.id, textos, { authorization: `Bearer ${skyToken}` } as never)).json.code).toBe('session_required');
  });

  it('solo sale lo que envía la persona, y al enviarlo dejan de estar en el borrador', async () => {
    const id = (await generar({ envio: textos })).json.documento.id;
    const r = await call('POST', `/api/documentos/${id}/enviar`, conSesion(), { firmo: true, avisar: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.documento.envio).toEqual({ motivo: '', mensaje: '' });
    expect(r.json.documento.eventos.some((e: Json) => e.tipo === 'mensaje_cliente')).toBe(false);
    expect((await guardar(id, textos)).json.code).toBe('document_state');
    expect(JSON.stringify((await call('GET', `${base()}/${id}`, portal())).json)).not.toContain('envio');
  });
});

describe('autorización para mostrar la web', () => {
  it('nombra a quien firma según su papel', async () => {
    const texto = (papel: string) =>
      rellenar(plantillaDe('permiso_web')!.cuerpo, { cliente: 'Ágata', firmante: 'Ana García', papel, del_negocio: 'del taller', imagenes: 'imágenes de su web' });
    expect(texto('titular')).toContain('Ana García, titular de Ágata, autoriza a Nubimio');
    const r = await generar({ tipo: 'permiso_web', campos: { del_negocio: 'del taller', imagenes: 'imágenes de su web' } });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    // Es voluntaria: nunca sale entre los documentos que le faltan a una cuenta.
    const { necesarios } = (await call('GET', `/api/workspaces/${ws.id}/documentos`, conSesion())).json;
    expect(necesarios.map((n: Json) => n.tipo)).not.toContain('permiso_web');
  });
});

describe('plazo de conservación', () => {
  it('a los cinco años del fin se borra con sus ficheros, salvo una reclamación abierta', async () => {
    const fin = createWorkspaceRow('Cliente que se fue');
    updateWorkspace(fin.id, { billing_tax_id: 'B12345674', billing_address: 'Calle Mayor, 2' });
    const a = (await generar({ workspaceId: fin.id })).json.documento.id;
    const b = (await generar({ workspaceId: fin.id })).json.documento.id;
    await call('PATCH', `/api/documentos/${b}`, conSesion(), { conservar: true });
    registrarFinContrato(fin.id, Date.now());
    const total = negocioAll('SELECT id FROM documentos').length;
    expect(purgarPlazos(Date.now() + 4 * 365 * DIA).documentos).toBe(0);
    expect(purgarPlazos(Date.now() + 5 * 366 * DIA).documentos).toBe(1);
    expect(negocioAll('SELECT id FROM documentos')).toHaveLength(total - 1);
    expect(fs.existsSync(path.join(config.dataDir, 'documentos', `${a}-original.enc`))).toBe(false);
    expect(negocioAll('SELECT id FROM documento_eventos WHERE documento_id = ?', a)).toHaveLength(0);
    expect(getDocumento(b).conservar).toBe(1);
  });

  it('una autorización se retira una vez, solo si está firmada; suprimir los datos la retira', async () => {
    const con = createWorkspaceRow('Con autorización');
    updateWorkspace(con.id, { billing_tax_id: 'B12345674', billing_address: 'Calle Mayor, 4' });
    const retirar = (id: string) => call('PATCH', `/api/documentos/${id}`, conSesion(), { finUso: true });
    const contrato = (await generar({ workspaceId: con.id })).json.documento.id;
    expect((await retirar(contrato)).status).toBe(409);
    const permiso = (id: string, estado: string) =>
      negocioRun(
        `INSERT INTO documentos (id, referencia, workspace_id, tipo, titulo, origen, estado, created_at, updated_at, firmado_at) VALUES (?, ?, ?, 'permiso_web', 'x', 'plantilla', ?, 1, 1, ?)`,
        id, id, con.id, estado, estado === 'firmado' ? 1 : null,
      );
    permiso('doc_permiso_a', 'firmado');
    permiso('doc_permiso_b', 'firmado');
    permiso('doc_permiso_c', 'borrador');
    expect((await retirar('doc_permiso_c')).status).toBe(409);
    const r = await retirar('doc_permiso_a');
    expect(r.json.documento.finUso).toBeGreaterThan(1);
    expect(r.json.documento.eventos.at(-1).tipo).toBe('fin_uso');
    expect((await retirar('doc_permiso_a')).json.documento.finUso).toBe(r.json.documento.finUso);
    // La lista también lo dice: el documento sigue «firmado» y se tomaría por vigente.
    const enLista = (await call('GET', `/api/documentos?workspaceId=${con.id}`, conSesion())).json.filas as { id: string; estado: string; finUso: number | null }[];
    expect(enLista.find((f) => f.id === 'doc_permiso_a')).toMatchObject({ estado: 'firmado', finUso: r.json.documento.finUso });
    expect(enLista.find((f) => f.id === 'doc_permiso_b')?.finUso).toBeNull();
    suprimirDocumentos(con.id);
    expect(getDocumento('doc_permiso_a').fin_uso_at).toBe(r.json.documento.finUso);
    expect(getDocumento('doc_permiso_b').fin_uso_at).toBeGreaterThan(1);
    expect(negocioAll("SELECT id FROM documentos WHERE id = 'doc_permiso_c'")).toEqual([]);
  });

  it('un contrato nuevo de quien se fue y ha vuelto no se borra por el fin antiguo', async () => {
    const vuelve = createWorkspaceRow('Cliente que vuelve');
    updateWorkspace(vuelve.id, { billing_tax_id: 'B12345674', billing_address: 'Calle Mayor, 3' });
    registrarFinContrato(vuelve.id, Date.now() - 6 * 366 * DIA);
    const nuevo = (await generar({ workspaceId: vuelve.id })).json.documento.id;
    purgarPlazos(Date.now());
    expect(getDocumento(nuevo).id).toBe(nuevo);
  });
});

describe('la versión del contrato es la que publica la web', () => {
  const web = { version: '1.1', clausulas: '', caida: false };
  const RUTAS = { encargo: '/legal/contrato-encargo', dominios: '/legal/condiciones-dominios' };
  const publicadas = rellenar(plantillaDe('encargo')!.cuerpo, { subencargados: 'Servidor de otro país' }).replace(/^(## |- )/gm, '');
  // Sin esto, el resto de pruebas saldría a internet y la versión sería la de la web.
  afterAll(() => {
    activarLegalWeb(false);
    vi.unstubAllGlobals();
  });
  beforeAll(() => {
    web.clausulas = publicadas;
    vi.stubGlobal('fetch', async (entrada: string | URL) => {
      if (web.caida) throw new TypeError('fetch failed');
      const { pathname } = new URL(String(entrada));
      if (pathname === '/publicado.json') return Response.json({ documentos: Object.entries(RUTAS).map(([id, ruta]) => ({ id, version: web.version, ruta })) });
      return new Response(`<main><p>Versión ${web.version}</p><p>${web.clausulas.replace(/\n\n/g, '</p><p>')}</p></main>`);
    });
  });

  const alDia = async () =>
    (await call('GET', '/api/documentos/tipos', conSesion())).json.tipos.find((t: { id: string }) => t.id === 'encargo').plantilla.alDia;

  it('una versión que solo cambia los subencargados sale sin tocar la plantilla', async () => {
    expect(await sincronizarLegalWeb()).toBe(true);
    web.version = '1.9';
    const r = await generar({ workspaceId: ws.id });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.documento.version).toBe('1.9');
    expect(await alDia()).toBe(true);
  });

  it('avisa si los subencargados no son los publicados, y el cliente no ve ese aviso', async () => {
    const lista = 'Servidor: Uno (Alemania).\nCopias: Dos (Países Bajos).';
    web.clausulas = `${publicadas.replace('Servidor de otro país', '')} ${lista}`;
    const aviso = (d: Json) => d.eventos.filter((e: Json) => e.tipo === 'subencargados_distintos');
    const igual = (await generar({ workspaceId: ws.id, campos: { subencargados: lista } })).json.documento;
    expect(aviso(igual)).toHaveLength(0);
    const falta = (await generar({ workspaceId: ws.id, campos: { subencargados: lista.split('\n')[0] } })).json.documento;
    expect(aviso(falta)).toHaveLength(1);
    expect(listAudit({ action: 'documento_creado' })[0].detail).toContain('subencargados distintos');
    const enviar = (motivo?: string) => call('POST', `/api/documentos/${falta.id}/enviar`, conSesion(), { firmo: true, motivo });
    expect((await enviar()).json.code).toBe('reason_required');
    expect(getDocumento(falta.id).estado).toBe('borrador');
    const enviado = await enviar('El cliente no contrata las copias.');
    expect(enviado.json.documento.eventos.find((e: Json) => e.tipo === 'subencargados_motivo').detalle).toBe('El cliente no contrata las copias.');
  });

  it('un borrador de una versión anterior no se envía', async () => {
    const id = (await generar({ workspaceId: ws.id })).json.documento.id;
    web.version = '1.10';
    const r = await call('POST', `/api/documentos/${id}/enviar`, conSesion(), { firmo: true });
    expect([r.status, r.json.code]).toEqual([409, 'version_outdated']);
    expect(getDocumento(id).estado).toBe('borrador');
  });

  it('con otras cláusulas publicadas, o sin poder leerlas, no se genera nada', async () => {
    web.version = '1.11';
    web.clausulas = publicadas.replace('cuarenta y ocho (48) horas', 'veinticuatro (24) horas');
    expect((await generar({ workspaceId: ws.id })).json.code).toBe('template_outdated');
    expect(await alDia()).toBe(false);
    web.caida = true;
    const r = await generar({ workspaceId: ws.id });
    expect([r.status, r.json.code]).toEqual([503, 'legal_unavailable']);
    // Los demás documentos no se publican en la web y no dependen de ella.
    expect((await call('POST', '/api/documentos/subir', conSesion(), { workspaceId: ws.id, tipo: 'otro', titulo: 'Otro', pdf: PDF.toString('base64') })).status).toBe(201);
  });
});
