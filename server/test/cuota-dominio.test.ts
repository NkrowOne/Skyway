/**
 * Cuota anual del dominio (condiciones de Legal): su factura sale 30 días antes
 * del aniversario y aparte del ciclo, su impago no suspende la web ni el correo,
 * y solo ella renueva el dominio.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { msg: Record<string, unknown> }[] }));
vi.mock('../src/mailer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mailer')>()),
  sendMail: async (_cfg: unknown, msg: Record<string, unknown>) => {
    smtp.enviados.push({ msg });
  },
}));
const registrador = vi.hoisted(() => ({ renovados: [] as string[], ajustes: [] as string[], expira: new Map<string, number>() }));
vi.mock('../src/correo', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/correo')>()), mailReady: () => true, deliverMail: async (msg: Record<string, unknown>) => (smtp.enviados.push({ msg }), { ok: true, transport: 'smtp' }) }));
vi.mock('../src/registrador', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/registrador')>()),
  desactivarRenovacionAutomatica: async (d: string) => (registrador.ajustes.push(`no ${d}`), 'desactivada'),
  activarRenovacionAutomatica: async (d: string) => void registrador.ajustes.push(`sí ${d}`),
  caducidadEnRegistrador: async (d: string) => registrador.expira.get(d) ?? null,
  renovacionAutomaticaEnRegistrador: async () => false,
  asegurarNameservers: async () => ({ estado: 'correctos' }),
  vigenciaEnRegistrador: async (d: string) => ({ expiraMs: registrador.expira.get(d) ?? null, renovable: true, estado: 'active', modo: 'manual', referencia: null }),
  renovarEnRegistrador: async (dominio: string) => {
    registrador.renovados.push(dominio);
    const nueva = new Date(registrador.expira.get(dominio)!); nueva.setUTCFullYear(nueva.getUTCFullYear()+1); registrador.expira.set(dominio,nueva.getTime());
    return { expiraMs: nueva.getTime() };
  },
}));

import { dunningTick, reactivateWorkspaceIfCurrent, renovacionDominioTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { CONDICIONES_CORREO_CON_DOMINIO, CONDICIONES_CORREO_CON_TRASLADO, CONDICIONES_DOMINIO, CONDICIONES_SOLO_CORREO, CONDICIONES_TRASLADO, preciosFueraDeCondiciones } from '../src/condicionescorreo';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { aniversario } from '../src/cuotaanual';
import { borradorRenovacionDominio, cuotasDeDominio, cuotaDelDominio, cuotaParaCierreRegistral, cuotaVinculadaAlDominio, vincularCuotaDominio } from '../src/cuotadominio';
import { bajaDeCuentaPedida, dadaDeBaja } from '../src/cuotavigente';
import { gestionAdministrativa, vistaNoRenovacionDominio } from '../src/gestioncontrato';
import { confirmarRevisionNoRenovacion, vistaRevisionNoRenovacion, type LecturaRegistral } from '../src/revisionintenciondominio';
import { createRequest, deleteRequest, getRequest, updateRequest } from '../src/requests';
import { hashPassword } from '../src/util';
import { closeDb, createUser, createInvoice, createProduct, createSubscription, createWorkspaceRow, deleteSubscription, getInvoice, getWorkspace, initDb, listWorkspaceAlerts, negocioAll, negocioGet, negocioRun, reviveDunningSubscriptions, setWorkspaceSubscriptionsStatus, updateInvoice, updateProduct, updateWorkspace } from '../src/db';
import { cutoffAfter, generateCycleDraft } from '../src/routes/billing';
import { facturaDeRenovacion, proximasRenovaciones, recordatoriosRenovacionTick, renovacionesDominioTick } from '../src/renovaciones';
import type { InvoiceLine, InvoiceRow } from '../src/types';

const DAY = 86_400_000;
let n = 0;

function producto(nombre: string, priceCents: number, provision: object = { kind: 'none' }) {
  const p = createProduct({ name: `${nombre} ${++n}`, billing_model: 'subscription', interval: 'yearly', price_cents: priceCents, tax_rate: 21, currency: 'EUR' });
  updateProduct(p.id, { provision: JSON.stringify(provision) });
  return p;
}

/** Contrata una cuota anual ya pagada el primer año: se renueva en `renueva`. */
function cuota(wsId: string, productId: string, unitCents: number | null, renueva: number): string {
  const s = createSubscription({ workspace_id: wsId, product_id: productId, service_id: null, qty: 1, unit_cents: unitCents, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: renueva, cancelled_at: null });
  negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', renueva - 365 * DAY, s.id);
  return s.id;
}

function comprado(wsId: string, dominio: string, expira: number, registro = 'dondominio'): void {
  registrador.expira.set(dominio, expira);
  negocioRun(
    "INSERT INTO registros_dominio (id, dominio, alta_id, workspace_id, registrador, estado, expira_at, renovacion_auto, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'hecho', ?, 'desactivada', ?, ?)",
    `dom_${dominio}`, dominio, `alta_${dominio}`, wsId, registro, expira, expira - 365 * DAY, Date.now(),
  );
}

function cuenta(nombre: string) {
  const ws = createWorkspaceRow(nombre, { billing_day: 1, billing_email: `${nombre.toLowerCase()}@cliente.test` });
  updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', last_billed_period_end: Date.now() });
  return ws;
}

const facturas = (wsId: string) => negocioAll<InvoiceRow>('SELECT * FROM workspace_invoices WHERE workspace_id = ? ORDER BY created_at', wsId);
const lineas = (f: InvoiceRow) => JSON.parse(f.lines) as InvoiceLine[];
const correos = (wsId: string) => smtp.enviados.filter((e) => e.msg.to === getWorkspace(wsId)!.billing_email);

/** Cuenta con «Dominio .es» (12 €) que se renueva en `dias` días y su dominio, que caduca tres días después. */
function conDominio(nombre: string, dias: number) {
  const ws = cuenta(nombre);
  const vence = aniversario(Date.now() + dias * DAY, 0);
  const p = producto('Dominio nuevo .es', 1200, { kind: 'domain', extension: 'es' });
  const subId = cuota(ws.id, p.id, 1200, vence);
  const dominio = `${nombre.toLowerCase()}.es`;
  const expira = vence + 3 * DAY;
  comprado(ws.id, dominio, expira);
  return { ws, vence, subId, p, dominio, expira };
}

beforeAll(() => {
  initDb();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor SL', taxId: 'B12345674', address: 'Calle Mayor 1', paymentTermsDays: 7 });
  setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: false, emailOnOverdue: true, emailOnRenewal: true });
});
afterAll(() => closeDb());
beforeEach(() => {
  smtp.enviados.length = 0;
  registrador.renovados.length = 0;
  registrador.ajustes.length = 0;
});

describe('identidad persistente de la cuota de dominio', () => {
  it('una deducción histórica no autoriza una gestión individual', () => {
    const c = conDominio('HistoricoVinculo', 80);
    expect(cuotaDelDominio(c.ws.id, c.dominio)?.id).toBe(c.subId);
    expect(cuotaVinculadaAlDominio(c.ws.id, 'dom_' + c.dominio)).toBeNull();
    expect(negocioGet('SELECT cuota_id FROM registros_dominio WHERE dominio = ?', c.dominio)).toEqual({ cuota_id: null });
  });

  it('para el cierre registral prevalece el vínculo incluso si se invierte el orden de los dominios', () => {
    const c = conDominio('VinculoCierre', 80);
    const otra = cuota(c.ws.id, c.p.id, 1900, c.vence + DAY);
    comprado(c.ws.id, 'otrocierre.es', c.expira - DAY);
    const id = 'dom_' + c.dominio;
    expect(cuotaParaCierreRegistral(c.ws.id, id)).toBeNull();
    expect(vincularCuotaDominio(c.ws.id, id, c.subId)).toBe(true);
    expect(vincularCuotaDominio(c.ws.id, 'dom_otrocierre.es', otra)).toBe(true);
    expect(cuotaParaCierreRegistral(c.ws.id, id)?.id).toBe(c.subId);
    expect(cuotaParaCierreRegistral(c.ws.id, 'dom_otrocierre.es')?.id).toBe(otra);
    expect(cuotaParaCierreRegistral(cuenta('OtraCierre').id, id)).toBeNull();
    negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled' WHERE id = ?", c.subId);
    expect(cuotaParaCierreRegistral(c.ws.id, id)).toBeNull();
  });

  it('un vínculo comprobado es idempotente y no se cambia a otra cuenta, dominio o cuota', () => {
    const c = conDominio('VinculoUno', 80);
    const ajena = conDominio('VinculoAjena', 90);
    const otro = cuota(c.ws.id, c.p.id, 1800, c.vence + DAY);
    const d = 'vinculodos.es';
    comprado(c.ws.id, d, c.expira + DAY);
    expect(vincularCuotaDominio(c.ws.id, 'dom_' + c.dominio, ajena.subId)).toBe(false);
    expect(vincularCuotaDominio(ajena.ws.id, 'dom_' + c.dominio, ajena.subId)).toBe(false);
    expect(vincularCuotaDominio(c.ws.id, 'dom_' + c.dominio, c.subId)).toBe(true);
    expect(vincularCuotaDominio(c.ws.id, 'dom_' + c.dominio, c.subId)).toBe(true);
    expect(vincularCuotaDominio(c.ws.id, 'dom_' + c.dominio, otro)).toBe(false);
    expect(vincularCuotaDominio(c.ws.id, 'dom_' + d, c.subId)).toBe(false);
    expect(cuotaVinculadaAlDominio(c.ws.id, 'dom_' + c.dominio)?.id).toBe(c.subId);
    expect(cuotaDelDominio(c.ws.id, d)?.id).toBe(otro);
    expect(cuotaVinculadaAlDominio(c.ws.id, 'dom_' + d)).toBeNull();
    // Una cuota ligada a un registro trasladado no se recicla en otro dominio.
    negocioRun('UPDATE registros_dominio SET trasladado_at = ? WHERE dominio = ?', Date.now(), c.dominio);
    expect(cuotaVinculadaAlDominio(c.ws.id, 'dom_' + c.dominio)).toBeNull();
    expect(cuotaDelDominio(c.ws.id, d)?.id).toBe(otro);
  });

  it('con su cuota cancelada y el dominio vigente, la cuota nueva lo paga y se puede vincular', () => {
    const c = conDominio('Recontrata', 60);
    const id = 'dom_' + c.dominio;
    expect(vincularCuotaDominio(c.ws.id, id, c.subId)).toBe(true);
    negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled' WHERE id = ?", c.subId);
    const nueva = cuota(c.ws.id, c.p.id, 1200, c.vence);
    // Se empareja antes de vincular, y la baja individual sigue pidiendo un vínculo activo.
    expect(cuotaDelDominio(c.ws.id, c.dominio)?.id).toBe(nueva);
    expect(cuotaParaCierreRegistral(c.ws.id, id)?.id).toBe(nueva);
    expect(cuotaVinculadaAlDominio(c.ws.id, id)).toBeNull();
    expect(vincularCuotaDominio(c.ws.id, id, nueva)).toBe(true);
    expect(cuotaVinculadaAlDominio(c.ws.id, id)?.id).toBe(nueva);
    expect(negocioGet('SELECT cuota_id FROM registros_dominio WHERE id = ?', id)).toEqual({ cuota_id: nueva });
  });

  it('con su cuota eliminada y el dominio vigente, también pasa a la cuota nueva', () => {
    const c = conDominio('RecontrataBorrada', 60);
    const id = 'dom_' + c.dominio;
    expect(vincularCuotaDominio(c.ws.id, id, c.subId)).toBe(true);
    deleteSubscription(c.subId);
    const nueva = cuota(c.ws.id, c.p.id, 1200, c.vence);
    expect(cuotaDelDominio(c.ws.id, c.dominio)?.id).toBe(nueva);
    expect(cuotaParaCierreRegistral(c.ws.id, id)?.id).toBe(nueva);
    expect(vincularCuotaDominio(c.ws.id, id, nueva)).toBe(true);
    expect(cuotaVinculadaAlDominio(c.ws.id, id)?.id).toBe(nueva);
  });

  it('cantidad múltiple o extensión incompatible no se vinculan ni desplazan otras cuotas', () => {
    const c = conDominio('VinculoInvalido', 120);
    const id = 'dom_' + c.dominio;
    negocioRun('UPDATE workspace_subscriptions SET qty = 2 WHERE id = ?', c.subId);
    expect(vincularCuotaDominio(c.ws.id, id, c.subId)).toBe(false);
    negocioRun('UPDATE workspace_subscriptions SET qty = 1 WHERE id = ?', c.subId);
    const com = producto('Dominio .com', 2200, { kind: 'domain', extension: 'com' });
    const otra = cuota(c.ws.id, com.id, 2200, c.vence);
    expect(vincularCuotaDominio(c.ws.id, id, otra)).toBe(false);
    expect(vincularCuotaDominio(c.ws.id, id, c.subId)).toBe(true);
    negocioRun('UPDATE workspace_subscriptions SET status = ? WHERE id = ?', 'cancelled', c.subId);
    expect(cuotaVinculadaAlDominio(c.ws.id, id)).toBeNull();
    expect(cuotaDelDominio(c.ws.id, c.dominio)).toBeNull();
  });
});

describe('no renovación individual: alcance de la intención', () => {
  it('una petición de dominio no retiene la cuenta, otro dominio, ni otra anualidad', () => {
    const c = conDominio('IntencionAlcance', 20);
    const otra = cuota(c.ws.id, c.p.id, 1900, c.vence);
    const web = cuota(c.ws.id, producto('Web', 9000).id, 9000, c.vence);
    const id = 'dom_intencion_alcance';
    negocioRun('UPDATE registros_dominio SET id = ? WHERE dominio = ?', id, c.dominio);
    comprado(c.ws.id, 'intencionotro.es', c.expira);
    expect(vincularCuotaDominio(c.ws.id, id, c.subId)).toBe(true);
    expect(vincularCuotaDominio(c.ws.id, 'dom_intencionotro.es', otra)).toBe(true);
    const meta = { gestionPortal:'no_renovar', objetivoTipo:'dominio', objetivoId:id,
      gestionInternaVersion:'2', gestionInternaActor:'usr_ficticio', gestionInternaHuella:createHash('sha256').update(JSON.stringify([c.ws.id,'usr_ficticio','no_renovar','dominio',id,'No renovar','b'.repeat(64)])).digest('hex'),
      gestionInternaVistaDominio:'b'.repeat(64), gestionInternaCuotaDominio:c.subId,
      gestionInternaAnualidadDominio:String(c.vence), gestionInternaCaducidadDominio:String(c.expira) };
    negocioRun("INSERT INTO requests (id,kind,source,workspace_id,name,email,message,meta,created_at,updated_at) VALUES ('req_intencion','support','portal',?,'Ana','ana@cliente.test','No renovar',?,?,?)",
      c.ws.id, JSON.stringify(meta), Date.now(), Date.now());
    expect(bajaDeCuentaPedida(c.ws.id, Date.now())).toBe(false);
    expect(dadaDeBaja(c.subId, c.vence)).toBe(true);
    expect(dadaDeBaja(otra, c.vence)).toBe(false);
    expect(dadaDeBaja(web, c.vence)).toBe(false);
    expect(dadaDeBaja(c.subId, aniversario(c.vence,1))).toBe(false);
    // Solo se factura el otro dominio cuya renovación corresponde a esta fecha.
    const factura = borradorRenovacionDominio(getWorkspace(c.ws.id)!, cuotasDeDominio(c.ws.id), Date.now());
    expect(factura).not.toBeNull();
    expect(lineas(factura!).map(l => l.annualFee?.subscriptionId)).toEqual([otra]);
  });
  it('solo registra una intención acreditada y confirmada; el replay no ejecuta ni altera la vigencia', () => {
    const c = conDominio('IntencionRegistro', 32);
    const id = 'dom_intencion_registro';
    negocioRun('UPDATE registros_dominio SET id = ?, referencia = ? WHERE dominio = ?', id, '12345', c.dominio);
    const user = createUser('intencion@cliente.test',hashPassword('secreto123'),'owner',c.ws.id);
    const member = createUser('miembro-intencion@cliente.test',hashPassword('secreto123'),'member',c.ws.id);
    const ajena = cuenta('IntencionCuentaAjena');
    const otro = createUser('ajeno-intencion@cliente.test',hashPassword('secreto123'),'owner',ajena.id);
    expect(vistaNoRenovacionDominio(c.ws.id,id)).toBeNull(); // sin vínculo acreditado
    expect(vincularCuotaDominio(c.ws.id,id,c.subId)).toBe(true);
    expect(vistaNoRenovacionDominio(ajena.id,id)).toBeNull();
    const v = vistaNoRenovacionDominio(c.ws.id,id)!;
    expect(v).toMatchObject({dominio:c.dominio,caducidad:c.expira,anualidad:c.vence,cuotaId:c.subId,facturaEstado:null});
    expect(JSON.stringify(v)).not.toContain('12345');
    const entrada = {externalId:'gestion-'+'c'.repeat(64),kind:'support' as const,source:'portal' as const,
      name:'Nombre',email:user.email,message:'Solicito no renovar este dominio.',workspaceId:c.ws.id,gestionOwnerId:user.id,
      meta:{gestionPortal:'no_renovar',objetivoTipo:'dominio',objetivoId:id}};
    expect(()=>createRequest(entrada)).toThrow(/revisión individual/);
    expect(()=>createRequest({...entrada,gestionDominioVista:v.huella,gestionOwnerId:member.id})).toThrow(/acceso/);
    expect(()=>createRequest({...entrada,gestionDominioVista:v.huella,workspaceId:ajena.id,gestionOwnerId:otro.id})).toThrow(/objetivo/);
    expect(()=>createRequest({...entrada,gestionDominioVista:v.huella,meta:{...entrada.meta,gestionInternaCuotaDominio:c.subId}})).toThrow(/datos/);
    expect(()=>createRequest({...entrada,gestionDominioVista:'f'.repeat(64)})).toThrow(/objetivo/);
    const antes = negocioGet('SELECT * FROM registros_dominio WHERE id = ?',id);
    const r = createRequest({...entrada,gestionDominioVista:v.huella});
    expect(r.created).toBe(true);
    expect(createRequest({...entrada,gestionDominioVista:v.huella})).toEqual({...r,created:false});
    expect(()=>createRequest({...entrada,externalId:'gestion-'+'d'.repeat(64),gestionDominioVista:v.huella})).toThrow(/Ya existe/);
    expect(()=>createRequest({...entrada,gestionDominioVista:v.huella,message:'distinta'})).toThrow(/identificador/);
    expect(gestionAdministrativa(getRequest(r.id)!)).toMatchObject({solicitudVerificada:true,objetivo:'vigente',ejecutada:false,requiereConfirmacion:true,
      periodoDominio:{caduca:c.expira,anualidad:c.vence}});
    expect(negocioGet('SELECT * FROM registros_dominio WHERE id = ?',id)).toEqual(antes);
    expect(facturas(c.ws.id)).toHaveLength(0);
    expect(registrador.renovados).toHaveLength(0);
    updateRequest(r.id,{status:'archived'});
    expect(dadaDeBaja(c.subId,c.vence)).toBe(true);
    expect(()=>deleteRequest(r.id)).toThrow(/Conserva la solicitud de no renovación/);
    // Renovación registrada por otro medio durante la espera: no se aprueba
    // con la vista antigua y el cargo anterior sigue en revisión.
    negocioRun('UPDATE registros_dominio SET expira_at = ? WHERE id = ?',aniversario(c.expira,1),id);
    expect(gestionAdministrativa(getRequest(r.id)!)).toMatchObject({objetivo:'no_disponible',ejecutada:false});
    expect(dadaDeBaja(c.subId,c.vence)).toBe(true);
    expect(dadaDeBaja(c.subId,aniversario(c.vence,1))).toBe(false);
    // El traslado posterior o una asociación perdida no reactivan la factura antigua.
    negocioRun('UPDATE registros_dominio SET trasladado_at = ?, cuota_id = NULL WHERE id = ?',Date.now(),id);
    expect(dadaDeBaja(c.subId,c.vence)).toBe(true);
    expect(dadaDeBaja(c.subId,aniversario(c.vence,1))).toBe(false);
    expect(createRequest({...entrada,gestionDominioVista:v.huella})).toEqual({...r,created:false});
    expect(()=>createRequest({...entrada,externalId:'gestion-'+'e'.repeat(64),gestionDominioVista:v.huella})).toThrow(/objetivo/);
  });

  it('la factura emitida de dos dominios queda intacta y un pago en curso invalida la vista', () => {
    const c = conDominio('IntencionFactura', 20);
    const id = 'dom_intencion_factura';
    const otra = cuota(c.ws.id,c.p.id,1900,c.vence);
    negocioRun('UPDATE registros_dominio SET id = ?, referencia = ? WHERE dominio = ?',id,'ref-factura',c.dominio);
    comprado(c.ws.id,'otradefactura.es',c.expira);
    expect(vincularCuotaDominio(c.ws.id,id,c.subId)).toBe(true);
    expect(vincularCuotaDominio(c.ws.id,'dom_otradefactura.es',otra)).toBe(true);
    const anterior = vistaNoRenovacionDominio(c.ws.id,id)!;
    renovacionDominioTick(Date.now());
    const [f] = facturas(c.ws.id);
    expect(f.status).toBe('issued');
    expect(lineas(f).filter(l=>l.annualFee).map(l=>l.annualFee!.subscriptionId)).toEqual([c.subId,otra]);
    const v = vistaNoRenovacionDominio(c.ws.id,id)!;
    expect(v.facturaEstado).toBe('issued');
    expect(v.huella).not.toBe(anterior.huella);
    const user = createUser('intencion-factura@cliente.test',hashPassword('secreto123'),'owner',c.ws.id);
    const entrada = {externalId:'gestion-'+'9'.repeat(64),kind:'support' as const,source:'portal' as const,
      name:'Nombre',email:user.email,message:'Solicito no renovar este dominio.',workspaceId:c.ws.id,gestionOwnerId:user.id,
      meta:{gestionPortal:'no_renovar',objetivoTipo:'dominio',objetivoId:id}};
    negocioRun('UPDATE workspace_invoices SET transfer_notified_at = ? WHERE id = ?',Date.now(),f.id);
    expect(()=>createRequest({...entrada,gestionDominioVista:v.huella})).toThrow(/objetivo/);
    const nueva = vistaNoRenovacionDominio(c.ws.id,id)!;
    expect(nueva.huella).not.toBe(v.huella);
    const antes = getInvoice(f.id);
    const r = createRequest({...entrada,gestionDominioVista:nueva.huella});
    expect(r.created).toBe(true);
    expect(getInvoice(f.id)).toEqual(antes);
    renovacionDominioTick(Date.now());
    expect(facturas(c.ws.id)).toEqual([antes]);
    expect(dadaDeBaja(c.subId,c.vence)).toBe(true);
    expect(dadaDeBaja(otra,c.vence)).toBe(false); // el documento agrupado requiere revisión, no se parte
    expect(bajaDeCuentaPedida(c.ws.id,Date.now())).toBe(false);
  });

  it('una segunda factura anterior y una orden registral en curso también invalidan la vista', () => {
    const c = conDominio('IntencionDuplicada', 20);
    const id = 'dom_intencion_duplicada';
    negocioRun('UPDATE registros_dominio SET id = ?, referencia = ? WHERE dominio = ?',id,'ref-duplicada',c.dominio);
    expect(vincularCuotaDominio(c.ws.id,id,c.subId)).toBe(true);
    renovacionDominioTick(Date.now());
    const [f] = facturas(c.ws.id);
    const v = vistaNoRenovacionDominio(c.ws.id,id)!;
    negocioRun("INSERT INTO workspace_invoices (id,workspace_id,period_start,period_end,status,currency,subtotal_cents,tax_cents,total_cents,lines,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      'inv_duplicada',c.ws.id,f.period_start-1,f.period_end-1,'paid','EUR',f.subtotal_cents,f.tax_cents,f.total_cents,f.lines,f.created_at-1000);
    const nueva = vistaNoRenovacionDominio(c.ws.id,id)!;
    expect(nueva.huella).not.toBe(v.huella);
    negocioRun("INSERT INTO renovaciones_dominio (id,dominio,workspace_id,expira_at,estado,factura_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      'reg_duplicada',c.dominio,c.ws.id,c.expira-DAY,'en_curso',f.id,Date.now(),Date.now());
    expect(vistaNoRenovacionDominio(c.ws.id,id)!.huella).not.toBe(nueva.huella);
  });

  it('una etiqueta sin intención verificada no detiene otros cobros ni el suyo', () => {
    const c = conDominio('IntencionIncompleta', 20);
    const id = 'dom_intencion_incompleta';
    negocioRun('UPDATE registros_dominio SET id = ? WHERE dominio = ?',id,c.dominio);
    expect(vincularCuotaDominio(c.ws.id,id,c.subId)).toBe(true);
    const meta = {gestionPortal:'no_renovar',objetivoTipo:'dominio',objetivoId:id};
    negocioRun("INSERT INTO requests (id,kind,source,workspace_id,name,email,message,meta,created_at,updated_at) VALUES ('req_incompleta','support','portal',?,'Ana','ana@cliente.test','No renovar',?,?,?)",
      c.ws.id,JSON.stringify(meta),Date.now(),Date.now());
    expect(bajaDeCuentaPedida(c.ws.id,Date.now())).toBe(false);
    expect(dadaDeBaja(c.subId,c.vence)).toBe(false);
  });
});

describe('revisión de no renovación: la autorización no ejecuta la baja', () => {
  function caso(nombre:string, registrador:'cloudflare'|'dondominio'='dondominio',dias=35) {
    const c=conDominio(nombre,dias-3);
    const id='dom_rev_'+nombre.toLowerCase(), dominio=registrador==='cloudflare'?nombre.toLowerCase()+'.com':c.dominio;
    if (registrador==='cloudflare') updateProduct(c.p.id,{provision:JSON.stringify({kind:'domain',extension:'com'})});
    const referencia=registrador==='cloudflare'?null:'ref-'+nombre;
    negocioRun('UPDATE registros_dominio SET id=?,dominio=?,registrador=?,referencia=? WHERE dominio=?',id,dominio,registrador,referencia,c.dominio);
    expect(vincularCuotaDominio(c.ws.id,id,c.subId)).toBe(true);
    const user=createUser(nombre.toLowerCase()+'@cliente.test',hashPassword('ficticio123'),'owner',c.ws.id);
    const v=vistaNoRenovacionDominio(c.ws.id,id)!;
    const r=createRequest({externalId:'gestion-'+createHash('sha256').update(nombre).digest('hex'),kind:'support',source:'portal',
      name:'Persona',email:user.email,message:'No renovar este dominio.',workspaceId:c.ws.id,gestionOwnerId:user.id,
      gestionDominioVista:v.huella,meta:{gestionPortal:'no_renovar',objetivoTipo:'dominio',objetivoId:id}});
    const a=createUser('admin-'+nombre.toLowerCase()+'@cliente.test',hashPassword('ficticio123'),'admin',null);
    const op={id:a.id,epoch:a.session_epoch};
    const p:LecturaRegistral={registrador,dominio,referencia,estado:'active',caducidad:c.expira,modo:'auto',operacion:'sin_pendientes'};
    return {...c,id,dominio,referencia,user,op,r,p};
  }

  it.each(['dondominio','cloudflare'] as const)('registra una revisión exacta y el replay no ejecuta nada (%s)',async (proveedor)=>{
    const c=caso('Rev'+proveedor,proveedor);
    const antes=negocioGet('SELECT * FROM registros_dominio WHERE id=?',c.id);
    const leer=vi.fn(async()=>c.p);
    const vista=await vistaRevisionNoRenovacion(c.r.id,c.op,leer);
    expect(vista).toMatchObject({estado:'por_confirmar',ejecutada:false,dominio:c.dominio,caducidad:c.expira,
      accion:proveedor==='cloudflare'?'desactivar_auto_renew':'modo_manual'});
    if (vista.estado!=='por_confirmar') throw Error('sin vista');
    expect(JSON.stringify(vista)).not.toContain(c.referencia??'ref-');
    expect(leer).toHaveBeenCalledWith({registrador:proveedor,dominio:c.dominio,referencia:c.referencia});
    const resultado=await confirmarRevisionNoRenovacion(c.r.id,c.op,vista.token,leer);
    expect(resultado).toEqual({estado:'revision_registrada',repetida:false,ejecutada:false});
    expect(await confirmarRevisionNoRenovacion(c.r.id,c.op,vista.token,leer)).toEqual({estado:'revision_registrada',repetida:true,ejecutada:false});
    expect(leer).toHaveBeenCalledTimes(2);
    expect(getRequest(c.r.id)).toMatchObject({status:'new'});
    expect(gestionAdministrativa(getRequest(c.r.id)!)).toMatchObject({ejecutada:false});
    expect(negocioGet('SELECT * FROM registros_dominio WHERE id=?',c.id)).toEqual(antes);
    expect(facturas(c.ws.id)).toHaveLength(0);
    expect(dadaDeBaja(c.subId,c.vence)).toBe(true);
    expect(registrador.renovados).toHaveLength(0);
  });

  it('dos confirmaciones simultáneas de la misma vista conservan una sola aprobación',async()=>{
    const c=caso('RevSimultanea');
    const vista=await vistaRevisionNoRenovacion(c.r.id,c.op,async()=>c.p);
    if (vista.estado!=='por_confirmar') throw Error('sin vista');
    let terminar!:()=>void;
    const espera=new Promise<void>(r=>{terminar=r;});
    const primera=confirmarRevisionNoRenovacion(c.r.id,c.op,vista.token,async()=>{await espera;return c.p;});
    const segunda=await confirmarRevisionNoRenovacion(c.r.id,c.op,vista.token,async()=>c.p);
    terminar();
    expect(segunda).toEqual({estado:'revision_registrada',repetida:false,ejecutada:false});
    expect(await primera).toEqual({estado:'revision_registrada',repetida:true,ejecutada:false});
  });

  it('no confunde fallo de transporte, respuesta de otro dominio, referencia incorrecta, orden pendiente o vencimiento avanzado',async()=>{
    const c=caso('RevIdentidad');
    for (const [respuesta,motivo] of [
      [null,'proveedor_no_verificado'],
      [{...c.p,dominio:'otro.invalid'},'proveedor_no_verificado'],
      [{...c.p,referencia:'otra-ref'},'proveedor_no_verificado'],
      [{...c.p,operacion:'desconocida'},'orden_pendiente'],
      [{...c.p,operacion:'pendiente'},'orden_pendiente'],
      [{...c.p,caducidad:aniversario(c.expira,1)},'renovada_o_distinta'],
      [{...c.p,modo:'letexpire'},'plazo_registral'],
    ] as const) expect(await vistaRevisionNoRenovacion(c.r.id,c.op,async()=>respuesta as LecturaRegistral|null)).toMatchObject({estado:'revision_manual',motivo,ejecutada:false});
    expect(await vistaRevisionNoRenovacion(c.r.id,c.op,async()=>{throw Error('error privado');})).toMatchObject({motivo:'proveedor_no_verificado'});
    expect(getRequest(c.r.id)!.meta.gestionInternaRevisionDominio).toBeUndefined();
  });

  it('no autoriza una factura emitida, pagada, o segunda factura aunque el registrador esté en manual',async()=>{
    const c=caso('RevFacturas');
    const f=createInvoice({workspace_id:c.ws.id,period_start:c.vence,period_end:c.vence,status:'issued',currency:'EUR',
      subtotal_cents:1200,tax_cents:252,tax_rate:21,total_cents:1452,lines:JSON.stringify([{label:'Dominio '+c.dominio,kind:'subscription',qty:1,unitCents:1200,amountCents:1200,annualFee:{subscriptionId:c.subId,dueAt:c.vence,domain:true}}]),plan_name:null});
    const leer=vi.fn(async()=>({...c.p,modo:'manual' as const}));
    expect(await vistaRevisionNoRenovacion(c.r.id,c.op,leer)).toMatchObject({motivo:'facturacion'});
    updateInvoice(f.id,{status:'paid',paid_at:Date.now()});
    const antes=getInvoice(f.id);
    expect(await vistaRevisionNoRenovacion(c.r.id,c.op,leer)).toMatchObject({motivo:'facturacion'});
    expect(getInvoice(f.id)).toEqual(antes);
    expect(leer).not.toHaveBeenCalled();
  });

  it('una factura ilegible no se interpreta como ausencia de cobro',async()=>{
    const c=caso('RevIlegible');
    createInvoice({workspace_id:c.ws.id,period_start:c.vence,period_end:c.vence,status:'draft',currency:'EUR',
      subtotal_cents:1200,tax_cents:252,tax_rate:21,total_cents:1452,lines:'[null]',plan_name:null});
    const leer=vi.fn(async()=>c.p);
    expect(await vistaRevisionNoRenovacion(c.r.id,c.op,leer)).toMatchObject({motivo:'facturacion'});
    expect(leer).not.toHaveBeenCalled();
    // Ilegible a propósito: las pruebas siguientes recorren todas las cuentas.
    negocioRun('DELETE FROM workspace_invoices WHERE workspace_id = ?',c.ws.id);
  });

  it('relee al confirmar: solicitud -35, timeout, renovada -30, confirmación -29',async()=>{
    const c=caso('RevTardia','cloudflare');
    let t=c.expira-35*DAY;
    expect(await vistaRevisionNoRenovacion(c.r.id,c.op,async()=>{throw Error('timeout');},()=>t)).toMatchObject({motivo:'proveedor_no_verificado'});
    const vista=await vistaRevisionNoRenovacion(c.r.id,c.op,async()=>c.p,()=>t);
    expect(vista.estado).toBe('por_confirmar');
    if (vista.estado!=='por_confirmar') throw Error('sin vista');
    t=c.expira-29*DAY;
    expect(await confirmarRevisionNoRenovacion(c.r.id,c.op,vista.token,async()=>({...c.p,caducidad:aniversario(c.expira,1)}),()=>t)).toMatchObject({motivo:'confirmacion_caducada'});
    expect(await vistaRevisionNoRenovacion(c.r.id,c.op,async()=>({...c.p,caducidad:aniversario(c.expira,1)}),()=>t)).toMatchObject({motivo:'renovada_o_distinta'});
    expect(await vistaRevisionNoRenovacion(c.r.id,c.op,async()=>c.p,()=>t)).toMatchObject({motivo:'plazo_registral'});
    expect(getRequest(c.r.id)!.meta.gestionInternaRevisionDominio).toBeUndefined();
    expect(dadaDeBaja(c.subId,c.vence)).toBe(true);
    expect(dadaDeBaja(c.subId,aniversario(c.vence,1))).toBe(false);
  });

  it('cambio de modo entre vistas, confirmación ajena, rol revocado o cierre durante la lectura no aprueban',async()=>{
    const c=caso('RevConcurrencia');
    const vista=await vistaRevisionNoRenovacion(c.r.id,c.op,async()=>c.p);
    expect(vista.estado).toBe('por_confirmar');
    if (vista.estado!=='por_confirmar') throw Error('sin vista');
    expect(await confirmarRevisionNoRenovacion(c.r.id,c.op,vista.token,async()=>({...c.p,modo:'manual'}))).toMatchObject({motivo:'confirmacion_caducada'});
    const ajeno=caso('RevAjeno');
    expect(await confirmarRevisionNoRenovacion(c.r.id,ajeno.op,vista.token,async()=>c.p)).toMatchObject({motivo:'confirmacion_caducada'});
    expect(await vistaRevisionNoRenovacion(c.r.id,{id:c.user.id,epoch:c.user.session_epoch},async()=>c.p)).toMatchObject({motivo:'permiso'});
    expect(await confirmarRevisionNoRenovacion(c.r.id,c.op,vista.token,async()=>{
      negocioRun('UPDATE users SET session_epoch=session_epoch+1 WHERE id=?',c.op.id);
      return c.p;
    })).toMatchObject({motivo:'cambio_durante_consulta'});
    expect(await vistaRevisionNoRenovacion(c.r.id,{id:c.op.id,epoch:c.op.epoch+1},async()=>{
      updateRequest(c.r.id,{status:'archived'}); return c.p;
    })).toMatchObject({motivo:'cambio_durante_consulta'});
    expect(getRequest(c.r.id)!.meta.gestionInternaRevisionDominio).toBeUndefined();
  });
});

describe('factura de la renovación del dominio', () => {
  it('sale 30 días antes, una sola vez, vence antes de caducar y el ciclo no la repite', () => {
    const c = conDominio('Alfa', 31);
    renovacionDominioTick(Date.now());
    expect(facturas(c.ws.id)).toHaveLength(0);

    renovacionDominioTick(c.vence - 30 * DAY);
    renovacionDominioTick(c.vence - 29 * DAY);
    const [f, ...resto] = facturas(c.ws.id);
    expect(resto).toHaveLength(0);
    expect(f).toMatchObject({ status: 'issued', subtotal_cents: 1200, total_cents: 1452 });
    expect(lineas(f)[0]).toMatchObject({ label: `${c.p.name}: alfa.es (anual)`, annualFee: { subscriptionId: c.subId, dueAt: c.vence, domain: true } });
    expect(f.due_at!).toBeLessThan(c.expira);

    const d = new Date(c.vence);
    const inicio = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const ciclo = { start: inicio, end: cutoffAfter(inicio, 1) };
    expect(generateCycleDraft(getWorkspace(c.ws.id)!, ciclo)).toBeNull();
    // El alta de verdad guarda su hora, no la medianoche del aniversario.
    negocioRun('UPDATE workspace_subscriptions SET started_at = ? WHERE id = ?', c.vence + 10 * 3600_000, c.subId);
    expect(generateCycleDraft(getWorkspace(c.ws.id)!, ciclo)).toBeNull();
  });

  it('una cuota que empieza a media mañana tampoco se cobra dos veces', () => {
    const c = conDominio('Horaria', 31);
    // Así la deja el presupuesto: la fecha del primer cargo lleva la hora a la que pagó el cliente.
    const conHora = c.vence + 10.5 * 3_600_000;
    negocioRun('UPDATE workspace_subscriptions SET started_at = ? WHERE id = ?', conHora, c.subId);
    renovacionDominioTick(c.vence - 29 * DAY);
    expect(facturas(c.ws.id)).toHaveLength(1);

    const d = new Date(c.vence);
    const inicio = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const ciclo = { start: inicio, end: cutoffAfter(inicio, 1) };
    expect(generateCycleDraft(getWorkspace(c.ws.id)!, ciclo)).toBeNull();
    // La del año siguiente es otra anualidad: sí se factura.
    renovacionDominioTick(aniversario(conHora, 1) - 29 * DAY);
    expect(facturas(c.ws.id)).toHaveLength(2);
  });

  it('con la cuenta suspendida por impago también sale, y el cliente recibe el aviso de caducidad; pausada manualmente, no', async () => {
    const c = conDominio('Suspendida', 20);
    const manual = conDominio('Manual', 20);
    updateWorkspace(c.ws.id, { dunning_stage: 2 });
    setWorkspaceSubscriptionsStatus(c.ws.id, 'active', 'paused');
    setWorkspaceSubscriptionsStatus(manual.ws.id, 'active', 'paused', 'manual');
    renovacionDominioTick(Date.now());
    expect(facturas(c.ws.id)).toMatchObject([{ status: 'issued', total_cents: 1452 }]);
    expect(facturas(manual.ws.id)).toHaveLength(0);
    await renovacionesDominioTick(c.expira - 14 * DAY);
    expect(correos(c.ws.id).map((e) => e.msg.subject)).toContainEqual(expect.stringContaining(`Tu dominio ${c.dominio} está pendiente de pago`));
    // Al reactivarse no se emite otra.
    reviveDunningSubscriptions(c.ws.id, 'paused');
    renovacionDominioTick(Date.now());
    expect(facturas(c.ws.id)).toHaveLength(1);
  });

  it('una factura anulada no se vuelve a emitir, y sin emisión automática queda en borrador', () => {
    const a = conDominio('Beta', 20);
    renovacionDominioTick(Date.now());
    negocioRun("UPDATE workspace_invoices SET status = 'void' WHERE workspace_id = ?", a.ws.id);
    renovacionDominioTick(Date.now());
    expect(facturas(a.ws.id)).toHaveLength(1);

    setBillingAutomation({ autoIssue: false });
    const b = conDominio('Gamma', 20);
    renovacionDominioTick(Date.now());
    renovacionDominioTick(Date.now());
    expect(facturas(b.ws.id).map((f) => f.status)).toEqual(['draft']);
    setBillingAutomation({ autoIssue: true });
  });

  it('con precio de tarifa aplica el descuento de la cuenta; incluido en un plan, no factura', () => {
    const c = conDominio('Delta', 20);
    updateWorkspace(c.ws.id, { discount_pct: 50 });
    negocioRun('UPDATE workspace_subscriptions SET unit_cents = NULL WHERE id = ?', c.subId);
    const incluido = conDominio('Epsilon', 20);
    negocioRun('UPDATE workspace_subscriptions SET unit_cents = 0 WHERE id = ?', incluido.subId);
    renovacionDominioTick(Date.now());
    expect(facturas(c.ws.id)[0].subtotal_cents).toBe(600);
    expect(facturas(incluido.ws.id)).toHaveLength(0);
  });
});

describe('impago del dominio', () => {
  it('no suspende la cuenta; una factura con más servicios, sí', () => {
    const c = conDominio('Zeta', 20);
    renovacionDominioTick(Date.now());
    const f = facturas(c.ws.id)[0];
    for (let i = 0; i < 5; i++) dunningTick(f.due_at! + (20 + i * 20) * DAY);
    expect(getWorkspace(c.ws.id)!.dunning_stage ?? 0).toBe(0);

    updateInvoice(f.id, { lines: JSON.stringify([...lineas(f), { label: 'Web (anual)', kind: 'subscription', qty: 1, unitCents: 3900, amountCents: 3900 }]) });
    dunningTick(f.due_at! + 20 * DAY);
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(1);
  });

  /** Factura de otro servicio que vence en `venceMs`. */
  const otraFactura = (wsId: string, venceMs: number) =>
    createInvoice({ workspace_id: wsId, period_start: 1, period_end: 2, status: 'issued', currency: 'EUR', subtotal_cents: 3900, tax_cents: 819, tax_rate: 21, total_cents: 4719, lines: JSON.stringify([{ label: 'Web (anual)', kind: 'subscription', qty: 1, unitCents: 3900, amountCents: 3900 }]), issued_at: venceMs - 7 * DAY, due_at: venceMs });

  it('con otra factura vencida, el plazo cuenta desde la otra, y al cobrarla la cuenta se reactiva', () => {
    const c = conDominio('Omega', 20);
    renovacionDominioTick(Date.now());
    const dominio = facturas(c.ws.id)[0];
    const ahora = Date.now();
    updateInvoice(dominio.id, { due_at: ahora - 60 * DAY });
    const web = otraFactura(c.ws.id, ahora - DAY);
    // El dominio lleva 60 días vencido; la web, uno: solo el primer aviso.
    dunningTick(ahora);
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(1);
    expect(negocioGet<{ invoice_id: string }>('SELECT invoice_id FROM avisos_impago WHERE workspace_id = ?', c.ws.id)?.invoice_id).toBe(web.id);

    updateWorkspace(c.ws.id, { dunning_stage: 2, ai_suspended: 1 });
    updateInvoice(web.id, { status: 'paid', paid_at: ahora });
    reactivateWorkspaceIfCurrent(c.ws.id);
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(0);
    expect(getInvoice(dominio.id)?.status).toBe('issued');
  });

  it('reconoce la cuota del dominio aunque se cambie el texto de la línea', () => {
    const c = conDominio('Sigma', 20);
    renovacionDominioTick(Date.now());
    const f = facturas(c.ws.id)[0];
    updateInvoice(f.id, { lines: JSON.stringify(lineas(f).map((l) => ({ ...l, label: 'Otro concepto' }))) });
    dunningTick(f.due_at! + 20 * DAY);
    expect(getWorkspace(c.ws.id)!.dunning_stage ?? 0).toBe(0);
  });

  it('avisa al cliente 15 días antes de caducar; pasado el plazo, termina la cuota y no la vuelve a facturar', async () => {
    const c = conDominio('Eta', 20);
    renovacionDominioTick(Date.now());
    const f = facturas(c.ws.id)[0];
    await renovacionesDominioTick(c.expira - 14 * DAY);
    await renovacionesDominioTick(c.expira - 13 * DAY);
    const [aviso, ...otros] = correos(c.ws.id);
    expect(otros).toHaveLength(0);
    expect(String(aviso.msg.subject)).toContain('eta.es');
    expect(String(aviso.msg.text)).toContain('no se renovará');
    expect(String(aviso.msg.text)).toContain(f.number);
    expect(registrador.renovados).toEqual([]);

    await renovacionesDominioTick(c.expira + 31 * DAY);
    expect(negocioGet<{ status: string }>('SELECT status FROM workspace_subscriptions WHERE id = ?', c.subId)?.status).toBe('cancelled');
    expect(listWorkspaceAlerts(c.ws.id).some((a) => a.title.includes('caducado sin pagar'))).toBe(true);
    renovacionDominioTick(c.vence + 340 * DAY);
    expect(facturas(c.ws.id)).toHaveLength(1);
    expect(getInvoice(f.id)?.status).toBe('issued');
  });
});

describe('qué factura renueva el dominio', () => {
  const pagada = (wsId: string, subId: string, dueAt: number, label: string) =>
    createInvoice({ workspace_id: wsId, period_start: Date.now(), period_end: Date.now(), status: 'paid', currency: 'EUR', subtotal_cents: 3900, tax_cents: 819, tax_rate: 21, total_cents: 4719, lines: JSON.stringify([{ label, kind: 'subscription', qty: 1, unitCents: 3900, amountCents: 3900, annualFee: { subscriptionId: subId, dueAt } }]), issued_at: Date.now() });

  it('pagar la web no renueva un dominio con cuota propia; pagar su cuota, sí', async () => {
    const c = conDominio('Theta', 20);
    const web = producto('Renovación de la web', 3900);
    const subWeb = cuota(c.ws.id, web.id, 3900, c.vence);
    renovacionDominioTick(Date.now());
    pagada(c.ws.id, subWeb, c.vence, `${web.name} (anual)`);
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBeNull();
    const f = facturas(c.ws.id).find((x) => x.status === 'issued')!;
    updateInvoice(f.id, { status: 'paid', paid_at: Date.now() });
    await renovacionesDominioTick(Date.now());
    expect(registrador.renovados).toEqual(['theta.es']);
  });

  it('con dos dominios de la misma terminación, cada cuota renueva el suyo', () => {
    const c = conDominio('Iota', 20);
    const segunda = cuota(c.ws.id, c.p.id, 1200, c.vence);
    comprado(c.ws.id, 'iota-tienda.es', c.expira + DAY);
    negocioRun('UPDATE workspace_subscriptions SET created_at = created_at + 1 WHERE id = ?', segunda);
    pagada(c.ws.id, segunda, c.vence, `${c.p.name} (anual)`);
    expect(facturaDeRenovacion(c.ws.id, 'iota-tienda.es', c.expira + DAY)).not.toBeNull();
    expect(facturaDeRenovacion(c.ws.id, 'iota.es', c.expira)).toBeNull();
  });

  it('incluido en un plan, se renueva con la cuenta al corriente', () => {
    const c = conDominio('Kappa', 20);
    negocioRun('UPDATE workspace_subscriptions SET unit_cents = 0 WHERE id = ?', c.subId);
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBeNull();
    const f = createInvoice({ workspace_id: c.ws.id, period_start: 1, period_end: 2, status: 'paid', currency: 'EUR', subtotal_cents: 2900, tax_cents: 609, tax_rate: 21, total_cents: 3509, lines: '[]', issued_at: Date.now() });
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBe(f.id);
    // La factura del primer año de un plan anual no cubre el segundo.
    negocioRun('UPDATE workspace_invoices SET issued_at = ? WHERE id = ?', c.expira - 365 * DAY, f.id);
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBeNull();
    negocioRun('UPDATE workspace_invoices SET issued_at = ? WHERE id = ?', Date.now(), f.id);
    updateWorkspace(c.ws.id, { dunning_stage: 1 });
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBeNull();
  });
});

describe('incluido en un plan de cuota mensual (Finanzas y Legal, 26-12-2026)', () => {
  /** Tienda con su .es incluido que caduca en `dias`, el alta pagada hace un año y la primera cuota todavía sin facturar. */
  function tienda(nombre: string, dias: number) {
    const c = conDominio(nombre, dias);
    negocioRun('UPDATE workspace_subscriptions SET unit_cents = 0 WHERE id = ?', c.subId);
    // El producto con el que se vende el dominio: su precio es el que se le dice al cliente.
    const plan = createProduct({ name: `Tienda ${++n}`, billing_model: 'subscription', interval: 'monthly', price_cents: 1990, tax_rate: 21, currency: 'EUR' });
    updateProduct(plan.id, { mailboxes: 3 });
    const cuotaPlan = createSubscription({ workspace_id: c.ws.id, product_id: plan.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: c.vence, cancelled_at: null });
    const alta = createInvoice({ workspace_id: c.ws.id, period_start: 1, period_end: 2, status: 'paid', currency: 'EUR', subtotal_cents: 49900, tax_cents: 10479, tax_rate: 21, total_cents: 60379, lines: '[]', issued_at: c.expira - 366 * DAY });
    return { ...c, plan: cuotaPlan.id, alta: alta.id };
  }
  const vencida = (wsId: string) =>
    createInvoice({ workspace_id: wsId, number: `V-${++n}`, period_start: 1, period_end: 2, status: 'issued', currency: 'EUR', subtotal_cents: 1990, tax_cents: 418, tax_rate: 21, total_cents: 2408, lines: '[]', issued_at: Date.now() - 20 * DAY, due_at: Date.now() - 13 * DAY });
  const pedirBaja = (wsId: string, meta: object) =>
    negocioRun("INSERT INTO requests (id, kind, status, source, name, email, message, workspace_id, meta, created_at, updated_at) VALUES (?, 'support', 'new', 'portal', 'Ana', 'ana@cliente.test', '', ?, ?, ?, ?)", `req_${++n}`, wsId, JSON.stringify(meta), Date.now(), Date.now());

  it('se renueva 15 días antes, sin esperar la factura de la primera cuota', async () => {
    const pronto = tienda('Incluidouno', 20);
    const c = tienda('Incluidodos', 11);
    await renovacionesDominioTick(Date.now());
    expect(registrador.renovados).toContain(c.dominio);
    expect(registrador.renovados).not.toContain(pronto.dominio);
    expect(correos(c.ws.id)).toHaveLength(0);
    // Una sola vez.
    await renovacionesDominioTick(Date.now() + DAY);
    expect(registrador.renovados.filter((d) => d === c.dominio)).toHaveLength(1);
  });

  it('con una factura vencida avisa al cliente y, si paga después de caducar, se renueva', async () => {
    const c = tienda('Incluidotres', 11);
    const f = vencida(c.ws.id);
    await renovacionesDominioTick(Date.now());
    expect(registrador.renovados).not.toContain(c.dominio);
    const [aviso, ...mas] = correos(c.ws.id);
    expect(mas).toEqual([]);
    expect(String(aviso.msg.text)).toContain('Tu plan incluye la renovación de tu dominio mientras esté al corriente de pago');
    expect(String(aviso.msg.text)).toContain(f.number!);
    expect(String(aviso.msg.text)).toMatch(/La cuota del dominio es de 12,00.€ \+ IVA al año/);
    updateInvoice(f.id, { status: 'paid', paid_at: Date.now() });
    await renovacionesDominioTick(c.expira + 5 * DAY);
    expect(registrador.renovados).toContain(c.dominio);
  });

  it('con la baja solicitada, sin el plan o con solo un extra, no se renueva y se le dice', async () => {
    const baja = tienda('Incluidocuatro', 11);
    pedirBaja(baja.ws.id, { gestionPortal: 'no_renovar', objetivoTipo: 'cuota', objetivoId: baja.plan });
    const sinPlan = tienda('Incluidocinco', 11);
    negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled' WHERE id = ?", sinPlan.plan);
    const extra = tienda('Incluidoseis', 11);
    negocioRun('UPDATE catalog_products SET mailboxes = 0 WHERE id = (SELECT product_id FROM workspace_subscriptions WHERE id = ?)', extra.plan);
    // Una petición sobre otra cosa no cuenta.
    const otra = tienda('Incluidosiete', 11);
    pedirBaja(otra.ws.id, { gestionPortal: 'no_renovar', objetivoTipo: 'ia' });
    await renovacionesDominioTick(Date.now());
    for (const c of [baja, sinPlan, extra]) expect(registrador.renovados).not.toContain(c.dominio);
    expect(registrador.renovados).toContain(otra.dominio);
    expect(String(correos(baja.ws.id)[0].msg.text)).toContain('Has solicitado la baja del plan');
    expect(String(correos(sinPlan.ws.id)[0].msg.text)).toContain('no está activo');
    expect(String(correos(extra.ws.id)[0].msg.text)).toContain('no está activo');
  });

  it('en Cloudflare queda encendida mientras el plan lo cubre y se apaga si deja de estar al corriente', async () => {
    const c = tienda('Incluidonueve', 11);
    const com = 'incluidonueve.com';
    updateProduct(c.p.id, { provision: JSON.stringify({ kind: 'domain', extension: 'com' }) });
    negocioRun("UPDATE registros_dominio SET dominio = ?, registrador = 'cloudflare' WHERE dominio = ?", com, c.dominio);
    registrador.expira.set(com, c.expira);
    const suyos = () => registrador.ajustes.filter((x) => x.endsWith(com));
    await renovacionesDominioTick(Date.now());
    expect(suyos()).toEqual([`sí ${com}`]);
    // Sin factura propia no es un cobro retirado: ni se apaga ni se avisa.
    await renovacionesDominioTick(Date.now() + DAY);
    expect(suyos()).toEqual([`sí ${com}`]);
    vencida(c.ws.id);
    await renovacionesDominioTick(Date.now() + 2 * DAY);
    expect(suyos()).toEqual([`sí ${com}`, `no ${com}`]);
    expect(String(correos(c.ws.id)[0].msg.text)).toContain('hay una factura pendiente');
  });

  it('en un plan de pago anual sigue haciendo falta la factura del año nuevo', async () => {
    const c = tienda('Incluidoocho', 11);
    negocioRun("UPDATE workspace_subscriptions SET interval = 'yearly' WHERE id = ?", c.plan);
    await renovacionesDominioTick(Date.now());
    expect(registrador.renovados).not.toContain(c.dominio);
  });
});

describe('recordatorio', () => {
  it('dice que la factura ya está emitida y, una vez pagada, no se envía', async () => {
    const c = conDominio('Lambda', 20);
    renovacionDominioTick(Date.now());
    await recordatoriosRenovacionTick(Date.now());
    const texto = String(correos(c.ws.id)[0].msg.text);
    expect(texto).toContain('La factura ya está emitida');
    expect(texto).toContain('lambda.es');
    expect(texto).not.toContain('Recibirá la factura');
    updateInvoice(facturas(c.ws.id)[0].id, { status: 'paid', paid_at: Date.now() });
    expect(proximasRenovaciones(Date.now(), c.ws.id)).toHaveLength(0);
  });
});

describe('precios escritos en las condiciones', () => {
  const textos = {
    defaultTerms:
      'Una web por 200 € + IVA. El dominio, 12 € + IVA si es .es o 20 € + IVA si es .com. La renovación cuesta 39 € + IVA. El espacio, 3 € + IVA. Los cambios, 19,50 € + IVA por cada 30 minutos.',
    mailOnlyTerms: CONDICIONES_SOLO_CORREO,
    mailDomainTerms: CONDICIONES_CORREO_CON_DOMINIO,
    mailTransferTerms: CONDICIONES_CORREO_CON_TRASLADO,
    domainTerms: CONDICIONES_DOMINIO,
    transferTerms: CONDICIONES_TRASLADO,
  };
  const p = (name: string, price_cents: number, dominio = false) => ({ name, price_cents, dominio });
  const catalogo = [
    p('Web de una página', 20000),
    p('Renovación de la web de una página', 3900),
    p('Espacio adicional de la web, 10 GB al mes', 300),
    p('Desarrollo a medida, hora', 3900),
    p('Dominio .es', 1200, true),
    p('Dominio .com', 2000, true),
    p('Solo correo Básico: alta', 4900),
    p('Solo correo Básico: buzón al año', 1500),
    p('Solo correo Negocio: alta', 7900),
    p('Solo correo Negocio: buzón al año', 2500),
  ];

  it('con los precios vigentes no avisa de ninguno', () => {
    expect(preciosFueraDeCondiciones([...catalogo, p('Bono de 5 horas', 1), p('Solo correo: alta', 4900)], textos)).toEqual([]);
  });

  it('avisa de cada producto cuyo precio ya no es el del texto', () => {
    for (const producto of catalogo) {
      expect(preciosFueraDeCondiciones([{ ...producto, price_cents: producto.price_cents + 150 }], textos)).toEqual([producto.name]);
    }
    expect(preciosFueraDeCondiciones([p('Solo correo: alta', 5900)], textos)).toEqual(['Solo correo: alta']);
  });

  it('unas condiciones generales vacías no prometen ningún precio', () => {
    expect(preciosFueraDeCondiciones(catalogo, { ...textos, defaultTerms: '' })).toEqual([]);
  });

  it('las condiciones de «Solo correo» describen los dos planes, con dominio nuevo, trasladado y sin él', () => {
    for (const texto of [CONDICIONES_SOLO_CORREO, CONDICIONES_CORREO_CON_DOMINIO, CONDICIONES_CORREO_CON_TRASLADO]) {
      expect(texto).toContain('Plan Básico: alta del servicio, por 49 € + IVA en un único pago');
      expect(texto).toContain('Plan Negocio: alta del servicio, por 79 € + IVA en un único pago');
      expect(texto.split('\n\n').map((x) => x.split('.', 1)[0])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']);
    }
  });
});
