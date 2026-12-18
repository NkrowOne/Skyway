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

export function QuoteRow({ q, showCustomer = true }: { q: QuoteSummary; showCustomer?: boolean }) {
  return (
    <Link
      to={`/quotes/${q.id}`}
      className="flex flex-col gap-2 px-4 py-3 transition-colors hover:bg-surface2/60 focus-visible:bg-surface2/60 sm:flex-row sm:items-center sm:gap-4"
    >
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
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
        <p className="mt-1 truncate text-sm font-medium text-txt">{q.title}</p>
        {showCustomer && (
          <p className="truncate text-xs text-sub">
            {q.customerName}
            {q.workspaceName && q.workspaceName !== q.customerName ? ` · ${q.workspaceName}` : ''}
          </p>
        )}
      </div>
      <div className="flex items-end justify-between gap-4 text-xs sm:contents">
        <div className="flex flex-col gap-0.5 sm:w-44">
          <span className="text-subtle">Válido hasta</span>
          <Validez q={q} />
          {q.viewedAt ? (
            <span className="flex items-center gap-1 text-subtle" title={`Visto ${timeAgo(q.viewedAt)}`}>
              <Eye size={11} aria-hidden /> Visto {timeAgo(q.viewedAt)}
            </span>
          ) : q.sentAt ? (
            <span className="text-subtle">Sin abrir</span>
          ) : null}
        </div>
        <Importes q={q} className="sm:w-36" />
      </div>
    </Link>
  );
}
