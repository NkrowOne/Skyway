import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Building2, Search } from 'lucide-react';
import { cx, fmtMoney } from '../../utils';
import { Button, Chip, EmptyState, ErrorState, Segmented, Skeleton } from '../ui';
import { ClienteContable, normalizar, rutaContabilidad } from './contabilidad';
import { useResumen } from './datos';
import { ENLACE_BOTON } from './Seccion';

type Orden = 'facturado' | 'pendiente';

const REJILLA = 'lg:grid-cols-[minmax(0,1fr)_128px_128px_128px_112px] lg:gap-x-4';

function FilaCliente({ c, principal }: { c: ClienteContable; principal: string }) {
  const dinero = (cents: number) => fmtMoney(cents, c.currency);
  const pendiente = c.pending ?? Math.max(0, c.invoiced - c.paid);
  const vencido = c.overdue ?? 0;
  const pct = c.invoiced > 0 ? Math.max(0, Math.min(100, Math.round((c.paid / c.invoiced) * 100))) : 0;
  const facturas = c.count ?? 0;
  return (
    <div className={cx('grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 px-4 py-3 lg:items-center', REJILLA)}>
      <div className="min-w-0">
        <p className="flex min-w-0 items-center gap-2">
          <Link to={`/workspaces/${c.workspaceId}`} className="truncate text-sm font-medium text-txt underline-offset-2 hover:underline">
            {c.name}
          </Link>
          {c.currency !== principal && (
            <Chip size="sm" tone="neutral">
              {c.currency}
            </Chip>
          )}
        </p>
        <div className="mt-1.5 flex items-center gap-2">
          {/* Cuánto de lo facturado está ya cobrado: la barra entera es lo facturado. */}
          <div className="h-1 w-24 shrink-0 overflow-hidden rounded-full bg-surface3" role="img" aria-label={`Cobrado el ${pct} % del importe facturado`}>
            <div className="h-full rounded-full bg-ok" style={{ width: `${pct}%` }} />
          </div>
          <span className="truncate text-xs text-subtle tnum">
            {pct} % cobrado · {facturas === 1 ? '1 factura' : `${facturas} facturas`}
          </span>
        </div>
      </div>

      <p className="whitespace-nowrap text-right text-sm font-semibold text-txt tnum">
        <span className="sr-only">Facturado: </span>
        {dinero(c.invoiced)}
      </p>

      <p className="text-xs text-sub tnum max-lg:col-span-2 lg:text-right lg:text-sm">
        <span className="text-subtle lg:sr-only">Cobrado </span>
        {dinero(c.paid)}
        <span className="lg:hidden">
          <span className="text-subtle"> · Pendiente </span>
          {dinero(pendiente)}
          {vencido > 0 && <span className="text-err"> · Vencido {dinero(vencido)}</span>}
        </span>
      </p>

      <div className="hidden text-right lg:block">
        <p className={cx('text-sm tnum', pendiente > 0 ? 'text-txt' : 'text-subtle')}>{dinero(pendiente)}</p>
        {vencido > 0 && <p className="text-xs text-err tnum">{dinero(vencido)} vencido</p>}
      </div>

      <div className="max-lg:col-span-2 max-lg:mt-1 lg:text-right">
        <Link to={rutaContabilidad('facturas', { params: { q: c.name } })} className={ENLACE_BOTON}>
          Ver facturas
        </Link>
      </div>
    </div>
  );
}

/**
 * Facturación por cliente: cuánto se le ha facturado, cuánto ha pagado y
 * cuánto debe. Sale del resumen, que ya lo trae calculado por cuenta y moneda.
 */
export function ClientesTab() {
  const resumen = useResumen();
  const [texto, setTexto] = useState('');
  const [orden, setOrden] = useState<Orden>('facturado');
  const principal = resumen.data?.currency ?? 'EUR';

  const clientes = useMemo(() => {
    const q = normalizar(texto);
    const pendienteDe = (c: ClienteContable) => c.pending ?? c.invoiced - c.paid;
    return (resumen.data?.byClient ?? [])
      .filter((c) => !q || normalizar(c.name).includes(q))
      .sort((a, b) =>
        orden === 'pendiente'
          ? (b.overdue ?? 0) - (a.overdue ?? 0) || pendienteDe(b) - pendienteDe(a) || b.invoiced - a.invoiced
          : b.invoiced - a.invoiced,
      );
  }, [resumen.data, texto, orden]);
  const hayClientes = (resumen.data?.byClient ?? []).length > 0;

  return (
    <section className="card">
      <div className="flex flex-col gap-3 border-b border-line px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <Segmented<Orden>
          size="sm"
          label="Ordenar clientes"
          value={orden}
          onChange={setOrden}
          options={[
            { key: 'facturado', label: 'Más facturación' },
            { key: 'pendiente', label: 'Más pendiente de cobro' },
          ]}
          className="self-start"
        />
        <label className="relative block w-full lg:w-72">
          <span className="sr-only">Buscar clientes</span>
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" aria-hidden />
          <input className="input pl-8" type="search" value={texto} onChange={(e) => setTexto(e.target.value)} placeholder="Nombre del cliente" />
        </label>
      </div>

      {resumen.isError ? (
        <ErrorState title="No se han podido cargar los clientes" error={resumen.error} onRetry={() => resumen.refetch()} retrying={resumen.isFetching} />
      ) : resumen.isLoading ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </div>
      ) : !hayClientes ? (
        <EmptyState
          icon={<Building2 />}
          title="Todavía no hay facturación por cliente"
          description="Cuando se emita la primera factura, cada cliente aparecerá aquí con sus importes facturado, cobrado y pendiente."
          action={
            <Link to="/workspaces" className={ENLACE_BOTON}>
              Ir a «Cuentas y clientes»
            </Link>
          }
        />
      ) : clientes.length === 0 ? (
        <EmptyState
          icon={<Building2 />}
          title="Ningún cliente coincide"
          description="Prueba con otro nombre."
          action={
            <Button variant="secondary" size="sm" onClick={() => setTexto('')}>
              Limpiar búsqueda
            </Button>
          }
        />
      ) : (
        <>
          <div className={cx('hidden border-b border-line px-4 py-2 eyebrow text-subtle lg:grid', REJILLA)} aria-hidden>
            <span>Cliente</span>
            <span className="text-right">Facturado</span>
            <span className="text-right">Cobrado</span>
            <span className="text-right">Pendiente</span>
            <span />
          </div>
          <div className="divide-y divide-line">
            {clientes.map((c) => (
              <FilaCliente key={`${c.workspaceId}-${c.currency}`} c={c} principal={principal} />
            ))}
          </div>
          <p className="border-t border-line px-4 py-3 text-xs text-subtle">
            Solo cuentan las facturas emitidas; los borradores y las anuladas quedan fuera. Los importes en otra moneda no se convierten.
          </p>
        </>
      )}
    </section>
  );
}
