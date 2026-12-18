import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import { api } from '../api';
import { EmptyState, ErrorState, PageHeader, Skeleton } from '../components/ui';
import { AiUsageByModel, DateRangeFields, useDateRange } from '../components/ai/AiUsageTable';
import { AiUsageSummary } from '../aitypes';
import { cx, fmtMoney } from '../utils';

/**
 * «Consumo de IA» (Negocio): lo que han consumido las cuentas a través del
 * gateway, por modelo y por cuenta, con el coste del proveedor, la venta y el
 * margen del periodo elegido.
 */
export default function AiUsagePage() {
  const range = useDateRange();
  const q = useQuery({
    queryKey: ['ai-usage', range.from, range.to],
    queryFn: () => api.get<AiUsageSummary>(`/ai/usage?from=${range.from}&to=${range.to}`),
  });
  const d = q.data;
  const money = (c: number) => fmtMoney(c, d?.currency ?? 'EUR');

  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        eyebrow="Negocio"
        title="Consumo de IA"
        description="Peticiones, coste del proveedor, venta y margen del gateway de IA, por modelo y por cuenta."
        actions={<DateRangeFields range={range} />}
        className="mb-6"
      />

      {q.isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : q.isError || !d ? (
        <div className="card">
          <ErrorState title="No se ha podido cargar el consumo de IA" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
        </div>
      ) : d.totals.requests === 0 ? (
        <div className="card">
          <EmptyState icon={<Sparkles size={18} />} title="No hay consumo de IA en este periodo" description="Las peticiones de las claves de IA de las cuentas aparecerán aquí con su coste y su venta." />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Kpi label="Peticiones" value={new Intl.NumberFormat('es-ES').format(d.totals.requests)} />
            <Kpi label="Coste del proveedor" value={money(d.totals.costCents)} />
            <Kpi label="Venta" value={money(d.totals.saleCents)} />
            <Kpi label="Margen" value={money(d.totals.saleCents - d.totals.costCents)} tone="ok" />
          </div>

          <section className="card mt-5 overflow-hidden">
            <h2 className="border-b border-line px-4 py-3 text-base font-semibold">Por modelo</h2>
            <AiUsageByModel data={d} />
          </section>

          <section className="card mt-5 overflow-hidden">
            <h2 className="border-b border-line px-4 py-3 text-base font-semibold">Por cuenta</h2>
            {(d.byWorkspace ?? []).map((w, i) => (
              <div key={w.workspaceId} className={cx('flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3', i > 0 && 'border-t border-line')}>
                <Link to={`/workspaces/${w.workspaceId}`} className="min-w-0 flex-1 basis-full truncate text-sm font-medium text-acc-soft hover:underline sm:basis-auto">{w.name}</Link>
                <span className="tnum text-xs text-subtle">{new Intl.NumberFormat('es-ES').format(w.requests)} peticiones</span>
                <span className="tnum text-sm">Coste {money(w.costCents)}</span>
                <span className="tnum text-sm font-medium">Venta {money(w.saleCents)}</span>
              </div>
            ))}
          </section>
          <p className="mt-3 text-xs text-subtle">
            La venta de los modelos cobrados por catálogo es una estimación con el primer tramo del producto; la factura usa los medidores. Los modelos cobrados por coste y margen se facturan con una línea por modelo.
          </p>
        </>
      )}
    </div>
  );
}

function Kpi({ label, value, tone }: { label: string; value: string; tone?: 'ok' }) {
  return (
    <div className="card p-4">
      <p className="text-xs text-subtle">{label}</p>
      <p className={cx('mt-1 tnum text-2xl font-semibold leading-none', tone === 'ok' ? 'text-ok' : 'text-txt')}>{value}</p>
    </div>
  );
}
