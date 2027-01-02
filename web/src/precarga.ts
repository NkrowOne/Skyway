/** Lo que se necesita de un enlace para saber si su página es de este panel. */
interface Enlace {
  href: string;
  target: string;
  hasAttribute(nombre: string): boolean;
}

/** La ruta que abre un enlace dentro del panel; null si sale de él, se descarga o se abre en otra pestaña. */
export function rutaDelEnlace(enlace: Enlace, origen: string): string | null {
  if (enlace.hasAttribute('download') || (enlace.target && enlace.target !== '_self')) return null;
  let url: URL;
  try {
    url = new URL(enlace.href);
  } catch {
    return null;
  }
  return url.origin === origen ? url.pathname : null;
}

/**
 * Adelanta el código de la página a la que lleva un enlace en cuanto se señala: entre señalarlo y
 * pulsarlo pasa más de lo que tarda en llegar, así que al abrirla solo faltan sus datos. Se escucha
 * una vez en el documento: vale para cualquier enlace, también los de una lista que aún no está.
 * Solo se descarga código, que el navegador guarda: nunca se consulta ni se cambia un dato.
 */
export function precargarAlSenalar(documento: Document, origen: string, precargar: (ruta: string) => void): void {
  let ultima = '';
  const alSenalar = (e: Event) => {
    const enlace = e.target instanceof Element ? e.target.closest('a') : null;
    const ruta = enlace && rutaDelEnlace(enlace, origen);
    if (!ruta || ruta === ultima) return;
    ultima = ruta;
    precargar(ruta);
  };
  for (const suceso of ['pointerover', 'touchstart', 'focusin']) documento.addEventListener(suceso, alSenalar, { passive: true });
}
