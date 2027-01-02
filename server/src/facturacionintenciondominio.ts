/** Lectura conservadora del dinero de UNA anualidad. No decide ni altera facturas. */
import { createHash } from 'node:crypto';
import { negocioAll, negocioGet } from './db';
import { mismaAnualidad } from './cuotaanual';
import { nombraDominio } from './cuotadominio';
import type { InvoiceRow } from './types';

const DIA = 86_400_000;
type Factura = Pick<InvoiceRow,'id'|'status'|'total_cents'|'currency'|'paid_at'|'stripe_pending_session'|
  'stripe_session_id'|'transfer_notified_at'|'rectifies_invoice_id'|'invoice_type'|'lines'|'issued_at'|'created_at'>;

/** Una sola factura más reciente no describe todos los cobros de un dominio.
 * También se incluyen anuladas, rectificaciones y conceptos históricos que lo
 * nombren dentro de la ventana que utiliza el ciclo de renovación. Una línea
 * ilegible no permite certificar que la cuenta carece de factura. */
export function facturacionIntencionDominio(workspaceId: string, cuotaId: string, dominio: string, anualidad: number, caducidad: number) {
  const todas = negocioAll<Factura>(`SELECT id,status,total_cents,currency,paid_at,stripe_pending_session,stripe_session_id,
    transfer_notified_at,rectifies_invoice_id,invoice_type,lines,issued_at,created_at
    FROM workspace_invoices WHERE workspace_id = ? ORDER BY id`,workspaceId);
  let indeterminada = false;
  const ids = new Set<string>();
  for (const f of todas) {
    let lineas: unknown;
    try { lineas = JSON.parse(f.lines); } catch { indeterminada = true; continue; }
    if (!Array.isArray(lineas) || lineas.some(l=>!l || typeof l !== 'object' || Array.isArray(l))) { indeterminada = true; continue; }
    const fecha = f.issued_at ?? f.created_at;
    if (lineas.some(l => (l.annualFee?.subscriptionId === cuotaId && typeof l.annualFee.dueAt === 'number' && mismaAnualidad(l.annualFee.dueAt,anualidad))
      || (fecha >= caducidad-120*DIA && fecha <= caducidad+31*DIA && typeof l.label === 'string' && nombraDominio(l.label,dominio)))) ids.add(f.id);
    // Un vínculo de esta cuota con anualidad ilegible no es una ausencia de factura.
    if (lineas.some(l=>l.annualFee?.subscriptionId === cuotaId && !Number.isSafeInteger(l.annualFee.dueAt))) indeterminada = true;
  }
  // Incluye original y todas las rectificaciones relacionadas, incluso si su
  // línea o fecha no identifica el dominio. Acotado por el número de documentos.
  const porId=new Map(todas.map(f=>[f.id,f]));
  const hijas=new Map<string,string[]>();
  for (const f of todas) if (f.rectifies_invoice_id) {
    const lista=hijas.get(f.rectifies_invoice_id)??[];
    lista.push(f.id); hijas.set(f.rectifies_invoice_id,lista);
  }
  const cola=[...ids];
  for (let k=0;k<cola.length;k++) {
    const id=cola[k], f=porId.get(id);
    if (!f) {indeterminada=true;continue;}
    const enlaces=[...(f.rectifies_invoice_id?[f.rectifies_invoice_id]:[]),...(hijas.get(id)??[])];
    for (const siguiente of enlaces) if (!ids.has(siguiente)) {ids.add(siguiente);cola.push(siguiente);}
  }
  const documentos = todas.filter(f=>ids.has(f.id)).map(f=>{
    const cobro = negocioGet<{estado:string;importe_cents:number;currency:string;updated_at:number}>(
      'SELECT estado,importe_cents,currency,updated_at FROM cobros_tarjeta WHERE invoice_id = ?',f.id) ?? null;
    const retirados = negocioAll<{id:string;importe_cents:number;retirado_at:number}>(
      'SELECT id,importe_cents,retirado_at FROM cobros_retirados WHERE invoice_id = ? ORDER BY id',f.id);
    const avisos = negocioAll<{id:string;transfer_notified_at:number|null}>(
      'SELECT id,transfer_notified_at FROM quotes WHERE deposit_invoice_id = ? ORDER BY id',f.id);
    const ingresos = negocioAll<{id:string;importe_cents:number;moneda:string;resultado:string}>(
      "SELECT id,importe_cents,moneda,resultado FROM qonto_ingresos WHERE instr(','||facturas||',', ','||?||',') > 0 ORDER BY id",f.id);
    // Nada de tarjetas, sesiones, conceptos, datos fiscales ni referencias de
    // banco en la salida. La huella cambia si cambia el documento o su cobro.
    return { id:f.id, estado:f.status, total:f.total_cents, moneda:f.currency,
      pagoPendiente:!!(f.stripe_session_id || f.stripe_pending_session || f.transfer_notified_at ||
        cobro && ['en_curso','confirmar','cobrado'].includes(cobro.estado) ||
        avisos.some(a=>a.transfer_notified_at) || ingresos.length || retirados.length),
      huella:createHash('sha256').update(JSON.stringify([f,cobro,retirados,avisos,ingresos])).digest('hex') };
  });
  return { documentos,indeterminada };
}
