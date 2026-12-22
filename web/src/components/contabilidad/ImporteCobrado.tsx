import { InvoiceType } from '../../types';
import { fmtMoney } from '../../utils';
import { Segmented } from '../ui';
import { importesDeCobro } from './contabilidad';

/** Al marcar como cobrada una factura rectificada: qué importe pagó el cliente. Con un solo importe posible no hay nada que elegir. */
export function ImporteCobrado({
  inv,
  value,
  onChange,
}: {
  inv: { invoice_type: InvoiceType; total_cents: number; pending_cents?: number; currency: string };
  value: number;
  onChange: (cents: number) => void;
}) {
  const [pendiente, total] = importesDeCobro(inv);
  if (total === undefined) {
    if (inv.pending_cents !== 0 || inv.total_cents <= 0 || inv.invoice_type === 'rectificativa') return null;
    return <p className="mt-4 text-xs text-sub">La factura no tiene nada por cobrar, porque su rectificativa la compensa. Continúa solo si el cliente pagó el total antes de la corrección: ese importe quedará por devolver.</p>;
  }
  return (
    <div className="mt-4">
      <p className="mb-1.5 text-xs font-medium text-sub">Importe cobrado</p>
      <Segmented
        options={[
          { key: pendiente, label: `Pendiente: ${fmtMoney(pendiente, inv.currency)}` },
          { key: total, label: `Total: ${fmtMoney(total, inv.currency)}` },
        ]}
        value={value}
        onChange={onChange}
        size="sm"
        full
        label="Importe cobrado"
      />
      <p className="mt-1.5 text-xs text-subtle">
        La factura está rectificada. Elige el total solo si el cliente pagó antes de la corrección: la diferencia quedará {pendiente < total ? 'por devolver' : 'por cobrar'}.
      </p>
    </div>
  );
}
