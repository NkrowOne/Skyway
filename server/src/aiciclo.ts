/** Watchdog de IA: una lectura diaria de fuentes públicas y del inventario local. Nunca genera contenido ni cambia modelos. */
import { createHash } from 'node:crypto';
import { getAllowedModels } from './aigateway';
import { AI_PROVIDERS, isAiProvider, providerOf, configuredProviders, type AiProvider } from './aiproviders';
import { FUENTES_CICLO, leerFuenteCiclo, type AvisoCiclo } from './aiciclofuentes';
import { getSetting, setSetting, negocioAll, resolveAlertsByDedupe } from './db';
import { fireAlert } from './alerts';
import { MODELO_INTERNO, estadoIaInterna } from './iainterna';
import { explicacionActivada, getModeloExplicacion } from './deploy/explicacionia';

const DAY = 86_400_000;
const RETRY = 3_600_000;
const KEY = 'ai.lifecycle.report.v1';
const PREFIX = 'ai:lifecycle:';
export interface UsoModelo { provider: AiProvider; model: string; projectId: string | null; workspaceId: string | null; requests: number }
export interface ModeloVigilado { provider: AiProvider; model: string; permitido: boolean; interno: boolean; proyectos: string[]; cuentas: string[]; servicios?: string[]; declaradoEnServicio?: boolean; peticiones: number; configuradoEnClaves: boolean }
interface EstadoFuente { at: number | null; ok: boolean; avisos: AvisoCiclo[] }
interface Informe { checkedAt: number; fuentes: Partial<Record<AiProvider,EstadoFuente>>; modelos: ModeloVigilado[]; alertas: string[] }
const modeloValido = (m: string) => /^[a-z][a-z0-9._-]{1,149}$/.test(m);
const claveModelo=(p: AiProvider,m:string)=>`${p}:${m}`;
// Solo nombres de configuración que representan un identificador de modelo; nunca API_KEY, TOKEN o toda la configuración.
const NOMBRES_MODELO=['OPENAI_MODEL','ANTHROPIC_MODEL','GEMINI_MODEL','GOOGLE_GEMINI_MODEL','AI_MODEL','SKYWAY_AI_MODEL','SKYWAY_WATCHDOG_MODELS'];
function proveedorDeclarado(model:string): AiProvider|null {
  if (!modeloValido(model)) return null;
  if (/^claude-/.test(model)) return 'anthropic';
  if (/^(?:gemini-|imagen-|veo-)/.test(model)) return 'gemini';
  if (/^(?:gpt-|o[0-9]|tts-|whisper-|text-embedding-|dall-e-)/.test(model)) return 'openai';
  return null;
}
function modelosDeclarados(key:string,value:string): string[] {
  // La excepción es una declaración JSON explícita de hasta 20 nombres conocidos.
  if (value.length>3000) return [];
  let raw:unknown;
  if (key==='SKYWAY_WATCHDOG_MODELS') { try { raw=JSON.parse(value); } catch { return []; } }
  else raw=[value.trim()];
  if (!Array.isArray(raw) || raw.length>20) return [];
  const expected=key==='OPENAI_MODEL'?'openai':key==='ANTHROPIC_MODEL'?'anthropic':key==='GEMINI_MODEL'||key==='GOOGLE_GEMINI_MODEL'?'gemini':null;
  return raw.filter((v):v is string=>typeof v==='string' && proveedorDeclarado(v)!==null && (!expected||proveedorDeclarado(v)===expected));
}
function informeAnterior(): Informe | null {
  try { const r = JSON.parse(getSetting(KEY) || 'null'); return r && typeof r.checkedAt === 'number' && r.fuentes && Array.isArray(r.modelos) && Array.isArray(r.alertas) ? r : null; }
  catch { return null; }
}
/** Inventario de las peticiones del gateway de los últimos 30 días y configuración. No lee variables ni claves secretas. */
export function inventarioCiclo(now: number): ModeloVigilado[] {
  const out = new Map<string,ModeloVigilado>();
  const get=(provider:AiProvider,model:string)=>{
    const k=claveModelo(provider,model);
    if (!out.has(k)) out.set(k,{provider,model,permitido:false,interno:false,proyectos:[],cuentas:[],peticiones:0,configuradoEnClaves:false,servicios:[],declaradoEnServicio:false});
    return out.get(k)!;
  };
  const configured = new Set(configuredProviders());
  for (const model of getAllowedModels()) if (modeloValido(model) && configured.has(providerOf(model))) get(providerOf(model),model).permitido=true;
  const keys = negocioAll<{ workspace_id:string; project_id:string|null; allowed_models:string }>(
    "SELECT workspace_id, project_id, allowed_models FROM workspace_api_keys WHERE status <> 'revoked' AND (expires_at IS NULL OR expires_at > ?)",now);
  for (const k of keys) {
    let models:unknown;
    try { models=JSON.parse(k.allowed_models); } catch { continue; }
    if (!Array.isArray(models)) continue;
    // Una lista vacía significa acceso al catálogo global, no que todos sus modelos se utilicen.
    for (const model of models) if (typeof model==='string' && modeloValido(model)) {
      const m=get(providerOf(model),model); m.configuradoEnClaves=true;
      if (k.project_id) m.proyectos.push(k.project_id); else m.cuentas.push(k.workspace_id);
    }
  }
  // Lee únicamente los campos declarativos concretos, en una consulta por conjunto.
  // La variable del servicio gana sobre la del proyecto, igual que durante despliegue.
  const placeholders=NOMBRES_MODELO.map(()=>'?').join(',');
  const vars=negocioAll<{service_id:string;project_id:string;key:string;value:string}>(`SELECT s.id AS service_id,s.project_id,e.key,e.value
    FROM env_vars e JOIN services s ON s.id=e.service_id WHERE e.key IN (${placeholders}) AND s.type<>'database'
    UNION ALL SELECT s.id,s.project_id,p.key,p.value FROM project_vars p JOIN services s ON s.project_id=p.project_id
    WHERE p.key IN (${placeholders}) AND s.type<>'database' AND NOT EXISTS(SELECT 1 FROM env_vars x WHERE x.service_id=s.id AND x.key=p.key)`,
    ...NOMBRES_MODELO,...NOMBRES_MODELO);
  for (const v of vars) for (const model of modelosDeclarados(v.key,v.value)) {
    const m=get(proveedorDeclarado(model)!,model); m.declaradoEnServicio=true;
    m.proyectos.push(v.project_id); m.servicios!.push(v.service_id);
  }
  const usados=negocioAll<UsoModelo>(`SELECT u.provider, u.model, k.project_id AS projectId,
      u.workspace_id AS workspaceId, SUM(u.requests) AS requests
      FROM ai_usage_hourly u LEFT JOIN workspace_api_keys k ON k.id=u.key_id AND k.workspace_id=u.workspace_id
      WHERE u.hour>=? AND u.hour<=? AND u.requests>0 GROUP BY u.provider,u.model,k.project_id,u.workspace_id`,
    Math.floor((now-30*DAY)/3_600_000),Math.floor(now/3_600_000));
  for (const u of usados) if (isAiProvider(u.provider) && modeloValido(u.model)) {
    const m=get(u.provider,u.model); m.peticiones+=u.requests;
    if (u.workspaceId==='interno') m.interno=true;
    else if (u.projectId) m.proyectos.push(u.projectId);
    else if (u.workspaceId) m.cuentas.push(u.workspaceId);
  }
  if (configured.has('gemini') && explicacionActivada()) { const modelo=getModeloExplicacion(); if (modeloValido(modelo)) get('gemini',modelo).interno=true; }
  // El modelo de IA interna se incluye aunque tenga una clave propia y no haya tráfico reciente.
  if (estadoIaInterna().configurada) get('anthropic',MODELO_INTERNO).interno=true;
  return [...out.values()].map(m=>({...m,proyectos:[...new Set(m.proyectos)].sort(),cuentas:[...new Set(m.cuentas)].sort(),servicios:[...new Set(m.servicios)].sort()})).sort((a,b)=>claveModelo(a.provider,a.model).localeCompare(claveModelo(b.provider,b.model)));
}
export function evaluarCiclo(aviso: AvisoCiclo, now: number): 'warning'|'critical'|null {
  const quedan = aviso.fecha ? Math.ceil((Date.parse(`${aviso.fecha}T00:00:00Z`)-now)/DAY) : null;
  if (aviso.estado==='vigente') return null;
  if (aviso.estado==='retirado') return 'critical';
  if (aviso.estado==='redirigido' || aviso.estado==='heredado') return 'warning';
  if (aviso.estado==='anunciado' && quedan===null) return 'warning';
  if (quedan===null || quedan>90) return null;
  return quedan<=14 && aviso.estado==='anunciado' ? 'critical':'warning';
}
/** Conserva evidencia anterior: que una fila desaparezca del documento no acredita que se reactivó el modelo. */
export function combinarAvisos(prev: AvisoCiclo[], next: AvisoCiclo[]): AvisoCiclo[] {
  const out = new Map(prev.map(a=>[a.model,a]));
  for (const a of next) { if (a.estado==='vigente') out.delete(a.model); else out.set(a.model,a); }
  return [...out.values()];
}
function hash(s:string) { return createHash('sha256').update(s).digest('hex').slice(0,24); }
const estadoTexto: Record<AvisoCiclo['estado'],string> = { retirado:'Retirada publicada',redirigido:'Redirección publicada',anunciado:'Retirada anunciada',fecha_minima:'Fecha mínima posible de retirada',heredado:'Modelo en estado heredado',vigente:'Modelo vigente' };
/** Informe completo de administración. No hay email, token, prompt, importes ni valores de configuración. */
export function estadoCicloIa() { return informeAnterior(); }
/** Una clave de consulta nunca necesita identificadores de clientes/proyectos. */
export function resumenCicloIa(now=Date.now()) {
  const r=informeAnterior();
  if (!r) return null;
  return {checkedAt:r.checkedAt,desactualizado: now-r.checkedAt>2*DAY,
    fuentes:AI_PROVIDERS.map(provider=>({provider,ok:r.fuentes[provider]?.ok??false,at:r.fuentes[provider]?.at??null})),
    totalModelos:r.modelos.length,
    modelos:r.modelos.filter(m=>r.fuentes[m.provider]?.avisos.some(a=>a.model===m.model)).map(m=>({provider:m.provider,model:m.model,permitido:m.permitido,interno:m.interno,configuradoEnClaves:m.configuradoEnClaves,proyectos:m.proyectos.length,cuentas:m.cuentas.length,servicios:m.servicios?.length??0,declaradoEnServicio:m.declaradoEnServicio??false,peticiones:m.peticiones,
      aviso:r.fuentes[m.provider]?.avisos.find(a=>a.model===m.model)??null}))};
}
let running=false;
export async function cicloIaTick(now=Date.now(), leer=leerFuenteCiclo): Promise<void> {
  if (running || process.env.SKYWAY_AI_WATCHDOG==='off' || process.env.SKYWAY_AI_PRICES_SYNC==='off') return;
  running=true;
  try {
    const anterior=informeAnterior();
    const tieneFallo=AI_PROVIDERS.some(p=>anterior?.fuentes[p]?.ok!==true);
    if (anterior && now-anterior.checkedAt<(tieneFallo?RETRY:DAY)) return;
    const modelos=inventarioCiclo(now);
    const fuentes:Informe['fuentes']={};
    const keys=new Set<string>();
    await Promise.all(AI_PROVIDERS.map(async provider=>{
      const prev=anterior?.fuentes[provider];
      if (prev?.ok && prev.at!==null && now-prev.at<DAY) { fuentes[provider]=prev; return; }
      const next=await leer(provider).catch(()=>null);
      fuentes[provider]={at:next ? now:prev?.at ?? null,ok:next!==null,avisos:next ? combinarAvisos(prev?.avisos ?? [],next):prev?.avisos ?? []};
      if (!next) {
        const key=PREFIX+provider+':fuente'; keys.add(key);
        fireAlert({severity:'warning',type:'ai_lifecycle_source',title:`Watchdog IA: fuente ${provider} no verificable`,message:'No se pudo interpretar la documentación oficial. Se mantiene la última lectura, no se declara que los modelos estén disponibles.',explanation:FUENTES_CICLO[provider],dedupeKey:key,repetirTrasMs:7*DAY});
      }
    }));
    for (const m of modelos) {
      const fuente=fuentes[m.provider];
      const aviso=fuente?.avisos.find(a=>a.model===m.model);
      if (!aviso) continue;
      const severity=evaluarCiclo(aviso,now);
      if (!severity) continue;
      const key=PREFIX+hash(JSON.stringify([m.provider,m.model,aviso.estado,aviso.fecha,severity])); keys.add(key);
      const estado=estadoTexto[aviso.estado];
      fireAlert({severity,type:'ai_lifecycle',title:`IA: ${estado} · ${m.model}`,
        message:`${estado}${aviso.fecha?' ('+aviso.fecha+')':''}. ${m.proyectos.length} proyectos, ${m.servicios?.length??0} servicios con modelo declarado, ${m.cuentas.length} cuentas sin proyecto vinculado, ${m.peticiones} peticiones en 30 días${m.permitido?'; permitido en catálogo':''}${m.interno?'; uso interno configurado/registrado':''}.`,
        explanation:`${aviso.reemplazos.length?'Alternativas publicadas: '+aviso.reemplazos.join(', ')+'. ':''}Comprobar compatibilidad, calidad, coste y autorización antes de migrar. Fuente: ${FUENTES_CICLO[m.provider]}. ${fuente?.ok?'':'Última lectura no actualizada.'}`,
        dedupeKey:key,repetirTrasMs:7*DAY});
    }
    // Solo se cierran las alertas propias cuando desaparece su condición (inventario o evidencia nueva).
    const abiertas=negocioAll<{dedupe_key:string}>("SELECT dedupe_key FROM alerts WHERE resolved_at IS NULL AND type IN ('ai_lifecycle','ai_lifecycle_source') AND dedupe_key LIKE ?",PREFIX+'%');
    for (const {dedupe_key:k} of abiertas) if (!keys.has(k)) resolveAlertsByDedupe(k);
    setSetting(KEY,JSON.stringify({checkedAt:now,fuentes,modelos,alertas:[...keys]} satisfies Informe));
  } catch { console.warn('Watchdog IA: comprobación incompleta; se reintentará.'); }
  finally { running=false; }
}
