/**
 * Presupuestos y solicitudes por la API del portal: enlace público (ver,
 * aceptar con la versión vigente, comentar, rechazar), presupuestos de la
 * cuenta (otra cuenta responde 404) y solicitudes idempotentes.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { setBillingProfile, DEFAULT_PROFILE } from '../src/company';
import { closeDb, createProduct, createSubscription, updateProduct, createUser, createWorkspaceRow, getUserByEmail, initDb, insertPortalKey, createProject, createService, getWorkspace, negocioGet, negocioRun, insertApiToken } from '../src/db';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { generatePortalKey } from '../src/portalauth';
import { QuoteRow, createQuote, getQuote, quoteAdminView, quotePublicUrl, sendQuote, updateQuote } from '../src/quotes';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { vincularCuotaDominio } from '../src/cuotadominio';
import { vistaNoRenovacionDominio } from '../src/gestioncontrato';
import { solicitudDelCorreo } from '../src/requests';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let portalKey = '';
let wsB: WorkspaceRow;
let ownerB: UserRow;

async function call(method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, json, headers: r.headers };
}

const portal = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${portalKey}`, ...extra });

function tokenDe(q: QuoteRow): string {
  const url = quotePublicUrl(getQuote(q.id)!);
  expect(url).toBeTruthy();
  return url!.split('/presupuesto/')[1];
}

async function presupuestoEnviado(email: string, titulo = 'Web corporativa'): Promise<QuoteRow> {
  const q = createQuote(
    {
      customerName: 'Cliente Nuevo SL',
      email,
      title: titulo,
      notesInternal: 'margen interno 40 %',
      lines: [{ label: 'Diseño y desarrollo', qty: 1, unitCents: 100000, taxRate: 21, period: 'once' }],
    },
    'admin@test.local',
  );
  const r = await sendQuote(q, { sendEmail: false }, 'admin@test.local');
  return r.quote;
}

const aceptar = (version: number) => ({
  version,
  name: 'Ana García',
  taxId: 'B12345674',
  address: 'Calle Mayor 1, 28001 Madrid',
  country: 'ES',
  acceptTerms: true,
  ...ACEPTA_LEGAL,
});

beforeAll(async () => {
  initDb();
  configurarLegal();
  createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  wsB = createWorkspaceRow('Otra cuenta');
  ownerB = createUser('dueno@b.test', hashPassword('secreto123'), 'owner', wsB.id);
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('presupuesto por enlace público', () => {
  let q: QuoteRow;
  let token = '';

  it('se ve la versión enviada, sin notas internas ni productId', async () => {
    q = await presupuestoEnviado('ana@nuevo.test');
    token = tokenDe(q);
    const r = await call('GET', `/api/portal/quotes/by-token/${token}`, portal());
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.quote).toMatchObject({ id: q.id, version: 1, status: 'sent', canAccept: true, payment: null });
    const texto = JSON.stringify(r.json);
    expect(texto).not.toContain('margen interno');
    expect(texto).not.toContain('productId');
  });

  it('un token inexistente, mal formado o de un borrador: 404 quote_not_found', async () => {
    const borrador = createQuote({ customerName: 'X', email: 'x@x.test', title: 'Borrador', lines: [{ label: 'L', qty: 1, unitCents: 1, taxRate: 21, period: 'once' }] }, 'admin');
    for (const t of ['A'.repeat(43), 'corto', tokenDe(borrador)]) {
      const r = await call('GET', `/api/portal/quotes/by-token/${t}`, portal());
      expect(r.status).toBe(404);
      expect(r.json.code).toBe('quote_not_found');
    }
  });

  it('comentar pasa a changes_requested; un mensaje corto es 400 validation', async () => {
    const corto = await call('POST', `/api/portal/quotes/by-token/${token}/comment`, portal(), { message: 'corto' });
    expect(corto.status).toBe(400);
    expect(corto.json.code).toBe('validation');
    expect(corto.json.errors.message).toBeTruthy();
    const r = await call('POST', `/api/portal/quotes/by-token/${token}/comment`, portal(), { message: 'Quiero añadir una sección de blog.' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.quote.status).toBe('changes_requested');
  });

  it('aceptar una versión vieja: 409 quote_changed; la vigente se acepta y crea la cuenta', async () => {
    const actual = getQuote(q.id)!;
    updateQuote(actual, { lines: [{ label: 'Diseño y desarrollo con blog', qty: 1, unitCents: 120000, taxRate: 21, period: 'once' }] }, 'admin@test.local');
    await sendQuote(getQuote(q.id)!, { sendEmail: false }, 'admin@test.local');
    expect(getQuote(q.id)!.version).toBe(2);

    const vieja = await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal(), aceptar(1));
    expect(vieja.status).toBe(409);
    expect(vieja.json.code).toBe('quote_changed');

    const sinCasilla = await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal(), { ...aceptar(2), acceptTerms: false });
    expect(sinCasilla.status).toBe(400);
    expect(sinCasilla.json.code).toBe('validation');
    expect(sinCasilla.json.errors.acceptTerms).toBeTruthy();

    const ok = await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal({ 'x-portal-client-ip': '203.0.113.9', 'x-portal-client-ua': 'Navegador\u0000de prueba' }), { ...aceptar(2), offersNotice: '2026-12-22' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.quote).toMatchObject({ status: 'accepted', version: 2, acceptance: { name: 'Ana García', version: 2 } });
    expect(ok.json.quote.payment).toMatchObject({ method: 'bank_transfer', iban: 'ES0000000000000000000000' });
    expect(ok.json.account.created).toBe(true);
    expect(getQuote(q.id)!.acceptance).toContain('203.0.113.9');
    // La administración ve la prueba completa: también el navegador (sin caracteres de control).
    const prueba = quoteAdminView(getQuote(q.id)!).acceptance!;
    expect(prueba.ip).toBe('203.0.113.9');
    expect(prueba.ua).toMatch(/^Navegador.?de prueba$/);
    expect(prueba.ua).not.toContain('\u0000');
    // La versión de la nota sobre recomendaciones; al cliente no se le devuelve.
    expect(prueba.offersNotice).toBe('2026-12-22');
    expect(ok.json.quote.acceptance.offersNotice).toBeUndefined();

    const otra = await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal(), aceptar(2));
    expect(otra.status).toBe(409);
    expect(otra.json.code).toBe('quote_not_open');
  });

  it('aviso de transferencia del presupuesto aceptado (idempotente)', async () => {
    const a = await call('POST', `/api/portal/quotes/by-token/${token}/transfer-notice`, portal());
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    const b = await call('POST', `/api/portal/quotes/by-token/${token}/transfer-notice`, portal());
    expect(b.json.transferNotifiedAt).toBe(a.json.transferNotifiedAt);
  });

  it('el PDF del enlace se descarga', async () => {
    const r = await app.inject({ method: 'GET', url: `/api/portal/quotes/by-token/${token}/pdf`, headers: portal() });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('application/pdf');
  });

  it('desde la cuenta: el propietario lo ve; el de otra cuenta recibe 404', async () => {
    const quote = getQuote(q.id)!;
    const owner = getUserByEmail('ana@nuevo.test')!;
    expect(owner.role).toBe('owner');
    const ws = quote.workspace_id!;
    const propio = await call('GET', `/api/portal/accounts/${ws}/quotes/${q.id}`, portal({ 'x-portal-user': owner.id }));
    expect(propio.status).toBe(200);
    const resumen = await call('GET', `/api/portal/accounts/${ws}/overview`, portal({ 'x-portal-user': owner.id }));
    expect(resumen.json.quotes.map((x: Json) => x.id)).toContain(q.id);
    // Aceptado y sin cobrar, con la factura en borrador: el resumen dice cuánto queda por transferir.
    const enResumen = resumen.json.quotes.find((x: Json) => x.id === q.id);
    expect(propio.json.quote.payment.amountCents).toBeGreaterThan(0);
    expect(enResumen).toMatchObject({ status: 'accepted', paidAt: null, dueCents: propio.json.quote.payment.amountCents, invoiceNumber: null });
    // Las alertas para el administrador (presupuesto aceptado…) no salen al cliente.
    expect(JSON.stringify(resumen.json.alerts)).not.toMatch(/Presupuesto|Transferencia/);
    const ajeno = await call('GET', `/api/portal/accounts/${wsB.id}/quotes/${q.id}`, portal({ 'x-portal-user': ownerB.id }));
    expect(ajeno.status).toBe(404);
    expect(ajeno.json.code).toBe('quote_not_found');
    const ajenoPdf = await call('GET', `/api/portal/accounts/${wsB.id}/quotes/${q.id}/pdf`, portal({ 'x-portal-user': ownerB.id }));
    expect(ajenoPdf.status).toBe(404);
  });

  it('rechazar desde una pestaña con la versión anterior: 409 quote_changed y sigue abierto', async () => {
    const otro = await presupuestoEnviado('pestana@nuevo.test');
    updateQuote(getQuote(otro.id)!, { title: 'Web corporativa y blog' }, 'admin@test.local');
    await sendQuote(getQuote(otro.id)!, { sendEmail: false }, 'admin@test.local');
    const url = `/api/portal/quotes/by-token/${tokenDe(otro)}/reject`;
    const vieja = await call('POST', url, portal(), { version: 1 });
    expect(vieja.status, JSON.stringify(vieja.json)).toBe(409);
    expect(vieja.json.code).toBe('quote_changed');
    expect(getQuote(otro.id)!.status).toBe('sent');
    expect((await call('POST', url, portal(), { version: 2 })).status).toBe(200);
  });

  it('rechazar otro presupuesto con motivo', async () => {
    const otro = await presupuestoEnviado('pepe@nuevo.test', 'Tienda');
    const r = await call('POST', `/api/portal/quotes/by-token/${tokenDe(otro)}/reject`, portal(), { reason: 'Ya tenemos proveedor.' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.quote).toMatchObject({ status: 'rejected', rejectReason: 'Ya tenemos proveedor.' });
    const otraVez = await call('POST', `/api/portal/quotes/by-token/${tokenDe(otro)}/reject`, portal(), {});
    expect(otraVez.status).toBe(409);
    expect(otraVez.json.code).toBe('quote_not_open');
  });
});

describe('solicitudes', () => {
  const base = { externalId: 'web-0000-0001', kind: 'quote', name: 'Ana', email: 'ana@web.test', message: 'Quiero una web.' };

  it('idempotente por externalId', async () => {
    const a = await call('POST', '/api/portal/requests', portal(), base);
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    expect(a.json.created).toBe(true);
    const b = await call('POST', '/api/portal/requests', portal(), base);
    expect(b.json).toEqual({ id: a.json.id, created: false, numero: a.json.numero });
  });

  it('desde el Área de clientes se comprueba la pertenencia', async () => {
    const ajena = await call('POST', '/api/portal/requests', portal(), { ...base, externalId: 'web-0000-0002', kind: 'support', workspaceId: wsB.id, userId: 'usr_no' });
    expect(ajena.status).toBe(403);
    expect(ajena.json.code).toBe('forbidden');
    const ok = await call('POST', '/api/portal/requests', portal(), { ...base, externalId: 'web-0000-0003', kind: 'support', workspaceId: wsB.id, userId: ownerB.id });
    expect(ok.status).toBe(200);
    const r = await call('GET', `/api/portal/accounts/${wsB.id}/overview`, portal({ 'x-portal-user': ownerB.id }));
    expect(r.json.requests.map((x: Json) => x.id)).toContain(ok.json.id);
  });

  it('datos no válidos: 400 validation con el campo', async () => {
    // Una solicitud de llamada entra sin correo; un presupuesto, no.
    const llamada = { ...base, externalId: 'web-0000-0009', kind: 'other', email: '', phone: '600 123 456' };
    expect((await call('POST', '/api/portal/requests', portal(), llamada)).status).toBe(200);
    const sinCorreo = await call('POST', '/api/portal/requests', portal(), { ...llamada, externalId: 'web-0000-0010', kind: 'quote' });
    expect(sinCorreo.status).toBe(400);
    expect(sinCorreo.json.errors.email).toBeTruthy();
    const r = await call('POST', '/api/portal/requests', portal(), { ...base, externalId: 'corto', email: 'no' });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
    expect(Object.keys(r.json.errors)).toEqual(expect.arrayContaining(['externalId', 'email']));
  });
});

describe('gestión contractual estructurada, solo revisión', () => {
  const base = (n: number) => ({
    externalId: 'gestion-' + n.toString(16).padStart(64,'0'), kind:'support', name:'Nombre enviado', email:'otro@cliente.test', subject:'Asunto enviado',
    message:'Solicito revisar condiciones.', workspaceId:wsB.id, userId:ownerB.id,
    meta:{gestionPortal:'finalizar', objetivoTipo:'cuenta'},
  });
  const peticion = (b: unknown) => call('POST','/api/portal/requests',portal(),b);
  it('requiere propietario, esquema exacto y no interpreta meta ajena como orden', async () => {
    const b = base(1);
    expect((await peticion({...b, workspaceId:undefined,userId:undefined})).status).toBe(403);
    expect((await peticion({...b, userId:'usr_no'})).status).toBe(403);
    for(const parcial of [{kind:'change'}, {meta:{...b.meta, items:['x']}}, {meta:{...b.meta, objetivoId:'otro'}}, {meta:{gestionPortal:'trasladar',objetivoTipo:'cuenta'}}, {meta:{gestionPortal:['finalizar'],objetivoTipo:'cuenta'}}, {externalId:'web-12345678'}, {meta:{' gestionPortal ':'finalizar',objetivoTipo:'cuenta'}}]) {
      expect((await peticion({...b,...parcial})).status).toBe(400);
    }
    expect(negocioGet("SELECT COUNT(*) AS n FROM requests WHERE external_id = ?",b.externalId)).toMatchObject({n:0});
  });
  it('comprueba recurso propio y no existencia ajena; rechazo no crea solicitud', async () => {
    const ajena=createWorkspaceRow('Cuenta aislada gestion');
    const proyecto=createProject('Otro','otro-gestion',null,ajena.id);
    const servicio=createService(proyecto.id,'Otro servicio','otro-servicio','image',{image:'nginx:1.27.0',port:80,domains:[]});
    const b=base(2);
    const resp=await peticion({...b,meta:{gestionPortal:'cambiar',objetivoTipo:'servicio',objetivoId:servicio.id}});
    expect(resp.status).toBe(409);
    expect((await peticion({...b,meta:{gestionPortal:'cambiar',objetivoTipo:'servicio',objetivoId:'svc_no_existe'}})).status).toBe(409);
    expect(negocioGet("SELECT COUNT(*) AS n FROM requests WHERE external_id = ?",b.externalId)).toMatchObject({n:0});
  });
  it('acepta servicio propio, no cuotas inexistentes ni un plan sin contratar', async () => {
    const p=createProject('Propio','propio-gestion',null,wsB.id);
    const servicio=createService(p.id,'Mi servicio','mi-servicio','image',{image:'nginx:1.27.0',port:80,domains:[]});
    const b=base(4);
    expect((await peticion({...b,meta:{gestionPortal:'cambiar',objetivoTipo:'servicio',objetivoId:servicio.id}})).status).toBe(200);
    expect((await peticion({...base(5),meta:{gestionPortal:'no_renovar',objetivoTipo:'cuota',objetivoId:'sub_no'}})).status).toBe(409);
    expect((await peticion({...base(6),meta:{gestionPortal:'no_renovar',objetivoTipo:'plan'}})).status).toBe(409);
    expect((await peticion({...base(7),meta:{gestionPortal:'trasladar',objetivoTipo:'dominio',objetivoId:'dom_no'}})).status).toBe(409);
  });
  it('la no renovación individual aún no está habilitada por la ruta genérica', async () => {
    const vence=Date.now()+32*86_400_000;
    const p=createProduct({name:'Dominio prueba no renovar',billing_model:'subscription',interval:'yearly',price_cents:1200,tax_rate:21,currency:'EUR'});
    updateProduct(p.id,{provision:'{"kind":"domain","extension":"es"}'});
    const sub=createSubscription({workspace_id:wsB.id,product_id:p.id,service_id:null,qty:1,unit_cents:1200,currency:'EUR',interval:'yearly',status:'active',anchor_day:1,started_at:vence,cancelled_at:null});
    negocioRun('UPDATE workspace_subscriptions SET created_at=? WHERE id=?',vence-365*86_400_000,sub.id);
    negocioRun("INSERT INTO registros_dominio (id,dominio,workspace_id,registrador,referencia,estado,expira_at,created_at,updated_at) VALUES ('dom_prueba','dominioprueba.es',?,'dondominio','1234','hecho',?,?,?)",wsB.id,vence,Date.now(),Date.now());
    expect(vincularCuotaDominio(wsB.id,'dom_prueba',sub.id)).toBe(true);
    const v=vistaNoRenovacionDominio(wsB.id,'dom_prueba')!;
    expect(v).toBeTruthy();
    const b={...base(8),meta:{gestionPortal:'no_renovar',objetivoTipo:'dominio',objetivoId:'dom_prueba'}};
    expect((await peticion(b)).status).toBe(409);
    expect((await peticion({...b,gestionDominioVista:v.huella})).status).not.toBe(200);
    expect((await peticion({...b,meta:{...b.meta,gestionInternaVistaDominio:v.huella}})).status).toBe(400);
    expect(negocioGet("SELECT COUNT(*) AS n FROM requests WHERE external_id = ?",b.externalId)).toMatchObject({n:0});
  });
  it('identidad autoritativa, replay exacto, estado administrativo y sin efecto contractual', async () => {
    const b=base(3);const antes=getWorkspace(wsB.id);
    const ok=await peticion(b);
    expect(ok.status).toBe(200);
    expect((await peticion(b)).json).toEqual({id:ok.json.id,created:false,numero:ok.json.numero});
    expect((await peticion({...b,message:'Otra petición'})).status).toBe(409);
    const guardada=negocioGet<{email:string;subject:string;kind:string}>("SELECT email, subject, kind FROM requests WHERE id=?",ok.json.id);
    expect(guardada).toMatchObject({email:ownerB.email,subject:expect.stringMatching(/^Gestión de contrato: /),kind:'support'});
    const admin=getUserByEmail('admin@test.local')!;
    const cred=API_TOKEN_PREFIX+randomToken(24);
    insertApiToken({user_id:admin.id,name:'gestion test',token_hash:hashApiToken(cred),prefix:cred.slice(0,12),expires_at:null});
    const v=await call('GET','/api/requests/'+ok.json.id,{authorization:'Bearer '+cred});
    expect(v.status).toBe(200);
    expect(v.json.gestion).toMatchObject({estado:'pendiente_revision',solicitudVerificada:true,objetivo:'vigente',impacto:'sin_calcular',ejecutada:false,requiereConfirmacion:true});
    expect(getWorkspace(wsB.id)).toEqual(antes);
  });
});

describe('solicitud contextual de cambio de contenido', () => {
  const b=(n:number,id:string,tipo='servicio')=>({externalId:'cambio-web-'+n.toString(16).padStart(64,'0'),kind:'change',name:'Nombre enviado',email:'otro@cliente.test',subject:'Asunto enviado',
    message:'Revisar el contenido.',workspaceId:wsB.id,userId:ownerB.id,meta:{cambioWebPortal:'contenido',objetivoTipo:tipo,objetivoId:id}});
  const pedir=(body:unknown)=>call('POST','/api/portal/requests',portal(),body);
  it('solo acepta recurso web propio y esquema cerrado; no abre una solicitud falsa',async()=>{
    const propio=createProject('Propio cambio','propio-cambio',null,wsB.id);
    const web=createService(propio.id,'Mi web','mi-web','image',{image:'nginx:1.27.0',port:80,domains:['ejemplo.test']});
    const noWeb=createService(propio.id,'App interna','app-interna','image',{image:'nginx:1.27.0',port:80,domains:[]});
    const ajena=createWorkspaceRow('Cuenta ajena cambios');
    const proyecto=createProject('Ajena','ajena-cambio',null,ajena.id);
    const ajeno=createService(proyecto.id,'Otra web','otra-web','image',{image:'nginx:1.27.0',port:80,domains:['otra.test']});
    const base=b(100,web.id);
    expect((await pedir({...base,workspaceId:undefined,userId:undefined})).status).toBe(403);
    expect((await pedir({...base,userId:'usr_no'})).status).toBe(403);
    for(const parcial of [{kind:'support'},{meta:{...base.meta,items:['x']}},{meta:{...base.meta,cambioWebPortal:'publicar'}},{externalId:'web-12345678'},{meta:{' cambioWebPortal ':'contenido',objetivoTipo:'servicio',objetivoId:web.id}}]){
      expect((await pedir({...base,...parcial})).status).toBe(400);
    }
    expect((await pedir(b(101,ajeno.id))).status).toBe(409);
    expect((await pedir(b(102,noWeb.id))).status).toBe(409);
    const ok=await pedir(base);
    expect(ok.status).toBe(200);
    expect((await pedir(base)).json).toMatchObject({id:ok.json.id,created:false,numero:ok.json.numero});
    expect((await pedir({...base,message:'Otra petición'})).status).toBe(409);
    expect(negocioGet("SELECT email, subject, referencia FROM requests WHERE id=?",ok.json.id)).toMatchObject({email:ownerB.email,subject:'Contenido web: Mi web · ejemplo.test',referencia:null});
    // Ni siquiera una referencia añadida después autoriza derivación automática por correo.
    negocioRun("UPDATE requests SET referencia='CAMBIO-ABCD' WHERE id=?",ok.json.id);
    expect(solicitudDelCorreo({asunto:'CAMBIO-ABCD',de:ownerB.email,dominioComprobado:true,recibidaAt:Date.now()})).toBeNull();
    const admin=getUserByEmail('admin@test.local')!;
    const cred=API_TOKEN_PREFIX+randomToken(24);
    insertApiToken({user_id:admin.id,name:'cambio test',token_hash:hashApiToken(cred),prefix:cred.slice(0,12),expires_at:null});
    const v=await call('GET','/api/requests/'+ok.json.id,{authorization:'Bearer '+cred});
    expect(v.json.cambioWeb).toMatchObject({solicitudVerificada:true,objetivo:'vigente',tipo:'servicio',id:web.id,ejecutada:false,requiereAprobacion:true});
  });
  it('encargo propio no cancelado, no uno ajeno/desaparecido; nunca crea presupuesto nuevo ni publicación',async()=>{
    const ajena=createWorkspaceRow('Cuenta ajena encargos');
    const q=(ws:WorkspaceRow)=>createQuote({workspaceId:ws.id,customerName:ws.name,email:'fixture@cliente.test',title:'Fixture',lines:[{label:'L',qty:1,unitCents:1,taxRate:21,period:'once'}]},'admin');
    const propio=q(wsB), otro=q(ajena), ahora=Date.now();
    negocioRun("INSERT INTO encargos_web(id,quote_id,titulo,tipo,created_at,updated_at) VALUES ('enc_test_propio',?,'Web propia','web',?,?)",propio.id,ahora,ahora);
    negocioRun("INSERT INTO encargos_web(id,quote_id,titulo,tipo,created_at,updated_at) VALUES ('enc_test_ajeno',?,'Web otra','web',?,?)",otro.id,ahora,ahora);
    const base=b(103,'enc_test_propio','encargo');
    expect((await pedir(b(104,'enc_test_ajeno','encargo'))).status).toBe(409);
    const ok=await pedir(base);expect(ok.status).toBe(200);
    expect(negocioGet("SELECT subject, quote_id FROM requests WHERE id=?",ok.json.id)).toMatchObject({subject:'Contenido web: Web propia',quote_id:null});
    expect(negocioGet("SELECT etapa FROM encargos_web WHERE id='enc_test_propio'")).toMatchObject({etapa:'ficha'});
    negocioRun("UPDATE encargos_web SET etapa='cancelado' WHERE id='enc_test_propio'");
    expect((await pedir(b(105,'enc_test_propio','encargo'))).status).toBe(409);
    expect((await pedir(base)).json).toMatchObject({id:ok.json.id,created:false,numero:ok.json.numero});
  });
});

describe('pagado y sin entregar', () => {
  it('el resumen dice lo contratado y el presupuesto, qué incluye y el plazo', async () => {
    const alta = createProduct({ name: 'Web Esencial', description: 'Cinco secciones y formulario.', category: 'web', price_cents: 39900, tax_rate: 21 });
    const creado = createQuote(
      {
        customerName: 'Horno Ruiz',
        email: 'horno@nuevo.test',
        title: 'Presupuesto: Página web',
        recurringStart: 'manual',
        lines: [
          { label: 'Web Esencial', productId: alta.id, qty: 1, unitCents: 39900, taxRate: 21, period: 'once' },
          { label: 'Web Esencial: cuota', qty: 1, unitCents: 1990, taxRate: 21, period: 'monthly' },
        ],
      },
      'admin@test.local',
    );
    const linea = JSON.parse(creado.lines)[0];
    expect(linea.description).toBe('Cinco secciones y formulario.');
    expect(linea.condition).toContain('10 días laborables');
    const enviado = (await sendQuote(creado, { sendEmail: false }, 'admin@test.local')).quote;
    const token = tokenDe(enviado);
    const ok = await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal(), aceptar(1));
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const ws = getQuote(creado.id)!.workspace_id!;
    const owner = getUserByEmail('horno@nuevo.test')!;
    const ver = async () => (await call('GET', `/api/portal/accounts/${ws}/overview`, portal({ 'x-portal-user': owner.id }))).json.quotes.find((x: Json) => x.id === creado.id);
    expect((await ver()).preparing).toBeUndefined();
    negocioRun('UPDATE quotes SET paid_at = ? WHERE id = ?', Date.now(), creado.id);
    expect((await ver()).preparing).toEqual(['Web Esencial']);
    negocioRun('UPDATE quotes SET recurring_activated_at = ? WHERE id = ?', Date.now(), creado.id);
    expect((await ver()).preparing).toBeUndefined();
  });

  it('una descripción vacía a propósito se respeta', () => {
    const p = createProduct({ name: 'Web Profesional', description: 'Con blog.', category: 'web', price_cents: 89900, tax_rate: 21 });
    const q = createQuote(
      { customerName: 'X', email: 'x@nuevo.test', title: 'X', lines: [{ label: p.name, description: '', productId: p.id, qty: 1, unitCents: 89900, taxRate: 21, period: 'once' }] },
      'admin@test.local',
    );
    expect(JSON.parse(q.lines)[0].description).toBeUndefined();
  });
});
