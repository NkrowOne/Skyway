/** Intención pública explícita (Nubimio #376), nunca elección de SKU/precio. */
export type IntencionCorreo = { estado:'no_aplica' }|{ estado:'revision'; motivo:'intencion_incompleta' }|{ estado:'pendiente'; plan:string; cantidad:number };
export function intencionCorreo(meta:unknown):IntencionCorreo {
  if(!meta||typeof meta!=='object'||Array.isArray(meta))return {estado:'no_aplica'};
  const m=meta as Record<string,unknown>;
  const correo=Array.isArray(m.servicios)&&m.servicios.includes('Correo (Mailway)');
  const plan=typeof m.plan==='string'&&m.plan.startsWith('Mailway ');
  if(!correo&&!plan&&!Object.hasOwn(m,'buzones'))return {estado:'no_aplica'};
  const otros=(v:unknown)=>v!==undefined&&v!==null&&v!==''&&!(Array.isArray(v)&&v.length===0);
  if(!correo||(m.servicios as unknown[]).length!==1||!plan||typeof m.plan!=='string'||m.plan.trim()!==m.plan||m.plan.length>160||
     typeof m.buzones!=='string'||!/^[1-9][0-9]{0,3}$/.test(m.buzones)||Number(m.buzones)>1000||
     otros(m.items)||otros(m.extras)||otros(m.web)||otros(m.recomendacion))return {estado:'revision',motivo:'intencion_incompleta'};
  return {estado:'pendiente',plan:m.plan,cantidad:Number(m.buzones)};
}

/** Autor de los borradores que prepara el formulario público de correo: Pendientes los enseña desde el primer momento. */
export const ACTOR_PRESUPUESTO_CORREO = 'system:presupuesto_correo';
