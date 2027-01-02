/** Borrador automático de solo correo: cola local, catálogo y capacidad verificados. Nunca envía ni cobra. */
import { auditSystem } from './audit';
import { dominioSolicitado, getRequest, linkRequestQuote, type RequestRow } from './requests';
import { ACTOR_PRESUPUESTO_CORREO, intencionCorreo } from './correopresupuestointencion';
import { negocioAll, negocioGet, negocioRun, transaction, listProducts } from './db';
import { ExtensionDominio, parseProvision, productoDominio } from './provision';
import { listMailPlansWithin } from './mailwayplanes';
import type { MailwayPlan } from './mailway';
import type { ProductRow } from './types';
import { accountCurrency, catalogQuoteLines, quotableProduct } from './routes/launch';
import { createQuote, getQuote, getQuoteSettings, type QuoteLineInput } from './quotes';

const POR_PASADA=10;
const MAX_ALTA=50; // límite del alta de correo; nunca recortar la intención
type Motivo='intencion_incompleta'|'plan_no_verificado'|'capacidad_no_verificable'|'cantidad_supera_plan'|'catalogo_no_verificado'|'ya_atendida'|'limite_revision'|'fallo_borrador';
type Resultado={ok:true;lines:QuoteLineInput[];currency:string;extension:ExtensionDominio|null}|{ok:false;motivo:Motivo};
const no=(motivo:Motivo):Resultado=>({ok:false,motivo});
const valido=(p:ProductRow,currency:string)=>quotableProduct(p)&&p.category==='correo'&&p.currency.toUpperCase()===currency&&
  Number.isSafeInteger(p.price_cents)&&p.price_cents>0&&Number.isFinite(p.tax_rate)&&p.tax_rate>=0&&p.tax_rate<=100&&(p.tax_exempt===0||p.tax_exempt===1);

export function resolverPresupuestoCorreo(meta:unknown,planes:readonly MailwayPlan[],productos:readonly ProductRow[],currency:string):Resultado {
  const i=intencionCorreo(meta);
  if(i.estado!=='pendiente')return no('intencion_incompleta');
  const candidatos=planes.filter(p=>typeof p?.name==='string'&&('Mailway '+p.name.trim())===i.plan);
  if(candidatos.length!==1||typeof candidatos[0].id!=='string'||!candidatos[0].id)return no('plan_no_verificado');
  const plan=candidatos[0];
  if(!Number.isSafeInteger(plan.maxMailboxes)||plan.maxMailboxes<1)return no('capacidad_no_verificable');
  if(i.cantidad>Math.min(plan.maxMailboxes,MAX_ALTA))return no('cantidad_supera_plan');
  const altas=productos.filter(p=>{const pr=parseProvision(p.provision);return p.active===1&&p.archived===0&&p.category==='correo'&&pr.kind==='mail'&&pr.mailPlanId===plan.id;});
  if(altas.length!==1)return no('catalogo_no_verificado');
  const alta=altas[0];
  if(!valido(alta,currency)||alta.billing_model!=='flat_one_off'||alta.interval!=='one_off'||!alta.service_group?.trim()||(alta.mailboxes??0)!==0)return no('catalogo_no_verificado');
  // Grupo propio del alta; cualquier variante duplicada, incompatible o inactiva requiere revisión.
  const cuotas=productos.filter(p=>p.active===1&&p.archived===0&&p.service_group===alta.service_group&&parseProvision(p.provision).kind==='mailboxes');
  if(cuotas.length!==1)return no('catalogo_no_verificado');
  const cuota=cuotas[0];
  if(!valido(cuota,currency)||cuota.billing_model!=='subscription'||cuota.interval!=='yearly'||cuota.mailboxes!==1||
    (cuota.first_charge_months??0)!==0||cuota.extra_mailbox_product_id!==cuota.id)return no('catalogo_no_verificado');
  const extension=dominioSolicitado(meta);
  const dominio=extension?productoDominio(productos,extension):null;
  if(extension&&(!dominio||!quotableProduct(dominio)||dominio.currency.toUpperCase()!==currency))return no('catalogo_no_verificado');
  const lines= catalogQuoteLines([{productId:alta.id,qty:1},{productId:cuota.id,qty:i.cantidad},...(dominio?[{productId:dominio.id,qty:1}]:[])],{currency});
  return {ok:true,lines,currency,extension};
}
interface Cola { id:string; auto_quote_estado:string|null }
const estado=(id:string,v:'revision'|'borrador',motivo:Motivo|null=null)=>negocioRun("UPDATE requests SET auto_quote_estado=?,auto_quote_motivo=?,updated_at=? WHERE id=? AND auto_quote_estado='pendiente'",v,motivo,Date.now(),id);
const enCola=(id:string)=>negocioGet<Cola>("SELECT id,auto_quote_estado FROM requests WHERE id=?",id)?.auto_quote_estado==='pendiente';
function esPublica(r:RequestRow|null):r is RequestRow{return !!r&&r.source==='web_form'&&r.kind==='quote'&&r.workspaceId===null&&!r.userEmail;}
function existente(r:RequestRow):boolean{
  if(r.quoteId)return true;
  const previas=negocioAll<{id:string}>("SELECT id FROM quotes WHERE request_id=? AND status <> 'cancelled' LIMIT 2",r.id);
  if(previas.length===1){linkRequestQuote(r.id,previas[0].id);return true;}
  return previas.length>1;
}
/** Relee y crea en la misma transacción; createQuote enlaza también la solicitud.
 * Nunca toma un correo no verificado como identidad de una cuenta existente. */
async function preparar(id:string,leerPlanes:()=>Promise<MailwayPlan[]>):Promise<void>{
  if(!enCola(id))return;
  const antes=getRequest(id);
  if(!esPublica(antes)||antes.status!=='new'||antes.quoteId||antes.notes.trim()){estado(id,'revision','ya_atendida');return;}
  if(intencionCorreo(antes.meta).estado!=='pendiente'){estado(id,'revision','intencion_incompleta');return;}
  let planes:MailwayPlan[];
  try{planes=await leerPlanes();}catch{estado(id,'revision','capacidad_no_verificable');return;}
  try{
    transaction(()=>{
      if(!enCola(id))return;
      const r=getRequest(id);
      if(!esPublica(r)){estado(id,'revision','ya_atendida');return;}
      if(existente(r)||r.status!=='new'||r.notes.trim()){estado(id,'revision','ya_atendida');return;}
      // Acotar la carga de borradores por un correo no verificado (no se rechazan solicitudes).
      const limite=negocioGet<{n:number}>("SELECT count(*) AS n FROM (SELECT 1 FROM requests WHERE email=? AND auto_quote_estado='borrador' AND created_at>=? LIMIT 3)",r.email,Date.now()-86_400_000)?.n??0;
      if(limite>=3){estado(id,'revision','limite_revision');return;}
      // Catálogo y moneda se leen después de Mailway, dentro de la transacción.
      const res=resolverPresupuestoCorreo(r.meta,planes,listProducts(false),accountCurrency(undefined));
      if(!res.ok){estado(id,'revision',res.motivo);return;}
      const settings=getQuoteSettings();
      const quote=createQuote({workspaceId:null,requestId:r.id,customerName:(r.company||r.name).slice(0,160),contactName:r.name.slice(0,120),email:r.email,phone:r.phone.slice(0,40),
        title:'Solo correo profesional',intro:settings.defaultIntro,terms:res.extension?settings.mailDomainTerms:settings.defaultTerms,notesInternal:`Borrador por solicitud pública. Confirmar identidad, titularidad/dominio y condiciones aplicables antes de enviar. ${res.extension?`Incluye el registro de un dominio .${res.extension} nuevo: confirma el nombre.`:'No incluye compra de dominio.'} El mensaje del interesado está en la solicitud.`,
        lines:res.lines,currency:res.currency,discountPct:0,depositPct:100,recurringStart:'on_payment'},ACTOR_PRESUPUESTO_CORREO);
      if(!getQuote(quote.id)||getRequest(id)?.quoteId!==quote.id)throw new Error('borrador_no_enlazado');
      estado(id,'borrador');
      auditSystem('public_mail_quote_draft','Borrador de correo pendiente de revisión',{type:'request',id});
    });
  }catch{estado(id,'revision','fallo_borrador');}
}

let enMarcha=false;
export async function presupuestosCorreoTick(leerPlanes:()=>Promise<MailwayPlan[]>=()=>listMailPlansWithin(15_000)):Promise<void>{
  if(enMarcha)return;
  enMarcha=true;
  try{
    const ids=negocioAll<{id:string}>("SELECT id FROM requests WHERE auto_quote_estado='pendiente' ORDER BY created_at,id LIMIT ?",POR_PASADA);
    // Una sola lectura de planes por lote; un fallo no impide marcar solicitudes para revisión.
    let lectura:Promise<MailwayPlan[]>|undefined;
    for (const { id } of ids) {
      try {
        await preparar(id, () => lectura ??= leerPlanes());
      } catch {
        // Una solicitud que no puede anotarse no bloquea el resto del lote.
        try { estado(id, 'revision', 'fallo_borrador'); } catch { /* pendiente para el próximo repaso */ }
        console.warn('[solicitudes] no se pudo comprobar una solicitud del lote.');
      }
    }
  }catch{console.warn('[solicitudes] no se pudo comprobar la cola de borradores de correo.');}
  finally{enMarcha=false;}
}

