/**
 * Lo que una factura del mes dice de cada línea (qué cuota es, si es una anualidad, si
 * consta que el cliente la aceptó) decide si se carga automáticamente (`cargocuota.ts`).
 * Al editar el borrador, eso sale siempre de la factura guardada, nunca de lo que envía el
 * editor: si se perdiera, una subida o una anualidad se cobrarían sin su aviso.
 *
 * Lo añadido a mano, lo encarecido y un descuento cambiado quedan sin aceptar: esa
 * factura la paga el cliente con el enlace.
 */
import type { InvoiceLine } from './types';

type Marcas = Pick<InvoiceLine, 'annualFee' | 'monthlyFee' | 'annualPlan' | 'noAceptada'>;
type Editada = Pick<InvoiceLine, 'label' | 'kind' | 'qty' | 'unitCents' | 'chargeId' | 'recomendacionId'> & Marcas;

const importe = (l: Pick<InvoiceLine, 'qty' | 'unitCents'>): number => Math.round(l.qty * l.unitCents);
const descontado = (ls: Pick<InvoiceLine, 'qty' | 'unitCents'>[]): number => ls.reduce((s, l) => s + Math.min(0, importe(l)), 0);

/** Las líneas que llegan del editor con lo que consta de cada una en la factura. */
export function conservarMarcas<T extends Editada>(guardadas: InvoiceLine[], editadas: T[]): T[] {
  const libres = [...guardadas];
  const sacar = (es: (l: InvoiceLine) => boolean): InvoiceLine | undefined => {
    const i = libres.findIndex(es);
    return i < 0 ? undefined : libres.splice(i, 1)[0];
  };
  const otroDescuento = descontado(guardadas) !== descontado(editadas);
  return editadas.map((l) => {
    const original =
      (l.chargeId && sacar((x) => x.chargeId === l.chargeId)) ||
      (l.annualFee && sacar((x) => x.annualFee?.subscriptionId === l.annualFee!.subscriptionId && x.annualFee.dueAt === l.annualFee!.dueAt)) ||
      sacar((x) => x.kind === l.kind && x.label === l.label);
    if (!original) return { ...l, monthlyFee: undefined, annualPlan: undefined, noAceptada: true };
    const antes = importe(original);
    const ahora = importe(l);
    const cuota = original.monthlyFee;
    return {
      ...l,
      annualFee: original.annualFee ?? l.annualFee,
      annualPlan: original.annualPlan,
      // Lo que el cliente ve y paga es lo editado: es lo que cuenta para saber si el mes que viene sube.
      monthlyFee: cuota && { key: cuota.key, cents: antes > 0 ? Math.round((cuota.cents * ahora) / antes) : cuota.cents },
      noAceptada: original.noAceptada || otroDescuento || ahora > antes || undefined,
    };
  });
}
