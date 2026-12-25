import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { interpretarCiclo, leerFuenteCiclo } from '../src/aiciclofuentes';
import { cicloIaTick, combinarAvisos, estadoCicloIa, evaluarCiclo, inventarioCiclo, resumenCicloIa } from '../src/aiciclo';
import { setAllowedModels, setGeminiApiKey } from '../src/aigateway';
import { setProviderApiKey } from '../src/aiproviders';
import { setSustitucionAutomatica } from '../src/aialias';
import { closeDb, createProject, createService, setEnv, setProjectVars, createWorkspaceApiKey, createWorkspaceRow, createUser, initDb, listAlerts, negocioRun, setSetting } from '../src/db';
import { buildApp } from '../src/app';
import { signToken } from '../src/auth';
import { hashPassword } from '../src/util';
import type { AvisoCiclo } from '../src/aiciclofuentes';

vi.mock('../src/notify', async (importOriginal) => ({...await importOriginal<typeof import('../src/notify')>(),dispatchToChannelsDetailed:vi.fn(async()=>[])}));
const DIA=86_400_000;
const hoy=Date.parse('2026-12-25T00:00:00Z');
const retirada:AvisoCiclo={model:'gemini-2.5-flash',estado:'redirigido',fecha:'2026-12-01',reemplazos:['gemini-3.5-flash-lite']};
const openai='\n## Upcoming deprecations\n\n|Shutdown date|Affected model|Status|Recommended replacement|Notice date|\n|---|---|---|---|---|\n| **Jan 14, 2027** | `gpt-4.1`, `gpt-4.1-2025-04-14` | Deprecated | `gpt-6-luna` | Oct 14, 2026 |\n\n## Past deprecations\n\n|Shutdown date|Affected model or feature|Listed replacement|Notice date|\n|---|---|---|---|\n| Dec 11, 2026 | `gpt-5` | `gpt-6.2-sol` | Jun 11, 2026 |';
const anthropic='\n## Model status\n| API model name | Current state | Deprecated | Tentative retirement date |\n|---|---|---|---|\n| claude-opus-4-5-20251101 | Deprecated | November 23, 2026 | January 22, 2027 |\n| claude-haiku-4-5-20251001 | Active | N/A | Not sooner than October 15, 2026 |\n\n## Deprecation history\n| Retirement date | Deprecated model | Recommended replacement |\n| January 22, 2027 | `claude-opus-4-5-20251101` | `claude-opus-5-6` |';
const tabla=(rows:string)=>`<table><thead><tr><th>Model</th><th>Release date</th><th>Shutdown date</th><th>Recommended replacement</th></tr></thead><tbody>${rows}</tbody></table>`;
const row=(m:string,date:string,replacement:string)=>`<tr><td>\`${m}\`</td><td>June 17, 2025</td><td>${date}</td><td>${replacement}</td></tr>`;
const gemini=`\n## Gemini 2.5 Flash models\n${tabla(row('gemini-2.5-flash-lite','No shutdown date announced','')+row('gemini-x-preview','January 30, 2027','\`gemini-4-neon\`'))}\n### Deprecated models {#legacy}\n${tabla(row('gemini-2.5-flash','December 1, 2026','\`gemini-3.5-flash-lite\` (automatically routes API requests)')+row('gemini-2.0-flash','June 1, 2026','\`gemini-3.6-flash\`'))}`;

describe('fuentes de ciclo de vida',()=>{
  it('OpenAI distingue próxima y retirada; IDs exactos de snapshots',()=>{
    const r=interpretarCiclo('openai',openai)!;
    expect(r).toContainEqual({model:'gpt-4.1',estado:'anunciado',fecha:'2027-01-14',reemplazos:['gpt-6-luna']});
    expect(r.find(x=>x.model==='gpt-4.1-2025-04-14')).toBeTruthy();
    expect(r.find(x=>x.model==='gpt-5')?.estado).toBe('retirado');
  });
  it('OpenAI conserva el primer plazo si un ID se publica para varias superficies',()=>{
    const md=openai.replace('\n\n## Past', '\n| Jan 20, 2027 | `gpt-4o-mini-transcribe` | Deprecated | `gpt-live-transcribe` | Jul 20, 2026 |\n| Feb 26, 2027 | `gpt-4o-mini-transcribe` | Deprecated | `gpt-transcribe` | Aug 26, 2026 |\n\n## Past');
    expect(interpretarCiclo('openai',md)?.find(a=>a.model==='gpt-4o-mini-transcribe')).toMatchObject({fecha:'2027-01-20',estado:'anunciado'});
  });
  it('Anthropic no trata un plazo mínimo de un modelo activo como retirada',()=>{
    expect(interpretarCiclo('anthropic',anthropic)?.filter(a=>a.estado!=='vigente')).toEqual([{model:'claude-opus-4-5-20251101',estado:'anunciado',fecha:'2027-01-22',reemplazos:['claude-opus-5-6']},{model:'claude-opus-4-5',estado:'anunciado',fecha:'2027-01-22',reemplazos:['claude-opus-5-6']}]);
  });
  it('Gemini distingue redirección, retirada y un mínimo posible',()=>{
    const r=interpretarCiclo('gemini',gemini)!;
    expect(r).toContainEqual(retirada);
    expect(r.find(x=>x.model==='gemini-2.0-flash')?.estado).toBe('retirado');
    expect(r.find(x=>x.model==='gemini-x-preview')?.estado).toBe('fecha_minima');
    expect(r.find(x=>x.model==='gemini-2.5-flash-lite')?.estado).toBe('vigente');
  });
  it('formato inválido o una fuente incompleta falla explícitamente',()=>{
    for (const p of ['openai','anthropic','gemini'] as const) expect(interpretarCiclo(p,'<html>Error 503</html>')).toBeNull();
    expect(interpretarCiclo('openai',openai.split('## Past')[0])).toBeNull();
  });
  it('fetch usa destinos fijos, sin redirección, sin claves',async()=>{
    const fetcher=vi.fn(async()=>new Response(openai)); vi.stubGlobal('fetch',fetcher);
    try { expect(await leerFuenteCiclo('openai')).not.toBeNull(); expect(fetcher).toHaveBeenCalledWith('https://developers.openai.com/api/docs/deprecations.md',expect.objectContaining({redirect:'error',headers:{Accept:'text/markdown'}})); }
    finally { vi.unstubAllGlobals(); }
  });
  it('90 días de preaviso, crítica a 14 días si hay fecha anunciada, no retirada inventada',()=>{
    const a:AvisoCiclo={model:'gpt-4.1',estado:'anunciado',fecha:'2027-01-14',reemplazos:[]};
    expect(evaluarCiclo(a,hoy-100*DIA)).toBeNull(); expect(evaluarCiclo(a,hoy)).toBe('warning'); expect(evaluarCiclo(a,hoy+8*DIA)).toBe('critical');
    expect(evaluarCiclo({...a,estado:'fecha_minima'},hoy+30*DIA)).toBe('warning');
    expect(evaluarCiclo(retirada,hoy)).toBe('warning');
    expect(combinarAvisos([retirada],[])).toEqual([retirada]);
    expect(combinarAvisos([retirada],[{...retirada,estado:'vigente',fecha:null}])).toEqual([]);
  });
});

describe('watchdog en base de datos real aislada',()=>{
  // El cambio automático se prueba en `aisustitutos.test.ts`; aquí, lo que se avisa cuando no actúa.
  beforeAll(()=>{initDb(); setSustitucionAutomatica(false);}); afterAll(()=>{closeDb();});
  it('agrupa proyecto y cuenta, ignora historial antiguo y no devuelve secretos',()=>{
    setGeminiApiKey('test-fake-key-not-a-secret'); setAllowedModels(['gemini-2.5-flash']);
    const ws=createWorkspaceRow('Cuenta de prueba');
    const k=createWorkspaceApiKey({workspace_id:ws.id,name:'No mostrar nombre de clave',key_hash:'testhash',prefix:'testprefix',project_id:'project-1',allowed_models:'["gemini-2.5-flash"]'});
    const insert=(hour:number,model:string,id:string,n:number)=>negocioRun("INSERT INTO ai_usage_hourly(workspace_id,hour,provider,model,key_id,billing,currency,requests) VALUES (?,?,'gemini',?,?,'catalog','EUR',?)",ws.id,hour,model,id,n);
    insert(Math.floor(hoy/3_600_000),'gemini-2.5-flash',k.id,2);
    insert(Math.floor(hoy/3_600_000)-1,'gemini-2.5-flash',k.id,4);
    insert(Math.floor((hoy-40*DIA)/3_600_000),'gemini-old','',9);
    const inv=inventarioCiclo(hoy);
    expect(inv.find(m=>m.model==='gemini-2.5-flash')).toMatchObject({permitido:true,configuradoEnClaves:true,peticiones:6,proyectos:['project-1'],cuentas:[]});
    expect(inv.find(m=>m.model==='gemini-old')).toBeUndefined();
    expect(JSON.stringify(inv)).not.toMatch(/testprefix|testhash|test-fake-key|No mostrar nombre/);
  });
  it('localiza servicios por declaraciones de modelo, herencia y overrides sin leer claves',()=>{
    const p=createProject('prueba de declaración','prueba-declaracion');
    const a=createService(p.id,'Web','web','image',{image:'alpine'} as any);
    const b=createService(p.id,'Bot','bot','image',{image:'alpine'} as any);
    setProjectVars(p.id,{GEMINI_MODEL:'gemini-2.5-flash',GEMINI_API_KEY:'secret-should-not-enter-report'});
    setEnv(b.id,{GEMINI_MODEL:'gemini-4-neon',OPENAI_MODEL:'sk-secret-no-model',SKYWAY_WATCHDOG_MODELS:'["gpt-4.1","claude-sonnet-5-6"]'});
    const inv=inventarioCiclo(hoy);
    expect(inv.find(m=>m.model==='gemini-2.5-flash')?.servicios).toEqual([a.id]);
    expect(inv.find(m=>m.model==='gemini-4-neon')?.servicios).toEqual([b.id]);
    expect(inv.find(m=>m.model==='gpt-4.1')?.servicios).toEqual([b.id]);
    expect(JSON.stringify(inv)).not.toMatch(/secret-should-not-enter-report|sk-secret-no-model/);
    // Evita alterar la segunda prueba de alertas; declara solo modelos sanos después de revisar el inventario.
    setEnv(b.id,{GEMINI_MODEL:'gemini-4-neon'});
  });
  it('sin solape y sin repetición diaria; un fallo mantiene evidencia y señala cobertura',async()=>{
    delete process.env.SKYWAY_AI_PRICES_SYNC;
    try {
      const leer=vi.fn(async(p:string)=>p==='gemini'?[retirada]:[{model:'gpt-4.1',estado:'anunciado',fecha:'2027-01-14',reemplazos:[]}] as AvisoCiclo[]);
      await Promise.all([cicloIaTick(hoy,leer),cicloIaTick(hoy,leer)]);
      expect(leer).toHaveBeenCalledTimes(3);
      expect(listAlerts({openOnly:true}).filter(a=>a.type==='ai_lifecycle')).toHaveLength(1);
      await cicloIaTick(hoy+100,leer); expect(leer).toHaveBeenCalledTimes(3);
      await cicloIaTick(hoy+DIA,async()=>null);
      expect(estadoCicloIa()?.fuentes.gemini).toMatchObject({ok:false,at:hoy,avisos:[retirada]});
      expect(listAlerts({openOnly:true}).filter(a=>a.type==='ai_lifecycle')).toHaveLength(1);
      expect(listAlerts({openOnly:true}).filter(a=>a.type==='ai_lifecycle_source')).toHaveLength(3);
      const retry=vi.fn(async(p:string)=>leer(p));
      await cicloIaTick(hoy+DIA+3_600_000,retry);
      expect(retry).toHaveBeenCalledTimes(3);
      await cicloIaTick(hoy+DIA+3_600_001,retry);
      expect(retry).toHaveBeenCalledTimes(3);
      expect(listAlerts({openOnly:true}).filter(a=>a.type==='ai_lifecycle_source')).toHaveLength(0);
      expect(listAlerts({openOnly:true}).filter(a=>a.type==='ai_lifecycle')).toHaveLength(1);
      expect(JSON.stringify(resumenCicloIa(hoy+2*DIA))).not.toContain('project-1');
    } finally { process.env.SKYWAY_AI_PRICES_SYNC='off'; setSetting('ai.lifecycle.report.v1',null); }
  });
  it('lo que solo se ofrece se avisa junto y en español, y lo que se usa, aparte, sin esperar al día siguiente',async()=>{
    delete process.env.SKYWAY_AI_PRICES_SYNC;
    try {
      setProviderApiKey('openai','test-fake-key-not-a-secret');
      setAllowedModels(['gemini-2.5-flash','gpt-4.1','gpt-4.1-mini']);
      const anuncio=(model:string):AvisoCiclo=>({model,estado:'anunciado',fecha:'2027-01-14',reemplazos:['gpt-6-luna']});
      const leida=(avisos:AvisoCiclo[])=>({at:hoy,ok:true,avisos});
      // Un informe recién hecho con el formato anterior: se rehacen los avisos sin volver a leer las fuentes.
      setSetting('ai.lifecycle.report.v1',JSON.stringify({checkedAt:hoy,modelos:[],alertas:[],fuentes:{gemini:leida([retirada]),openai:leida([anuncio('gpt-4.1'),anuncio('gpt-4.1-mini')]),anthropic:leida([])}}));
      const leer=vi.fn(async()=>null);
      await cicloIaTick(hoy+100,leer);
      expect(leer).not.toHaveBeenCalled();
      const avisos=listAlerts({openOnly:true}).filter(a=>a.type==='ai_lifecycle').sort((a,b)=>a.title.localeCompare(b.title));
      expect(avisos.map(a=>[a.title,a.message])).toEqual([
        ['2 modelos de OpenAI que ofreces se retiran el 14-01-2027','gpt-4.1 y gpt-4.1-mini. Nadie los usa.'],
        ['Google sustituye gemini-2.5-flash','Lo usa 1 servicio. 6 peticiones en los últimos 30 días. Alternativa: gemini-3.5-flash-lite.'],
      ]);
      expect(avisos[0].explanation).toContain('Quítalos de «Modelos permitidos», en «IA de los clientes», antes de esa fecha.');
      // Quitar el modelo cierra su aviso y el del grupo se actualiza, sin avisar otra vez.
      setAllowedModels(['gemini-2.5-flash','gpt-4.1']);
      await cicloIaTick(hoy+DIA+200,async(p)=>p==='gemini'?[retirada]:p==='openai'?[anuncio('gpt-4.1'),anuncio('gpt-4.1-mini')]:[]);
      const despues=listAlerts({openOnly:true}).filter(a=>a.id===avisos[0].id);
      expect(despues.map(a=>[a.id,a.title,a.message])).toEqual([[avisos[0].id,'gpt-4.1 se retira el 14-01-2027','Está permitido y nadie lo usa.']]);
    } finally { process.env.SKYWAY_AI_PRICES_SYNC='off'; setAllowedModels([]); setProviderApiKey('openai',null); setSetting('ai.lifecycle.report.v1',null); }
  });
  it('reintenta exclusivamente proveedores sin cobertura al cabo de una hora',async()=>{
    delete process.env.SKYWAY_AI_PRICES_SYNC;
    try {
      const leer=vi.fn(async(p:string)=>p==='openai'?null:[retirada]);
      await cicloIaTick(hoy,leer); expect(leer).toHaveBeenCalledTimes(3);
      leer.mockClear(); await cicloIaTick(hoy+100,leer); expect(leer).not.toHaveBeenCalled();
      leer.mockImplementation(async()=>[retirada]); await cicloIaTick(hoy+3_600_000,leer);
      expect(leer.mock.calls).toEqual([['openai']]);
    } finally { process.env.SKYWAY_AI_PRICES_SYNC='off'; setSetting('ai.lifecycle.report.v1',null); }
  });
  it('las rutas de informe requieren administración y no cachean datos',async()=>{
    const app=await buildApp();
    try {
      const admin=createUser('admin-ciclo@test.local',hashPassword('prueba-segura-123'),'admin');
      const owner=createUser('owner-ciclo@test.local',hashPassword('prueba-segura-123'),'owner');
      for (const suffix of ['', '/summary']) {
        const url='/api/ai/gateway/lifecycle'+suffix;
        expect((await app.inject({method:'GET',url})).statusCode).toBe(401);
        expect((await app.inject({method:'GET',url,headers:{cookie:`skyway_token=${signToken(owner.id)}`}})).statusCode).toBe(403);
        const r=await app.inject({method:'GET',url,headers:{cookie:`skyway_token=${signToken(admin.id)}`}});
        expect(r.statusCode).toBe(200); expect(r.headers['cache-control']).toBe('no-store');
      }
    } finally { await app.close(); }
  });

});
