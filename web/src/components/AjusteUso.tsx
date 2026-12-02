import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { Button, EmptyState, ErrorState, Skeleton, StatusBadge } from './ui';
import { Ajuste, AjusteEstado, AjusteVeredicto } from '../types';
import { cx, fmtMoney, Tone } from '../utils';
import { fmtCapacidad, fmtNum } from './formatoCuota';

/**
 * Ajuste según uso: el consumo real de los últimos días frente a la cuota.
 *
 * Lo ven el administrador y el propietario de la cuenta; la sugerencia de plan
 * solo llega al administrador (el servidor se la quita al propietario), y es
 * el único que puede llevarla al formulario de cuota.
 */

const CAMPO: Record<Ajuste['dimensiones'][number]['campo'], string> = { cpu: 'CPU', memory: 'Memoria', disk: 'Disco' };

const ESTADO: Record<AjusteEstado, { label: string; tone: Tone }> = {
  justo: { label: 'Al límite', tone: 'warn' },
  holgado: { label: 'Holgado', tone: 'neutral' },
  bien: { label: 'Adecuado', tone: 'ok' },
  sin_datos: { label: 'Sin datos', tone: 'neutral' },
};

const VEREDICTO: Record<AjusteVeredicto, { label: string; tone: Tone }> = {
  ampliar: { label: 'Cuota insuficiente', tone: 'warn' },
  reducir: { label: 'Cuota holgada', tone: 'neutral' },
  bien: { label: 'Cuota adecuada', tone: 'ok' },
  sin_datos: { label: 'Sin datos suficientes', tone: 'neutral' },
};

const PUNTO: Record<Tone, string> = { ok: 'bg-ok', warn: 'bg-warn', err: 'bg-err', info: 'bg-acc-soft', neutral: 'bg-subtle' };

type Dimension = Ajuste['dimensiones'][number];

const valor = (d: Dimension, n: number) => (d.campo === 'cpu' ? fmtNum(n) : fmtCapacidad(n));

export function AjusteUso({
  workspaceId,
  isAdmin,
  onElegirPlan,
}: {
  workspaceId: string;
  isAdmin: boolean;
  /** Lleva el plan sugerido al selector del formulario de cuota (sin guardar). */
  onElegirPlan?: (planId: string, nombre: string) => void;
}) {
  const ajuste = useQuery({
    queryKey: ['ws-ajuste', workspaceId],
    queryFn: () => api.get<Ajuste>(`/workspaces/${workspaceId}/ajuste`),
    staleTime: 60_000,
  });
  const a = ajuste.data;
  const sinNada = a && a.horasConDatos === 0;

  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3 sm:px-5">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Ajuste según uso</h2>
          <p className="mt-0.5 text-xs leading-5 text-subtle">
            {a ? `Pico de consumo de los últimos ${a.dias} días frente a la cuota.` : 'Pico de consumo reciente frente a la cuota.'}
          </p>
        </div>
        {a && !sinNada && <StatusBadge pill tone={VEREDICTO[a.veredicto].tone} label={VEREDICTO[a.veredicto].label} dot={false} />}
      </div>

      {ajuste.isLoading ? (
        <div className="flex flex-col gap-2.5 p-4 sm:p-5" aria-busy="true">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="mt-2 h-28 w-full" />
        </div>
      ) : ajuste.isError ? (
        <ErrorState
          compact
          title="No se ha podido cargar el ajuste según uso"
          error={ajuste.error}
          onRetry={() => ajuste.refetch()}
          retrying={ajuste.isFetching}
        />
      ) : !a || sinNada ? (
        <EmptyState
          compact
          title="Todavía no hay datos de consumo"
          description="La comparación con la cuota estará disponible cuando el monitor reúna al menos 72 horas de datos."
        />
      ) : (
        <div className="flex flex-col gap-4 p-4 sm:p-5">
          <p className="text-sm leading-5 text-txt">{a.mensaje}</p>
          {!a.suficiente && (
            <p className="text-xs leading-5 text-subtle">
              Hay {a.horasConDatos} horas de datos. La valoración es provisional hasta reunir 72 horas.
            </p>
          )}

          <div className="overflow-hidden rounded-lg border border-line">
            <table className="w-full table-fixed text-left text-xs">
              <caption className="sr-only">Cuota, reserva y pico real por recurso</caption>
              <thead className="bg-surface2 text-subtle">
                <tr>
                  <td className="w-[27%] px-3 py-1.5" />
                  {a.dimensiones.map((d) => (
                    <th key={d.campo} scope="col" className="px-2 py-1.5 text-right font-medium sm:px-3">
                      {CAMPO[d.campo]}
                      {d.campo === 'cpu' && <span className="block text-micro font-normal">núcleos</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="tnum">
                <tr className="border-t border-line/60">
                  <th scope="row" className="px-3 py-1.5 font-normal text-sub">Cuota</th>
                  {a.dimensiones.map((d) => (
                    <td key={d.campo} className="px-2 py-1.5 text-right text-txt sm:px-3">{valor(d, d.cuota)}</td>
                  ))}
                </tr>
                <tr className="border-t border-line/60">
                  <th scope="row" className="px-3 py-1.5 font-normal text-sub">Reservado</th>
                  {a.dimensiones.map((d) => (
                    <td key={d.campo} className="px-2 py-1.5 text-right text-sub sm:px-3">{valor(d, d.reservado)}</td>
                  ))}
                </tr>
                <tr className="border-t border-line/60">
                  <th scope="row" className="px-3 py-1.5 font-normal text-sub">Pico real</th>
                  {a.dimensiones.map((d) => (
                    <td key={d.campo} className="px-2 py-1.5 text-right text-txt sm:px-3">{d.estado === 'sin_datos' ? 'Sin datos' : valor(d, d.pico)}</td>
                  ))}
                </tr>
                <tr className="border-t border-line/60">
                  <th scope="row" className="px-3 py-2 align-top font-normal text-sub">Uso del pico</th>
                  {a.dimensiones.map((d) => {
                    const e = ESTADO[d.estado];
                    return (
                      <td key={d.campo} className="px-2 py-2 text-right align-top sm:px-3">
                        <span className="block font-semibold text-txt">{d.estado === 'sin_datos' ? 'Sin datos' : `${d.usoPct} %`}</span>
                        {d.estado !== 'sin_datos' && (
                          <span className="ml-auto mt-1 block h-1 w-full max-w-[72px] overflow-hidden rounded-full bg-surface2" aria-hidden>
                            <span
                              className={cx('block h-full w-full origin-left rounded-full', e.tone === 'warn' ? 'bg-warn' : 'bg-sub')}
                              style={{ transform: `scaleX(${Math.min(1, Math.max(0, d.usoPct / 100))})` }}
                            />
                          </span>
                        )}
                        {/* Más pequeño que un StatusBadge: en el móvil la columna mide
                            unos 70px y «Adecuado» con su punto se salía de ella. */}
                        <span className="mt-1 flex items-center justify-end gap-1 text-micro text-sub">
                          <span aria-hidden className={cx('h-1.5 w-1.5 shrink-0 rounded-full', PUNTO[e.tone])} />
                          {e.label}
                        </span>
                      </td>
                    );
                  })}
                </tr>
              </tbody>
            </table>
          </div>
          <p className="text-xs leading-5 text-subtle">
            «Reservado» es lo que tienen asignado los servicios con límite; «Pico real», el máximo por hora del consumo de todos ellos.
          </p>

          {isAdmin && a.sugerencia && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-bg px-3.5 py-3">
              <div className="min-w-0 flex-1 basis-60">
                <p className="text-sm font-medium text-txt">Plan sugerido: {a.sugerencia.nombre}</p>
                <p className="mt-0.5 text-xs leading-5 text-sub">{a.sugerencia.motivo}</p>
                <p className="tnum mt-1 text-xs text-sub">
                  {fmtMoney(a.sugerencia.mensualCents, a.sugerencia.moneda)} al mes,{' '}
                  {a.sugerencia.diferenciaCents === 0
                    ? 'el mismo precio que el plan actual'
                    : `${a.sugerencia.diferenciaCents > 0 ? '+' : '−'}${fmtMoney(Math.abs(a.sugerencia.diferenciaCents), a.sugerencia.moneda)} al mes respecto al plan actual`}
                  , sin IVA.
                </p>
              </div>
              {onElegirPlan && (
                <Button size="sm" variant="secondary" onClick={() => onElegirPlan(a.sugerencia!.planId, a.sugerencia!.nombre)}>
                  Seleccionar este plan
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
