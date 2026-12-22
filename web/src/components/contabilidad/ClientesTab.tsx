import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Building2 } from 'lucide-react';
import { coincide } from '../../busqueda';
import { Columna, ordenarPor } from '../../orden';
import { cx, fmtMoney } from '../../utils';
import { BarraLista, Buscador, ColumnaOrden, SelectorOrden, useBusqueda, useOrden } from '../listas';
import { Button, Chip, EmptyState, ErrorState, Skeleton } from '../ui';
import { ClienteContable, rutaContabilidad } from './contabilidad';
import { useResumen } from './datos';
import { ENLACE_BOTON } from './Seccion';

const pendienteDe = (c: ClienteContable) => c.pending ?? Math.max(0, c.invoiced - c.paid);

const COLUMNAS: readonly Columna<ClienteContable>[] = [
  { clave: 'cliente', texto: 'Cliente', tipo: 'texto', valor: (c) => c.name },
  { clave: 'facturado', texto: 'Facturado', tipo: 'numero', valor: (c) => c.invoiced },
  { clave: 'cobrado', texto: 'Cobrado', tipo: 'numero', valor: (c) => c.paid },
  { clave: 'pendiente', texto: 'Pendiente', tipo: 'numero', valor: pendienteDe },
];

const REJILLA = 'lg:grid-cols-[minmax(0,1fr)_128px_128px_128px_112px] lg:gap-x-4';

function FilaCliente({ c, principal }: { c: ClienteContable; principal: string }) {
  const dinero = (cents: number) => fmtMoney(cents, c.currency);
  const pendiente = pendienteDe(c);
  const vencido = c.overdue ?? 0;
  const pct = c.invoiced > 0 ? Math.max(0, Math.min(100, Math.round((c.paid / c.invoiced) * 100))) : 0;
  const cuantas = c.count === 1 ? '1 factura' : `${c.count ?? 0} facturas`;
  const verFacturas = rutaContabilidad('facturas', { params: { q: c.name } });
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
            {pct} % cobrado<span className="max-lg:hidden"> · {cuantas}</span>
          </span>
        </div>
      </div>

      <p className="whitespace-nowrap text-right text-sm font-semibold text-txt tnum">
        <span className="sr-only">Facturado: </span>
        {dinero(c.invoiced)}
        <Link to={verFacturas} className="tap mt-1 block text-xs font-medium text-sub underline underline-offset-2 lg:hidden" aria-label={`Ver ${cuantas} de ${c.name}`}>
          {cuantas}
        </Link>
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

      <div className="hidden text-right lg:block">
        <Link to={verFacturas} className={ENLACE_BOTON}>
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
  const [texto, setTexto] = useBusqueda();
  const [orden, setOrden] = useOrden(COLUMNAS, 'facturado');
  const principal = resumen.data?.currency ?? 'EUR';

  const clientes = useMemo(() => ordenarPor((resumen.data?.byClient ?? []).filter((c) => coincide([c.name], texto)), orden), [resumen.data, texto, orden]);
  const hayClientes = (resumen.data?.byClient ?? []).length > 0;

  return (
    <section className="card">
      <BarraLista className="border-b border-line px-4 py-3">
        <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar clientes" marcador="Nombre del cliente" className="lg:mr-auto" />
        <SelectorOrden orden={orden} onChange={setOrden} conCabecera />
      </BarraLista>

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
          description="Aparecerá al emitir la primera factura."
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
          action={
            <Button variant="secondary" size="sm" onClick={() => setTexto('')}>
              Limpiar búsqueda
            </Button>
          }
        />
      ) : (
        <>
          <div className={cx('hidden border-b border-line px-4 py-2 eyebrow text-subtle lg:grid', REJILLA)}>
            {COLUMNAS.map((c, i) => (
              <ColumnaOrden key={c.clave} orden={orden} clave={c.clave} onChange={setOrden} className={i === 0 ? 'justify-self-start' : 'justify-self-end'} />
            ))}
            <span />
          </div>
          <div className="divide-y divide-line">
            {clientes.map((c) => (
              <FilaCliente key={`${c.workspaceId}-${c.currency}`} c={c} principal={principal} />
            ))}
          </div>
          <p className="border-t border-line px-4 py-3 text-xs text-subtle">
            Solo facturas emitidas. Los importes en otra moneda no se convierten.
          </p>
        </>
      )}
    </section>
  );
}
