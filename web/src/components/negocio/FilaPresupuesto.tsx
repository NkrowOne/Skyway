import { Link } from 'react-router-dom';
import { QUOTE_STATUS_LABEL, QUOTE_STATUS_TONE, QuoteStatus, QuoteSummary, diasHasta, dinero, fecha } from '../../negocio';
import { cx, timeAgo } from '../../utils';
import { StatusBadge } from '../ui';

type ImportesResumen = Pick<QuoteSummary, 'onceTotalCents' | 'monthlyTotalCents' | 'monthlyFirstYearCents' | 'monthlyFromSecondYear' | 'yearlyTotalCents' | 'yearlyFromSecondYear' | 'currency'>;

/** Una renovación sustituye a la cuota del primer año. Mostrar ambas como sumandos infla el importe. */
export function Importes({ q, className }: { q: ImportesResumen; className?: string }) {
  const partes: { k: string; v: string; s: string; periodo?: string }[] = [];
  const desdeSegundo = 'desde el 2.º';
  if (q.onceTotalCents > 0 || (q.monthlyTotalCents === 0 && q.yearlyTotalCents === 0)) partes.push({ k: 'u', v: dinero(q.onceTotalCents, q.currency), s: '' });
  if (q.monthlyFirstYearCents != null && q.monthlyFirstYearCents > 0) {
    partes.push({ k: 'm1', v: dinero(q.monthlyFirstYearCents, q.currency), s: '/mes', periodo: 'el 1.er año' });
  }
  if (q.monthlyTotalCents > 0) {
    const aplazada = q.monthlyFromSecondYear || q.monthlyFirstYearCents != null;
    partes.push({ k: 'm', v: dinero(q.monthlyTotalCents, q.currency), s: '/mes', periodo: aplazada ? desdeSegundo : undefined });
  }
  if (q.yearlyTotalCents > 0) {
    partes.push({ k: 'a', v: dinero(q.yearlyTotalCents, q.currency), s: '/año', periodo: q.yearlyFromSecondYear ? desdeSegundo : undefined });
  }
  return (
    <span className={cx('flex flex-col items-end tnum', className)}>
      {partes.map((p, i) => (
        <span key={p.k} className={cx('whitespace-nowrap', i === 0 ? 'text-sm font-semibold text-txt' : 'text-xs text-sub')}>
          {i > 0 && !p.periodo && '+ '}
          {p.v}
          {p.s && <span className="text-subtle">{p.s}</span>}
          {/* En la misma línea que su importe: debajo, no se sabía de cuál era. */}
          {p.periodo && <span className="text-xs font-normal text-subtle"> {p.periodo}</span>}
        </span>
      ))}
    </span>
  );
}

const ABIERTOS: readonly QuoteStatus[] = ['sent', 'changes_requested'];

/** Hasta cuándo vale y, si espera respuesta, cuánto le queda. Cerrado, ya no dice nada. */
function Validez({ q }: { q: QuoteSummary }) {
  if (q.validUntil == null || !['draft', 'expired', ...ABIERTOS].includes(q.status)) return null;
  const dias = diasHasta(q.validUntil);
  const queda = ABIERTOS.includes(q.status) && dias >= 0 ? (dias === 0 ? 'Vence hoy' : dias === 1 ? 'Queda 1 día' : `Quedan ${dias} días`) : null;
  return (
    <>
      <span className="text-subtle lg:sr-only">Válido hasta </span>
      <span className="tnum text-sub">{fecha(q.validUntil)}</span>
      {queda && (
        <span className={cx('lg:block lg:text-xs', dias <= 3 ? 'text-warn' : 'text-subtle')}>
          <span className="lg:hidden"> · </span>
          {queda}
        </span>
      )}
    </>
  );
}

/** Lo que hay que saber además del estado: qué falta por hacer o si el cliente lo ha abierto. */
function detalleDe(q: QuoteSummary): { texto: string; aviso: boolean } | null {
  if (q.dirty) return { texto: 'Cambios sin enviar', aviso: true };
  if (q.status === 'accepted' && !q.paidAt) return { texto: q.awaitingPayment ? 'Servicios en espera del cobro' : 'Pendiente de cobro', aviso: true };
  if (!ABIERTOS.includes(q.status)) return null;
  if (q.viewedAt) return { texto: `Visto ${timeAgo(q.viewedAt)}`, aviso: false };
  return q.sentAt ? { texto: 'Sin abrir', aviso: false } : null;
}

/** Columnas de la lista en el ordenador; la cabecera y cada fila usan la misma rejilla. */
export const REJILLA_PRESUPUESTOS = 'lg:grid-cols-[minmax(0,1fr)_8rem_12.25rem_7.75rem_8.25rem] lg:gap-x-4';

/**
 * Un presupuesto en una lista: columnas en el ordenador y, en el móvil, quién y
 * cuánto primero. En la ficha de una cuenta el cliente sobra y manda el título.
 */
export function QuoteRow({ q, showCustomer = true }: { q: QuoteSummary; showCustomer?: boolean }) {
  const detalle = detalleDe(q);
  const cliente = q.workspaceName && q.workspaceName !== q.customerName ? `${q.customerName} · ${q.workspaceName}` : q.customerName;
  // En el móvil, el plazo solo sale cuando apremia.
  const apremia = ABIERTOS.includes(q.status) && q.validUntil != null && diasHasta(q.validUntil) <= 7;
  return (
    <Link
      to={`/quotes/${q.id}`}
      className={cx(
        'grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-4 py-3 text-sm transition-colors duration-[--dur-1] hover:bg-surface2/60 focus-visible:bg-surface2/60 focus-visible:outline-offset-[-2px] lg:min-h-[3.75rem] lg:items-center lg:py-2',
        REJILLA_PRESUPUESTOS,
      )}
    >
      <div className="min-w-0">
        <p className="truncate text-base font-medium text-txt" title={showCustomer ? cliente : q.title}>
          {showCustomer ? cliente : q.title}
        </p>
        {showCustomer && <p className="truncate text-xs text-subtle">{q.title}</p>}
      </div>
      <Importes q={q} className="lg:order-last" />
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-subtle max-lg:col-span-2 lg:hidden">
        <span className="tnum">{q.number}</span>
        <StatusBadge tone={QUOTE_STATUS_TONE[q.status]} label={QUOTE_STATUS_LABEL[q.status]} />
        {detalle && <span className={detalle.aviso ? 'text-warn' : undefined}>{detalle.texto}</span>}
      </p>
      <div className="min-w-0 max-lg:hidden">
        <p className="tnum truncate text-xs text-sub">{q.number}</p>
        <p className="tnum text-xs text-subtle">{fecha(q.createdAt)}</p>
      </div>
      <div className="flex min-w-0 flex-col items-start max-lg:hidden">
        <StatusBadge tone={QUOTE_STATUS_TONE[q.status]} label={QUOTE_STATUS_LABEL[q.status]} />
        {detalle && <p className={cx('max-w-full truncate text-xs', detalle.aviso ? 'text-warn' : 'text-subtle')}>{detalle.texto}</p>}
      </div>
      <div className={cx('max-lg:col-span-2 max-lg:text-xs', !apremia && 'max-lg:hidden')}>
        <Validez q={q} />
      </div>
    </Link>
  );
}
