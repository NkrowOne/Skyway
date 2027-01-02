import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { initDb, closeDb, createProduct, updateProduct, negocioGet, negocioRun, createWorkspaceRow } from '../src/db';
import { createRequest, getRequest, updateRequest } from '../src/requests';
import { getQuote, updateQuote, computeQuoteTotals } from '../src/quotes';
import { presupuestosCorreoTick } from '../src/presupuestocorreo';
import { listarPendientes } from '../src/pendientes';
import type { MailwayPlan } from '../src/mailway';
const plan:MailwayPlan={id:'plan_custom',name:'Personalizado A',maxDomains:1,maxMailboxes:5,mailboxQuotaMb:100};
const meta={servicios:['Correo (Mailway)'],plan:'Mailway Personalizado A',buzones:'5'};
let n=0,alta:string,cuota:string;
const nueva=(m:Record<string,string|string[]>=meta,email?:string)=>createRequest({kind:'quote',source:'web_form',name:'Prueba',email:email??'test-'+(++n)+'@example.test',message:'Consulta sobre correo',externalId:'correo-test-'+(++n),meta:m}).id;
const status=(id:string)=>getRequest(id)?.presupuestoCorreoAuto;
const tick=(planes:MailwayPlan[]=[plan])=>presupuestosCorreoTick(async()=>planes);
const count=(id:string)=>negocioGet<{n:number}>('SELECT count(*) AS n FROM quotes WHERE request_id=?',id)?.n;
beforeAll(()=>{
  initDb();
  alta=createProduct({name:'Alta diferente',category:'correo',billing_model:'flat_one_off',interval:'one_off',price_cents:1000,currency:'EUR',tax_rate:10}).id;
  updateProduct(alta,{provision:JSON.stringify({kind:'mail',mailPlanId:plan.id}),service_group:'grupo-solo-correo'});
  cuota=createProduct({name:'Cuota diferente',category:'correo',billing_model:'subscription',interval:'yearly',price_cents:300,currency:'EUR',tax_rate:21}).id;
  updateProduct(cuota,{provision:JSON.stringify({kind:'mailboxes'}),service_group:'grupo-solo-correo',mailboxes:1,extra_mailbox_product_id:cuota,first_charge_months:0});
});
afterAll(()=>closeDb());
describe('Presupuesto público de correo',()=>{
  it('resuelve nombre de plan vivo a SKU propio, cantidad e IVA real, sin vincular cuenta ni enviar',async()=>{
    createWorkspaceRow('Cuenta existente',{billing_email:'coincidencia@example.test'});
    const id=nueva({...meta,price:'1',iva:'0'},'coincidencia@example.test');
    expect(status(id)?.estado).toBe('pendiente');
    await Promise.all([tick(),tick()]);
    const r=getRequest(id)!,q=getQuote(r.quoteId!)!;
    expect(status(id)?.estado).toBe('borrador');
    expect(q.status).toBe('draft');expect(q.workspace_id).toBeNull();expect(q.sent_at).toBeNull();expect(q.paid_at).toBeNull();
    expect(q.recurring_start).toBe('on_payment');
    const lines=JSON.parse(q.lines);
    expect(lines.map((x:any)=>[x.productId,x.qty,x.unitCents,x.taxRate,x.period])).toEqual([[alta,1,1000,10,'once'],[cuota,5,300,21,'yearly']]);
    expect(computeQuoteTotals(lines,0,100).yearly.taxCents).toBe(315);
    expect(count(id)).toBe(1);
    // La solicitud deja de estar «sin contestar», así que el borrador tiene que verse ya en Pendientes.
    const pendiente=(await listarPendientes()).pendientes.find(i=>i.id===`presupuesto:${q.id}:borrador`);
    expect(pendiente).toMatchObject({gravedad:'atencion',titulo:expect.stringContaining('Solicitud de correo')});
    expect(q.notes_internal).not.toContain('Consulta sobre correo');
    updateQuote(q,{lines:[{label:'Concepto personalizado',qty:2,unitCents:450,taxRate:10,period:'once'}]},'admin');
    negocioRun("UPDATE requests SET auto_quote_estado='pendiente' WHERE id=?",id);
    await tick();
    expect(count(id)).toBe(1);expect(JSON.parse(getQuote(q.id)!.lines)[0].label).toBe('Concepto personalizado');
  });
  it('sin dominio, añade su línea del catálogo y sus condiciones',async()=>{
    const dom=createProduct({name:'Dominio de prueba .es',category:'dominio',billing_model:'subscription',interval:'yearly',price_cents:700,currency:'EUR',tax_rate:21}).id;
    updateProduct(dom,{provision:JSON.stringify({kind:'domain',extension:'es'})});
    const id=nueva({...meta,dominio:'No, quiere un .es'});await tick();
    const q=getQuote(getRequest(id)!.quoteId!)!;
    expect(JSON.parse(q.lines).map((x:any)=>x.productId)).toEqual([alta,cuota,dom]);
    expect(q.notes_internal).toContain('dominio .es nuevo');
    const com=nueva({...meta,dominio:'No, quiere un .com'});await tick();
    expect(status(com)?.motivo).toBe('catalogo_no_verificado');
    updateProduct(dom,{active:0});
  });
  it('no presume buzones, plan o combinaciones mixtas; conserva solicitud',async()=>{
    for(const m of [{servicios:meta.servicios,plan:meta.plan},{...meta,buzones:'01'},{...meta,servicios:['Correo (Mailway)','Web']},{...meta,extras:['dominio']}]) {
      const id=nueva(m);expect(status(id)?.estado).toBe('revision');expect(count(id)).toBe(0);
    }
    const web=nueva({servicios:['Web']});await tick();expect(status(web)).toBeUndefined();expect(count(web)).toBe(0);
  });
  it('plan ausente o ambiguo, capacidad desconocida y cantidad fuera de límite no emiten borrador',async()=>{
    for(const [planes,motivo] of [[[],'plan_no_verificado'],[[plan,{...plan,id:'otro'}],'plan_no_verificado'],[[{...plan,maxMailboxes:0}],'capacidad_no_verificable'],[[{...plan,maxMailboxes:4}],'cantidad_supera_plan']] as [MailwayPlan[],string][]) {
      const id=nueva();await tick(planes);expect(status(id)?.motivo).toBe(motivo);expect(count(id)).toBe(0);
    }
    const id=nueva();await presupuestosCorreoTick(async()=>{throw new Error('test');});expect(status(id)?.motivo).toBe('capacidad_no_verificable');
  });
  it('externalId repetido, límite absoluto y moneda incompatible',async()=>{
    const input={kind:'quote' as const,source:'web_form' as const,name:'Prueba',email:'idem@example.test',message:'Consulta',externalId:'correo-test-idem',meta};
    const primera=createRequest(input),segunda=createRequest({...input,meta:{...meta,buzones:'2'}});
    expect(segunda.id).toBe(primera.id);expect(segunda.created).toBe(false);
    await tick();expect(count(primera.id)).toBe(1);expect(getRequest(primera.id)?.meta.buzones).toBe('5');
    const fuera=nueva({...meta,buzones:'51'});await tick([{...plan,maxMailboxes:100}]);expect(status(fuera)?.motivo).toBe('cantidad_supera_plan');
    updateProduct(cuota,{currency:'USD'});
    const moneda=nueva();await tick();expect(status(moneda)?.motivo).toBe('catalogo_no_verificado');expect(count(moneda)).toBe(0);
    updateProduct(cuota,{currency:'EUR'});
  });
  it('SKU ambiguo y notas humanas impiden automatismo',async()=>{
    const duplicado=createProduct({name:'Alta duplicada',category:'correo'}).id;
    updateProduct(duplicado,{provision:JSON.stringify({kind:'mail',mailPlanId:plan.id})});
    const id=nueva();await tick();expect(status(id)?.motivo).toBe('catalogo_no_verificado');expect(count(id)).toBe(0);
    updateProduct(duplicado,{active:0});
    const manual=nueva();updateRequest(manual,{notes:'Aclarar contrato'});await tick();expect(status(manual)?.motivo).toBe('ya_atendida');expect(count(manual)).toBe(0);
  });
  it('un fallo aislado al revisar una solicitud no detiene los borradores siguientes',async()=>{
    const fallo=nueva(meta,'cola-fallo@example.test');
    const siguiente=nueva(meta,'cola-siguiente@example.test');
    updateRequest(fallo,{notes:'Revisión humana'});
    negocioRun("UPDATE requests SET created_at=1 WHERE id=?",fallo);
    negocioRun("UPDATE requests SET created_at=2 WHERE id=?",siguiente);
    negocioRun(`CREATE TRIGGER prueba_fallo_revision BEFORE UPDATE OF auto_quote_estado ON requests
      WHEN OLD.email='cola-fallo@example.test' BEGIN SELECT RAISE(FAIL,'fallo de revisión simulado'); END`);
    try {
      await tick();
      expect(status(fallo)?.estado).toBe('pendiente');
      expect(count(fallo)).toBe(0);
      expect(status(siguiente)?.estado).toBe('borrador');
      expect(count(siguiente)).toBe(1);
    } finally {
      negocioRun('DROP TRIGGER prueba_fallo_revision');
    }
    await tick();
    expect(status(fallo)?.motivo).toBe('ya_atendida');
    expect(count(fallo)).toBe(0);
    expect(count(siguiente)).toBe(1);
  });
});
