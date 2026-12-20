import { cx } from '../utils';

/**
 * Medidor de cuota: barra que enfrenta lo asignado con el techo del workspace.
 * El relleno se tiñe según lo lleno que está (violeta sereno → ámbar → rojo al
 * superarse) y anima su anchura, así un «live resize» del techo se ve moverse.
 * Es el elemento de firma de la gestión de cuentas.
 */
export function QuotaMeter({
  label,
  icon,
  used,
  ceiling,
  format = (n) => String(n),
  inheriting,
  hint,
  usedLabel,
}: {
  label: string;
  icon?: React.ReactNode;
  used: number;
  ceiling: number;
  format?: (n: number) => string;
  inheriting?: boolean;
  hint?: React.ReactNode;
  /** Qué es la cifra de la izquierda cuando no es obvio (p. ej. «reservado»). */
  usedLabel?: string;
}) {
  const ratio = ceiling > 0 ? used / ceiling : used > 0 ? 1.5 : 0;
  const over = used > ceiling + 1e-9;
  const pct = Math.max(used > 0 ? 3 : 0, Math.min(100, ratio * 100));
  // El consumo normal es un dato, no una alarma ni una marca: va en neutro y
  // solo se tiñe cuando se acerca al techo o lo pasa.
  const tone = over ? 'err' : ratio >= 0.9 ? 'warn' : 'neutral';
  const fill = tone === 'err' ? 'bg-err' : tone === 'warn' ? 'bg-warn' : 'bg-sub';

  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <span className="flex items-center gap-1.5 text-sm font-medium text-sub">
          {icon && <span className="text-subtle [&>svg]:block">{icon}</span>}
          {label}
          {inheriting && (
            <span className="rounded-md border border-line px-1.5 py-px text-micro font-normal text-subtle">del plan</span>
          )}
        </span>
        <span className={cx('tnum text-sm', over ? 'font-semibold text-err' : 'text-txt')}>
          {format(used)}
          {usedLabel && <span className="text-xs text-subtle"> {usedLabel}</span>} <span className="text-subtle">/ {format(ceiling)}</span>
        </span>
      </div>
      <div className="relative h-2.5 overflow-hidden rounded-full bg-surface2 shadow-[inset_0_1px_2px_rgb(var(--color-sombra)/0.35)]">
        <div
          className={cx('h-full w-full origin-left rounded-full transition-transform duration-500 ease-out', fill, over && 'quota-over')}
          style={{ transform: `scaleX(${Math.min(1, Math.max(0, pct / 100))})` }}
        />
      </div>
      {over && <p className="mt-1 text-xs text-err">{`Asignación por encima del límite · ${format(used - ceiling)} de exceso`}</p>}
      {hint && <p className="mt-1 text-xs text-subtle">{hint}</p>}
    </div>
  );
}

/** Medidor compacto para las tarjetas del listado (sin etiquetas largas). */
export function MiniMeter({ label, used, ceiling, format = (n) => String(n) }: { label: string; used: number; ceiling: number; format?: (n: number) => string }) {
  const ratio = ceiling > 0 ? used / ceiling : used > 0 ? 1.5 : 0;
  const over = used > ceiling + 1e-9;
  const pct = Math.max(used > 0 ? 4 : 0, Math.min(100, ratio * 100));
  const fill = over ? 'bg-err' : ratio >= 0.9 ? 'bg-warn' : 'bg-acc';
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="eyebrow text-subtle">{label}</span>
        <span className={cx('tnum text-xs', over ? 'text-err' : 'text-sub')}>
          {format(used)}<span className="text-subtle">/{format(ceiling)}</span>
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-surface2">
        <div className={cx('h-full w-full origin-left rounded-full transition-transform duration-500 ease-out', fill)} style={{ transform: `scaleX(${Math.min(1, Math.max(0, pct / 100))})` }} />
      </div>
    </div>
  );
}
