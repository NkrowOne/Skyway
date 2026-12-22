import { Link } from 'react-router-dom';
import { Eye } from 'lucide-react';
import { QUOTE_STATUS_LABEL, QUOTE_STATUS_TONE, QuoteSummary, diasHasta, dinero, fecha } from '../../negocio';
import { cx, timeAgo } from '../../utils';
import { Chip, StatusBadge } from '../ui';

/** Importes de un presupuesto: único, al mes y al año, solo los que tiene. */
export function Importes({ q, className }: { q: Pick<QuoteSummary, 'onceTotalCents' | 'monthlyTotalCents' | 'yearlyTotalCents' | 'currency'>; className?: string }) {
  const partes: { k: string; v: string; s: string }[] = [];
  if (q.onceTotalCents > 0 || (q.monthlyTotalCents === 0 && q.yearlyTotalCents === 0)) partes.push({ k: 'u', v: dinero(q.onceTotalCents, q.currency), s: '' });
  if (q.monthlyTotalCents > 0) partes.push({ k: 'm', v: dinero(q.monthlyTotalCents, q.currency), s: '/mes' });
  if (q.yearlyTotalCents > 0) partes.push({ k: 'a', v: dinero(q.yearlyTotalCents, q.currency), s: '/año' });
  return (
    <span className={cx('flex flex-col items-end tnum', className)}>
      {partes.map((p, i) => (
        <span key={p.k} className={cx('whitespace-nowrap', i === 0 ? 'text-sm font-semibold text-txt' : 'text-xs text-sub')}>
          {i > 0 && '+ '}
          {p.v}
          {p.s && <span className="text-subtle">{p.s}</span>}
        </span>
      ))}
    </span>
  );
}

/** Validez legible: fecha y, si está abierto, cuánto le queda. */
function Validez({ q }: { q: QuoteSummary }) {
  if (q.validUntil == null) return <span className="text-subtle">Sin fecha</span>;
  const abierto = q.status === 'sent' || q.status === 'changes_requested';
  const dias = diasHasta(q.validUntil);
  return (
    <span className={cx(abierto && dias <= 3 ? 'text-warn' : 'text-sub')}>
      {fecha(q.validUntil)}
      {abierto && dias >= 0 && <span className="text-subtle"> · {dias === 0 ? 'vence hoy' : dias === 1 ? 'queda 1 día' : `quedan ${dias} días`}</span>}
    </span>
  );
}

/**
 * Un presupuesto en una lista. En el móvil, el título y el importe van primero;
 * la validez y si lo ha abierto solo salen mientras espera respuesta.
 */
export function QuoteRow({ q, showCustomer = true }: { q: QuoteSummary; showCustomer?: boolean }) {
  const abierto = q.status === 'sent' || q.status === 'changes_requested';
  const visto = q.viewedAt ? `Visto ${timeAgo(q.viewedAt)}` : q.sentAt ? 'Sin abrir' : null;
  return (
    <Link
      to={`/quotes/${q.id}`}
      className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-4 py-3 transition-colors hover:bg-surface2/60 focus-visible:bg-surface2/60 focus-visible:outline-offset-[-2px] sm:flex sm:items-center sm:gap-4"
    >
      <div className="min-w-0 flex-1 max-sm:contents">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 max-sm:order-3 max-sm:col-span-2">
          <span className="font-mono text-xs text-subtle">{q.number}</span>
          <StatusBadge tone={QUOTE_STATUS_TONE[q.status]} label={QUOTE_STATUS_LABEL[q.status]} />
          {q.dirty && (
            <Chip size="sm" tone="warn" dot>
              Cambios sin enviar
            </Chip>
          )}
          {q.status === 'accepted' && !q.paidAt && (
            <Chip size="sm" tone="warn">
              {q.awaitingPayment ? 'Pendiente de cobro: servicios en espera' : 'Pendiente de cobro'}
            </Chip>
          )}
        </p>
        <div className="min-w-0 max-sm:order-1 sm:mt-1">
          <p className="truncate text-sm font-medium text-txt">{q.title}</p>
          {showCustomer && (
            <p className="truncate text-xs text-sub">
              {q.customerName}
              {q.workspaceName && q.workspaceName !== q.customerName ? ` · ${q.workspaceName}` : ''}
            </p>
          )}
        </div>
      </div>
      <div className={cx('text-xs max-sm:order-4 max-sm:col-span-2 sm:flex sm:w-44 sm:flex-col sm:gap-0.5', !abierto && 'max-sm:hidden')}>
        <span className="text-subtle">Válido hasta </span>
        <Validez q={q} />
        {visto && (
          <span className="text-subtle sm:flex sm:items-center sm:gap-1">
            <span className="sm:hidden"> · </span>
            {q.viewedAt && <Eye size={11} aria-hidden className="max-sm:hidden" />}
            {visto}
          </span>
        )}
      </div>
      <Importes q={q} className="max-sm:order-2 sm:w-36" />
    </Link>
  );
}
