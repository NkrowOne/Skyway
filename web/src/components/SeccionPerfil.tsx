/** Tarjeta de una sección de «Mi perfil»: título con icono, descripción y acción a la derecha. */
export function SeccionPerfil({
  icon,
  iconClass,
  title,
  description,
  aside,
  children,
}: {
  icon: React.ReactNode;
  iconClass: string;
  title: string;
  /** Opcional: un título que ya se explica solo no necesita subtítulo de relleno. */
  description?: React.ReactNode;
  aside?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="card p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2.5">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <span aria-hidden className={`[&>svg]:block ${iconClass}`}>
              {icon}
            </span>
            {title}
          </h2>
          {description && <p className="mt-1 text-xs text-subtle">{description}</p>}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}
