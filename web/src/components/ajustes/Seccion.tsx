import { useState } from 'react';
import { CheckCircle2, ChevronDown } from 'lucide-react';
import { cx } from '../../utils';
import { Chip } from '../ui';
import { useSinGuardar } from './PaginaPestanas';

/* Piezas de «Ajustes» y «Área de clientes»: la tarjeta de una sección, con su ancla, las etiquetas de su cabecera y lo que va plegado. */

export function OkPill({ label, dot }: { label: string; dot?: boolean }) {
  return (
    <Chip size="sm" tone="ok" dot={dot} icon={dot ? undefined : <CheckCircle2 size={10} aria-hidden />}>
      {label}
    </Chip>
  );
}

export function ErrPill({ label }: { label: string }) {
  return (
    <Chip size="sm" tone="err" dot>
      {label}
    </Chip>
  );
}

export function SettingsSection({
  id,
  icon,
  iconClass,
  title,
  description,
  aside,
  pending,
  children,
}: {
  /** Ancla para enlazar la sección desde otra pantalla (`/settings#github`). */
  id?: string;
  icon: React.ReactNode;
  iconClass: string;
  title: string;
  description: React.ReactNode;
  aside?: React.ReactNode;
  /**
   * Hay cambios en esta sección que esperan al botón «Guardar ajustes».
   *
   * En la página conviven secciones que guardan con la barra inferior y otras
   * de acción inmediata (App de GitHub, copias, liberar espacio). Sin esta
   * marca no se sabía cuál era cuál: se editaba un umbral y no pasaba nada.
   */
  pending?: boolean;
  children: React.ReactNode;
}) {
  useSinGuardar(!!pending);
  return (
    <section id={id} className="card scroll-mt-6 p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1 basis-60">
          {/* El icono anota el título a escala de texto; el tono aporta el matiz semántico. */}
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <span aria-hidden className={cx('[&>svg]:block', iconClass)}>
              {icon}
            </span>
            {title}
            {pending && (
              <span
                className="pulse-soft h-1.5 w-1.5 shrink-0 rounded-full bg-warn"
                title="Cambios pendientes de guardar"
                aria-label="Cambios pendientes de guardar"
                role="img"
              />
            )}
          </h2>
          <p className="mt-1 text-xs text-subtle">{description}</p>
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

/**
 * Lo que casi nunca se toca, plegado bajo su título. `abierto` lo abre y nunca lo cierra: al vaciar
 * un campo para escribir otro valor, el campo sigue a la vista y con el cursor.
 */
export function Plegado({ titulo, abierto, className, children }: { titulo: React.ReactNode; abierto?: boolean; className?: string; children: React.ReactNode }) {
  const [abrir, setAbrir] = useState(!!abierto);
  if (abierto && !abrir) setAbrir(true);
  return (
    <details className={cx('group animate-details', className)} open={abrir}>
      <summary className="tap flex cursor-pointer items-center gap-1.5 text-xs font-medium text-sub hover:text-txt">
        <ChevronDown size={12} aria-hidden className="shrink-0 transition-transform duration-200 ease-out group-open:rotate-180" />
        {titulo}
      </summary>
      <div className="details-body mt-2">{children}</div>
    </details>
  );
}

/** Los pasos para obtener una clave: a la vista mientras falta; con ella puesta, plegados, porque solo sirven para cambiarla. */
export function Pasos({ puesta, clave, children }: { puesta: boolean; clave: 'el token' | 'la clave'; children: React.ReactNode }) {
  const pasos = <ol className="list-decimal space-y-1 rounded-lg border border-line bg-bg py-3 pl-8 pr-3.5 text-xs leading-5 text-sub">{children}</ol>;
  return puesta ? <Plegado titulo={`Pasos para cambiar ${clave}`}>{pasos}</Plegado> : pasos;
}
