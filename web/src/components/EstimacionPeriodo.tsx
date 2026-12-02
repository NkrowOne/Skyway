import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { EmptyState, ErrorState, Skeleton } from './ui';
import { Estimacion } from '../types';
import { cx, fmtDate, fmtMoney } from '../utils';
import { fmtNum } from './formatoCuota';

/**
 * Factura estimada del periodo en curso.
 *
 * La calcula el servidor con el mismo motor que la factura real, así que lo que
 * se enseña aquí es lo que se facturará si nada cambia. Para el propietario es
 * la respuesta a «cuánto llevo y por qué»: cada línea trae su cálculo.
 */

const DIA = 86_400_000;

/** Importe con signo explícito para las retenciones: restan del total. */
const menos = (cents: number, moneda: string) => (cents === 0 ? fmtMoney(0, moneda) : `−${fmtMoney(Math.abs(cents), moneda)}`);

export function EstimacionPeriodo({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const estimacion = useQuery({
    queryKey: ['ws-estimacion', workspaceId],
    queryFn: () => api.get<Estimacion>(`/workspaces/${workspaceId}/estimacion`),
    staleTime: 60_000,
  });
  const e = estimacion.data;

  return (
    <section className="card overflow-hidden">
      <div className="border-b border-line px-4 py-3 sm:px-5">
        <h2 className="text-base font-semibold">{isAdmin ? 'Este periodo' : 'Lo que llevas este mes y por qué'}</h2>
        <p className="mt-0.5 text-xs leading-5 text-subtle">
          {isAdmin
            ? 'Factura estimada del periodo en curso, calculada igual que la factura real.'
            : 'Importe acumulado en el periodo en curso, con el cálculo de cada concepto. La factura definitiva se emite al cierre.'}
        </p>
      </div>

      {estimacion.isLoading ? (
        <div className="flex flex-col gap-3 p-4 sm:p-5" aria-busy="true">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-1.5 w-full rounded-full" />
          <div className="grid grid-cols-2 gap-3">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
          <Skeleton className="h-20 w-full" />
        </div>
      ) : estimacion.isError || !e ? (
        <ErrorState
          compact
          title="No se ha podido cargar la estimación del periodo"
          error={estimacion.error}
          onRetry={() => estimacion.refetch()}
          retrying={estimacion.isFetching}
        />
      ) : (
        <Contenido e={e} isAdmin={isAdmin} />
      )}
    </section>
  );
}

function Contenido({ e, isAdmin }: { e: Estimacion; isAdmin: boolean }) {
  const { inicio, fin, ahora, transcurridoPct } = e.periodo;
  // `fin` es el corte del siguiente periodo (exclusivo): el último día servido
  // es el anterior, y es el que hay que leer como «hasta el».
  const totalDias = Math.max(1, Math.round((fin - inicio) / DIA));
  const dia = Math.min(totalDias, Math.max(1, Math.floor((ahora - inicio) / DIA) + 1));
  const m = e.moneda;
  const conIrpf = e.irpfCents !== 0 || e.previsto.irpfCents !== 0;
  const conDescuentoEnLineas = e.lineas.some((l) => l.tipo === 'discount');

  return (
    <div>
      <div className="px-4 pt-4 sm:px-5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
          <p className="text-sub">
            Del {fmtDate(inicio)} al {fmtDate(fin - 1)}
          </p>
          <p className="tnum text-sub">
            Día {dia} de {totalDias}
          </p>
        </div>
        <div
          className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface2"
          role="progressbar"
          aria-label="Periodo transcurrido"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(transcurridoPct)}
        >
          <div className="h-full w-full origin-left rounded-full bg-sub" style={{ transform: `scaleX(${Math.min(1, Math.max(0, transcurridoPct / 100))})` }} />
        </div>
      </div>

      {e.error ? (
        <ErrorState compact title="No se puede estimar la factura de este periodo" error={e.error} />
      ) : e.vacio ? (
        <EmptyState
          compact
          title="No hay nada que facturar en este periodo"
          description={
            isAdmin
              ? 'Los cargos del plan, de los servicios contratados y del consumo se mostrarán aquí en cuanto existan.'
              : 'Tu cuenta no tiene cargos en el periodo en curso. Si se producen, se mostrarán aquí.'
          }
        />
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-3 px-4 py-4 sm:px-5">
            <div className="rounded-lg border border-line bg-bg px-3 py-2.5">
              <dt className="text-xs text-subtle">Hasta hoy</dt>
              <dd className="tnum mt-1 text-xl font-semibold leading-none text-txt">{fmtMoney(e.totalCents, m)}</dd>
              <dd className="mt-1 text-micro text-subtle">IVA incluido</dd>
            </div>
            <div className="rounded-lg border border-line bg-bg px-3 py-2.5">
              <dt className="text-xs text-subtle">Previsión al cierre</dt>
              <dd className="tnum mt-1 text-xl font-semibold leading-none text-txt">{fmtMoney(e.previsto.totalCents, m)}</dd>
              <dd className="mt-1 text-micro text-subtle">IVA incluido</dd>
            </div>
          </dl>

          <div className="overflow-x-auto border-t border-line">
            <table className="w-full min-w-[320px] text-left text-xs">
              <caption className="sr-only">Conceptos del periodo, con el importe hasta hoy y el previsto al cierre</caption>
              <thead className="bg-surface2 text-subtle">
                <tr>
                  <th scope="col" className="px-4 py-1.5 font-medium sm:px-5">Concepto</th>
                  <th scope="col" className="whitespace-nowrap px-2 py-1.5 text-right font-medium">Hasta hoy</th>
                  <th scope="col" className="whitespace-nowrap py-1.5 pl-2 pr-4 text-right font-medium sm:pr-5">Al cierre</th>
                </tr>
              </thead>
              <tbody className="tnum">
                {e.lineas.map((l, i) => (
                  <tr key={i} className="border-t border-line/60 align-top">
                    <th scope="row" className="px-4 py-2 font-normal sm:px-5">
                      <span className="block text-sm text-txt">{l.concepto}</span>
                      {l.explicacion && <span className="mt-0.5 block leading-4 text-subtle">{l.explicacion}</span>}
                    </th>
                    <td className="whitespace-nowrap px-2 py-2 text-right text-sm text-sub">{fmtMoney(l.importeCents, m)}</td>
                    <td className="whitespace-nowrap py-2 pl-2 pr-4 text-right text-sm text-txt sm:pr-5">{fmtMoney(l.previstoCents, m)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="tnum text-sm">
                <Total label="Base imponible" hoy={fmtMoney(e.subtotalCents, m)} cierre={fmtMoney(e.previsto.subtotalCents, m)} primera />
                <Total label="IVA" hoy={fmtMoney(e.ivaCents, m)} cierre={fmtMoney(e.previsto.ivaCents, m)} />
                {conIrpf && <Total label="Retención IRPF" hoy={menos(e.irpfCents, m)} cierre={menos(e.previsto.irpfCents, m)} />}
                <Total label="Total" hoy={fmtMoney(e.totalCents, m)} cierre={fmtMoney(e.previsto.totalCents, m)} fuerte />
              </tfoot>
            </table>
          </div>

          <div className="flex flex-col gap-1 border-t border-line px-4 py-3 text-xs leading-5 text-subtle sm:px-5">
            {e.descuentoPct > 0 && !conDescuentoEnLineas && <p>Los importes incluyen un descuento comercial del {fmtNum(e.descuentoPct)} %.</p>}
            <p>
              La previsión al cierre extrapola el consumo al ritmo actual; los importes fijos no cambian.
              {isAdmin ? ' La factura real puede variar si cambian el plan, los servicios o el consumo.' : ' El importe final puede variar si cambia tu consumo o tu plan.'}
            </p>
          </div>
        </>
      )}
    </div>
  );
}

function Total({ label, hoy, cierre, fuerte, primera }: { label: string; hoy: string; cierre: string; fuerte?: boolean; primera?: boolean }) {
  return (
    <tr className={cx(primera ? 'border-t border-line' : fuerte && 'border-t border-line', fuerte ? 'font-semibold text-txt' : 'text-sub')}>
      <th scope="row" className={cx('px-4 sm:px-5', fuerte ? 'py-2 font-semibold' : 'py-1 font-normal')}>
        {label}
      </th>
      <td className={cx('whitespace-nowrap px-2 text-right', fuerte ? 'py-2' : 'py-1')}>{hoy}</td>
      <td className={cx('whitespace-nowrap pl-2 pr-4 text-right sm:pr-5', fuerte ? 'py-2' : 'py-1')}>{cierre}</td>
    </tr>
  );
}
