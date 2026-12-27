import { ChevronDown } from 'lucide-react';
import { cx } from '../../utils';

/* Ajustes en filas: a la izquierda qué es y a la derecha su control, agrupadas bajo un título corto. */

export function Grupo({ titulo, children }: { titulo: string; children: React.ReactNode }) {
  return (
    <div role="group" aria-label={titulo} className="border-t border-line first:border-t-0">
      <h3 className="px-4 pb-0.5 pt-3.5 text-xs font-semibold text-acc-soft">{titulo}</h3>
      <div className="divide-y divide-line">{children}</div>
    </div>
  );
}

export function Fila({ titulo, ayuda, error, children, apilada }: { titulo: string; ayuda?: React.ReactNode; error?: string | null; children: React.ReactNode; apilada?: boolean }) {
  return (
    <div className={cx('flex gap-x-4 gap-y-2 px-4 py-3', apilada ? 'flex-col sm:flex-row sm:items-center sm:justify-between' : 'items-center justify-between')}>
      <div className="min-w-0">
        <span className="block text-sm">{titulo}</span>
        {ayuda && <span className="mt-0.5 block text-xs leading-5 text-subtle">{ayuda}</span>}
        {error && (
          <span role="alert" className="mt-0.5 block text-xs text-err">
            {error}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

/** Un número corto con su unidad al lado. */
export function Dias({ etiqueta, valor, onChange, error, unidad = 'días' }: { etiqueta: string; valor: string; onChange: (v: string) => void; error?: boolean; unidad?: string }) {
  return (
    <>
      <input className="input tnum w-20 text-right" inputMode="numeric" aria-label={etiqueta} value={valor} onChange={(e) => onChange(e.target.value)} aria-invalid={error} />
      <span className="w-8 text-xs text-subtle">{unidad}</span>
    </>
  );
}

/** Un texto largo plegado: se ve su título y cómo empieza, y se abre a lo ancho para escribir. */
export function TextoPlegado({ titulo, ayuda, valor, onChange, vacio }: { titulo: string; ayuda?: string; valor: string; onChange: (v: string) => void; vacio: string }) {
  return (
    <details className="group animate-details">
      <summary className="tap flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-surface2">
        <span className="min-w-0 flex-1">
          <span className="block text-sm">{titulo}</span>
          <span className="mt-0.5 block truncate text-xs text-subtle">{valor.trim() || vacio}</span>
        </span>
        <ChevronDown size={14} aria-hidden className="shrink-0 text-subtle transition-transform duration-200 ease-out group-open:rotate-180" />
      </summary>
      <div className="details-body px-4 pb-4">
        {ayuda && <p className="mb-2 text-xs leading-5 text-subtle">{ayuda}</p>}
        <textarea className="input max-h-[60vh] min-h-40 leading-6 [field-sizing:content]" aria-label={titulo} value={valor} onChange={(e) => onChange(e.target.value)} />
      </div>
    </details>
  );
}
