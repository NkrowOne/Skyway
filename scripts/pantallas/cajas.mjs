// Ninguna caja masiva (norma de Eduardo, 26-12-2026: «tiene que ser canon en todos lados»): cuánto miden de alto las
// casillas, los botones, las opciones y las filas de una lista, y cuánto de eso es aire. El mismo fichero está en
// Nubimio (scripts/uniones/), Skyway y Mailway (scripts/pantallas/): si se corrige uno, se corrigen los tres.

/**
 * Se ejecuta dentro de la página, así que no usa nada de fuera. Devuelve una frase por caja, sin repetir.
 * Las interfaces dibujadas de la portada (`data-ui`, `aria-hidden`) son de otros productos y no cuentan; el panel de Nubimio,
 * que lleva `data-ui` en la página entera, sí.
 */
export function cajasGrandes() {
  /** Con el dedo, una casilla mide 44 px; hasta 48 se admite por el borde y por el redondeo de la letra. */
  const CASILLA = 48;
  /** Aire de alto de una opción y de una fila: su relleno arriba y abajo, y el interlineado del texto. */
  const OPCION = 32;
  const FILA = 40;
  /** La elección principal de una pantalla («Ya tengo dominio» o «No tengo dominio», `data-eleccion`): más clara de ver y
   *  de pulsar que una opción de una lista («la facilidad de uso prima», Eduardo, 26-12-2026), sin ser enorme. */
  const ELECCION = 48;
  const salida = new Set();
  const estilo = (el) => getComputedStyle(el);
  const ajena = (el) => el.closest('[aria-hidden="true"]') || (el.closest('main [data-ui]') && !document.querySelector('body[data-ui],html[data-ui]'));
  const seVe = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) && el.offsetWidth !== 1;
  const nombre = (el) => {
    const texto = (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.textContent || el.getAttribute('name') || '').replace(/\s+/g, ' ').trim();
    const clase = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/)[0]}` : '';
    return `${el.tagName.toLowerCase()}${clase}${texto ? ` «${texto.slice(0, 50)}»` : ''}`;
  };
  const conCaja = (el) => {
    const e = estilo(el);
    return parseFloat(e.borderTopWidth) + parseFloat(e.borderBottomWidth) > 0 || e.boxShadow !== 'none' || !/^(transparent|rgba\(.*, 0\))$/.test(e.backgroundColor);
  };
  /** Las cajas de lo que hay dentro: cada línea de texto, imagen, casilla y botón. */
  const dentro = (el) => {
    const cajas = [];
    const tramo = document.createRange();
    const nodos = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    while (nodos.nextNode()) {
      const n = nodos.currentNode;
      if (n.nodeType === Node.TEXT_NODE) {
        if (!n.data.trim() || !seVe(n.parentElement)) continue;
        tramo.selectNodeContents(n);
        cajas.push(...tramo.getClientRects());
      } else if (seVe(n) && (/^(IMG|svg|INPUT|SELECT|TEXTAREA|BUTTON|SUMMARY|VIDEO|CANVAS|PROGRESS|METER)$/.test(n.tagName) || (n.tagName === 'A' && conCaja(n)))) {
        cajas.push(n.getBoundingClientRect());
      }
    }
    return cajas.filter((c) => c.width > 2 && c.height > 2);
  };
  const aire = (el) => {
    const cajas = dentro(el);
    if (cajas.length === 0) return 0;
    return el.getBoundingClientRect().height - (Math.max(...cajas.map((c) => c.bottom)) - Math.min(...cajas.map((c) => c.top)));
  };
  const todas = (selector) => [...document.querySelectorAll(selector)].filter((el) => !ajena(el) && seVe(el) && el.getBoundingClientRect().height > 2);
  /** Las de una misma fila se igualan a la más alta: cuenta la que menos aire tiene. */
  const mirar = (lista, tope, que) => {
    const medidas = lista.map((el) => ({ el, arriba: el.getBoundingClientRect().top, aire: aire(el) }));
    for (const m of medidas) {
      const sobra = Math.round(Math.min(...medidas.filter((o) => o.el.parentElement === m.el.parentElement && Math.abs(o.arriba - m.arriba) < 2).map((o) => o.aire))) - tope;
      if (sobra > 0) salida.add(`${nombre(m.el)} es ${que} demasiado grande: le sobran ${sobra} px de alto`);
    }
  };

  for (const el of todas('input:not([type=hidden],[type=checkbox],[type=radio],[type=file],[type=color],[type=range],[type=image]),select:not([multiple]),button,a[href]')) {
    if (el.matches('a,button')) {
      // Un botón: una caja con una sola línea de texto. Una tarjeta que se pulsa entera es otra cosa.
      if (!conCaja(el)) continue;
      const cajas = dentro(el);
      if (cajas.length === 0 || Math.max(...cajas.map((c) => c.bottom)) - Math.min(...cajas.map((c) => c.top)) > 32) continue;
    }
    const alto = Math.round(el.getBoundingClientRect().height);
    if (alto > CASILLA) salida.add(`${nombre(el)} es una casilla o un botón demasiado grande: mide ${alto} px de alto`);
    if (el.matches('input,select') && parseFloat(estilo(el).fontSize) > 16) salida.add(`${nombre(el)} tiene la letra demasiado grande: ${estilo(el).fontSize}`);
  }
  /** Una muestra con su imagen o una fila abierta con su formulario dentro ya no es una fila de lista. */
  const esFila = (el) =>
    el.parentElement.children.length > 1 && el.querySelector('a[href],button,input,select') && !el.closest('nav,header,footer,[data-eleccion]') &&
    !el.querySelector('details[open]') && ![...el.querySelectorAll('img,video,canvas')].some((i) => i.getBoundingClientRect().height > 120);
  mirar(todas('[data-eleccion]'), ELECCION, 'una elección');
  mirar(todas('label:has(input:is([type=radio],[type=checkbox])),[role=radio],[role=checkbox],button[aria-pressed],summary').filter((el) => conCaja(el) && !el.matches('[data-eleccion]')), OPCION, 'una opción');
  mirar(todas('li,tr,[role=row]').filter(esFila), FILA, 'una fila de lista');
  return [...salida];
}

/** Una caja de cada clase, enorme a propósito: si un cambio deja ciega la comprobación, no se da nada por bueno. */
export const MASIVAS = `<body style="margin:0;font:16px sans-serif">
  <input aria-label="Nombre" style="height:64px"><button style="height:60px">Enviar</button>
  <label style="display:block;border:1px solid;padding:30px"><input type="radio">Opción</label>
  <ul><li style="padding:32px"><a href="/a">Fila</a></li><li><a href="/b">Otra</a></li></ul>
  <a data-eleccion href="/c" style="display:block;padding:50px">Camino</a>`;
export const MASIVAS_ESPERADAS = [/^input «Nombre» es una casilla/, /^button «Enviar» es una casilla/, /^label «Opción» es una opción/, /^li «Fila» es una fila/, /^a «Camino» es una elección/];
