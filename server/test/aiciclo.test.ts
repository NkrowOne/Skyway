import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { interpretarCiclo, leerFuenteCiclo } from '../src/aiciclofuentes';
import { cicloIaTick, combinarAvisos, estadoCicloIa, evaluarCiclo, inventarioCiclo, resumenCicloIa } from '../src/aiciclo';
import { setAllowedModels, setGeminiApiKey } from '../src/aigateway';
import { closeDb, createProject, createService, setEnv, setProjectVars, createWorkspaceApiKey, createWorkspaceRow, createUser, initDb, insertGestionKey, listAlerts, negocioRun, setSetting } from '../src/db';
import { buildApp } from '../src/app';
import { crearClaveAgentes, revocarClaveAgentes } from '../src/agentesauth';
import { crearSesionGestion, generateGestionKey, hashGestion } from '../src/gestionauth';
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
  it('Anthropic no trata un plazo mínimo de un modelo activo como retirada',()=>{
    expect(interpretarCiclo('anthropic',anthropic)).toEqual([{model:'claude-opus-4-5-20251101',estado:'anunciado',fecha:'2027-01-22',reemplazos:['claude-opus-5-6']}]);
  });
  it('Gemini distingue redirección, retirada y un mínimo posible',()=>{
    const r=interpretarCiclo('gemini',gemini)!;
    expect(r).toContainEqual(retirada);
    expect(r.find(x=>x.model==='gemini-2.0-flash')?.estado).toBe('retirado');
    expect(r.find(x=>x.model==='gemini-x-preview')?.estado).toBe('fecha_minima');
    expect(r.find(x=>x.model==='gemini-2.5-flash-lite')).toBeUndefined();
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
  });
});

describe('watchdog en base de datos real aislada',()=>{
  beforeAll(()=>{initDb();}); afterAll(()=>{closeDb();});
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
      await cicloIaTick(hoy+2*DIA,leer);
      expect(listAlerts({openOnly:true}).filter(a=>a.type==='ai_lifecycle_source')).toHaveLength(0);
      expect(listAlerts({openOnly:true}).filter(a=>a.type==='ai_lifecycle')).toHaveLength(1);
      expect(JSON.stringify(resumenCicloIa(hoy+2*DIA))).not.toContain('project-1');
    } finally { process.env.SKYWAY_AI_PRICES_SYNC='off'; setSetting('ai.lifecycle.report.v1',null); }
  });
  it('las rutas de informe requieren administración o consulta agregada autorizada y no cachean datos',async()=>{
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

  it('solo la clave de consulta abre el resumen y nunca ve identificadores ni modelos no contrastados', async () => {
    const app = await buildApp();
    const consulta = crearClaveAgentes({ name: 'consulta de prueba', perfil: 'consulta', projectId: null, dominio: null, createdBy: null });
    const operacion = crearClaveAgentes({ name: 'operación de prueba', projectId: null, dominio: null, createdBy: null });
    const admin = createUser('admin-ciclo-consulta@test.local', hashPassword('prueba-segura-123'), 'admin');
    const gestion = generateGestionKey();
    const fila = insertGestionKey({ name: 'gestión de prueba', key_hash: hashGestion(gestion), prefix: gestion.slice(0, 12), created_by: admin.id });
    const sesion = crearSesionGestion(fila, admin);
    const headers = { authorization: `Bearer ${consulta.secret}` };
    const resumenUrl = '/api/ai/gateway/lifecycle/summary';
    const detalleUrl = '/api/ai/gateway/lifecycle';
    const modelo = { provider: 'gemini', model: retirada.model, permitido: true, interno: false, configuradoEnClaves: true,
      declaradoEnServicio: true, proyectos: ['proyecto-privado-de-prueba'], cuentas: ['cuenta-privada-de-prueba'], servicios: ['servicio-privado-de-prueba'], peticiones: 17 };
    try {
      setSetting('ai.lifecycle.report.v1', JSON.stringify({
        checkedAt: hoy, fuentes: { gemini: { at: hoy, ok: true, avisos: [retirada] } },
        modelos: [modelo, { ...modelo, model: 'modelo-no-oficial-de-prueba' }], alertas: [],
      }));
      const r = await app.inject({ method: 'GET', url: resumenUrl, headers });
      expect(r.statusCode).toBe(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.json().informe.modelos).toHaveLength(1);
      expect(r.json().informe.modelos[0]).toMatchObject({ model: retirada.model, proyectos: 1, cuentas: 1, servicios: 1, peticiones: 17 });
      expect(r.body).not.toMatch(/proyecto-privado|cuenta-privada|servicio-privado|modelo-no-oficial/);
      expect((await app.inject({ method: 'GET', url: '/api/agentes', headers })).json().rutas[`GET ${resumenUrl}`]).toBe('nadie');
      expect((await app.inject({ method: 'GET', url: '/api/agentes', headers })).json().rutas).not.toHaveProperty(`GET ${detalleUrl}`);
      for (const url of [detalleUrl, '/api/ai/gateway/config', '/api/ai/gateway/prices']) {
        const denied = await app.inject({ method: 'GET', url, headers: { ...headers, cookie: `skyway_token=${signToken(admin.id)}` } });
        expect(denied.statusCode, url).toBe(403);
      }
      const op = { authorization: `Bearer ${operacion.secret}`, cookie: `skyway_token=${signToken(admin.id)}` };
      expect((await app.inject({ method: 'GET', url: resumenUrl, headers: op })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: detalleUrl, headers: op })).statusCode).toBe(403);
      const skg = { authorization: `Bearer ${gestion}`, 'x-gestion-session': sesion.session };
      expect((await app.inject({ method: 'GET', url: resumenUrl, headers: skg })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: detalleUrl, headers: skg })).statusCode).toBe(403);
      const adminDetalle = await app.inject({ method: 'GET', url: detalleUrl, headers: { cookie: `skyway_token=${signToken(admin.id)}` } });
      expect(adminDetalle.statusCode).toBe(200);
      expect(adminDetalle.body).toContain('proyecto-privado-de-prueba');
      revocarClaveAgentes(consulta.key.id);
      expect((await app.inject({ method: 'GET', url: resumenUrl, headers })).statusCode).toBe(401);
    } finally {
      revocarClaveAgentes(consulta.key.id);
      revocarClaveAgentes(operacion.key.id);
      setSetting('ai.lifecycle.report.v1', null);
      await app.close();
    }
  });

});
