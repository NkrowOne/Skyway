/** Contrato cerrado de solicitudes comerciales: una revisión, nunca una orden de ejecución. */
import { createHash } from 'node:crypto';
import { getPlan, getProduct, getProject, getService, getSubscription, getUser, getWorkspace, negocioAll, negocioGet } from './db';
import { anualidadDeCaducidad, cuotaVinculadaAlDominio, estaIncluida, facturaDeAnualidad } from './cuotadominio';
import { facturacionIntencionDominio } from './facturacionintenciondominio';
import { huellaIntencionDominio, leerIntencionDominio } from './intenciondominio';
import { dominiosDeCuenta } from './dnssec';
import { finPrevisto } from './fincontrato';
import { finDeContrato } from './legal';
import { portalAiSummary } from './portalai';
import { QuoteError } from './quotes';
import type { RequestRow } from './requests';

const TIPOS = { cuenta: ['finalizar'], plan: ['cambiar', 'no_renovar'], correo: ['cambiar', 'no_renovar'], ia: ['cambiar', 'no_renovar'], cuota: ['cambiar', 'no_renovar'], servicio: ['cambiar'], dominio: ['trasladar', 'no_renovar'] } as const;
type Tipo = keyof typeof TIPOS;
type Accion = 'finalizar' | 'cambiar' | 'no_renovar' | 'trasladar';
export interface Gestion { accion: Accion; tipo: Tipo; id?: string }
const etiqueta: Record<Tipo, string> = { cuenta: 'Contrato completo', plan: 'Plan de alojamiento', correo: 'Correo', ia: 'IA', cuota: 'Cuota', servicio: 'Servicio', dominio: 'Dominio' };
const accionNombre: Record<Accion, string> = { finalizar: 'Finalizar contrato', cambiar: 'Cambiar o reducir', no_renovar: 'No renovar', trasladar: 'Trasladar dominio' };
const invalida = () => new QuoteError(400, 'validation', 'Revisa los datos de la solicitud.', { meta: 'La gestión solicitada no es válida.' });
const prohibida = () => new QuoteError(403, 'forbidden', 'No tienes acceso a esta cuenta.');
const objetivoNoDisponible = () => new QuoteError(409, 'gestion_no_disponible', 'El objetivo no está disponible para esta solicitud. Actualiza tu área de clientes.');

const esInterna = (k: string) => k.startsWith('gestionInterna');
export function leerGestion(meta: unknown, externalId: string | null, kind: string): Gestion | null {
  const d = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta as Record<string, unknown> : {};
  const reservado = /^gestion-/i.test(externalId ?? '') || Object.keys(d).some(k => k.trim() === 'gestionPortal' || esInterna(k.trim()));
  if (!reservado) return null;
  if (kind !== 'support' || !/^gestion-[0-9a-f]{64}$/.test(externalId ?? '') || !Object.keys(d).every(k => ['gestionPortal', 'objetivoTipo', 'objetivoId'].includes(k))) throw invalida();
  const tipo = d.objetivoTipo;
  const accion = d.gestionPortal;
  if (typeof tipo !== 'string' || !Object.hasOwn(TIPOS, tipo) || typeof accion !== 'string' || !(TIPOS[tipo as Tipo] as readonly string[]).includes(accion)) throw invalida();
  const necesitaId = ['cuota','servicio','dominio'].includes(tipo);
  if (necesitaId ? typeof d.objetivoId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(d.objetivoId) : Object.hasOwn(d, 'objetivoId')) throw invalida();
  return { tipo: tipo as Tipo, accion: accion as Accion, ...(necesitaId ? { id: d.objetivoId as string } : {}) };
}

export function identidadGestion(workspaceId: string | null, userId: string | undefined) {
  const user = userId ? getUser(userId) : undefined;
  const ws = workspaceId ? getWorkspace(workspaceId) : undefined;
  if (!user || !ws || user.role !== 'owner' || user.workspace_id !== ws.id) throw prohibida();
  return { user, ws };
}

/** Relee el objetivo propio. El correo se comprueba por la misma lectura de Mailway del portal. */
export function objetivoGestion(g: Gestion, workspaceId: string, correoComprobado?: boolean): string | null {
  const ws = getWorkspace(workspaceId);
  if (!ws) return null;
  if (g.tipo !== 'dominio' && (finDeContrato(ws.id) !== null || finPrevisto(ws.id))) return null;
  switch (g.tipo) {
    case 'cuenta': return etiqueta.cuenta;
    case 'plan': return ws.plan_id && getPlan(ws.plan_id) ? etiqueta.plan : null;
    case 'correo': return correoComprobado === true ? etiqueta.correo : null;
    case 'ia': return portalAiSummary(ws.id) ? etiqueta.ia : null;
    case 'cuota': {
      const q = getSubscription(g.id!);
      return q && q.workspace_id === ws.id && ['active','paused'].includes(q.status) ? etiqueta.cuota + ' · ' + (getProduct(q.product_id)?.name ?? q.id) : null;
    }
    case 'servicio': {
      const s = getService(g.id!);
      const p = s ? getProject(s.project_id) : undefined;
      return s && p?.workspace_id === ws.id ? etiqueta.servicio + ' · ' + s.name : null;
    }
    case 'dominio': {
      const d = dominiosDeCuenta(ws.id).find(x => x.id === g.id);
      return d ? etiqueta.dominio + ' · ' + d.dominio : null;
    }
  }
}

export const esNoRenovacionDominio = (g: Gestion) => g.tipo === 'dominio' && g.accion === 'no_renovar';

/** Vista solo de servidor. La identidad del registrador (no el secreto ni la
 * referencia en claro) y la factura actual entran en la huella de confirmación.
 * Los dominios históricos ambiguos o cubiertos por otra cuota se tramitan a mano.
 * No hay todavía ruta pública para mostrar ni confirmar esta vista. */
export function vistaNoRenovacionDominio(workspaceId: string, registroId: string, ahora = Date.now()) {
  const d = negocioGet<{ dominio:string; registrador:string; referencia:string|null; expira_at:number|null; renovacion_auto:string|null; fuera_desde:number|null }>(
    "SELECT dominio,registrador,referencia,expira_at,renovacion_auto,fuera_desde FROM registros_dominio WHERE id = ? AND workspace_id = ? AND estado = 'hecho' AND trasladado_at IS NULL", registroId, workspaceId);
  if (!d || d.expira_at === null || !Number.isSafeInteger(d.expira_at) || d.expira_at <= ahora
    || !['cloudflare','dondominio'].includes(d.registrador) || (d.registrador === 'dondominio' && !d.referencia?.trim())) return null;
  const c = cuotaVinculadaAlDominio(workspaceId, registroId);
  if (!c || estaIncluida(c) || c.status !== 'active') return null;
  const anualidad = anualidadDeCaducidad(c, d.dominio, d.expira_at);
  if (anualidad === null) return null;
  const dinero = facturacionIntencionDominio(workspaceId,c.id,d.dominio,anualidad,d.expira_at);
  const factura = dinero.indeterminada ? null : facturaDeAnualidad(workspaceId,c.id,anualidad);
  // Una fecha corregida unas horas/días no abre derecho a ignorar una orden
  // anterior de la misma renovación. Media anualidad separa ciclos distintos.
  const periodos = negocioAll<{id:string;expira_at:number;workspace_id:string|null;estado:string;factura_id:string|null;nueva_expira_at:number|null;updated_at:number}>(
    'SELECT id,expira_at,workspace_id,estado,factura_id,nueva_expira_at,updated_at FROM renovaciones_dominio WHERE dominio = ? AND expira_at > ? AND expira_at < ? ORDER BY id',
    d.dominio,d.expira_at-180*86_400_000,d.expira_at+180*86_400_000);
  const huella = createHash('sha256').update(JSON.stringify([workspaceId,registroId,c.id,d.dominio,d.registrador,d.referencia,d.expira_at,anualidad,
    c.status,c.qty,c.currency,c.unit_cents,c.price_cents,d.renovacion_auto,d.fuera_desde,dinero,periodos])).digest('hex');
  return { dominio:d.dominio, caducidad:d.expira_at, anualidad, cuotaId:c.id, facturaEstado:factura?.status??null, huella,
    facturacionIndeterminada:dinero.indeterminada, documentos:dinero.documentos.map(({huella:_,...f})=>f),
    periodoEstado:periodos.find(p=>p.expira_at===d.expira_at)?.estado??null, periodoEnRevision:periodos.some(p=>p.workspace_id!==workspaceId || p.expira_at!==d.expira_at || p.estado!=='sin_cobrar' || !!p.factura_id || p.nueva_expira_at!==null),
    registroEnRevision:d.fuera_desde!==null || ![null,'activa','desactivada'].includes(d.renovacion_auto) };
}

export function huellaGestion(g: Gestion, workspaceId: string, userId: string, message: string, vistaDominio?: string): string {
  if (esNoRenovacionDominio(g)) return huellaIntencionDominio(workspaceId,userId,g.id!,message,vistaDominio??null);
  return createHash('sha256').update(JSON.stringify([workspaceId,userId,g.accion,g.tipo,g.id ?? null,message])).digest('hex');
}
export function prepararRegistroGestion(g: Gestion, workspaceId: string, userId: string, message: string, correoComprobado?: boolean, vistaDominio?: string) {
  const { ws, user } = identidadGestion(workspaceId,userId);
  const objetivo = objetivoGestion(g, workspaceId, correoComprobado);
  if (!objetivo) throw objetivoNoDisponible();
  const dominio = esNoRenovacionDominio(g) ? vistaNoRenovacionDominio(ws.id,g.id!) : null;
  if (esNoRenovacionDominio(g) && (!dominio || !vistaDominio || dominio.huella !== vistaDominio)) throw objetivoNoDisponible();
  const meta: Record<string,string> = { gestionPortal: g.accion, objetivoTipo: g.tipo, ...(g.id ? { objetivoId:g.id } : {}),
    gestionInternaVersion:dominio?'2':'1', gestionInternaActor:user.id, gestionInternaHuella:huellaGestion(g,ws.id,user.id,message,vistaDominio),
    ...(dominio ? {gestionInternaCuotaDominio:dominio.cuotaId,gestionInternaAnualidadDominio:String(dominio.anualidad),
      gestionInternaCaducidadDominio:String(dominio.caducidad),gestionInternaVistaDominio:dominio.huella} : {}) };
  return { meta, name:(ws.contact_name || ws.name).slice(0,120), company:ws.name.slice(0,160), email:user.email, phone:(ws.contact_phone ?? '').slice(0,40), subject:('Gestión de contrato: '+accionNombre[g.accion]+' · '+objetivo).slice(0,160) };
}

export function gestionAdministrativa(r: RequestRow) {
  if (!Object.hasOwn(r.meta, 'gestionPortal')) return null;
  const meta = { gestionPortal:r.meta.gestionPortal, objetivoTipo:r.meta.objetivoTipo, ...(Object.hasOwn(r.meta,'objetivoId') ? { objetivoId:r.meta.objetivoId } : {}) };
  let g: Gestion | null = null;
  try { g = leerGestion(meta,'gestion-'+'a'.repeat(64),r.kind); } catch { /* registro anterior sin validar */ }
  const actor = typeof r.meta.gestionInternaActor === 'string' ? r.meta.gestionInternaActor : undefined;
  const estado = { new:'pendiente_revision', in_progress:'revision_en_curso', done:'revision_cerrada', archived:'archivada' }[r.status];
  let objetivo: 'vigente' | 'no_disponible' | 'por_comprobar' = 'por_comprobar';
  const intencion = leerIntencionDominio(r.meta);
  const individual = !!g && esNoRenovacionDominio(g);
  const verificada = !!g && r.source === 'portal' && (individual ? !!intencion && !!r.workspaceId && intencion.huella === huellaIntencionDominio(r.workspaceId,intencion.actor,intencion.registroId,r.message,intencion.vista) : r.meta.gestionInternaVersion === '1') && typeof r.meta.gestionInternaHuella === 'string' && !!actor && !!r.workspaceId;
  if (verificada && g && r.workspaceId && actor) {
    try {
      identidadGestion(r.workspaceId,actor);
      objetivo = individual ? (vistaNoRenovacionDominio(r.workspaceId,g.id!)?.huella === intencion?.vista ? 'vigente' : 'no_disponible')
        : g.tipo === 'correo' ? 'por_comprobar' : objetivoGestion(g,r.workspaceId) ? 'vigente' : 'no_disponible';
    } catch { objetivo = 'no_disponible'; }
  }
  return { estado, solicitudVerificada:verificada, objetivo, accion:g?.accion ?? null, tipo:g?.tipo ?? null, id:g?.id ?? null, ...(individual && intencion ? {periodoDominio:{caduca:intencion.caducidad,anualidad:intencion.anualidad}} : {}), impacto:'sin_calcular', ejecutada:false, requiereRevision:true, requiereConfirmacion:true };
}
