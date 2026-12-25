/** Contrato cerrado de solicitudes comerciales: una revisión, nunca una orden de ejecución. */
import { createHash } from 'node:crypto';
import { getPlan, getProduct, getProject, getService, getSubscription, getUser, getWorkspace } from './db';
import { dominiosDeCuenta } from './dnssec';
import { finPrevisto } from './fincontrato';
import { finDeContrato } from './legal';
import { portalAiSummary } from './portalai';
import { QuoteError } from './quotes';
import type { RequestRow } from './requests';

const TIPOS = { cuenta: ['finalizar'], plan: ['cambiar', 'no_renovar'], correo: ['cambiar', 'no_renovar'], ia: ['cambiar', 'no_renovar'], cuota: ['cambiar', 'no_renovar'], servicio: ['cambiar'], dominio: ['trasladar'] } as const;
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

export function huellaGestion(g: Gestion, workspaceId: string, userId: string, message: string): string {
  return createHash('sha256').update(JSON.stringify([workspaceId,userId,g.accion,g.tipo,g.id ?? null,message])).digest('hex');
}
export function prepararRegistroGestion(g: Gestion, workspaceId: string, userId: string, message: string, correoComprobado?: boolean) {
  const { ws, user } = identidadGestion(workspaceId,userId);
  const objetivo = objetivoGestion(g, workspaceId, correoComprobado);
  if (!objetivo) throw objetivoNoDisponible();
  const meta = { gestionPortal: g.accion, objetivoTipo: g.tipo, ...(g.id ? { objetivoId:g.id } : {}), gestionInternaVersion:'1', gestionInternaActor:user.id, gestionInternaHuella:huellaGestion(g,ws.id,user.id,message) };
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
  const verificada = !!g && r.source === 'portal' && r.meta.gestionInternaVersion === '1' && typeof r.meta.gestionInternaHuella === 'string' && !!actor && !!r.workspaceId;
  if (verificada && g && r.workspaceId && actor) {
    try { identidadGestion(r.workspaceId,actor); objetivo = g.tipo === 'correo' ? 'por_comprobar' : objetivoGestion(g,r.workspaceId) ? 'vigente' : 'no_disponible'; } catch { objetivo = 'no_disponible'; }
  }
  return { estado, solicitudVerificada:verificada, objetivo, accion:g?.accion ?? null, tipo:g?.tipo ?? null, id:g?.id ?? null, impacto:'sin_calcular', ejecutada:false, requiereRevision:true, requiereConfirmacion:true };
}
