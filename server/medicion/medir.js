/**
 * Analítica completa de una web de Nubimio: aviso de cookies y medición.
 *
 *   <script src="/.nubimio/medir.js" data-negocio="Panadería Ruiz" data-info="/aviso-legal" async></script>
 *
 * Lo sirve Skyway desde el dominio de la propia web, y a él vuelve lo medido
 * (README.md, «Contrato»). Condiciones de Legal que no se pueden perder:
 * - Antes de «Aceptar» no se crea ninguna cookie ni se envía nada.
 * - «Aceptar» y «Rechazar» son iguales; cerrar o seguir navegando no es aceptar.
 * - Nunca se lee lo que se escribe, ni se envía más de la dirección que la ruta y
 *   tres parámetros de campaña. De la procedencia, solo el dominio.
 *
 * Sin dependencias ni compilación: es el fichero que llega al navegador. Un
 * fallo aquí nunca puede romper la web que lo carga.
 *
 * `async` y no `defer`: si el servidor tarda, la web no espera a este fichero.
 */
(() => {
  'use strict';

  const etiqueta = document.currentScript;
  if (!etiqueta || window.nubimioMedir) return;
  const ajustes = etiqueta.dataset;

  /** Sube cuando cambian las cookies o su finalidad: se vuelve a preguntar. */
  const VERSION = '1';
  const ENVIO = new URL('m', etiqueta.src).pathname;
  const CLAVE = 'nubimio:medicion';
  const MESES = 12;
  /** Lo que se espera para volver a preguntar a quien aceptó y no tiene permiso en el servidor. */
  const REPETIR_MS = 86_400_000;
  /** Sin tocar la página durante este tiempo, no se está leyendo. */
  const INACTIVO_MS = 60_000;
  const MAX_SEGUNDOS = 1800;
  /** Partes de la web que no se miden (enlaces secretos, cuenta, administración). */
  const EXCLUIDAS = (ajustes.excluir || '').split(',').map((r) => r.trim()).filter(Boolean);
  /** `externo`: la web tiene su propio aviso y lo dice con `nubimio:consentimiento`. */
  const AVISO_EXTERNO = ajustes.aviso === 'externo';

  const excluida = (ruta) => EXCLUIDAS.some((r) => ruta === r || ruta.startsWith(r.endsWith('/') ? r : `${r}/`));

  // ---------- envío ----------

  /** Con respuesta: aceptar, retirar y consultar el número. */
  async function pedir(cuerpo) {
    const r = await fetch(ENVIO, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cuerpo),
      credentials: 'same-origin',
      keepalive: true,
    });
    if (!r.ok) throw new Error(String(r.status));
    return r.status === 204 ? {} : r.json();
  }

  /** Sin esperar: también al salir de la página, cuando el navegador corta lo demás. */
  function mandar(cuerpo) {
    try {
      navigator.sendBeacon(ENVIO, new Blob([JSON.stringify(cuerpo)], { type: 'application/json' }));
    } catch {
      // Una visita sin contar no es un problema para quien visita la web.
    }
  }

  // ---------- la elección ----------

  let enMemoria = null;

  /** La elección vigente, con su fecha; null si no ha elegido, han pasado 12 meses o ha cambiado el aviso. */
  function guardada() {
    let e = enMemoria;
    try {
      e = JSON.parse(localStorage.getItem(CLAVE)) || e;
    } catch {
      // Sin almacenamiento, la elección vale para esta página.
    }
    if (!e || e.v !== VERSION || typeof e.si !== 'boolean') return null;
    const caduca = new Date(e.f);
    caduca.setMonth(caduca.getMonth() + MESES);
    return caduca.getTime() > Date.now() ? e : null;
  }

  const eleccion = () => guardada()?.si ?? null;

  function recordar(si) {
    enMemoria = si === null ? null : { v: VERSION, f: Date.now(), si };
    try {
      if (enMemoria) localStorage.setItem(CLAVE, JSON.stringify(enMemoria));
      else localStorage.removeItem(CLAVE);
    } catch {
      // Como arriba.
    }
  }

  /**
   * Manda siempre la última elección. Los mensajes del permiso van de uno en uno
   * y en orden, y una respuesta que llega cuando ya se ha elegido otra cosa no vale.
   */
  let turno = 0;
  let cola = Promise.resolve();
  const enOrden = (hacer) => (cola = cola.catch(() => {}).then(hacer));

  /** Hay un «no» que el servidor todavía no ha confirmado: se repite en la carga siguiente. */
  const PENDIENTE = `${CLAVE}:no`;
  let noPendiente = false;
  function porEnviar(valor) {
    try {
      if (valor === undefined) return noPendiente || localStorage.getItem(PENDIENTE) !== null;
      if (valor) localStorage.setItem(PENDIENTE, '1');
      else localStorage.removeItem(PENDIENTE);
    } catch {
      // Sin almacenamiento, vale para esta página.
    }
    if (valor !== undefined) noPendiente = valor;
    return noPendiente;
  }
  async function enviarNo() {
    if (!porEnviar()) return;
    // Con cookie, el servidor la borra con sus recorridos; sin ella, solo suma uno.
    await pedir({ t: 'no' });
    porEnviar(false);
  }

  async function aceptar() {
    const mio = ++turno;
    // Primero la cookie y la prueba del permiso; después, la medición.
    await enOrden(async () => {
      await enviarNo();
      if (mio === turno) await pedir({ t: 'si', v: VERSION });
    });
    if (mio !== turno) return;
    if (!AVISO_EXTERNO) recordar(true);
    empezar();
  }

  async function rechazar() {
    turno += 1;
    parar();
    if (!AVISO_EXTERNO) recordar(false);
    porEnviar(true);
    await enOrden(enviarNo);
  }

  // ---------- la medición ----------

  let midiendo = false;
  let pagina = null;
  let actividad = 0;
  let reloj = 0;

  const alAzar = () => Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, '0')).join('');

  function procedencia() {
    try {
      const host = new URL(document.referrer).hostname;
      return host === location.hostname ? '' : host;
    } catch {
      return '';
    }
  }

  function campana() {
    const q = new URLSearchParams(location.search);
    const c = {};
    for (const [clave, parametro] of [['s', 'utm_source'], ['m', 'utm_medium'], ['n', 'utm_campaign']]) {
      const valor = (q.get(parametro) || '').trim().slice(0, 60);
      if (valor) c[clave] = valor;
    }
    return c;
  }

  function bajado() {
    const alto = document.documentElement.scrollHeight;
    return alto > 0 ? Math.min(100, Math.round(((scrollY + innerHeight) / alto) * 100)) : 100;
  }

  function abrirPagina(primera) {
    if (!midiendo || excluida(location.pathname)) return;
    pagina = { id: alAzar(), ruta: location.pathname, segundos: 0, bajado: bajado() };
    actividad = Date.now();
    mandar({
      t: 'p',
      i: pagina.id,
      r: pagina.ruta,
      // Dentro de la misma carga, la procedencia ya se dijo.
      o: primera ? procedencia() : '',
      c: primera ? campana() : {},
      w: innerWidth,
      l: (navigator.language || '').slice(0, 12),
    });
  }

  /** Totales de la página hasta ahora. Se puede repetir: el servidor se queda con el mayor. */
  function resumirPagina() {
    if (pagina) mandar({ t: 'f', i: pagina.id, s: pagina.segundos, h: pagina.bajado });
  }

  function cambiarPagina() {
    if (!midiendo || (pagina && pagina.ruta === location.pathname)) return;
    resumirPagina();
    pagina = null;
    abrirPagina(false);
  }

  function accion(tipo, nombre) {
    if (midiendo && pagina) mandar({ t: 'a', i: pagina.id, k: tipo, ...(nombre ? { e: String(nombre).trim().slice(0, 60) } : {}) });
  }

  function empezar() {
    if (midiendo) return;
    midiendo = true;
    reloj = setInterval(() => {
      if (pagina && document.visibilityState === 'visible' && Date.now() - actividad < INACTIVO_MS && pagina.segundos < MAX_SEGUNDOS) pagina.segundos += 1;
    }, 1000);
    abrirPagina(true);
  }

  function parar() {
    midiendo = false;
    pagina = null;
    clearInterval(reloj);
  }

  const RESERVAS = /(^|\.)(booksy\.com|treatwell\.[a-z]+|thefork\.[a-z]+|covermanager\.com|calendly\.com|doctoralia\.es)$/;

  /** Qué contacto es un enlace, por su dirección. null si es un enlace cualquiera. */
  function contacto(a) {
    if (a.protocol === 'tel:') return 'telefono';
    if (a.protocol === 'mailto:') return 'correo';
    const host = a.hostname;
    if (a.protocol === 'whatsapp:' || host === 'wa.me' || host === 'api.whatsapp.com') return 'whatsapp';
    if (host === 'maps.app.goo.gl' || host.startsWith('maps.') || (/(^|\.)(google\.[a-z.]+|goo\.gl)$/.test(host) && a.pathname.startsWith('/maps')) || /(^|\.)waze\.com$/.test(host)) return 'mapa';
    return RESERVAS.test(host) ? 'reserva' : null;
  }

  function alPulsar(ev) {
    const el = ev.target instanceof Element ? ev.target.closest('a[href], [data-medir]') : null;
    if (!el || el.tagName === 'FORM' || el.dataset.medir === 'no') return;
    const tipo = el.tagName === 'A' ? contacto(el) : null;
    // `data-medir="reserva"` es el tipo; cualquier otro texto, el nombre de un botón.
    if (el.dataset.medir === 'reserva') accion('reserva');
    else if (tipo) accion(tipo, el.dataset.medir);
    else if (el.dataset.medir) accion('boton', el.dataset.medir);
  }

  function alEnviar(ev) {
    const f = ev.target;
    if (!(f instanceof HTMLFormElement) || f.dataset.medir === 'no' || f.method === 'get' || f.getAttribute('role') === 'search') return;
    accion('formulario', f.dataset.medir);
  }

  function escuchar() {
    for (const tipo of ['pointerdown', 'keydown', 'scroll', 'touchstart']) {
      addEventListener(tipo, () => { actividad = Date.now(); }, { passive: true, capture: true });
    }
    addEventListener('scroll', () => { if (pagina) pagina.bajado = Math.max(pagina.bajado, bajado()); }, { passive: true });
    document.addEventListener('click', alPulsar, true);
    // El botón central abre el enlace en otra pestaña y no da `click`.
    document.addEventListener('auxclick', (ev) => { if (ev.button === 1) alPulsar(ev); }, true);
    document.addEventListener('submit', alEnviar, true);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') resumirPagina();
      else actividad = Date.now();
    });
    addEventListener('pagehide', resumirPagina);
    // Al volver con «Atrás», el navegador enseña la página guardada sin cargarla.
    addEventListener('pageshow', (ev) => {
      if (!ev.persisted || !midiendo) return;
      pagina = null;
      abrirPagina(false);
    });
    // Webs que cambian de página sin recargar (Next.js).
    for (const metodo of ['pushState', 'replaceState']) {
      const original = history[metodo];
      history[metodo] = function (...args) {
        const r = original.apply(this, args);
        setTimeout(cambiarPagina);
        return r;
      };
    }
    addEventListener('popstate', () => setTimeout(cambiarPagina));
  }

  // ---------- el aviso ----------

  const DE_TU = ajustes.trato === 'tu';
  const NEGOCIO = (ajustes.negocio || '').trim() || 'esta web';
  const TEXTO = DE_TU
    ? `Con tu permiso, ${NEGOCIO} utiliza una cookie propia para contar visitantes únicos y conocer las páginas que recorren. No se usa para publicidad ni se cede a otras empresas. Si la rechazas, la web funciona igual.`
    : `Con su permiso, ${NEGOCIO} utiliza una cookie propia para contar visitantes únicos y conocer las páginas que recorren. No se usa para publicidad ni se cede a otras empresas. Si la rechaza, la web funciona igual.`;

  const CSS = `
    :host { all: initial; position: fixed; z-index: 2147483000; inset: auto 0 0 0; padding: 12px; pointer-events: none; }
    :host([hidden]) { display: none; }
    section { box-sizing: border-box; pointer-events: auto; max-width: 460px; max-height: 60vh; overflow: auto; padding: 16px 18px;
      background: #fff; color: #16181d; border: 1px solid #c9cdd4; border-radius: 10px; box-shadow: 0 6px 24px rgb(0 0 0 / .16);
      font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    h2 { margin: 0 0 6px; font-size: 16px; line-height: 1.3; }
    h2:focus { outline: none; }
    p { margin: 0 0 12px; }
    a { color: inherit; }
    .numero { font-size: 13px; overflow-wrap: anywhere; }
    .botones { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    button { min-height: 44px; padding: 8px 14px; border: 1px solid #16181d; border-radius: 8px; background: #16181d; color: #fff;
      font: inherit; font-weight: 600; cursor: pointer; }
    button:focus-visible, a:focus-visible { outline: 3px solid #2f7de1; outline-offset: 2px; }
    @media print { :host { display: none; } }`;

  let caja = null;
  let vuelta = null;

  const crear = (nombre, texto) => {
    const el = document.createElement(nombre);
    if (texto) el.textContent = texto;
    return el;
  };

  function montar() {
    caja = document.createElement('nubimio-cookies');
    caja.hidden = true;
    const raiz = caja.attachShadow({ mode: 'open' });
    // Por CSSOM: una CSP sin estilos en línea lo permite.
    const hoja = new CSSStyleSheet();
    hoja.replaceSync(CSS);
    raiz.adoptedStyleSheets = [hoja];
    const seccion = crear('section');
    seccion.setAttribute('aria-labelledby', 't');
    seccion.lang = 'es';
    const titulo = crear('h2', 'Cookies de análisis');
    titulo.id = 't';
    titulo.tabIndex = -1;
    const texto = crear('p', `${TEXTO} `);
    if (ajustes.info) {
      const mas = crear('a', 'Más información');
      mas.href = ajustes.info;
      texto.append(mas);
    }
    const numero = crear('p');
    numero.className = 'numero';
    numero.hidden = true;
    const botones = crear('div');
    botones.className = 'botones';
    for (const [rotulo, elegir] of [['Rechazar', rechazar], ['Aceptar', aceptar]]) {
      const b = crear('button', rotulo);
      b.type = 'button';
      b.addEventListener('click', () => {
        cerrar();
        elegir().catch(() => {});
      });
      botones.append(b);
    }
    seccion.append(titulo, texto, numero, botones);
    raiz.append(seccion);
    // Al principio de la página: es lo primero que encuentra un lector de pantalla.
    document.body.prepend(caja);
  }

  function cerrar() {
    caja.hidden = true;
    if (vuelta) vuelta.focus();
    vuelta = null;
  }

  async function abrir(quien) {
    if (!caja) montar();
    const numero = caja.shadowRoot.querySelector('.numero');
    numero.hidden = true;
    caja.hidden = false;
    if (!quien) return;
    // Abierto a mano, desde «Preferencias de cookies».
    vuelta = quien;
    caja.shadowRoot.querySelector('h2').focus();
    if (eleccion() !== true) return;
    const r = await pedir({ t: 'numero' }).catch(() => ({}));
    if (!r.n) return;
    numero.textContent = `${DE_TU ? 'Tu' : 'Su'} número de visitante: ${r.n}`;
    numero.hidden = false;
  }

  /** «Preferencias de cookies» tiene que estar siempre en el pie: si la web no lo trae, se añade. */
  function preferencias() {
    if (!document.querySelector('[data-cookies-abrir]')) {
      const p = crear('p');
      const b = crear('a', 'Preferencias de cookies');
      b.href = '#';
      b.dataset.cookiesAbrir = '';
      p.append(b);
      (document.querySelector('body > footer, footer') || document.body).append(p);
    }
    document.addEventListener('click', (ev) => {
      const b = ev.target instanceof Element ? ev.target.closest('[data-cookies-abrir]') : null;
      if (!b) return;
      ev.preventDefault();
      abrir(b);
    });
  }

  // ---------- arranque ----------

  /**
   * Quien ya había aceptado. Solo `n: null` dice que no hay permiso: la cookie se
   * ha borrado desde el navegador o el servidor no pudo crearla. Entonces se
   * pregunta otra vez, como mucho una al día, y nunca se vuelve a crear sin
   * preguntar. Con cualquier otra respuesta (un tope, un fallo) no se mide esta
   * página y la elección se conserva.
   */
  async function continuar() {
    const mio = turno;
    const { n } = await pedir({ t: 'numero' });
    if (mio !== turno) return;
    if (n) empezar();
    else if (n !== null) return;
    else if (AVISO_EXTERNO) document.dispatchEvent(new CustomEvent('nubimio:sin-permiso'));
    else if (Date.now() - guardada().f >= REPETIR_MS) {
      recordar(null);
      abrir(null);
    }
  }

  function arrancar() {
    escuchar();
    if (!excluida(location.pathname) && porEnviar()) enOrden(enviarNo).catch(() => {});
    if (AVISO_EXTERNO) {
      const aplicar = (si, nueva) => (si ? (nueva ? aceptar() : continuar()) : nueva ? rechazar() : Promise.resolve());
      document.addEventListener('nubimio:consentimiento', (ev) => {
        aplicar(!!ev.detail.analitica, !!ev.detail.nueva).catch(() => {});
      });
      // La web pudo decirlo antes de cargar este fichero.
      if (document.documentElement.dataset.consentAnalitica === 'si') aplicar(true, ajustes.nueva === 'si').catch(() => {});
      return;
    }
    if (excluida(location.pathname)) return;
    preferencias();
    const e = eleccion();
    if (e === null) abrir(null);
    else if (e) continuar().catch(() => {});
  }

  /** Para lo que la web sabe y este fichero no: `nubimioMedir.accion('formulario', 'Contacto')`. */
  window.nubimioMedir = { accion };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', arrancar);
  else arrancar();
})();
