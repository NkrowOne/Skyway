import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { DomainsConfig } from './types';

/**
 * Presencia con salida animada: mantiene el nodo montado `exitMs` tras cerrarse
 * para que la animación de despedida pueda verse. `closing` activa las clases
 * *-out. Con `prefers-reduced-motion` desmonta al instante.
 */
export function usePresence(open: boolean, exitMs = 200): { mounted: boolean; closing: boolean } {
  const [state, setState] = useState<'open' | 'closing' | 'closed'>(open ? 'open' : 'closed');
  useEffect(() => {
    if (open) {
      setState('open');
      return;
    }
    setState((prev) => {
      if (prev === 'closed') return prev;
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'closed' : 'closing';
    });
  }, [open]);
  useEffect(() => {
    if (state !== 'closing') return;
    const t = window.setTimeout(() => setState('closed'), exitMs);
    return () => window.clearTimeout(t);
  }, [state, exitMs]);
  return { mounted: state !== 'closed', closing: state === 'closing' };
}

/**
 * «Cerrojo de montaje»: pasa a true la primera vez que `active` es true y ya no
 * vuelve a false. Permite diferir la carga de un modal/panel pesado (React.lazy)
 * hasta su primera apertura SIN perder su animación de cierre: una vez montado
 * permanece montado, así que sus props open/close animan igual que antes.
 */
export function useLatch(active: boolean): boolean {
  const [latched, setLatched] = useState(active);
  useEffect(() => {
    if (active) setLatched(true);
  }, [active]);
  return latched;
}

/** true cuando la media query se cumple; se actualiza en vivo. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/**
 * Para una fila que se desliza en horizontal: desvanece el borde por el que
 * queda contenido y mantiene a la vista el elemento elegido (`elegido`, un
 * selector). Devuelve el estilo que lleva la fila.
 */
export function useDesborde(ref: React.RefObject<HTMLElement | null>, elegido?: string): React.CSSProperties | undefined {
  const [borde, setBorde] = useState('');
  const medir = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const izquierda = el.scrollLeft > 2;
    const derecha = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setBorde(`${izquierda ? 'i' : ''}${derecha ? 'd' : ''}`);
  }, [ref]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.addEventListener('scroll', medir, { passive: true });
    const observador = new ResizeObserver(medir);
    observador.observe(el);
    return () => {
      el.removeEventListener('scroll', medir);
      observador.disconnect();
    };
  }, [ref, medir]);

  // Sin lista de dependencias: el contenido cambia de ancho cuando llegan los
  // contadores, y ningún observador avisa de eso. Medir no pinta si no cambia.
  useEffect(medir);

  // Al entrar con un filtro en la dirección, el elegido puede quedar fuera de la vista.
  useEffect(() => {
    const el = ref.current;
    const dentro = elegido ? el?.querySelector<HTMLElement>(elegido) : null;
    if (!el || !dentro) return;
    const fin = dentro.offsetLeft + dentro.offsetWidth;
    if (dentro.offsetLeft < el.scrollLeft || fin > el.scrollLeft + el.clientWidth) el.scrollLeft = fin - el.clientWidth + 28;
  }, [ref, elegido]);

  if (!borde) return undefined;
  const mascara = `linear-gradient(to right, ${borde.includes('i') ? 'transparent, #000 28px' : '#000'}, ${borde.includes('d') ? '#000 calc(100% - 28px), transparent' : '#000'})`;
  return { maskImage: mascara, WebkitMaskImage: mascara };
}

/** Estado persistido en localStorage (JSON). */
export function useLocalStorage<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw !== null ? (JSON.parse(raw) as T) : initial;
    } catch {
      return initial;
    }
  });
  // Estable: quien lo meta en las dependencias de un efecto no debe verlo
  // cambiar en cada render.
  const set = useCallback(
    (v: T) => {
      setValue(v);
      try {
        localStorage.setItem(key, JSON.stringify(v));
      } catch {
        /* almacenamiento lleno o bloqueado: seguimos en memoria */
      }
    },
    [key],
  );
  return [value, set];
}

/**
 * El valor de hace `ms` milisegundos de quietud. Para consultas que se disparan
 * al escribir (una URL de repositorio, un directorio raíz): sin esto cada tecla
 * era una petición a GitHub que además llegaba tarde y pisaba a la buena.
 */
export function useDebounced<T>(value: T, ms = 500): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

/**
 * Conserva el último valor no nulo. Para los diálogos de confirmación: el
 * modal sigue montado 200 ms mientras se despide, y con el dato ya a null se
 * leía «Eliminar "null"» o se vaciaba el cuerpo a mitad de la animación.
 */
export function useLatched<T>(value: T | null | undefined): T | null {
  const ref = useRef<T | null>(value ?? null);
  if (value !== null && value !== undefined) ref.current = value;
  return ref.current;
}

/** true si el evento de teclado ocurre con el foco en un campo editable. */
export function isEditableTarget(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/** `GET /domains/config`: la comparten las tarjetas, la ficha del servicio y la página del proyecto. */
export const consultaDominios = {
  queryKey: ['domainsConfig'],
  queryFn: () => api.get<DomainsConfig>('/domains/config'),
  staleTime: 60_000,
};

/**
 * Dominio raíz de la plataforma, para aplicar la regla
 * del dominio principal (`dominioPrincipal` en dominios.ts), que deja el
 * subdominio generado al final. Es la misma consulta que la del editor de
 * dominios: todas las tarjetas comparten una sola petición. `enabled` evita
 * pedirla cuando no hay nada que ordenar (menos de dos dominios).
 */
export function useRootDomain(enabled = true): string | null {
  const config = useQuery({ ...consultaDominios, enabled });
  return config.data?.rootDomain ?? null;
}
