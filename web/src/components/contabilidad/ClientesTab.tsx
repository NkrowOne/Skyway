import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Building2 } from 'lucide-react';
import { coincide } from '../../busqueda';
import { Columna, ordenarPor } from '../../orden';
import { cx, fmtMoney } from '../../utils';
import { BarraLista, Buscador, CabeceraLista, ColumnaOrden, SelectorOrden, useBusqueda, useOrden } from '../listas';
import { Button, Chip, EmptyState, ErrorState, Skeleton, StatusBadge } from '../ui';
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

const REJILLA = 'lg:grid-cols-[minmax(0,1fr)_8.25rem_8.25rem_9.25rem] lg:gap-x-4';

function FilaCliente({ c, principal }: { c: ClienteContable; principal: string }) {
  const dinero = (cents: number) => fmtMoney(cents, c.currency);
  const pendiente = pendienteDe(c);
  const vencido = c.overdue ?? 0;
  const cuantas = c.count === 1 ? '1 factura' : `${c.count ?? 0} facturas`;
  return (
    <div className={cx('grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 px-4 py-3 lg:min-h-[3.75rem] lg:items-center lg:py-2', REJILLA)}>
      <div className="min-w-0 max-lg:contents">
        <p className="flex min-w-0 items-center gap-2">
          <Link to={`/workspaces/${c.workspaceId}`} className="truncate text-base font-medium text-txt underline-offset-2 hover:underline">
            {c.name}
          </Link>
          {c.currency !== principal && (
            <Chip size="sm" tone="neutral">
              {c.currency}
            </Chip>
          )}
        </p>
        <Link
          to={rutaContabilidad('facturas', { params: { q: c.name } })}
          className="tap block w-fit text-xs max-lg:order-1 text-subtle underline-offset-2 transition-colors hover:text-txt hover:underline max-lg:underline max-lg:decoration-line2"
          aria-label={`Ver ${cuantas} de ${c.name}`}
        >
          {cuantas}
        </Link>
      </div>

      <p className="whitespace-nowrap text-right text-sm font-semibold text-txt tnum">
        <span className="sr-only">Facturado: </span>
        {dinero(c.invoiced)}
      </p>

      {/* En el móvil, una sola cosa: lo que falta por cobrar, sin repetir el importe si es el de arriba. */}
      <p className="flex items-center justify-end gap-1.5 text-right text-xs tnum text-subtle max-lg:order-2 lg:hidden">
        {pendiente !== 0 && pendiente !== c.invoiced && dinero(pendiente)}
        <StatusBadge size="sm" tone={pendiente === 0 ? 'ok' : vencido > 0 ? 'err' : 'info'} label={pendiente === 0 ? 'Cobrado' : vencido > 0 ? 'Vencido' : 'Pendiente'} />
      </p>

      <p className={cx('text-right text-sm tnum max-lg:hidden', c.paid > 0 ? 'text-sub' : 'text-subtle')}>
        <span className="sr-only">Cobrado: </span>
        {dinero(c.paid)}
      </p>

      <div className="hidden text-right tnum lg:block">
        <p className={cx('text-sm', pendiente > 0 ? 'text-txt' : 'text-subtle')}>{dinero(pendiente)}</p>
        {vencido > 0 && <StatusBadge size="sm" tone="err" label={vencido === pendiente ? 'Vencido' : `${dinero(vencido)} vencido`} />}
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
          <CabeceraLista rejilla={REJILLA}>
            {COLUMNAS.map((c, i) => (
              <ColumnaOrden key={c.clave} orden={orden} clave={c.clave} onChange={setOrden} className={i === 0 ? 'justify-self-start' : 'justify-self-end'} />
            ))}
          </CabeceraLista>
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
