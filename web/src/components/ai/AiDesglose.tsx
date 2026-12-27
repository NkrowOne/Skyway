import { lazy, Suspense, useMemo, useState } from 'react';
import { KeyRound } from 'lucide-react';
import { AiUsoDesglosado, serieDiaria } from '../../cuenta';
import { cx, fmtMoney } from '../../utils';
import { EmptyState, Segmented, Skeleton } from '../ui';

// La gráfica vive en el trozo de facturación: no se descarga hasta que hace falta.
const UsageBars = lazy(() => import('../BillingCharts').then((m) => ({ default: m.UsageBars })));

const NUM = new Intl.NumberFormat('es-ES');
const DIA = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short' });

type Medida = 'importe' | 'peticiones';

/**
 * Seguimiento de la IA de una cuenta: barras por día y tabla por clave, con el
 * desglose de `GET /api/workspaces/:id/ai/usage`. Al propietario le llega sin
 * costes y solo ve el importe (precio de venta).
 */
export function AiDesglose({ data, from, to, showCost }: { data: AiUsoDesglosado; from: number; to: number; showCost: boolean }) {
  const [medida, setMedida] = useState<Medida>('importe');
  const byDay = useMemo(() => data.byDay ?? [], [data.byDay]);
  const byKey = data.byKey ?? [];
  const puntos = useMemo(
    () => serieDiaria(byDay, from, to, (d) => (medida === 'importe' ? d.saleCents : d.requests)),
    [byDay, from, to, medida],
  );
  const money = (c: number) => fmtMoney(c, data.currency);
  const conCoste = showCost && byKey.some((k) => k.costCents !== undefined);
  const maxVenta = Math.max(1, ...byKey.map((k) => k.saleCents));

  return (
    <div className="flex flex-col gap-4">
      <div className="overflow-hidden rounded-lg border border-line">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
          <h3 className="text-sm font-semibold">Consumo por día</h3>
          <Segmented<Medida>
            size="sm"
            value={medida}
            onChange={setMedida}
            label="Medida de la gráfica"
            options={[
              { key: 'importe', label: 'Importe' },
              { key: 'peticiones', label: 'Peticiones' },
            ]}
          />
        </div>
        {byDay.length === 0 ? (
          <p className="px-4 py-8 text-center text-xs text-subtle">No hay consumo de IA en este periodo.</p>
        ) : (
          <div className="p-3">
            <Suspense fallback={<Skeleton className="h-[13.75rem]" />}>
              <UsageBars
                title={medida === 'importe' ? `Importe por día (${data.currency})` : 'Peticiones por día'}
                points={puntos}
                color="var(--color-chart-1)"
                format={(v) => (medida === 'importe' ? money(v) : NUM.format(Math.round(v)))}
                labelFor={(t) => DIA.format(new Date(t))}
              />
            </Suspense>
          </div>
        )}
      </div>

      <div className="overflow-hidden rounded-lg border border-line">
        <div className="border-b border-line px-4 py-3">
          <h3 className="text-sm font-semibold">Consumo por clave</h3>
        </div>
        {byKey.length === 0 ? (
          <EmptyState compact icon={<KeyRound />} title="Sin consumo por clave" description="Cuando las claves de la cuenta hagan peticiones, aquí se verá cuánto consume cada una." />
        ) : (
          <div>
            <div className="hidden border-b border-line px-4 py-2 text-micro uppercase tracking-wide text-subtle md:flex">
              <span className="flex-1">Clave</span>
              <span className="w-24 text-right">Peticiones</span>
              {conCoste && <span className="w-28 text-right">Coste</span>}
              <span className="w-28 text-right">{conCoste ? 'Venta' : 'Importe'}</span>
            </div>
            {byKey.map((k, i) => (
              <div key={k.keyId || `sin-clave-${i}`} className={cx('flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3', i > 0 && 'border-t border-line')}>
                <div className="min-w-0 flex-1 basis-full md:basis-auto">
                  <p className={cx('break-words text-sm', k.keyId ? 'font-medium' : 'text-sub')}>{k.name}</p>
                  <div className="mt-1 h-1 max-w-[13.75rem] overflow-hidden rounded-full bg-surface2" aria-hidden>
                    <div className="h-full rounded-full bg-sub" style={{ width: `${Math.max(k.saleCents > 0 ? 3 : 0, (k.saleCents / maxVenta) * 100)}%` }} />
                  </div>
                </div>
                <span className="tnum text-sm md:w-24 md:text-right">
                  <span className="text-xs text-subtle md:hidden">Peticiones </span>
                  {NUM.format(k.requests)}
                </span>
                {conCoste && (
                  <span className="tnum text-sm md:w-28 md:text-right">
                    <span className="text-xs text-subtle md:hidden">Coste </span>
                    {money(k.costCents ?? 0)}
                  </span>
                )}
                <span className="tnum text-sm font-medium md:w-28 md:text-right">
                  <span className="text-xs font-normal text-subtle md:hidden">{conCoste ? 'Venta ' : 'Importe '}</span>
                  {money(k.saleCents)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
