/**
 * En el móvil, al tocar un campo, se abre el teclado y el navegador desplaza la
 * página para que el campo se vea... a medias: no cuenta la barra flotante de
 * «Guardar cambios» ni, en iOS, el propio teclado, y el campo quedaba debajo.
 * Esto lo centra en lo que de verdad se ve (`visualViewport`) cuando no está
 * cómodo a la vista. Solo con puntero grueso y solo al enfocar: nunca pelea
 * con el desplazamiento que haga la persona.
 */

/** Hueco que se deja abajo: la barra de guardar mide unos 64px más su margen. */
const MARGEN_INFERIOR = 96;
/** Y arriba: la cabecera del panel. */
const MARGEN_SUPERIOR = 64;
/** Lo que tarda el teclado de iOS en terminar de subir. */
const ESPERA_TECLADO_MS = 320;

function esCampoDeTexto(el: EventTarget | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'submit', 'range', 'color', 'file'].includes(el.type);
  return el.isContentEditable;
}

function centrarSiHaceFalta(el: HTMLElement): void {
  // Si mientras tanto el foco se fue a otro sitio, no se mueve nada.
  if (document.activeElement !== el || !el.isConnected) return;
  const vista = window.visualViewport;
  const alto = vista ? vista.height : window.innerHeight;
  const arriba = vista ? vista.offsetTop : 0;
  const caja = el.getBoundingClientRect();
  const visible = caja.top >= arriba + MARGEN_SUPERIOR && caja.bottom <= arriba + alto - MARGEN_INFERIOR;
  if (visible) return;
  const sinMovimiento = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ block: 'center', behavior: sinMovimiento ? 'auto' : 'smooth' });
}

export function instalarAutocentrado(): void {
  if (typeof window === 'undefined' || !window.matchMedia?.('(pointer: coarse)').matches) return;
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!esCampoDeTexto(el)) return;
    window.setTimeout(() => centrarSiHaceFalta(el), ESPERA_TECLADO_MS);
  });
}
