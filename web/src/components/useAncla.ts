import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';

/** Lo que puede tardar en completarse una pantalla recién abierta. */
const ENTRADA_MS = 4_000;
const GESTOS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

export const idDelAncla = (hash: string): string => decodeURIComponent(hash.slice(1));

/**
 * Lleva la vista a la sección del ancla (`/settings#correo`). En una SPA el
 * navegador intenta el salto antes de que React haya pintado y se queda arriba.
 *
 * Al entrar, la sección puede no existir todavía y las de encima cambian de
 * alto al llegar sus datos: se repite con cada cambio de la pantalla hasta que
 * está completa o la persona toca algo. Quitar el ancla de la dirección no lo
 * detiene: quien vuelve de github.com la pierde al limpiarse `?github=…`.
 * Con la pantalla ya abierta, el salto es uno y con animación.
 */
export function useAncla(idDe: (hash: string) => string = idDelAncla): void {
  const { hash, key } = useLocation();
  const abierta = useRef(Date.now());
  const parar = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!hash) return;
    parar.current();
    const id = idDe(hash);
    const ir = (behavior: ScrollBehavior) => document.getElementById(id)?.scrollIntoView({ block: 'start', behavior });
    if (Date.now() - abierta.current > ENTRADA_MS) {
      return ir(window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
    }
    ir('auto');
    const cambios = new MutationObserver(() => ir('auto'));
    cambios.observe(document.body, { childList: true, subtree: true });
    const fin = window.setTimeout(() => parar.current(), ENTRADA_MS);
    const alTocar = () => parar.current();
    for (const g of GESTOS) window.addEventListener(g, alTocar, { passive: true });
    parar.current = () => {
      cambios.disconnect();
      window.clearTimeout(fin);
      for (const g of GESTOS) window.removeEventListener(g, alTocar);
      parar.current = () => undefined;
    };
  }, [hash, key, idDe]);

  useEffect(() => () => parar.current(), []);
}
