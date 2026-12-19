import { useEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Button, ErrorState, Skeleton, StatusBadge } from '../ui';
import { Tone, cx } from '../../utils';
import { destinoAncla } from './contabilidad';

/*
 * Piezas que comparten las pestañas de «Contabilidad»: la tarjeta de una
 * sección con su ancla, su pie de guardado, su estado de carga o de error y el
 * índice que salta entre secciones.
 */

const BASE_ENLACE_BOTON =
  'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-surface2 font-semibold text-txt transition-colors duration-[--dur-1] hover:border-line2 hover:bg-surface3';

/** Enlace con aspecto de botón secundario pequeño: para las acciones que llevan a otra pantalla. */
export const ENLACE_BOTON = `${BASE_ENLACE_BOTON} h-8 px-3 text-xs`;

/** El mismo, a la altura de un botón normal: para la cabecera de la página. */
export const ENLACE_BOTON_MD = `${BASE_ENLACE_BOTON} h-9 px-3.5 text-sm`;

/** Enlace de texto dentro de una frase. */
export const ENLACE_TEXTO = 'tap font-medium text-acc-soft underline-offset-2 hover:underline';

export function Seccion({
  id,
  titulo,
  descripcion,
  estado,
  children,
}: {
  /** Ancla de la sección: `/accounting?tab=ajustes#<id>` lleva hasta ella. */
  id: string;
  titulo: string;
  descripcion?: React.ReactNode;
  /** Cápsula de la cabecera: dice de un vistazo si la sección está completa. */
  estado?: { tone: Tone; label: string } | null;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="card scroll-mt-6">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5 border-b border-line px-4 py-3 sm:px-5">
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="text-base font-semibold text-txt">{titulo}</h2>
          {descripcion && <p className="mt-0.5 max-w-2xl text-xs leading-5 text-subtle">{descripcion}</p>}
        </div>
        {estado && <StatusBadge pill tone={estado.tone} label={estado.label} className="mt-0.5" />}
      </div>
      {children}
    </section>
  );
}

/** Cuerpo de una sección con el relleno y la separación de todos los formularios. */
export function Cuerpo({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cx('flex flex-col gap-3.5 p-4 sm:p-5', className)}>{children}</div>;
}

/**
 * Lo que se ve mientras los datos de una sección no han llegado: un hueco
 * mientras carga y, si la petición falla, el error con «Reintentar». Nunca el
 * formulario vacío, que invitaría a guardar encima de lo que hay.
 */
export function Carga({
  listo,
  consulta,
  alto = 'h-32',
  children,
}: {
  listo: boolean;
  consulta: { isError: boolean; error: unknown; isFetching: boolean; refetch: () => unknown };
  alto?: string;
  children: React.ReactNode;
}) {
  if (listo) return <>{children}</>;
  if (consulta.isError) {
    return (
      <ErrorState
        compact
        title="No se han podido cargar estos ajustes"
        error={consulta.error}
        onRetry={() => consulta.refetch()}
        retrying={consulta.isFetching}
      />
    );
  }
  return (
    <div className="p-4 sm:p-5" aria-busy>
      <Skeleton className={cx('w-full', alto)} />
    </div>
  );
}

/**
 * Pie de una sección que se guarda: a la izquierda, una nota corta; a la
 * derecha, «Descartar» (solo si hay cambios) y «Guardar», que se enciende
 * cuando hay algo que guardar.
 */
export function PieGuardar({
  sucio,
  guardando,
  guardado,
  invalido,
  onGuardar,
  onDescartar,
  nota,
  extra,
}: {
  sucio: boolean;
  guardando: boolean;
  guardado?: boolean;
  invalido?: boolean;
  onGuardar: () => void;
  onDescartar: () => void;
  nota?: React.ReactNode;
  /** Acción secundaria junto a «Guardar» (por ejemplo, «Probar conexión»). */
  extra?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 border-t border-line px-4 py-3 sm:px-5">
      <p className="min-w-0 flex-1 basis-56 text-xs leading-5 text-subtle">{nota}</p>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {extra}
        {sucio && !guardando && (
          <Button variant="ghost" size="sm" onClick={onDescartar}>
            Descartar
          </Button>
        )}
        <Button size="sm" onClick={onGuardar} loading={guardando} success={guardado} disabled={!sucio || invalido}>
          Guardar
        </Button>
      </div>
    </div>
  );
}

/**
 * Lleva la vista a la sección del ancla. En una SPA el navegador intenta el
 * salto antes de que React haya pintado y se queda arriba, así que se hace a
 * mano: al entrar, otra vez cuando llegan los datos (las secciones de encima
 * cambian de alto y el destino se movería) y cada vez que se pulsa el índice.
 */
export function useAncla(lista: boolean): void {
  const { hash, key } = useLocation();
  const primera = useRef(true);
  useEffect(() => {
    if (!hash) return;
    const id = destinoAncla(hash)?.id ?? decodeURIComponent(hash.slice(1));
    const destino = document.getElementById(id);
    if (!destino) return;
    const sinMovimiento = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // El primer salto va sin animación: quien llega con un enlace quiere estar ya ahí.
    destino.scrollIntoView({ block: 'start', behavior: primera.current || !lista || sinMovimiento ? 'auto' : 'smooth' });
    if (lista) primera.current = false;
  }, [hash, key, lista]);
}

/**
 * Índice de secciones: columna fija a la izquierda en escritorio y fila de
 * pastillas desplazable en el móvil. Los enlaces conservan `?tab=` y solo
 * cambian el ancla, así que cada sección tiene una dirección que se puede copiar.
 */
export function Indice({
  secciones,
  pendientes,
  etiqueta,
}: {
  secciones: readonly { id: string; label: string }[];
  /** Secciones a las que les falta algo: llevan un punto de aviso. */
  pendientes?: Partial<Record<string, boolean>>;
  etiqueta: string;
}) {
  const { search, hash } = useLocation();
  const actual = destinoAncla(hash)?.id;
  return (
    <nav
      aria-label={etiqueta}
      className="-mx-4 mb-4 flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none] sm:-mx-6 sm:px-6 lg:sticky lg:top-6 lg:mx-0 lg:mb-0 lg:flex-col lg:gap-0.5 lg:overflow-visible lg:px-0"
    >
      {secciones.map((s) => (
        <Link
          key={s.id}
          to={{ search, hash: `#${s.id}` }}
          replace
          aria-current={actual === s.id ? 'true' : undefined}
          className={cx(
            'flex shrink-0 items-center gap-2 whitespace-nowrap text-xs transition-colors duration-[--dur-1] lg:text-sm',
            'rounded-full border px-3 py-1.5 lg:rounded-lg lg:border-transparent lg:px-2.5',
            actual === s.id ? 'border-line2 bg-surface2 font-semibold text-txt' : 'border-line text-sub hover:bg-surface2/60 hover:text-txt',
          )}
        >
          <span className="min-w-0 lg:flex-1 lg:truncate">{s.label}</span>
          {pendientes?.[s.id] && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" role="img" aria-label="Hay campos por completar" />}
        </Link>
      ))}
    </nav>
  );
}

/** Índice a la izquierda y secciones a la derecha; en el móvil, el índice encima. */
export function ConIndice({ indice, children }: { indice: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="lg:grid lg:grid-cols-[208px_minmax(0,1fr)] lg:items-start lg:gap-8">
      {indice}
      <div className="flex min-w-0 flex-col gap-5">{children}</div>
    </div>
  );
}
