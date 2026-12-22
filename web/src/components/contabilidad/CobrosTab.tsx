import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckCircle2 } from 'lucide-react';
import { cx, fmtMoney } from '../../utils';
import { Button, EmptyState, ErrorState, Segmented, Skeleton } from '../ui';
import { useAccionesFactura } from './AccionesFactura';
import { FacturaContable, ordenarCobros, rutaContabilidad } from './contabilidad';
import { useAutomatizacion, useFacturas, usePerfil } from './datos';
import { CabeceraFacturas, FilaFactura } from './FilaFactura';
import { ENLACE_BOTON, ENLACE_TEXTO } from './Seccion';

type Vista = 'todo' | 'vencidas';

function Cifra({ rotulo, importe, facturas, tone }: { rotulo: string; importe: string; facturas: number; tone?: 'err' }) {
  return (
    <div className="flex items-baseline justify-between gap-3 px-4 py-3 sm:block sm:py-4">
      <p className="text-xs text-subtle">{rotulo}</p>
      <div className="text-right sm:mt-1.5 sm:text-left">
        <p className={cx('text-lg font-semibold leading-none tnum sm:text-xl', tone === 'err' ? 'text-err' : 'text-txt')}>{importe}</p>
        <p className="mt-1 text-xs text-subtle tnum">{facturas === 1 ? '1 factura' : `${facturas} facturas`}</p>
      </div>
    </div>
  );
}

/**
 * Lo que está emitido y sin cobrar, por urgencia: primero lo vencido. Es la
 * lista de trabajo para reclamar pagos y marcar como pagado lo que ya entró.
 */
export function CobrosTab() {
  const [params, setParams] = useSearchParams();
  const vista: Vista = params.get('ver') === 'vencidas' ? 'vencidas' : 'todo';
  const facturas = useFacturas();
  const perfil = usePerfil();
  const automatizacion = useAutomatizacion();
  const acciones = useAccionesFactura();

  const pendientes = useMemo(() => ordenarCobros(facturas.data?.invoices ?? []), [facturas.data]);
  const vencidas = useMemo(() => pendientes.filter((f) => f.overdue), [pendientes]);
  const lista = vista === 'vencidas' ? vencidas : pendientes;

  // Las cifras de cabecera son de la moneda de la empresa: no se suman divisas.
  const moneda = (perfil.data?.profile.currency ?? pendientes[0]?.currency ?? 'EUR').toUpperCase();
  const deLaMoneda = (fs: FacturaContable[]) => fs.filter((f) => f.currency.toUpperCase() === moneda);
  const suma = (fs: FacturaContable[]) => fs.reduce((n, f) => n + (f.pending_cents ?? f.total_cents), 0);
  const pend = deLaMoneda(pendientes);
  const venc = deLaMoneda(vencidas);
  const hayOtrasMonedas = pend.length !== pendientes.length;
  const dinero = (cents: number) => fmtMoney(cents, moneda);

  const setVista = (v: Vista) => {
    const p = new URLSearchParams(params);
    if (v === 'vencidas') p.set('ver', 'vencidas');
    else p.delete('ver');
    setParams(p, { replace: true });
  };

  const plazo = perfil.data?.profile.paymentTermsDays;
  const auto = automatizacion.data?.automation;

  if (facturas.isError) {
    return (
      <section className="card">
        <ErrorState title="No se han podido cargar los cobros" error={facturas.error} onRetry={() => facturas.refetch()} retrying={facturas.isFetching} />
      </section>
    );
  }
  if (facturas.isLoading) {
    return (
      <div className="flex flex-col gap-5" aria-busy>
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <section className="card">
        <div className="grid divide-y divide-line sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          <Cifra rotulo="Pendiente de cobro" importe={dinero(suma(pend))} facturas={pend.length} />
          <Cifra rotulo="Vencido" importe={dinero(suma(venc))} facturas={venc.length} tone={venc.length > 0 ? 'err' : undefined} />
          <Cifra rotulo="Dentro de plazo" importe={dinero(suma(pend) - suma(venc))} facturas={pend.length - venc.length} />
        </div>
        {plazo != null && (
          <p className="border-t border-line px-4 py-2.5 text-xs leading-5 text-subtle">
            Las facturas vencen a los <span className="text-sub tnum">{plazo}</span> días de emitirse.
            {auto && (
              <>
                {' '}
                Sin cobro, el servicio se suspende a los <span className="text-sub tnum">{auto.dunningGraceDays}</span> días del vencimiento y la cuenta se cancela a los{' '}
                <span className="text-sub tnum">{auto.dunningCancelDays}</span>.
              </>
            )}{' '}
            <Link to={rutaContabilidad('ajustes', { ancla: 'impago' })} className={ENLACE_TEXTO}>
              Cambiar plazos
            </Link>
          </p>
        )}
        {hayOtrasMonedas && (
          <p className="border-t border-line px-4 py-2.5 text-xs leading-5 text-subtle">
            Las facturas en otras monedas aparecen en la lista, pero no se suman a estas cifras en {moneda}.
          </p>
        )}
      </section>

      <section className="card">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-txt">Facturas por cobrar</h2>
            <p className="mt-0.5 text-xs text-subtle">Ordenadas por vencimiento: las más urgentes, primero.</p>
          </div>
          <Segmented<Vista>
            size="sm"
            label="Filtro de facturas"
            value={vista}
            onChange={setVista}
            options={[
              { key: 'todo', label: 'Todo', badge: <span className="tnum text-subtle">{pendientes.length}</span> },
              { key: 'vencidas', label: 'Vencido', badge: <span className="tnum text-subtle">{vencidas.length}</span> },
            ]}
          />
        </div>

        {pendientes.length === 0 ? (
          <EmptyState
            icon={<CheckCircle2 />}
            title="No hay facturas pendientes de cobro"
            description="Las facturas emitidas aparecen aquí hasta que se marcan como pagadas."
            action={
              <Link to={rutaContabilidad('facturas')} className={ENLACE_BOTON}>
                Ver todas las facturas
              </Link>
            }
          />
        ) : lista.length === 0 ? (
          <EmptyState
            icon={<CheckCircle2 />}
            title="Ninguna factura vencida"
            description="Todos los cobros pendientes están dentro de plazo."
            action={
              <Button variant="secondary" size="sm" onClick={() => setVista('todo')}>
                Ver todos los pendientes
              </Button>
            }
          />
        ) : (
          <>
            <CabeceraFacturas />
            <div className={cx('divide-y divide-line transition-opacity', facturas.isFetching && 'opacity-80')}>
              {lista.map((inv) => (
                <FilaFactura key={inv.id} inv={inv} acciones={acciones} conTarjeta={!!perfil.data?.stripe.hasSecretKey} />
              ))}
            </div>
          </>
        )}
      </section>
      {acciones.dialogo}
    </div>
  );
}
