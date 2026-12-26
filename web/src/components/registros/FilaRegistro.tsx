import { memo, useCallback, useMemo } from 'react';
import { Copy, LocateFixed, X } from 'lucide-react';
import { copyToClipboard, cx } from '../../utils';
import { useToast } from '../ui';
import { markRanges } from './consulta';
import { Level, NF, ParsedRow, relativeTime, TimestampFormat, tsText } from './lineas';
import { VisibleRow } from './vista';

/** Lo que se pinta de cada línea: la fila, su bloque y su detalle. */

const FULL_FMT = new Intl.DateTimeFormat('es-ES', { dateStyle: 'full', timeStyle: 'long' });

/** Resalta todas las coincidencias de la búsqueda en la línea. */
function highlight(line: string, marks: readonly RegExp[]): React.ReactNode {
  if (!marks.length || !line) return line;
  const ranges = markRanges(line, marks);
  if (!ranges.length) return line;
  const out: React.ReactNode[] = [];
  let last = 0;
  ranges.forEach(([a, b], key) => {
    if (a > last) out.push(line.slice(last, a));
    out.push(
      <mark key={key} className="log-mark">
        {line.slice(a, b)}
      </mark>,
    );
    last = b;
  });
  if (last < line.length) out.push(line.slice(last));
  return out;
}

const LogRow = memo(function LogRow({
  id,
  n,
  row,
  tsFormat,
  tick,
  wrap,
  gutter,
  showTs,
  marks,
  selected,
}: {
  id: number;
  n: number;
  row: ParsedRow;
  tsFormat: TimestampFormat;
  /** Solo cambia con el formato relativo: obliga a repintar «hace 5 s». */
  tick: number;
  wrap: boolean;
  gutter: boolean;
  showTs: boolean;
  marks: readonly RegExp[];
  selected: boolean;
}) {
  void tick;
  const ts = showTs ? tsText(row, tsFormat) : '';
  return (
    <div
      data-id={id}
      className={cx(
        'log-row flex w-full items-baseline',
        row.lvl === 'err' && 'log-row-err',
        row.lvl === 'warn' && 'log-row-warn',
        selected && 'log-row-sel',
      )}
    >
      {gutter && <span className="log-gutter tnum select-none px-2 text-right text-xs tabular-nums">{n}</span>}
      {showTs && <span className={cx('log-ts tnum shrink-0 select-none px-2 text-xs', !ts && 'opacity-0')}>{ts || '00:00:00'}</span>}
      <span
        className={cx(
          'log-text min-w-0 flex-1 py-px pr-3',
          !gutter && !showTs ? 'pl-3' : 'pl-1',
          wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre',
        )}
      >
        {highlight(row.cleanText, marks)}
      </span>
    </div>
  );
});

/**
 * Un bloque de filas. Va en `memo` y recibe el mismo array mientras sus filas
 * no cambien: una ráfaga solo repinta el último bloque. Se registra para
 * medirse en cuanto se monta: su alto real sustituye a la estimación.
 */
export const LogChunk = memo(function LogChunk({
  chunkKey,
  rows,
  origin,
  tsFormat,
  tick,
  wrap,
  gutter,
  showTs,
  marks,
  selectedId,
  onMeasure,
}: {
  chunkKey: number;
  rows: VisibleRow[];
  origin: number;
  tsFormat: TimestampFormat;
  tick: number;
  wrap: boolean;
  gutter: boolean;
  showTs: boolean;
  marks: readonly RegExp[];
  /** Solo la del bloque que la contiene: así una selección no repinta los demás. */
  selectedId: number | null;
  onMeasure: (key: number, el: HTMLDivElement | null) => void;
}) {
  const refCb = useCallback((el: HTMLDivElement | null) => onMeasure(chunkKey, el), [chunkKey, onMeasure]);
  return (
    <div ref={refCb} className="log-chunk">
      {rows.map((v) => (
        <LogRow
          key={v.id}
          id={v.id}
          n={v.id - origin}
          row={v.row}
          tsFormat={tsFormat}
          tick={tick}
          wrap={wrap}
          gutter={gutter}
          showTs={showTs}
          marks={marks}
          selected={v.id === selectedId}
        />
      ))}
    </div>
  );
});

/** JSON legible si la línea es un objeto JSON (con o sin el prefijo de réplica `[rN]`). */
function prettyJson(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0 || start > 8 || !text.endsWith('}')) return null;
  try {
    const value: unknown = JSON.parse(text.slice(start));
    return value && typeof value === 'object' ? JSON.stringify(value, null, 2) : null;
  } catch {
    return null;
  }
}

const LEVEL_BADGE: Record<Level, { label: string; cls: string } | null> = {
  err: { label: 'Error', cls: 'bg-err/15 text-err' },
  warn: { label: 'Aviso', cls: 'bg-warn/15 text-warn' },
  plain: null,
};

export function LineDetail({
  n,
  row,
  canShowContext,
  onShowContext,
  onClose,
}: {
  n: number;
  row: ParsedRow;
  canShowContext: boolean;
  onShowContext: () => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const pretty = useMemo(() => prettyJson(row.cleanText), [row]);
  const badge = LEVEL_BADGE[row.lvl];
  const date = row.ts !== null ? new Date(row.ts) : null;

  const copy = (text: string, what: string) => {
    void copyToClipboard(text).then((ok) =>
      toast(ok ? `${what} copiado al portapapeles.` : 'No se ha podido copiar al portapapeles.', ok ? 'ok' : 'err'),
    );
  };

  return (
    <div
      className="log-sheet absolute inset-x-0 bottom-0 z-30 flex max-h-[72%] flex-col border-t border-line bg-surface font-sans shadow-modal"
      role="dialog"
      aria-label={`Detalle de la línea ${n}`}
    >
      <div className="flex items-start justify-between gap-2 border-b border-line px-3 py-2">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-xs font-semibold text-txt">
            {badge && <span className={cx('rounded px-1.5 py-0.5 text-micro font-semibold', badge.cls)}>{badge.label}</span>}
            <span>Línea {NF.format(n)}</span>
          </p>
          {date ? (
            <>
              <p className="mt-1 text-xs text-sub first-letter:uppercase">{FULL_FMT.format(date)}</p>
              <p className="mt-0.5 break-all font-mono text-micro text-subtle">
                {date.toISOString()} · {relativeTime(date.getTime())}
              </p>
            </>
          ) : (
            row.clock && <p className="mt-1 text-xs text-sub">Hora registrada: {row.clock}</p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="press -mr-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-subtle hover:bg-surface2 hover:text-txt sm:h-8 sm:w-8"
          title="Cerrar (Esc)"
          aria-label="Cerrar el detalle"
        >
          <X size={15} />
        </button>
      </div>
      <pre className="min-h-0 flex-1 select-text overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-[0.78125rem] leading-[1.6] text-txt">
        {pretty ?? (row.cleanText || ' ')}
      </pre>
      <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-3 py-2">
        <button
          type="button"
          onClick={() => copy(row.cleanText, 'Texto')}
          className="press flex h-9 items-center gap-1.5 rounded-lg border border-line bg-surface2/60 px-2.5 text-xs font-medium text-sub hover:text-txt sm:h-8"
        >
          <Copy size={13} aria-hidden /> Copiar línea
        </button>
        {pretty && (
          <button
            type="button"
            onClick={() => copy(pretty, 'JSON')}
            className="press flex h-9 items-center gap-1.5 rounded-lg border border-line bg-surface2/60 px-2.5 text-xs font-medium text-sub hover:text-txt sm:h-8"
          >
            <Copy size={13} aria-hidden /> Copiar JSON
          </button>
        )}
        {canShowContext && (
          <button
            type="button"
            onClick={onShowContext}
            className="press flex h-9 items-center gap-1.5 rounded-lg border border-acc/40 bg-acc/10 px-2.5 text-xs font-semibold text-acc-soft hover:bg-acc/15 sm:h-8"
            title="Restablecer los filtros y mostrar las líneas de alrededor"
          >
            <LocateFixed size={13} aria-hidden /> Ver en contexto
          </button>
        )}
      </div>
    </div>
  );
}
