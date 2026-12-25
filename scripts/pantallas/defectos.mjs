// Qué es una pantalla rota: elementos que se superponen, textos que se cortan, botones que se salen y
// páginas que se desplazan en horizontal. Es la misma comprobación que scripts/uniones/pantallas.mjs de
// NkrowOne/Nubimio: si se corrige una, se corrige la otra.

/** iPhone pequeño, normal y grande, y tableta de pie y tumbada. */
export const ANCHOS = [320, 390, 430, 768, 1024];

/**
 * Se ejecuta dentro de la página. Safari en el iPhone no deja estrechar un campo de fecha o de hora por
 * debajo de su ancho propio (unos 160 px con letra de 16), aunque la web ponga `min-width: 0`: solo cede con
 * `appearance: none`. Chromium sí lo estrecha, así que sin esto la prueba no vería el fallo.
 */
export function comoIphone() {
  for (const campo of document.querySelectorAll('input:is([type=date],[type=time],[type=month],[type=datetime-local])')) {
    if (getComputedStyle(campo).appearance !== 'none') campo.style.setProperty('min-width', '10em', 'important');
  }
}

/**
 * Se ejecuta dentro de la página. Devuelve una frase por defecto, sin repetir.
 * Lo que flota a propósito (barras fijas y menús desplegables) y lo que se desplaza dentro de su caja no cuenta.
 */
export function defectos() {
  const ancho = document.documentElement.clientWidth;
  const salida = new Set();
  const nombre = (el) => {
    const texto = (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.textContent || el.getAttribute('name') || '').replace(/\s+/g, ' ').trim();
    const clase = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/)[0]}` : '';
    return `${el.tagName.toLowerCase()}${clase}${texto ? ` «${texto.slice(0, 50)}»` : ''}`;
  };
  const padres = (el) => {
    const lista = [];
    for (let p = el; p && p !== document.documentElement; p = p.parentElement) lista.push(p);
    return lista;
  };
  const estilos = new Map();
  const estilo = (el) => estilos.get(el) ?? (estilos.set(el, getComputedStyle(el)), estilos.get(el));
  // Recortado del todo: solo existe para los lectores de pantalla o para la tecla Intro.
  const seVe = (el) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) &&
    !padres(el).some((p) => estilo(p).clipPath === 'inset(50%)' || estilo(p).clip === 'rect(0px, 0px, 0px, 0px)');

  /** Lo que se ve de una caja, tras los recortes de quien la contiene; `null` si no se ve nada. */
  const visible = (caja, contienen) => {
    let { left, top, right, bottom } = caja;
    for (const p of contienen) {
      const e = estilo(p);
      if (p === document.body || (e.overflowX === 'visible' && e.overflowY === 'visible')) continue;
      const c = p.getBoundingClientRect();
      if (e.overflowX !== 'visible') [left, right] = [Math.max(left, c.left), Math.min(right, c.right)];
      if (e.overflowY !== 'visible') [top, bottom] = [Math.max(top, c.top), Math.min(bottom, c.bottom)];
    }
    // Un píxel o menos es un texto para lectores de pantalla.
    return right - left > 2 && bottom - top > 2 ? { left, top, right, bottom } : null;
  };

  const CONTROL = 'a[href],button,input:not([type=hidden]),select,textarea,summary';
  const piezas = [];
  for (const el of document.querySelectorAll(CONTROL)) {
    if (!seVe(el)) continue;
    const cajas = [...el.getClientRects()];
    const desplazable = padres(el).slice(1).some((p) => /auto|scroll/.test(estilo(p).overflowX));
    for (const caja of cajas) {
      if (caja.bottom <= 0 || caja.width <= 2 || caja.height <= 2) continue;
      if (!desplazable && (caja.right > ancho + 1 || caja.left < -1)) salida.add(`${nombre(el)} se sale de la pantalla`);
      const v = visible(caja, padres(el).slice(1));
      if (v) piezas.push({ el, caja: v, control: true });
    }
  }
  const textos = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const tramo = document.createRange();
  while (textos.nextNode()) {
    const nodo = textos.currentNode;
    const el = nodo.parentElement;
    if (!nodo.data.trim() || /^(SCRIPT|STYLE|OPTION|TITLE|NOSCRIPT|TEXTAREA)$/.test(el.tagName) || !seVe(el)) continue;
    tramo.selectNodeContents(nodo);
    const lineas = new Set([...tramo.getClientRects()].map((c) => Math.round(c.top))).size;
    if (lineas >= 4 && nodo.data.trim().length / lineas < 4) salida.add(`${nombre(el)} se parte letra a letra`);
    for (const caja of tramo.getClientRects()) {
      const v = visible(caja, padres(el));
      if (v) piezas.push({ el, caja: v, control: false });
      // Un texto cortado sin puntos suspensivos no dice que falta algo.
      const recorte = padres(el).find((p) => p !== document.body && estilo(p).overflowX !== 'visible');
      if (!recorte || !/hidden|clip/.test(estilo(recorte).overflowX) || estilo(recorte).textOverflow === 'ellipsis') continue;
      const c = recorte.getBoundingClientRect();
      if (c.width > 2 && c.height > 2 && caja.top < c.bottom - 1 && caja.bottom > c.top + 1 && caja.right > c.right + 1) salida.add(`${nombre(el)} se corta`);
    }
  }

  // Una lista que solo se lee entera deslizándola: en el móvil, lo que queda fuera no se sabe que existe.
  // Con la tableta tumbada se admite: una tabla de siete columnas con nombres extremos ya no cabe en ningún sitio.
  // Las pestañas sí se deslizan a propósito, y lo dicen: un código o una tabla ancha, con `tabindex`; una fila de
  // filtros, con el borde desvanecido.
  for (const el of ancho < 1024 ? document.querySelectorAll('body *') : []) {
    if (el.scrollWidth <= el.clientWidth + 1 || !/auto|scroll/.test(estilo(el).overflowX) || !seVe(el)) continue;
    if (el.closest('nav,textarea,input,select,[role=tablist],[tabindex="0"]') || (estilo(el).maskImage ?? 'none') !== 'none') continue;
    const borde = el.getBoundingClientRect().right;
    const culpable = [...el.querySelectorAll('*')].filter((h) => h.getBoundingClientRect().right > borde + 1).at(-1);
    salida.add(`${nombre(el)} solo se ve entero al deslizarlo${culpable ? `, por ${nombre(culpable)}` : ''}`);
  }

  if (document.documentElement.scrollWidth > ancho + 1) {
    const culpable = piezas.reduce((a, b) => (b.caja.right > a.caja.right ? b : a), piezas[0]);
    salida.add(`la página se desplaza en horizontal${culpable?.caja.right > ancho + 1 ? `, por ${nombre(culpable.el)}` : ''}`);
  }

  // Un botón o un signo dentro de un campo (ver la contraseña, «%») cuando el campo le guarda sitio.
  const encajado = (campo, boton) => {
    if (campo.el.tagName !== 'INPUT') return false;
    const e = estilo(campo.el);
    const [c, b] = [campo.caja, boton.caja];
    return b.left >= c.left && b.right <= c.right && b.top >= c.top - 2 && b.bottom <= c.bottom + 2 &&
      (b.left >= c.right - parseFloat(e.paddingRight) - 2 || b.right <= c.left + parseFloat(e.paddingLeft) + 2);
  };
  // Un menú desplegable con fondo tapa a propósito lo que tiene debajo, como una barra fija. Dentro del
  // mismo menú, los botones se siguen comparando entre sí.
  const menu = (p) =>
    p.parentElement?.tagName === 'DETAILS' &&
    estilo(p).position === 'absolute' &&
    !/^(transparent|rgba\(.*, 0\))$/.test(estilo(p).backgroundColor);
  const flota = (el) => padres(el).some((p) => /fixed|sticky/.test(estilo(p).position) || menu(p));
  // Un diálogo modal tapa la página entera, también sus barras fijas: solo se compara con lo suyo.
  for (const p of piezas) [p.flota, p.modal] = [flota(p.el), p.el.closest('dialog:modal')];
  piezas.sort((a, b) => a.caja.top - b.caja.top);
  for (let i = 0; i < piezas.length; i++) {
    const a = piezas[i];
    for (let j = i + 1; j < piezas.length && piezas[j].caja.top < a.caja.bottom - 1; j++) {
      const b = piezas[j];
      if (a.flota !== b.flota || a.modal !== b.modal || a.el.contains(b.el) || b.el.contains(a.el) || encajado(a, b) || encajado(b, a)) continue;
      const x = Math.min(a.caja.right, b.caja.right) - Math.max(a.caja.left, b.caja.left);
      const y = Math.min(a.caja.bottom, b.caja.bottom) - Math.max(a.caja.top, b.caja.top);
      // La caja de un texto es más alta que sus letras: dos líneas seguidas se rozan sin taparse.
      const minimo = a.control && b.control ? 1.5 : 0.4 * Math.min(a.caja.bottom - a.caja.top, b.caja.bottom - b.caja.top);
      if (x > 1.5 && y > minimo) salida.add(`${nombre(a.el)} y ${nombre(b.el)} se superponen`);
    }
  }
  return [...salida];
}

// Los cinco fallos que se buscan, en una página rota a propósito: si un cambio deja ciega la comprobación,
// se para aquí en vez de dar por buenas todas las pantallas.
export const ROTA = `<body style="margin:0;font:16px sans-serif">
  <div style="display:flex;width:200px"><label style="flex:1 1 0;min-width:0">Desde<input type="date" style="font:inherit;width:100%;min-width:0"></label><button>Buscar</button></div>
  <p style="width:80px;overflow:hidden;white-space:nowrap">Texto que se corta sin avisar</p>
  <p style="width:10px;overflow-wrap:anywhere">electrodomesticos</p>
  <button style="margin-left:1000px">Fuera</button>`;
export const ESPERADOS = [/^la página se desplaza en horizontal, por button «Fuera»$/, /button «Buscar» y input «Desde» se superponen$/, /«Texto que se corta sin avisar» se corta$/, /«Fuera» se sale de la pantalla$/, /«electrodomesticos» se parte letra a letra$/];
