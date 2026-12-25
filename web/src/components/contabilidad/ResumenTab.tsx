import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle, AlertTriangle, CheckCircle2, ChevronRight, Circle, FileText } from 'lucide-react';
import { cx, fmtMoney } from '../../utils';
import { RevenueBars } from '../BillingCharts';
import { ErrorState, Skeleton, StatusBadge } from '../ui';
import { ResumenContable, Tarea, paraHacer, rutaContabilidad } from './contabilidad';
import { useAutomatizacion, useCorreo, usePerfil, useResumen } from './datos';
import { ENLACE_BOTON, ENLACE_TEXTO } from './Seccion';

const etiquetaMes = (t: number) => new Date(t).toLocaleDateString('es', { month: 'short' });

/** «Diciembre de 2026»: el mes al que se refieren las cifras de arriba del extracto. */
function nombreMes(t: number): string {
  const texto = new Date(t).toLocaleDateString('es', { month: 'long', year: 'numeric' });
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}

const ICONO_TAREA: Record<Tarea['tone'], React.ReactNode> = {
  err: <AlertCircle size={16} className="mt-0.5 shrink-0 text-err" aria-label="Urgente" />,
  warn: <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warn" aria-label="Falta por configurar" />,
  info: <FileText size={16} className="mt-0.5 shrink-0 text-info" aria-label="Pendiente" />,
};

/** Lo que hay que hacer hoy, cada cosa con el enlace que lleva a hacerla. */
function ParaHacer({ tareas, cargando, className }: { tareas: Tarea[]; cargando: boolean; className?: string }) {
  return (
    <section className={cx('card', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <h2 className="text-base font-semibold text-txt">Para hacer</h2>
        {!cargando && (
          <StatusBadge
            pill
            tone={tareas.length === 0 ? 'ok' : tareas.some((t) => t.tone === 'err') ? 'err' : 'warn'}
            label={tareas.length === 0 ? 'Sin pendientes' : tareas.length === 1 ? '1 pendiente' : `${tareas.length} pendientes`}
          />
        )}
      </div>
      {cargando ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : tareas.length === 0 ? (
        <div className="flex items-start gap-2.5 px-4 py-5">
          <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-ok" aria-hidden />
          <p className="min-w-0 text-sm text-sub">
            No hay facturas vencidas ni borradores por emitir, y los datos para facturar y cobrar están completos.
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-line">
          {tareas.map((t) => (
            <li key={t.key} className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="flex min-w-0 items-start gap-2.5">
                {ICONO_TAREA[t.tone]}
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-txt">{t.titulo}</span>
                  <span className="block text-xs leading-5 text-subtle">{t.detalle}</span>
                </span>
              </div>
              <Link to={t.to} className={cx(ENLACE_BOTON, 'ml-[26px] self-start sm:ml-0 sm:self-center')}>
                {t.accion}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function LineaExtracto({ to, rotulo, facturas, importe, tone }: { to: string; rotulo: string; facturas: number; importe: string; tone?: 'err' }) {
  return (
    <Link to={to} className="group flex items-center justify-between gap-3 px-4 py-2.5 transition-colors duration-[--dur-1] hover:bg-surface2/60 focus-visible:bg-surface2/60">
      <span className="min-w-0 text-sm text-sub">
        {rotulo} <span className="text-subtle tnum">· {facturas}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        <span className={cx('text-sm font-semibold tnum', tone === 'err' ? 'text-err' : 'text-txt')}>{importe}</span>
        <ChevronRight size={14} className="text-subtle transition-colors group-hover:text-txt" aria-hidden />
      </span>
    </Link>
  );
}

/**
 * Las cifras del mes y lo que queda por cobrar, como un extracto: dos importes
 * del mes arriba y, debajo, tres líneas que llevan a la lista donde se resuelven.
 */
function Extracto({ resumen, dinero, className }: { resumen?: ResumenContable; dinero: (cents: number) => string; className?: string }) {
  const t = resumen?.totals;
  return (
    <section className={cx('card', className)} aria-label="Cifras del mes y pendiente de cobro">
      {!t ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <>
          <div className="px-4 pb-4 pt-3.5">
            <p className="eyebrow text-subtle">{nombreMes(resumen.monthStart ?? Date.now())}</p>
            <dl className="mt-3 grid grid-cols-2 gap-3">
              <div className="min-w-0">
                <dt className="text-xs text-subtle">Facturado</dt>
                <dd className="mt-1 truncate text-xl font-semibold leading-none text-txt tnum">{dinero(t.monthInvoiced ?? 0)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-subtle">Cobrado</dt>
                <dd className="mt-1 truncate text-xl font-semibold leading-none text-txt tnum">{dinero(t.monthPaid ?? 0)}</dd>
              </div>
            </dl>
          </div>
          <div className="divide-y divide-line border-t border-line">
            <LineaExtracto to={rutaContabilidad('cobros')} rotulo="Pendiente de cobro" facturas={t.pendingCount ?? 0} importe={dinero(t.pending)} />
            <LineaExtracto
              to={rutaContabilidad('cobros', { params: { ver: 'vencidas' } })}
              rotulo="Vencido"
              facturas={t.overdueCount ?? 0}
              importe={dinero(t.overdue ?? 0)}
              tone={(t.overdueCount ?? 0) > 0 ? 'err' : undefined}
            />
            {(t.refundCount ?? 0) > 0 && (
              <LineaExtracto to={rutaContabilidad('facturas', { params: { estado: 'issued' } })} rotulo="Pendiente de devolución" facturas={t.refundCount ?? 0} importe={dinero(t.refund ?? 0)} />
            )}
            <LineaExtracto
              to={rutaContabilidad('facturas', { params: { estado: 'draft' } })}
              rotulo="Borradores por emitir"
              facturas={t.draftCount ?? 0}
              importe={dinero(t.draft)}
            />
          </div>
          <p className="border-t border-line px-4 py-3 text-xs leading-5 text-subtle">
            Desde la primera factura: <span className="text-sub tnum">{dinero(t.invoiced)}</span> facturados y{' '}
            <span className="text-sub tnum">{dinero(t.paid)}</span> cobrados.
          </p>
        </>
      )}
    </section>
  );
}

function LineaAutomatica({ activa, children }: { activa: boolean; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2.5">
      {activa ? <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-ok" aria-label="Activado" /> : <Circle size={15} className="mt-0.5 shrink-0 text-subtle" aria-label="Desactivado" />}
      <span className={cx('min-w-0 text-sm', activa ? 'text-txt' : 'text-subtle')}>{children}</span>
    </li>
  );
}

/** Qué hace Skyway sin intervención: se ve de un vistazo y se cambia en «Ajustes». */
function Automatico({ className }: { className?: string }) {
  const q = useAutomatizacion();
  const a = q.data?.automation;
  return (
    <section className={cx('card', className)}>
      <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
        <h2 className="text-base font-semibold text-txt">Automatización</h2>
        <Link to={rutaContabilidad('ajustes', { ancla: 'automatizacion' })} className={cx(ENLACE_TEXTO, 'text-xs')}>
          Cambiar
        </Link>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se ha podido cargar la automatización" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !a ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-20 w-full" />
        </div>
      ) : (
        <div className="px-4 py-3.5">
          <ul className="flex flex-col gap-2">
            <LineaAutomatica activa={a.autoGenerate}>Genera el borrador de cada ciclo</LineaAutomatica>
            <LineaAutomatica activa={a.autoGenerate && a.autoIssue}>Emite las facturas sin revisión</LineaAutomatica>
            <LineaAutomatica activa={a.emailOnIssue}>Envía cada factura al cliente al emitirla</LineaAutomatica>
            <LineaAutomatica activa={a.emailOnPaid}>Confirma al cliente cada pago recibido</LineaAutomatica>
            <LineaAutomatica activa={a.emailOnOverdue}>Avisa al cliente por correo si no paga</LineaAutomatica>
            <LineaAutomatica activa={a.emailOnRenewal}>Recuerda al cliente cada renovación anual</LineaAutomatica>
            <LineaAutomatica activa={a.cardRenewal}>Cobra las renovaciones con la tarjeta guardada</LineaAutomatica>
            <LineaAutomatica activa={a.monthlyAutopay}>Cobra la cuota mensual con la tarjeta guardada{a.directDebit ? ' o por domiciliación' : ''}</LineaAutomatica>
            <LineaAutomatica activa={a.emailOnMailboxFull}>Avisa al cliente cuando un buzón está casi lleno</LineaAutomatica>
          </ul>
          <p className="mt-3 text-xs leading-5 text-subtle">
            Impago: suspensión a los <span className="text-sub tnum">{a.dunningGraceDays}</span> días del vencimiento y cancelación a los{' '}
            <span className="text-sub tnum">{a.dunningCancelDays}</span>.
          </p>
        </div>
      )}
    </section>
  );
}

/**
 * Resumen: primero lo que hay que hacer hoy y, al lado, las cifras del mes.
 * Debajo, la evolución de los últimos doce meses.
 */
export function ResumenTab() {
  const resumen = useResumen();
  const perfil = usePerfil();
  const correo = useCorreo();
  const s = resumen.data;
  const moneda = s?.currency ?? 'EUR';
  const tareas = useMemo(
    () => paraHacer({ resumen: s, perfil: perfil.data, correo: correo.data, dinero: (c) => fmtMoney(c, moneda) }),
    [s, perfil.data, correo.data, moneda],
  );

  if (resumen.isError) {
    return (
      <section className="card">
        <ErrorState title="No se ha podido cargar el resumen de contabilidad" error={resumen.error} onRetry={() => resumen.refetch()} retrying={resumen.isFetching} />
      </section>
    );
  }

  const dinero = (c: number) => fmtMoney(c, moneda);
  const otras = (s?.byCurrency ?? []).filter((b) => b.currency !== moneda);

  return (
    // En el móvil las dos columnas se deshacen y cada bloque toma su turno:
    // tareas, cifras, gráfica y automatización.
    <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(0,1fr)_340px] lg:items-start">
      <div className="contents lg:flex lg:min-w-0 lg:flex-col lg:gap-5">
        <ParaHacer tareas={tareas} cargando={resumen.isLoading || perfil.isLoading} className="order-1" />

        <div className="order-3 min-w-0">
          {!s ? (
            <Skeleton className="h-[268px] w-full" />
          ) : (
            <>
              <RevenueBars points={s.series} format={dinero} labelFor={etiquetaMes} />
              <p className="mt-2 px-1 text-xs leading-5 text-subtle">
                Últimos 12 meses. Cada factura cuenta en el mes en que empieza el periodo que factura; los borradores y las anuladas no se incluyen.
              </p>
            </>
          )}
        </div>

        {/* Los importes no se suman entre divisas: lo de arriba es la moneda de
            la empresa y el resto se desglosa aparte. */}
        {otras.length > 0 && (
          <section className="card order-4">
            <div className="border-b border-line px-4 py-3">
              <h2 className="text-base font-semibold text-txt">Otras monedas</h2>
              <p className="mt-0.5 text-xs text-subtle">No se suman a las cifras en {moneda}: cada moneda se contabiliza por separado.</p>
            </div>
            <ul className="divide-y divide-line">
              {otras.map((b) => (
                <li key={b.currency} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2.5">
                  <span className="text-sm font-medium text-txt">{b.currency}</span>
                  <span className="text-xs text-sub tnum">
                    {fmtMoney(b.invoiced, b.currency)} facturados · {fmtMoney(b.paid, b.currency)} cobrados · {fmtMoney(b.pending, b.currency)} pendientes
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      <div className="contents lg:flex lg:flex-col lg:gap-5">
        <Extracto resumen={s} dinero={dinero} className="order-2" />
        <Automatico className="order-5" />
      </div>
    </div>
  );
}
