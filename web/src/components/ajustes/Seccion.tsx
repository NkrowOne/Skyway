import { CheckCircle2 } from 'lucide-react';
import { cx } from '../../utils';
import { Chip } from '../ui';

/* Piezas de la página de «Ajustes»: la tarjeta de una sección, con su ancla, y las etiquetas de su cabecera. */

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
  return (
    <section id={id} className="card scroll-mt-6 p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2.5">
        <div>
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
