/**
 * Aproximación del modo oscuro de Gmail en el móvil, para las capturas: no
 * aplica `prefers-color-scheme` e invierte la luminosidad de los colores en
 * línea, pero no toca las imágenes. Ajustada con una captura real de Gmail para
 * iPhone (22-12-2026): blanco → #202124 y tinta #131928 → lavanda claro.
 * No sustituye a una prueba con un correo real.
 *
 * Es texto y no una función: se ejecuta dentro de la página (`page.evaluate`)
 * y tsx añade a las funciones ayudas que allí no existen.
 */
export const GMAIL_OSCURO = `(() => {
  for (const estilo of Array.from(document.querySelectorAll('style'))) {
    const css = estilo.textContent ?? '';
    const i = css.indexOf('@media (prefers-color-scheme:dark)');
    if (i >= 0) estilo.textContent = css.slice(0, i);
  }
  const invertir = (color) => {
    const m = color.match(/[0-9.]+/g)?.map(Number);
    if (!m || m.length < 3 || m[3] === 0) return null;
    const [r, g, b] = m.map((v) => v / 255);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const d = max - min;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    let h = 0;
    if (d > 0) h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    // Del blanco al gris casi negro de Gmail (13 %) y del negro al blanco.
    return 'hsl(' + h * 60 + ' ' + s * 100 + '% ' + (1 - l * 0.87) * 100 + '%)';
  };
  const cambios = [];
  for (const el of Array.from(document.querySelectorAll('body, body *'))) {
    const calculado = getComputedStyle(el);
    for (const propiedad of ['color', 'background-color', 'border-top-color', 'border-bottom-color', 'border-left-color', 'border-right-color']) {
      const nuevo = invertir(calculado.getPropertyValue(propiedad));
      if (nuevo) cambios.push([el, propiedad, nuevo]);
    }
  }
  for (const [el, propiedad, valor] of cambios) el.style.setProperty(propiedad, valor, 'important');
})()`;
