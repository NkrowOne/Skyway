/**
 * Fase 3: revisión registral y financiera de una intención individual.
 * SOLO uso interno, sin rutas ni ejecutor. Registrar la conformidad del equipo
 * NO es aplicar una baja, ni desactivar la renovación en el proveedor. El ciclo
 * y el panel deberán integrar su propio protocolo de ejecución/conciliación.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getUser, negocioGet, negocioRun, transaction } from './db';
import { identidadGestion, vistaNoRenovacionDominio } from './gestioncontrato';
import { huellaIntencionDominio, leerIntencionDominio } from './intenciondominio';
import { getRequest } from './requests';

const VIGENCIA = 2*60_000;
// Una vista no sobrevive al reinicio ni es una autorización reutilizable.
const clave = randomBytes(32);
const hash = (x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const firma = (x:string)=>createHmac('sha256',clave).update(x).digest('hex');
const DIA = 86_400_000;
const META = 'gestionInternaRevisionDominio';

type Operador = { id:string; epoch:number };
type Identidad = { registrador:'cloudflare'|'dondominio'; dominio:string; referencia:string|null };
/** Solo un futuro adaptador de servidor, que consulte la cuenta configurada y
 * valide la respuesta del recurso concreto, puede producir esta lectura.
 * Nunca aceptar estos campos, un HTTP 200 ni un modo estimado del cliente.
 * Si el proveedor no acredita ausencia de orden/traslado, queda por revisar. */
export type LecturaRegistral = Identidad & {
  estado:'active';
  caducidad:number;
  modo:'auto'|'manual'|'letexpire';
  operacion:'sin_pendientes'|'pendiente'|'desconocida';
};
export type LeerRegistrador = (destino:Readonly<Identidad>)=>Promise<LecturaRegistral|null>;
type Motivo = 'permiso'|'solicitud'|'confirmacion_cliente'|'facturacion'|'estado_local'|'proveedor_no_verificado'|'renovada_o_distinta'|'orden_pendiente'|'plazo_registral'|'cambio_durante_consulta'|'confirmacion_caducada'|'revision_existente';
const bloqueada = (motivo:Motivo)=>({ estado:'revision_manual' as const,motivo,ejecutada:false as const });

function admin(op:Operador) {
  const u = getUser(op.id);
  return !!u && u.role==='admin' && u.workspace_id===null && u.session_epoch===op.epoch;
}

function local(id:string,op:Operador,ahora:number) {
  if (!admin(op)) return bloqueada('permiso');
  const r = getRequest(id);
  if (!r || r.source!=='portal' || r.kind!=='support' || !r.workspaceId ||
    !['new','in_progress'].includes(r.status)) return bloqueada('solicitud');
  if (Object.hasOwn(r.meta,META)) return bloqueada('revision_existente');
  const i = leerIntencionDominio(r.meta);
  if (!i || i.huella!==huellaIntencionDominio(r.workspaceId,i.actor,i.registroId,r.message,i.vista)) return bloqueada('solicitud');
  try { identidadGestion(r.workspaceId,i.actor); } catch { return bloqueada('permiso'); }
  const v = vistaNoRenovacionDominio(r.workspaceId,i.registroId,ahora);
  if (!v || v.cuotaId!==i.cuotaId || v.caducidad!==i.caducidad || v.anualidad!==i.anualidad) return bloqueada('renovada_o_distinta');
  if (v.facturacionIndeterminada || v.documentos.length) return bloqueada('facturacion');
  if (v.periodoEnRevision || v.registroEnRevision) return bloqueada('estado_local');
  if (v.huella!==i.vista) return bloqueada('confirmacion_cliente');
  const d = negocioGet<Identidad>(
    "SELECT registrador,dominio,referencia FROM registros_dominio WHERE id=? AND workspace_id=? AND estado='hecho' AND trasladado_at IS NULL",i.registroId,r.workspaceId);
  if (!d || d.dominio!==v.dominio || !['cloudflare','dondominio'].includes(d.registrador) || (d.registrador==='dondominio' && !d.referencia)) return bloqueada('estado_local');
  return { estado:'local' as const, r,i,v,d,huella:hash([id,op,r.workspaceId,r.status,r.updatedAt,i.huella,v.huella,d]) };
}

async function conciliar(id:string,op:Operador,leer:LeerRegistrador,reloj:()=>number) {
  const antes = local(id,op,reloj());
  if (antes.estado!=='local') return antes;
  const inicio = reloj();
  let prov:LecturaRegistral|null;
  try { prov = await leer({...antes.d}); } catch { return bloqueada('proveedor_no_verificado'); }
  const ahora = reloj();
  const despues = local(id,op,ahora);
  if (despues.estado!=='local' || despues.huella!==antes.huella) return bloqueada('cambio_durante_consulta');
  if (ahora<inicio || ahora-inicio>VIGENCIA || !prov || prov.estado!=='active' ||
      !Number.isSafeInteger(prov.caducidad) || prov.caducidad<=ahora ||
      !['auto','manual','letexpire'].includes(prov.modo) ||
      prov.registrador!==antes.d.registrador || prov.dominio!==antes.d.dominio ||
      prov.referencia!==antes.d.referencia || (prov.registrador==='cloudflare' && prov.modo==='letexpire')) return bloqueada('proveedor_no_verificado');
  if (prov.caducidad!==antes.i.caducidad) return bloqueada('renovada_o_distinta');
  if (prov.operacion!=='sin_pendientes') return bloqueada('orden_pendiente');
  // Cloudflare puede empezar a renovar 30 días antes. No avalar una orden
  // tardía, ni tratar letexpire de DD como manual (suprime los avisos).
  if (prov.modo==='letexpire' || (prov.modo==='auto' && prov.caducidad-ahora<=30*DIA)) return bloqueada('plazo_registral');
  return { estado:'conciliada' as const, local:despues, modo:prov.modo,
    huella:hash([despues.huella,prov.registrador,prov.dominio,prov.referencia,prov.caducidad,prov.modo,prov.operacion]) };
}

export async function vistaRevisionNoRenovacion(id:string,op:Operador,leer:LeerRegistrador,reloj=Date.now) {
  const x = await conciliar(id,op,leer,reloj);
  if (x.estado!=='conciliada') return x;
  const hasta = reloj()+VIGENCIA;
  const datos = [id,op.id,op.epoch,hasta,x.huella] as const;
  const token = [hasta,x.huella,firma(JSON.stringify(datos))].join('.');
  return { estado:'por_confirmar' as const, dominio:x.local.v.dominio,
    caducidad:x.local.i.caducidad, anualidad:x.local.i.anualidad, modo:x.modo,
    accion:x.local.d.registrador==='cloudflare'?'desactivar_auto_renew' as const:'modo_manual' as const,
    hasta, token, ejecutada:false as const };
}

/** Registra SOLO la aprobación de la revisión. El operador debe ser una
 * persona autenticada; una futura ruta usará requireAdmin + requirePersona.
 * Se repite la lectura real (inyectada en tests) y no hay awaits entre la última
 * lectura local y la escritura transaccional. Un replay no ejecuta nada. */
export async function confirmarRevisionNoRenovacion(id:string,op:Operador,token:string,leer:LeerRegistrador,reloj=Date.now) {
  if (!admin(op)) return bloqueada('permiso');
  if (typeof token!=='string' || !/^\d{1,15}\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token)) return bloqueada('confirmacion_caducada');
  const [exp,huella,sig]=token.split('.');
  const hasta=Number(exp);
  if (!Number.isSafeInteger(hasta) || hasta<=reloj() || hasta>reloj()+VIGENCIA ||
    !timingSafeEqual(Buffer.from(sig,'hex'),Buffer.from(firma(JSON.stringify([id,op.id,op.epoch,hasta,huella])),'hex'))) return bloqueada('confirmacion_caducada');
  const anterior = getRequest(id);
  const recibido = hash(token);
  const registrada = (r:ReturnType<typeof getRequest>)=>{
    const v=r?.meta[META];
    if (typeof v!=='string') return false;
    try {const d=JSON.parse(v);return d.token===recibido && d.actor===op.id && d.epoch===op.epoch;} catch {return false;}
  };
  if (registrada(anterior)) return {estado:'revision_registrada' as const,repetida:true,ejecutada:false as const};
  const x = await conciliar(id,op,leer,reloj);
  if (x.estado!=='conciliada') {
    // Si otra confirmación idéntica terminó durante la consulta, devuelve el
    // mismo recibo (no un fallo ni una segunda aprobación).
    if (admin(op) && registrada(getRequest(id))) return {estado:'revision_registrada' as const,repetida:true,ejecutada:false as const};
    return x;
  }
  if (x.huella!==huella || reloj()>=hasta) return bloqueada('confirmacion_caducada');
  return transaction(()=>{
    if (reloj()>=hasta) return bloqueada('confirmacion_caducada');
    if (!admin(op)) return bloqueada('permiso');
    if (registrada(getRequest(id))) return {estado:'revision_registrada' as const,repetida:true,ejecutada:false as const};
    const vigente=local(id,op,reloj());
    if (vigente.estado!=='local' || vigente.huella!==x.local.huella) return bloqueada('cambio_durante_consulta');
    const metadato=JSON.stringify({ version:1,actor:op.id,epoch:op.epoch,fecha:reloj(),huella,token:recibido });
    const n=negocioRun("UPDATE requests SET meta=json_set(meta, '$.gestionInternaRevisionDominio', ?), updated_at=? WHERE id=? AND json_valid(meta) AND json_type(meta,'$.gestionInternaRevisionDominio') IS NULL",
      metadato,reloj(),id);
    return n===1 ? {estado:'revision_registrada' as const,repetida:false,ejecutada:false as const}:bloqueada('cambio_durante_consulta');
  });
}
