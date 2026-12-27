/**
 * La versión de los documentos legales se lee de la web: qué se adopta, qué se
 * rechaza y qué pasa con una aceptación mientras tanto.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireAlert } from '../src/alerts';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createUser, createWorkspaceRow, initDb, insertApiToken, insertPortalKey, negocioAll, negocioRun, setSetting } from '../src/db';
import { aceptacionesDe, cuentaConContrato, documentoLegal, documentosExigibles, estadoLegalDe, guardarDocumentoLegal } from '../src/legal';
import { cuerpoDePagina, huellasDePagina, sha256, textoDePagina } from '../src/legaltexto';
import { activarLegalWeb, compararVersiones, estadoLegalWeb, sincronizarLegalWeb, textoLegal } from '../src/legalweb';
import { purgarPlazos } from '../src/plazos';
import { generatePortalKey } from '../src/portalauth';
import { createQuote, documentosDelPresupuesto, getQuote, quotePublicUrl, sendQuote } from '../src/quotes';
import { hashPassword, randomToken } from '../src/util';
import { cuentaAceptaLegal } from './legal-helper';

const RUTAS = { encargo: '/contrato-encargo', dominios: '/condiciones-dominios' } as const;
type Id = keyof typeof RUTAS;
/** Opcional: la web la publica o no. */
const RUTA_USO = '/condiciones-de-uso';
type Publicada = Id | 'uso';

/** La web de Nubimio, en memoria. */
const web = {
  versiones: { encargo: '1.0', dominios: '1.0' } as Record<Id, string>,
  enPagina: {} as Partial<Record<Id, string>>,
  clausulas: 'Cláusulas &amp; anexos',
  /** Como la web desde Nubimio #119: marca el texto y publica sus huellas. */
  marcada: false,
  titular: 'Titular Uno',
  huellaFalsa: false,
  caida: false,
  redirige: false,
  rutas: { ...RUTAS } as Record<Id, string>,
  pedidas: [] as string[],
  /** Versión de las condiciones de uso; vacía mientras la web no las publica. */
  uso: '',
};
const versionDe = (id: Publicada) => (id === 'uso' ? web.uso : web.versiones[id]);
const rutaDe = (id: Publicada) => (id === 'uso' ? RUTA_USO : web.rutas[id]);
const publicadas = (): Publicada[] => [...(web.uso ? (['uso'] as const) : []), ...(Object.keys(RUTAS) as Id[])];
const cuerpoHtml = (id: Publicada) =>
  web.marcada
    ? `<div data-astro-cid-x data-legal="texto"><p>Lo presta <span data-legal="partes">${web.titular}</span></p><!-- a > b --><p>${id}: ${web.clausulas}</p></div>`
    : `<p>${id}: ${web.clausulas}</p>`;
const paginaHtml = (id: Publicada) =>
  `<html><nav>Menú</nav><main id="contenido"><nav>Índice</nav><dl><dt>Versión</dt><dd>${(id !== 'uso' && web.enPagina[id]) || versionDe(id)}, de hoy</dd></dl>${cuerpoHtml(id)}</main><footer>Pie</footer></html>`;
/** Lo que manda el formulario de la web. */
const huellasVistas = () => ({ encargo: huellasDePagina(paginaHtml('encargo'))!, dominios: huellasDePagina(paginaHtml('dominios'))! });
const publicado = (id: Publicada) => {
  const h = huellasDePagina(paginaHtml(id));
  return { id, version: versionDe(id), ruta: rutaDe(id), ...(h ? { huella: web.huellaFalsa ? '0'.repeat(64) : h.texto, huellaPartes: h.partes } : {}) };
};

async function fetchFalso(entrada: string | URL | Request): Promise<Response> {
  const url = new URL(entrada instanceof Request ? entrada.url : String(entrada));
  web.pedidas.push(url.href);
  if (web.caida || url.origin !== 'https://www.nubimio.test') throw new TypeError('fetch failed');
  if (web.redirige) return new Response(null, { status: 302, headers: { location: 'https://otra.test/' } });
  if (url.pathname === '/publicado.json') {
    return Response.json({ documentos: publicadas().map(publicado) });
  }
  const id = publicadas().find((i) => (i === 'uso' ? RUTA_USO : RUTAS[i]) === url.pathname);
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
  Object.assign(web, { versiones: { encargo: '1.0', dominios: '1.0' }, enPagina: {}, clausulas: 'Cláusulas &amp; anexos', marcada: false, titular: 'Titular Uno', huellaFalsa: false, caida: false, redirige: false, rutas: { ...RUTAS }, pedidas: [], uso: '' });
  setSetting('legal_web', '');
  setSetting('legal_documentos', '');
  activarLegalWeb(true);
  negocioRun('DELETE FROM textos_legales');
  negocioRun("DELETE FROM alerts WHERE type LIKE 'legal%'");
  // Guardada sin «www», como en producción.
  for (const id of Object.keys(RUTAS) as Id[]) guardarDocumentoLegal(id, { version: '1.0', url: `https://nubimio.test${RUTAS[id]}` });
});

const avisos = () => negocioAll<{ title: string }>("SELECT title FROM alerts WHERE type = 'legal_version'").map((a) => a.title);
/** Las que siguen abiertas, sin el «legal:» del principio ni la huella del final. */
const abiertas = () =>
  negocioAll<{ dedupe_key: string }>("SELECT dedupe_key FROM alerts WHERE type LIKE 'legal%' AND resolved_at IS NULL ORDER BY dedupe_key").map((a) =>
    a.dedupe_key.replace(/^legal:/, '').replace(/[0-9a-f]{16,}$/, '…'),
  );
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

  it('un aviso se cierra cuando otra versión u otro texto lo dejan atrás', async () => {
    fireAlert({ severity: 'warning', type: 'legal_emisor', title: 'Han cambiado los datos del titular', message: '', dedupeKey: 'legal:emisor' });
    web.versiones = { encargo: '1.1', dominios: '1.1' };
    await sincronizarLegalWeb();
    expect(abiertas()).toEqual(['dominios:1.1', 'emisor', 'encargo:1.1']);
    for (const clausulas of ['Otras cláusulas', 'Y otras más']) {
      web.clausulas = clausulas;
      await sincronizarLegalWeb();
      // Del texto, solo el último.
      expect(abiertas()).toEqual(['dominios:1.1', 'dominios:1.1:…', 'emisor', 'encargo:1.1', 'encargo:1.1:…']);
    }
    web.versiones = { encargo: '1.2', dominios: '1.1' };
    await sincronizarLegalWeb();
    expect(abiertas()).toEqual(['dominios:1.1', 'dominios:1.1:…', 'emisor', 'encargo:1.2']);
  });

  it('una versión nueva sin clientes que avisar pasa al historial al día siguiente', async () => {
    const ws = createWorkspaceRow('Clínica PRUEBA');
    cuentaAceptaLegal(ws.id);
    web.versiones = { encargo: '1.1', dominios: '1.0' };
    await sincronizarLegalWeb();
    negocioRun('UPDATE alerts SET ts = ts - ?', 25 * 3_600_000);
    await sincronizarLegalWeb();
    // El cliente tiene la 1.0: falta avisarle.
    expect(abiertas()).toEqual(['encargo:1.1']);
    cuentaAceptaLegal(ws.id);
    await sincronizarLegalWeb();
    expect(abiertas()).toEqual([]);
  });

  it('lo que no cuadraba se cierra al corregirlo, y no antes', async () => {
    web.versiones = { encargo: '9.0', dominios: '1.0' };
    await sincronizarLegalWeb();
    await sincronizarLegalWeb();
    expect(abiertas()).toEqual(['incoherencia:…']);
    web.caida = true;
    setSetting('legal_web', JSON.stringify({ enlazada: true, leidaAt: Date.now() - 2 * 3_600_000 }));
    await sincronizarLegalWeb();
    expect(abiertas()).toEqual(['incoherencia:…', expect.stringMatching(/^sin-leer:/)]);
    web.caida = false;
    web.versiones = { encargo: '1.0', dominios: '1.0' };
    await sincronizarLegalWeb();
    expect(abiertas()).toEqual([]);
  });

  it('al escribir la dirección que faltaba, deja de pedirla sin esperar a la lectura siguiente', async () => {
    savePortalSettings({ publicUrl: '' });
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(estadoLegalWeb().error).toMatch(/^Falta la dirección/);
    savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
    expect(estadoLegalWeb().error).toBeNull();
    // Cualquier otro error se queda hasta que una lectura salga bien.
    web.caida = true;
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(estadoLegalWeb().error).toBe('No se ha podido conectar con la web');
  });

  it('si la web tarda demasiado, lo dice en español', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(estadoLegalWeb().error).toBe('La web no ha respondido a tiempo');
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

describe('la huella de las cláusulas', () => {
  it('sale igual que en la web', () => {
    // El mismo caso que tests/legal-huella.test.ts de Nubimio.
    const html =
      '<main><dl><dt>Versión</dt></dl><div data-astro-cid-x data-legal="texto"> <p>Lo presta <span translate="no" data-legal="partes">Ana</span>\n al cliente.</p><dl data-legal="partes"><dt>NIF</dt><dd>Ana</dd></dl><p>Plazo:&nbsp;30 d&#237;as &amp; &#x201C;más&#x201D;, con <a class="x" href="https://a.test/?a=1&amp;b=2" rel="noopener">estas condiciones</a></p> </div><p>Otra cosa</p></main>';
    expect(huellasDePagina(html)).toEqual({
      texto: sha256('Lo presta al cliente. Plazo: 30 días & “más”, con https://a.test/?a=1&b=2 estas condiciones'),
      partes: sha256('Ana\nNIF Ana'),
    });
    // La copia guardada también dice a dónde lleva cada enlace; la de una web sin marcas no cambia.
    expect(textoDePagina(html)).toBe('Versión Lo presta Ana al cliente. NIF Ana Plazo: 30 días & “más”, con estas condiciones Otra cosa\n\nEnlaces: https://a.test/?a=1&b=2');
    expect(textoDePagina('<main><a href="/x">Uno</a></main>')).toBe('Uno');
    expect(huellasDePagina('<main>sin marca</main>')).toBeNull();
  });

  it('guarda la copia del documento con sus títulos, párrafos y listas', async () => {
    const html =
      '<main><p>Fuera</p><div data-legal="texto"><h2>1. Contrato</h2><p>Lo presta <span data-legal="partes">Ana</span>\n   con <a href="https://a.test/c">estas condiciones</a>.</p><ul><li>Web</li><li>Correo</li></ul><h3>Más</h3><p>Fin &amp; punto.</p><dl><dt>NIF</dt> <dd>B123</dd></dl></div></main>';
    expect(cuerpoDePagina(html)).toBe('## 1. Contrato\n\nLo presta Ana con estas condiciones (https://a.test/c).\n\n- Web\n- Correo\n\n## Más\n\nFin & punto.\n\nNIF: B123');
    expect(cuerpoDePagina('<main>sin marca</main>')).toBe('');
    web.marcada = true;
    await sincronizarLegalWeb();
    expect(negocioAll<{ cuerpo: string }>('SELECT cuerpo FROM textos_legales').every((t) => t.cuerpo.startsWith('Lo presta Titular Uno'))).toBe(true);
  });

  it('si cambian las cláusulas con la misma versión, no se adopta ni se guarda; con otra versión, sí', async () => {
    web.marcada = true;
    expect(await sincronizarLegalWeb()).toBe(true);
    web.clausulas = 'Otras cláusulas';
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(estadoLegalWeb().error).toContain('sin subir la versión 1.0');
    expect(avisos()).toHaveLength(1);
    expect(negocioAll('SELECT 1 FROM textos_legales')).toHaveLength(2);
    web.versiones = { encargo: '1.1', dominios: '1.1' };
    expect(await sincronizarLegalWeb()).toBe(true);
    expect(vigentes()).toEqual(['1.1', '1.1']);
  });

  it('una copia guardada antes de que la web marcara el texto también queda protegida', async () => {
    web.marcada = true;
    await sincronizarLegalWeb();
    negocioRun("UPDATE textos_legales SET huella_texto = ''");
    await sincronizarLegalWeb();
    web.clausulas = 'Otras cláusulas';
    expect(await sincronizarLegalWeb()).toBe(false);
  });

  it('si solo cambian los datos de Nubimio, guarda otra copia y la versión sigue', async () => {
    web.marcada = true;
    await sincronizarLegalWeb();
    web.titular = 'Titular Dos';
    expect(await sincronizarLegalWeb()).toBe(true);
    expect(negocioAll("SELECT 1 FROM textos_legales WHERE documento = 'encargo'")).toHaveLength(2);
    expect(vigentes()).toEqual(['1.0', '1.0']);
  });

  it('no adopta si la página no enseña el texto que dice /publicado.json, y avisa si dura más de una hora', async () => {
    web.marcada = true;
    await sincronizarLegalWeb();
    web.huellaFalsa = true;
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(avisos()).toEqual([]);
    setSetting('legal_web', JSON.stringify({ enlazada: true, leidaAt: Date.now() - 2 * 3_600_000 }));
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(await sincronizarLegalWeb()).toBe(false);
    expect(avisos()).toEqual(['No se pueden leer los documentos legales de la web']);
  });
});

describe('aceptar un presupuesto', () => {
  async function presupuesto(email: string): Promise<{ id: string; ruta: string }> {
    const q = createQuote({ customerName: 'Cliente SL', email, title: 'Web', lines: [{ label: 'Web', qty: 1, unitCents: 12000, taxRate: 21, period: 'once' }] }, 'admin@test.local');
    await sendQuote(q, { sendEmail: false }, 'admin@test.local');
    return { id: q.id, ruta: `/api/portal/quotes/by-token/${quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1]}` };
  }
  const aceptar = (ruta: string, version: string, legalHashes?: unknown) =>
    app.inject({
      method: 'POST',
      url: `${ruta}/accept`,
      headers: { authorization: `Bearer ${portalKey}`, 'x-portal-client-ip': '203.0.113.7' },
      payload: { version: 1, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, acceptLegal: true, legalVersions: { encargo: version, dominios: version }, legalHashes },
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

  it('con las huellas publicadas, solo se acepta el texto que enseña la web', async () => {
    web.marcada = true;
    await sincronizarLegalWeb();
    const q = await presupuesto('huella@cliente.test');
    const antes = huellasVistas();
    web.titular = 'Titular Dos';
    activarLegalWeb(true);
    for (const vistas of [undefined, antes, { encargo: huellasVistas().encargo }]) {
      const r = await aceptar(q.ruta, '1.0', vistas);
      expect([r.statusCode, r.json().code]).toEqual([409, 'legal_changed']);
    }
    expect((await aceptar(q.ruta, '1.0', { encargo: { texto: 'x', partes: 'y' } })).statusCode).toBe(400);
    expect(getQuote(q.id)!.status).toBe('sent');
    expect((await aceptar(q.ruta, '1.0', huellasVistas())).statusCode).toBe(200);
    const encargo = aceptacionesDe(getQuote(q.id)!.workspace_id!).find((a) => a.documento === 'encargo')!;
    expect(textoLegal(encargo.huella)!.texto).toContain('Titular Dos');
  });

  it('si la web vuelve a una versión anterior a las huellas, se acepta como antes', async () => {
    web.marcada = true;
    await sincronizarLegalWeb();
    const q = await presupuesto('atras@cliente.test');
    web.marcada = false;
    activarLegalWeb(true);
    expect((await aceptar(q.ruta, '1.0')).statusCode).toBe(200);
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

describe('las condiciones de uso', () => {
  const ids = () => documentosExigibles().map((d) => d.id);
  const correo = (kind: 'mail' | 'mailboxes') => ({ id: kind, label: 'Correo', qty: 1, unitCents: 3000, taxRate: 21, period: 'yearly' as const, provision: { kind } as never });
  const web12 = { id: 'web', label: 'Web', qty: 1, unitCents: 12000, taxRate: 21, period: 'once' as const };
  const alta = { ...web12, label: 'Solo correo Básico: alta' };

  it('mientras la web no las publica, no se piden y la lectura sigue', async () => {
    expect(await sincronizarLegalWeb()).toBe(true);
    expect(ids()).toEqual(['encargo', 'dominios']);
    expect(documentoLegal('uso').version).toBe('');
  });

  it('publicadas, se adoptan con su dirección y se piden al aceptar', async () => {
    web.uso = '1.0';
    expect(await sincronizarLegalWeb()).toBe(true);
    expect(documentoLegal('uso')).toMatchObject({ version: '1.0', url: `https://www.nubimio.test${RUTA_USO}` });
    expect(ids()).toEqual(['uso', 'encargo', 'dominios']);

    const q = createQuote({ customerName: 'Cliente SL', email: 'uso@cliente.test', title: 'Web', lines: [web12] }, 'admin@test.local');
    await sendQuote(q, { sendEmail: false }, 'admin@test.local');
    const ruta = `/api/portal/quotes/by-token/${quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1]}`;
    const cabeceras = { authorization: `Bearer ${portalKey}`, 'x-portal-client-ip': '203.0.113.7' };
    const vista = await app.inject({ method: 'GET', url: ruta, headers: cabeceras });
    expect(vista.json().quote.legalDocuments.map((d: { id: string }) => d.id)).toEqual(['uso', 'encargo', 'dominios']);

    const aceptar = (versiones: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: `${ruta}/accept`,
        headers: cabeceras,
        payload: { version: 1, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, acceptLegal: true, legalVersions: versiones },
      });
    const sinUso = await aceptar({ encargo: '1.0', dominios: '1.0' });
    expect([sinUso.statusCode, sinUso.json().code]).toEqual([409, 'legal_changed']);
    const bien = await aceptar({ uso: '1.0', encargo: '1.0', dominios: '1.0' });
    expect(bien.statusCode).toBe(200);
    const ws = getQuote(q.id)!.workspace_id!;
    expect(aceptacionesDe(ws).map((a) => a.documento).sort()).toEqual(['dominios', 'encargo', 'uso']);
  });

  it('las cuentas de antes no las deben y su contrato sigue completo', async () => {
    web.uso = '1.0';
    const ws = createWorkspaceRow('De antes SL').id;
    cuentaAceptaLegal(ws);
    await sincronizarLegalWeb();
    expect(cuentaConContrato(ws)).toBe(true);
    expect(estadoLegalDe(ws).map((d) => d.documento)).toEqual(['encargo', 'dominios']);
  });

  it('un presupuesto solo de correo no pide las condiciones de dominios; ante la duda, sí', () => {
    const soloCorreo = ['uso', 'encargo'];
    const todo = ['uso', 'encargo', 'dominios'];
    expect(documentosDelPresupuesto([correo('mail'), correo('mailboxes')])).toEqual(soloCorreo);
    expect(documentosDelPresupuesto([alta, correo('mailboxes')])).toEqual(soloCorreo);
    expect(documentosDelPresupuesto([correo('mail'), web12])).toEqual(todo);
    expect(documentosDelPresupuesto([alta, correo('mailboxes'), { ...web12, label: 'Dominio .es' }])).toEqual(todo);
    expect(documentosDelPresupuesto([alta, correo('mailboxes'), { ...web12, label: 'Traslado del dominio .es' }])).toEqual(todo);
    expect(documentosDelPresupuesto([web12])).toEqual(todo);
    expect(documentosDelPresupuesto([alta])).toEqual(todo);
  });
});

describe('rutas de administración', () => {
  it('la lectura solo se apaga con la sesión del navegador, y el texto se da como texto', async () => {
    const conToken = await app.inject({ method: 'PUT', url: '/api/legal/web', headers: { authorization: `Bearer ${skyToken}` }, payload: { activo: false } });
    expect(conToken.statusCode).toBe(403);
    expect(estadoLegalWeb().activo).toBe(true);
    web.versiones = { encargo: '1.1', dominios: '1.1' };
    const conSesion = await app.inject({ method: 'PUT', url: '/api/legal/web', headers: { cookie, ...SAME_ORIGIN }, payload: { activo: true } });
    // La primera es la de las condiciones de uso, que esta web no publica.
    expect(conSesion.json().documentos.map((d: { version: string }) => d.version)).toEqual(['', '1.1', '1.1']);
    const { huella } = negocioAll<{ huella: string }>('SELECT huella FROM textos_legales LIMIT 1')[0];
    const texto = await app.inject({ method: 'GET', url: `/api/legal/textos/${huella}`, headers: { authorization: `Bearer ${skyToken}` } });
    expect(texto.headers['content-type']).toContain('text/plain');
    expect((await app.inject({ method: 'GET', url: `/api/legal/textos/${huella}` })).statusCode).toBe(401);
  });
});
