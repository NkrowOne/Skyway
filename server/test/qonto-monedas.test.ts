import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { closeDb,createInvoice,createWorkspaceRow,getInvoice,initDb,listAlerts,updateWorkspace } from '../src/db';
import type { QontoMovimiento } from '../src/qonto';
import { conciliarIngreso,documentosDelConcepto } from '../src/transferencias';
let n=0;
function factura(currency:string,total:number) {
  const ws=createWorkspaceRow('Cuenta de prueba '+(++n));
  updateWorkspace(ws.id,{billing_tax_id:'B12345674',billing_address:'Calle Mayor 1',billing_country:'ES'});
  return createInvoice({
    workspace_id:ws.id,status:'issued',number:'FRA-2027-'+String(n).padStart(4,'0'),currency,subtotal_cents:total,total_cents:total,tax_rate:0,tax_cents:0,
    period_start:0,period_end:0,lines:JSON.stringify([{label:'Servicio',kind:'custom',qty:1,unitCents:total,amountCents:total,taxRate:0}]),
    issued_at:Date.now(),due_at:Date.now()+86_400_000,
  });
}
function pago(a:ReturnType<typeof factura>,b:ReturnType<typeof factura>,moneda='EUR'):QontoMovimiento {
  return {id:'mov-'+(++n),importeCents:a.total_cents+b.total_cents,moneda,referencia:a.number+' '+b.number,ordenante:'Prueba',estado:'completed',lado:'credit',liquidadoEn:Date.now(),actualizadoEn:Date.now()};
}
beforeAll(()=>initDb());afterAll(()=>closeDb());
describe('Un ingreso Qonto solo concilia documentos de la misma moneda',()=>{
  it.each(['EUR','USD'])('rechaza documentos EUR/USD aunque el primero sea %s y el importe sea la suma',primera=>{
    const a=factura(primera,1000),b=factura(primera==='EUR'?'USD':'EUR',2000);
    const m=pago(a,b,primera);
    expect(documentosDelConcepto(m).map(x=>x.factura?.currency)).toEqual([primera,b.currency]);
    const antes=listAlerts({limit:1000}).filter(a=>a.type==='qonto_otra_moneda').length;
    const r=conciliarIngreso(m);
    expect(r?.resultado).toBe('otra_moneda');expect(r?.facturas).toBeNull();
    expect(getInvoice(a.id)?.status).toBe('issued');expect(getInvoice(b.id)?.status).toBe('issued');
    expect(conciliarIngreso(m)?.id).toBe(r?.id);
    expect(listAlerts({limit:1000}).filter(a=>a.type==='qonto_otra_moneda')).toHaveLength(antes+1);
  });
  it.each(['', 'EU', '1AB'])('deja la moneda inválida %j en revisión sin cobrar', (moneda) => {
    const a = factura('EUR', 1000);
    const b = factura('EUR', 2000);
    expect(conciliarIngreso(pago(a, b, moneda))?.resultado).toBe('otra_moneda');
    expect(getInvoice(a.id)?.status).toBe('issued');
    expect(getInvoice(b.id)?.status).toBe('issued');
  });
  it('homogéneas y moneda normalizada conservan conciliación e idempotencia',()=>{
    const a=factura('EUR',3000),b=factura('eur',4000);
    const m=pago(a,b,'eur');
    const r=conciliarIngreso(m);
    expect(r?.resultado).toBe('cobrada');expect(getInvoice(a.id)?.status).toBe('paid');expect(getInvoice(b.id)?.status).toBe('paid');
    expect(conciliarIngreso(m)?.id).toBe(r?.id);
  });
});
