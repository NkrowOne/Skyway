/** Solicitud contextual de contenido: solo recepción y revisión, no publicación. */
import { createHash } from 'node:crypto';
import { getProject, getService, negocioGet } from './db';
import { finPrevisto } from './fincontrato';
import { finDeContrato } from './legal';
import { identidadGestion } from './gestioncontrato';
import { QuoteError } from './quotes';
import type { RequestRow } from './requests';

export interface CambioWebPortal { tipo:'encargo'|'servicio'; id:string }
const invalida = () => new QuoteError(400,'validation','Revisa los datos de la solicitud.',{ meta:'El cambio web solicitado no es válido.' });
export function esMetaCambioWeb(meta: unknown): boolean {
  if (!meta || typeof meta!=='object' || Array.isArray(meta)) return false;
  return Object.keys(meta).some(k=>k.trim()==='cambioWebPortal'||k.trim().startsWith('cambioWebInterna'));
}
export function leerCambioWeb(meta: unknown, externalId: string|null, kind: string): CambioWebPortal|null {
  if (!esMetaCambioWeb(meta)&&!/^cambio-web-/i.test(externalId??'')) return null;
  const m=meta&&typeof meta==='object'&&!Array.isArray(meta)?meta as Record<string,unknown>:{};
  if (kind!=='change'||!/^cambio-web-[a-f0-9]{64}$/.test(externalId??'')||Object.keys(m).length!==3||
      !Object.keys(m).every(k=>['cambioWebPortal','objetivoTipo','objetivoId'].includes(k))||
      m.cambioWebPortal!=='contenido'||(m.objetivoTipo!=='encargo'&&m.objetivoTipo!=='servicio')||
      typeof m.objetivoId!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(m.objetivoId)) throw invalida();
  return {tipo:m.objetivoTipo,id:m.objetivoId};
}
const CONTROL=/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const nombre=(s:string)=>s.normalize('NFC').replace(CONTROL,'').replace(/\s+/g,' ').trim().slice(0,130);
export function objetivoCambioWeb(g:CambioWebPortal,workspaceId:string): string|null {
  if (finDeContrato(workspaceId)!==null||finPrevisto(workspaceId)) return null;
  if(g.tipo==='encargo'){
    const e=negocioGet<{titulo:string}>("SELECT e.titulo FROM encargos_web e JOIN quotes q ON q.id=e.quote_id WHERE e.id=? AND q.workspace_id=? AND e.etapa<>'cancelado'",g.id,workspaceId);
    return e?(nombre(e.titulo)||'Web a medida'):null;
  }
  const s=getService(g.id);
  if(!s||s.type==='database'||getProject(s.project_id)?.workspace_id!==workspaceId) return null;
  const cfg=s.config as {staticSite?:unknown;builder?:string;domains?:string[]};
  const dominios=cfg.domains??[];
  if(!cfg.staticSite&&cfg.builder!=='static'&&dominios.length===0) return null;
  return nombre([s.name,dominios[0]].filter(Boolean).join(' · '))||'Web';
}
export const huellaCambioWeb=(g:CambioWebPortal,ws:string,user:string,message:string)=>createHash('sha256').update(JSON.stringify([ws,user,g.tipo,g.id,message])).digest('hex');
export function prepararCambioWeb(g:CambioWebPortal,workspaceId:string,userId:string,message:string){
  const {ws,user}=identidadGestion(workspaceId,userId);
  const objetivo=objetivoCambioWeb(g,workspaceId);
  if(!objetivo) throw new QuoteError(409,'cambio_web_no_disponible','La web no está disponible para esta solicitud. Actualiza tu área de clientes.');
  const meta={cambioWebPortal:'contenido',objetivoTipo:g.tipo,objetivoId:g.id,cambioWebInternaVersion:'1',cambioWebInternaActor:user.id,cambioWebInternaHuella:huellaCambioWeb(g,ws.id,user.id,message)};
  return {meta,name:(ws.contact_name||ws.name).slice(0,120),company:ws.name.slice(0,160),email:user.email,phone:(ws.contact_phone??'').slice(0,40),subject:('Contenido web: '+objetivo).slice(0,160)};
}
export function cambioWebAdministrativo(r:RequestRow){
  if(!esMetaCambioWeb(r.meta)) return null;
  let g:CambioWebPortal|null=null;
  try {g=leerCambioWeb({cambioWebPortal:r.meta.cambioWebPortal,objetivoTipo:r.meta.objetivoTipo,objetivoId:r.meta.objetivoId},'cambio-web-'+'a'.repeat(64),r.kind);}catch{/* registro anterior no verificado */}
  const actor=typeof r.meta.cambioWebInternaActor==='string'?r.meta.cambioWebInternaActor:undefined;
  const verificada=!!g&&r.source==='portal'&&r.meta.cambioWebInternaVersion==='1'&&typeof r.meta.cambioWebInternaHuella==='string'&&!!actor&&!!r.workspaceId;
  let objetivo:'vigente'|'no_disponible'|'por_comprobar'='por_comprobar';
  if(verificada&&g&&r.workspaceId&&actor){try{identidadGestion(r.workspaceId,actor);objetivo=objetivoCambioWeb(g,r.workspaceId)?'vigente':'no_disponible';}catch{objetivo='no_disponible';}}
  return {solicitudVerificada:verificada,objetivo,tipo:g?.tipo??null,id:g?.id??null,estado:r.status,ejecutada:false,requiereRevision:true,requiereAprobacion:true};
}
