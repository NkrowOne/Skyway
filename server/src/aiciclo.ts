/** Watchdog de IA: una lectura diaria de fuentes públicas y del inventario local. Nunca genera contenido; de cambiar los modelos retirados se ocupa `aisustitutos.ts`. */
import { createHash } from 'node:crypto';
import { getAllowedModels } from './aigateway';
import { AI_PROVIDERS, isAiProvider, providerOf, providerVendor, configuredProviders, type AiProvider } from './aiproviders';
import { FUENTES_CICLO, leerFuenteCiclo, type AvisoCiclo } from './aiciclofuentes';
import { getSetting, setSetting, negocioAll, resolveAlertsByDedupe } from './db';
import { fireAlert } from './alerts';
import { sustituirRetirados, VARIABLES_MODELO } from './aisustitutos';
import { modeloInterno, estadoIaInterna } from './iainterna';
import { explicacionActivada, getModeloExplicacion } from './deploy/explicacionia';

const DAY = 86_400_000;
const RETRY = 3_600_000;
const KEY = 'ai.lifecycle.report.v1';
const PREFIX = 'ai:lifecycle:';
/** El formato de los avisos. Si cambia, la primera pasada tras publicar los rehace sin esperar al día. */
const FORMATO = 3;
export interface UsoModelo { provider: AiProvider; model: string; projectId: string | null; workspaceId: string | null; requests: number }
export interface ModeloVigilado { provider: AiProvider; model: string; permitido: boolean; interno: boolean; proyectos: string[]; cuentas: string[]; servicios?: string[]; declaradoEnServicio?: boolean; peticiones: number; configuradoEnClaves: boolean }
interface EstadoFuente { at: number | null; ok: boolean; avisos: AvisoCiclo[] }
interface Informe { formato?: number; checkedAt: number; fuentes: Partial<Record<AiProvider,EstadoFuente>>; modelos: ModeloVigilado[]; alertas: string[] }
const modeloValido = (m: string) => /^[a-z][a-z0-9._-]{1,149}$/.test(m);
const claveModelo=(p: AiProvider,m:string)=>`${p}:${m}`;
// Solo nombres de configuración que representan un identificador de modelo; nunca API_KEY, TOKEN o toda la configuración.
const NOMBRES_MODELO=[...VARIABLES_MODELO,'SKYWAY_WATCHDOG_MODELS'];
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
  const expected=key==='OPENAI_MODEL'?'openai':key==='ANTHROPIC_MODEL'?'anthropic':/^(?:GOOGLE_)?GEMINI_/.test(key)?'gemini':null;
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
  if (estadoIaInterna().configurada) get('anthropic',modeloInterno()).interno=true;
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
/** Las fechas de las fuentes (2027-01-14), como se escriben en el panel (14-01-2027). */
const diaEs = (iso: string) => iso.split('-').reverse().join('-');
const enumerar = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} y ${xs.at(-1)}`);
const cuantos = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`;

/** El título de un aviso: `que` es el modelo, o «N modelos … que ofreces». No afirma más de lo que publica el proveedor. */
function titulo(proveedor: string, estado: AvisoCiclo['estado'], fecha: string | null, que: string, varios = false): string {
  // Si otro modelo responde en su lugar, el sujeto es el proveedor y la fecha no cambia qué hacer.
  if (estado === 'redirigido') return `${proveedor} sustituye ${que}`;
  const dia = fecha ? diaEs(fecha) : null;
  if (estado === 'retirado') return `${que} ${varios ? 'se han' : 'se ha'} retirado${dia ? ` el ${dia}` : ''}`;
  if (estado === 'heredado') return `${que} ${varios ? 'figuran como antiguos' : 'figura como antiguo'}`;
  if (estado === 'fecha_minima' && dia) return `${que} ${varios ? 'se pueden' : 'se puede'} retirar a partir del ${dia}`;
  return `${que} ${varios ? 'se retiran' : 'se retira'}${dia ? ` el ${dia}` : ' próximamente'}`;
}

/** Un modelo que solo está permitido, sin nadie detrás, no pide cambiar ningún programa: basta con dejar de ofrecerlo. */
const enUso = (m: ModeloVigilado) => !!(m.proyectos.length || m.cuentas.length || m.servicios?.length || m.peticiones || m.interno);

function quienLoUsa(m: ModeloVigilado): string {
  const partes: [number, string][] = [];
  // Un servicio que lo declara ya cuenta su proyecto: no se dice dos veces.
  if (m.servicios?.length) partes.push([m.servicios.length, cuantos(m.servicios.length, 'servicio', 'servicios')]);
  else if (m.proyectos.length) partes.push([m.proyectos.length, cuantos(m.proyectos.length, 'proyecto', 'proyectos')]);
  if (m.cuentas.length) partes.push([m.cuentas.length, cuantos(m.cuentas.length, 'cuenta', 'cuentas')]);
  if (m.interno) partes.push([1, 'la IA interna']);
  const peticiones = m.peticiones ? ` ${cuantos(m.peticiones, 'petición', 'peticiones')} en los últimos 30 días.` : '';
  if (!partes.length) return peticiones.trim();
  const varios = partes.length > 1 || partes[0][0] > 1;
  return `Lo ${varios ? 'usan' : 'usa'} ${enumerar(partes.map((p) => p[1]))}.${peticiones}`;
}

const masInformacion = (p: AiProvider, leida: boolean) =>
  `Información oficial: ${FUENTES_CICLO[p]}${leida ? '' : ' (la última lectura no está actualizada)'}`;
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
    if (anterior && anterior.formato===FORMATO && now-anterior.checkedAt<(tieneFallo?RETRY:DAY)) return;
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
        fireAlert({ severity: 'warning', type: 'ai_lifecycle_source', title: `No se ha podido leer la lista de retiradas de ${providerVendor(provider)}`, message: 'Se conserva la última lectura y se volverá a intentar automáticamente.', explanation: masInformacion(provider, true), dedupeKey: key, repetirTrasMs: 7 * DAY });
      }
    }));
    // Lo que se cambia automáticamente no deja nada que hacer: solo se avisa del resto.
    const resueltos = await sustituirRetirados(modelos, AI_PROVIDERS.flatMap((p) => fuentes[p]?.avisos ?? []), (a) => evaluarCiclo(a, now) !== null, enUso, now);
    // Los que solo se ofrecen se avisan juntos: con la misma causa, la solución es la misma.
    const soloOfrecidos = new Map<string, { m: ModeloVigilado; aviso: AvisoCiclo; severity: 'warning' | 'critical' }[]>();
    for (const m of modelos) {
      const fuente = fuentes[m.provider];
      const aviso = fuente?.avisos.find((a) => a.model === m.model);
      if (!aviso || resueltos.has(m.model)) continue;
      const severity = evaluarCiclo(aviso, now);
      if (!severity) continue;
      if (!enUso(m)) {
        // La fecha solo separa lo que está por venir: en lo ya ocurrido no cambia qué hacer.
        const cuando = aviso.estado === 'anunciado' || aviso.estado === 'fecha_minima' ? aviso.fecha : null;
        const grupo = JSON.stringify([m.provider, aviso.estado, cuando, severity]);
        soloOfrecidos.set(grupo, [...(soloOfrecidos.get(grupo) ?? []), { m, aviso, severity }]);
        continue;
      }
      const key = PREFIX + hash(JSON.stringify([m.provider, m.model, aviso.estado, aviso.fecha, severity]));
      keys.add(key);
      const alternativa = aviso.reemplazos.length ? ` Alternativa: ${enumerar(aviso.reemplazos)}.` : '';
      fireAlert({ severity, type: 'ai_lifecycle', title: titulo(providerVendor(m.provider), aviso.estado, aviso.fecha, m.model),
        message: `${quienLoUsa(m)}${alternativa}`,
        explanation: `Antes de cambiarlo, comprueba el resultado y el precio. ${masInformacion(m.provider, !!fuente?.ok)}`,
        dedupeKey: key, repetirTrasMs: 7 * DAY });
    }
    for (const [grupo, items] of soloOfrecidos) {
      const key = PREFIX + hash(`ofrecidos:${grupo}`);
      keys.add(key);
      const [{ m, aviso, severity }] = items;
      const varios = items.length > 1;
      const fechas = new Set(items.map((i) => i.aviso.fecha));
      const cuandoLlegue = aviso.estado === 'anunciado' || aviso.estado === 'fecha_minima';
      const proveedor = providerVendor(m.provider);
      const cuantosOfrecidos = aviso.estado === 'redirigido' ? `${items.length} modelos que ofreces` : `${items.length} modelos de ${proveedor} que ofreces`;
      fireAlert({ severity, type: 'ai_lifecycle',
        title: titulo(proveedor, aviso.estado, fechas.size === 1 ? aviso.fecha : null, varios ? cuantosOfrecidos : m.model, varios),
        message: `${varios ? `${enumerar(items.map((i) => i.m.model))}. Nadie los usa.` : 'Está permitido y nadie lo usa.'}`,
        explanation: `${varios ? 'Quítalos' : 'Quítalo'} de «Modelos permitidos», en «IA de los clientes»${cuandoLlegue ? ', antes de esa fecha' : ''}. ${masInformacion(m.provider, !!fuentes[m.provider]?.ok)}`,
        dedupeKey: key, repetirTrasMs: 7 * DAY });
    }
    // Solo se cierran las alertas propias cuando desaparece su condición (inventario o evidencia nueva).
    const abiertas=negocioAll<{dedupe_key:string}>("SELECT dedupe_key FROM alerts WHERE resolved_at IS NULL AND type IN ('ai_lifecycle','ai_lifecycle_source') AND dedupe_key LIKE ?",PREFIX+'%');
    for (const {dedupe_key:k} of abiertas) if (!keys.has(k)) resolveAlertsByDedupe(k);
    setSetting(KEY,JSON.stringify({formato:FORMATO,checkedAt:now,fuentes,modelos,alertas:[...keys]} satisfies Informe));
  } catch { console.warn('Watchdog IA: comprobación incompleta; se reintentará.'); }
  finally { running=false; }
}
