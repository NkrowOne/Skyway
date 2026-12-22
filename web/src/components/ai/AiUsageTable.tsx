import { useState } from 'react';
import { Chip } from '../ui';
import { AiUsageSummary, BILLING_MODE_LABEL, PROVIDER_LABEL } from '../../aitypes';
import type { AiUsoDesglosado } from '../../cuenta';
import { cx, fmtMoney } from '../../utils';

const NUM = new Intl.NumberFormat('es-ES');
const tokens = (n: number) => NUM.format(n);

/** Fecha local `aaaa-mm-dd` para un `<input type="date">`. */
function isoDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Rango de fechas (desde el inicio del día «desde» hasta el final del día «hasta»). Por defecto, el mes en curso. */
export function useDateRange(): { from: number; to: number; fromDay: string; toDay: string; setFromDay: (v: string) => void; setToDay: (v: string) => void } {
  const now = new Date();
  const [fromDay, setFromDay] = useState(isoDay(new Date(now.getFullYear(), now.getMonth(), 1).getTime()));
  const [toDay, setToDay] = useState(isoDay(now.getTime()));
  const parse = (v: string, end: boolean) => {
    const [y, m, d] = v.split('-').map(Number);
    if (!y || !m || !d) return end ? Date.now() : 0;
    return end ? new Date(y, m - 1, d + 1).getTime() : new Date(y, m - 1, d).getTime();
  };
  return { from: parse(fromDay, false), to: parse(toDay, true), fromDay, toDay, setFromDay, setToDay };
}

export function DateRangeFields({ range }: { range: ReturnType<typeof useDateRange> }) {
  return (
    <div className="flex min-w-0 flex-wrap items-end gap-2 max-sm:w-full">
      <label className="flex flex-col gap-1 text-xs text-subtle max-sm:min-w-[10.5rem] max-sm:flex-1">
        Desde
        <input type="date" className="input h-9 w-full sm:w-40" value={range.fromDay} max={range.toDay} onChange={(e) => range.setFromDay(e.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-subtle max-sm:min-w-[10.5rem] max-sm:flex-1">
        Hasta
        <input type="date" className="input h-9 w-full sm:w-40" value={range.toDay} min={range.fromDay} onChange={(e) => range.setToDay(e.target.value)} />
      </label>
    </div>
  );
}

/** Margen sobre la venta (%), con la misma definición que «Beneficio por modelo». */
function marginPct(cost: number, sale: number): string {
  if (sale <= 0) return '—';
  return `${Math.round(((sale - cost) / sale) * 1000) / 10} %`;
}

/**
 * Consumo de IA por modelo: peticiones, tokens, coste del proveedor, venta y
 * margen. Filas con flex (no `<table>`) para que en el móvil se apilen sin
 * desplazamiento horizontal.
 */
export function AiUsageByModel({ data, showCost = true }: { data: AiUsageSummary | AiUsoDesglosado; showCost?: boolean }) {
  const money = (c: number) => fmtMoney(c, data.currency);
  // El propietario no recibe el coste del proveedor: sin él, ni coste ni margen.
  const conCoste = showCost && data.totals.costCents !== undefined;
  if (data.byModel.length === 0) {
    return <p className="px-4 py-8 text-center text-xs text-subtle">No hay consumo de IA en este periodo.</p>;
  }
  return (
    <div>
      <div className="hidden border-b border-line px-4 py-2 text-micro uppercase tracking-wide text-subtle md:flex">
        <span className="flex-1">Modelo</span>
        <span className="w-24 text-right">Peticiones</span>
        {conCoste && <span className="w-28 text-right">Coste</span>}
        <span className="w-28 text-right">{conCoste ? 'Venta' : 'Importe'}</span>
        {conCoste && <span className="w-20 text-right">Margen</span>}
      </div>
      {data.byModel.map((m, i) => (
        <div key={`${m.provider}:${m.model}:${m.billing}`} className={cx('flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3', i > 0 && 'border-t border-line')}>
          <div className="min-w-0 flex-1 basis-full md:basis-auto">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="break-all font-mono text-sm">{m.model}</span>
              <Chip size="sm">{PROVIDER_LABEL[m.provider]}</Chip>
              <Chip size="sm" tone={m.billing === 'cost_plus' ? 'info' : undefined}>{BILLING_MODE_LABEL[m.billing]}</Chip>
            </div>
            <p className="mt-0.5 text-xs text-subtle tnum">
              Entrada {tokens(m.tokensIn)} · caché leída {tokens(m.tokensCached)} · caché escrita {tokens(m.tokensCacheWrite)} · salida {tokens(m.tokensOut)}
            </p>
          </div>
          <span className="tnum text-sm md:w-24 md:text-right"><span className="text-xs text-subtle md:hidden">Peticiones </span>{NUM.format(m.requests)}</span>
          {conCoste && <span className="tnum text-sm md:w-28 md:text-right"><span className="text-xs text-subtle md:hidden">Coste </span>{money(m.costCents ?? 0)}</span>}
          <span className="tnum text-sm font-medium md:w-28 md:text-right"><span className="text-xs font-normal text-subtle md:hidden">{conCoste ? 'Venta ' : 'Importe '}</span>{money(m.saleCents)}</span>
          {conCoste && <span className="tnum text-sm text-ok md:w-20 md:text-right"><span className="text-xs text-subtle md:hidden">Margen </span>{marginPct(m.costCents ?? 0, m.saleCents)}</span>}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line bg-surface2/40 px-4 py-2.5 text-sm font-medium">
        <span className="flex-1">Total</span>
        <span className="tnum md:w-24 md:text-right">{NUM.format(data.totals.requests)}</span>
        {conCoste && <span className="tnum md:w-28 md:text-right">{money(data.totals.costCents ?? 0)}</span>}
        <span className="tnum md:w-28 md:text-right">{money(data.totals.saleCents)}</span>
        {conCoste && <span className="tnum text-ok md:w-20 md:text-right">{marginPct(data.totals.costCents ?? 0, data.totals.saleCents)}</span>}
      </div>
    </div>
  );
}
