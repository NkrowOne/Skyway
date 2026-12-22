/**
 * La versión de los documentos legales se lee de la web: qué se adopta, qué se
 * rechaza y qué pasa con una aceptación mientras tanto.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createUser, initDb, insertApiToken, insertPortalKey, negocioAll, negocioRun, setSetting } from '../src/db';
import { aceptacionesDe, documentoLegal, guardarDocumentoLegal } from '../src/legal';
import { activarLegalWeb, compararVersiones, estadoLegalWeb, sincronizarLegalWeb, textoDePagina, textoLegal } from '../src/legalweb';
import { purgarPlazos } from '../src/plazos';
import { generatePortalKey } from '../src/portalauth';
import { createQuote, getQuote, quotePublicUrl, sendQuote } from '../src/quotes';
import { hashPassword, randomToken } from '../src/util';

const RUTAS = { encargo: '/contrato-encargo', dominios: '/condiciones-dominios' } as const;
type Id = keyof typeof RUTAS;

/** La web de Nubimio, en memoria. */
const web = {
  versiones: { encargo: '1.0', dominios: '1.0' } as Record<Id, string>,
  enPagina: {} as Partial<Record<Id, string>>,
  clausulas: 'Cláusulas &amp; anexos',
  caida: false,
  redirige: false,
  rutas: { ...RUTAS } as Record<Id, string>,
  pedidas: [] as string[],
};
const paginaHtml = (id: Id) =>
  `<html><nav>Menú</nav><main id="contenido"><nav>Índice</nav><dl><dt>Versión</dt><dd>${web.enPagina[id] ?? web.versiones[id]}, de hoy</dd></dl><p>${id}: ${web.clausulas}</p></main><footer>Pie</footer></html>`;

async function fetchFalso(entrada: string | URL | Request): Promise<Response> {
  const url = new URL(entrada instanceof Request ? entrada.url : String(entrada));
  web.pedidas.push(url.href);
  if (web.caida || url.origin !== 'https://www.nubimio.test') throw new TypeError('fetch failed');
  if (web.redirige) return new Response(null, { status: 302, headers: { location: 'https://otra.test/' } });
  if (url.pathname === '/publicado.json') {
    return Response.json({ documentos: (Object.keys(RUTAS) as Id[]).map((id) => ({ id, version: web.versiones[id], ruta: web.rutas[id] })) });
  }
  const id = (Object.keys(RUTAS) as Id[]).find((i) => RUTAS[i] === url.pathname);
  return id ? new Response(paginaHtml(id)) : new Response('', { status: 404 });
}

let app: FastifyInstance;
let portalKey = '';
let skyToken = '';
let cookie = '';
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };

beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(fetchFalso));
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });
  app = buildApp();
  await app.ready();
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: SAME_ORIGIN, payload: { email: 'admin@test.local', password: 'secreto123' } });
  const set = r.headers['set-cookie'];
  cookie = (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
});

afterAll(async () => {
  await app.close();
  closeDb();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  Object.assign(web, { versiones: { encargo: '1.0', dominios: '1.0' }, enPagina: {}, clausulas: 'Cláusulas &amp; anexos', caida: false, redirige: false, rutas: { ...RUTAS }, pedidas: [] });
  setSetting('legal_web', '');
  activarLegalWeb(true);
  negocioRun('DELETE FROM textos_legales');
  negocioRun("DELETE FROM alerts WHERE type = 'legal_version'");
  // Guardada sin «www», como en producción.
  for (const id of Object.keys(RUTAS) as Id[]) guardarDocumentoLegal(id, { version: '1.0', url: `https://nubimio.test${RUTAS[id]}` });
});

const avisos = () => negocioAll<{ title: string }>("SELECT title FROM alerts WHERE type = 'legal_version'").map((a) => a.title);
const vigentes = () => [documentoLegal('encargo').version, documentoLegal('dominios').version];

describe('leer la versión de la web', () => {
  it('adopta la versión nueva sola, guarda el texto y avisa', async () => {
    web.versiones = { encargo: '1.1', dominios: '1.1' };
    expect(await sincronizarLegalWeb()).toBe(true);
    expect(vigentes()).toEqual(['1.1', '1.1']);
    expect(documentoLegal('encargo').url).toBe('https://nubimio.test/contrato-encargo');
    expect(estadoLegalWeb()).toMatchObject({ activo: true, enlazada: true, error: null });
    const [t] = negocioAll<{ texto: string }>("SELECT texto FROM textos_legales WHERE documento = 'encargo'");
    expect(t.texto).toBe('Versión 1.1, de hoy encargo: Cláusulas & anexos');
    expect(avisos()).toHaveLength(2);
    // Otra lectura igual no repite nada.
    await sincronizarLegalWeb();
    expect(negocioAll('SELECT 1 FROM textos_legales')).toHaveLength(2);
    expect(avisos()).toHaveLength(2);
  });

  it.each([
    ['anterior', '0.9'],
    ['con un salto grande', '9.0'],
    ['con otro formato', '1.1-beta'],
  ])('no adopta una versión %s, ni la del otro documento, y avisa', async (_que, version) => {
    web.versiones = { encargo: version, dominios: '1.1' };
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(vigentes()).toEqual(['1.0', '1.0']);
    expect(avisos()).toHaveLength(1);
  });

  it('no adopta si la página enseña otra versión', async () => {
    web.versiones = { encargo: '1.1', dominios: '1.1' };
    web.enPagina = { encargo: '1.0' };
    expect(await sincronizarLegalWeb()).toBe(false);
    web.enPagina = { encargo: '1.10' };
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(vigentes()).toEqual(['1.0', '1.0']);
  });

  it('no sigue redirecciones ni cambia de dirección o de dominio', async () => {
    web.versiones = { encargo: '1.1', dominios: '1.1' };
    web.redirige = true;
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(web.pedidas).toEqual(['https://www.nubimio.test/publicado.json']);
    web.redirige = false;
    web.rutas.encargo = '/otra';
    expect(await sincronizarLegalWeb()).toBe(false);
    web.rutas.encargo = RUTAS.encargo;
    guardarDocumentoLegal('encargo', { version: '1.0', url: 'https://otra.test/contrato-encargo' });
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(web.pedidas.every((u) => u.startsWith('https://www.nubimio.test/'))).toBe(true);
    expect(vigentes()).toEqual(['1.0', '1.0']);
  });

  it('otro texto con la misma versión: guarda la copia y avisa', async () => {
    await sincronizarLegalWeb();
    expect(avisos()).toEqual([]);
    web.clausulas = 'Otras cláusulas';
    expect(await sincronizarLegalWeb()).toBe(true);
    expect(negocioAll("SELECT 1 FROM textos_legales WHERE documento = 'encargo'")).toHaveLength(2);
    expect(avisos()).toHaveLength(2);
    expect(vigentes()).toEqual(['1.0', '1.0']);
  });

  it('una lectura a la vez, y el resultado vale un minuto para quien lo pide así', async () => {
    await Promise.all([sincronizarLegalWeb(), sincronizarLegalWeb(), sincronizarLegalWeb(60_000)]);
    await sincronizarLegalWeb(60_000);
    expect(web.pedidas).toHaveLength(3);
  });

  it('compara versiones por números y saca el texto sin menús', () => {
    expect(compararVersiones('1.10', '1.9')).toBeGreaterThan(0);
    expect(compararVersiones('1', '1.0')).toBe(0);
    expect(compararVersiones('v2', '1.0')).toBeNull();
    expect(textoDePagina('<p>sin main</p>')).toBe('');
  });
});

describe('aceptar un presupuesto', () => {
  async function presupuesto(email: string): Promise<{ id: string; ruta: string }> {
    const q = createQuote({ customerName: 'Cliente SL', email, title: 'Web', lines: [{ label: 'Web', qty: 1, unitCents: 12000, taxRate: 21, period: 'once' }] }, 'admin@test.local');
    await sendQuote(q, { sendEmail: false }, 'admin@test.local');
    return { id: q.id, ruta: `/api/portal/quotes/by-token/${quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1]}` };
  }
  const aceptar = (ruta: string, version: string) =>
    app.inject({
      method: 'POST',
      url: `${ruta}/accept`,
      headers: { authorization: `Bearer ${portalKey}`, 'x-portal-client-ip': '203.0.113.7' },
      payload: { version: 1, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, acceptLegal: true, legalVersions: { encargo: version, dominios: version } },
    });

  it('publicada otra versión con la página abierta: rechaza, y al recargar acepta la nueva con su texto', async () => {
    await sincronizarLegalWeb();
    const q = await presupuesto('cambio@cliente.test');
    web.versiones = { encargo: '1.1', dominios: '1.1' };
    activarLegalWeb(true); // Pasa el minuto en el que vale la lectura anterior.
    const vieja = await aceptar(q.ruta, '1.0');
    expect([vieja.statusCode, vieja.json().code]).toEqual([409, 'legal_changed']);
    expect(getQuote(q.id)!.status).toBe('sent');
    const nueva = await aceptar(q.ruta, '1.1');
    expect(nueva.statusCode).toBe(200);
    const pruebas = aceptacionesDe(getQuote(q.id)!.workspace_id!);
    expect(pruebas.map((a) => a.version)).toEqual(['1.1', '1.1']);
    for (const a of pruebas) expect(textoLegal(a.huella)).toMatchObject({ version: '1.1', documento: a.documento });
    // La copia no se purga mientras exista la aceptación.
    web.versiones = { encargo: '1.2', dominios: '1.2' };
    await sincronizarLegalWeb();
    negocioRun("UPDATE textos_legales SET at = 1 WHERE version = '1.1'");
    purgarPlazos();
    expect(textoLegal(pruebas[0].huella)).toBeTruthy();
    negocioRun('UPDATE aceptaciones_legales SET huella = ?', '');
    purgarPlazos();
    expect(textoLegal(pruebas[0].huella)).toBeUndefined();
  });

  it('con la web caída no se acepta, salvo que la lectura esté apagada', async () => {
    await sincronizarLegalWeb();
    const q = await presupuesto('caida@cliente.test');
    web.caida = true;
    activarLegalWeb(true);
    const r = await aceptar(q.ruta, '1.0');
    expect([r.statusCode, r.json().code]).toEqual([503, 'legal_unavailable']);
    expect(getQuote(q.id)!.status).toBe('sent');
    activarLegalWeb(false);
    expect((await aceptar(q.ruta, '1.0')).statusCode).toBe(200);
  });

  it('una web que nunca se ha podido leer no bloquea: vale la versión puesta a mano', async () => {
    web.caida = true;
    await sincronizarLegalWeb();
    const q = await presupuesto('sinweb@cliente.test');
    expect((await aceptar(q.ruta, '1.0')).statusCode).toBe(200);
  });
});

describe('rutas de administración', () => {
  it('la lectura solo se apaga con la sesión del navegador, y el texto se da como texto', async () => {
    const conToken = await app.inject({ method: 'PUT', url: '/api/legal/web', headers: { authorization: `Bearer ${skyToken}` }, payload: { activo: false } });
    expect(conToken.statusCode).toBe(403);
    expect(estadoLegalWeb().activo).toBe(true);
    web.versiones = { encargo: '1.1', dominios: '1.1' };
    const conSesion = await app.inject({ method: 'PUT', url: '/api/legal/web', headers: { cookie, ...SAME_ORIGIN }, payload: { activo: true } });
    expect(conSesion.json().documentos.map((d: { version: string }) => d.version)).toEqual(['1.1', '1.1']);
    const { huella } = negocioAll<{ huella: string }>('SELECT huella FROM textos_legales LIMIT 1')[0];
    const texto = await app.inject({ method: 'GET', url: `/api/legal/textos/${huella}`, headers: { authorization: `Bearer ${skyToken}` } });
    expect(texto.headers['content-type']).toContain('text/plain');
    expect((await app.inject({ method: 'GET', url: `/api/legal/textos/${huella}` })).statusCode).toBe(401);
  });
});
