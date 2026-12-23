/**
 * The cookie notice, in the browser. Without dependencies: it is the file that the site serves.
 *
 *   <script type="application/json" data-cookies-ajustes>{…}</script>   configAviso(), from index.ts
 *   <script src="/aviso-cookies.js" async></script>
 *
 * - Until the visitor accepts, no tool is loaded. Closing the page or going on is not accepting.
 * - `data-cookies-abrir`, in the footer, opens it again. Without one in the page, it is added.
 * - `data-cookies-bloque="mapa"` is the place of a tool. Its `<template>` replaces it once accepted. A button inside
 *   it with `data-cookies-cargar` loads that tool alone, on this page, without accepting the rest.
 *   With `hidden`, the place is not in the page until it is accepted: the reviews.
 * - Event `nubimio:consentimiento`, and `data-consent-<category>` in <html>: medir.js (folder `medicion/`) obeys them.
 * - Each permission is proved in the server (`POST /.nubimio/p`, of Skyway): a random number, the version of the text and
 *   the options. Who refuses sends nothing. Without an answer, it is sent again on the next page.
 * - `window.avisoCookies`: `permitido(id)`, `cargar(id)`, `soltar(id)` and `abrir()`, for sites that draw their pages in the browser.
 *
 * Its styles are added with CSSOM, in a shadow tree: a CSP without inline styles allows it, and those of the site do
 * not change it. The site gives its look with variables: --aviso-papel, --aviso-tinta, --aviso-marca,
 * --aviso-sobre-marca, --aviso-letra, --aviso-radio, --aviso-boton (radius), --aviso-abajo (the height of a bar fixed at the bottom).
 */
(() => {
  "use strict";
  if (window.avisoCookies) return;

  const MEDIDOR = "/.nubimio/medir.js";
  const PRUEBA = "/.nubimio/p";
  /** Of medir.js: a refusal that the server has not confirmed yet. */
  const NO_PENDIENTE = "nubimio:medicion:no";
  const UN_DIA = 86_400_000;
  const html = document.documentElement;
  /** Loaded with the button of their place: only for this page. */
  const sueltas = new Set();
  const cargadas = new Set();
  let ajustes;
  let enMemoria = null;
  let caja = null;
  let vuelta = null;

  // ---------- the answer ----------

  function guardada() {
    let e = enMemoria;
    try {
      e = JSON.parse(localStorage.getItem(ajustes.clave)) || e;
    } catch {
      // Without storage, the answer counts for this page.
    }
    if (!e || e.v !== ajustes.version || !Array.isArray(e.c) || !Number.isFinite(e.f) || e.f > Date.now() + 60_000) return null;
    const caduca = new Date(e.f);
    caduca.setMonth(caduca.getMonth() + ajustes.meses);
    return caduca.getTime() > Date.now() ? e : null;
  }

  const permitido = (id) => {
    const h = ajustes.herramientas.find((una) => una.id === id);
    return Boolean(h && (sueltas.has(id) || guardada()?.c.includes(h.categoria)));
  };

  // ---------- the proof ----------

  const alAzar = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const envios = () => `${ajustes.clave}:envios`;
  let porEnviar = [];
  let enviando = false;

  function guardarEnvios() {
    try {
      if (porEnviar.length) localStorage.setItem(envios(), JSON.stringify(porEnviar));
      else localStorage.removeItem(envios());
    } catch {
      // Without storage, it is tried only on this page.
    }
  }

  /** One at a time and in order: a withdrawal never gets there before its permission. */
  async function enviar(...mensajes) {
    porEnviar.push(...mensajes);
    porEnviar = porEnviar.slice(-20);
    guardarEnvios();
    if (enviando) return;
    enviando = true;
    try {
      while (porEnviar.length) {
        const primero = porEnviar[0];
        const r = await pedir(PRUEBA, primero);
        if (!r.ok) break;
        const { texto } = r.status === 200 ? await r.json() : {};
        // Its first visitor with this text: the server keeps a copy of what was shown.
        if (texto && primero.v === ajustes.huella) await pedir(PRUEBA, { t: "texto", v: ajustes.huella, x: JSON.stringify(ajustes.mostrado) });
        porEnviar.shift();
        guardarEnvios();
      }
    } catch {
      // No connection: on the next page.
    }
    enviando = false;
  }

  function elegir(aceptadas) {
    const antes = guardada();
    const n = aceptadas.length ? alAzar() : undefined;
    enMemoria = { v: ajustes.version, f: Date.now(), c: aceptadas, n };
    try {
      localStorage.setItem(ajustes.clave, JSON.stringify(enMemoria));
    } catch {
      // As above.
    }
    cerrar();
    enviar(...(antes?.n ? [{ t: "no", n: antes.n }] : []), ...(n ? [{ t: "si", n, v: ajustes.huella, o: aceptadas }] : []));
    aplicar(true);
    // What is already running cannot be taken out of the page. medir.js stops by itself, and its server deletes its cookie.
    if (ajustes.herramientas.some(({ id, categoria }) => id !== "medicion" && cargadas.has(id) && !aceptadas.includes(categoria))) location.reload();
  }

  // ---------- the tools ----------

  function pendiente() {
    try {
      return localStorage.getItem(NO_PENDIENTE) !== null;
    } catch {
      return false;
    }
  }

  const mide = () => ajustes.herramientas.some(({ id }) => id === "medicion");
  const pedir = (ruta, cuerpo) => fetch(ruta, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cuerpo), keepalive: true });

  function medir(si, nueva) {
    // Once loaded, medir.js listens to the event by itself.
    if (!mide() || cargadas.has("medicion")) return;
    if (si || pendiente()) {
      cargadas.add("medicion");
      const s = Object.assign(document.createElement("script"), { src: MEDIDOR });
      Object.assign(s.dataset, { aviso: "externo", excluir: ajustes.sinMedir, ...(nueva ? { nueva: "si" } : {}) });
      document.head.append(s);
    } else if (nueva) pedir("/.nubimio/m", { t: "no" }).catch(() => {});
  }

  function llenarBloques(conFoco) {
    for (const bloque of document.querySelectorAll("[data-cookies-bloque]")) {
      const id = bloque.dataset.cookiesBloque;
      const plantilla = bloque.querySelector("template");
      if (!plantilla || !permitido(id)) continue;
      cargadas.add(id);
      bloque.replaceChildren(document.importNode(plantilla.content, true));
      bloque.hidden = false;
      if (id !== conFoco) continue;
      // The button that was pressed is gone: the keyboard stays where it was.
      bloque.tabIndex = -1;
      bloque.focus({ preventScroll: true });
    }
  }

  function aplicar(nueva) {
    const e = guardada();
    const detail = { categorias: e?.c ?? [], nueva };
    html.dataset.consent = e ? "elegido" : "pendiente";
    for (const { id } of ajustes.mostrado.categorias) {
      detail[id] = detail.categorias.includes(id);
      html.setAttribute(`data-consent-${id}`, detail[id] ? "si" : "no");
    }
    if (!e) return;
    medir(Boolean(detail.analitica), nueva);
    llenarBloques();
    document.dispatchEvent(new CustomEvent("nubimio:consentimiento", { detail }));
  }

  function cargar(id) {
    const h = ajustes.herramientas.find((una) => una.id === id);
    if (!h || permitido(id)) return;
    sueltas.add(id);
    cargadas.add(id);
    // A number used once: it does not stay in the browser.
    enviar({ t: "si", n: alAzar(), v: ajustes.huella, o: [h.categoria], r: 1 });
    llenarBloques(id);
    document.dispatchEvent(new CustomEvent("cookies:cargar", { detail: { id } }));
  }

  // ---------- the notice ----------

  const CSS = `
    :host { all: initial; font-family: inherit; position: fixed; z-index: 2147483000; inset: auto auto 24px 24px; width: min(27rem, 100vw - 48px);
      --papel: var(--aviso-papel, #fff); --tinta: var(--aviso-tinta, #16181d); --marca: var(--aviso-marca, #16181d); --sobre: var(--aviso-sobre-marca, #fff);
      --radio: var(--aviso-radio, 12px); --linea: color-mix(in srgb, var(--tinta) 18%, var(--papel)); }
    :host([hidden]), [hidden] { display: none !important; }
    * { box-sizing: border-box; }
    section { display: flex; flex-direction: column; gap: 16px; max-height: calc(100vh - 148px); max-height: calc(100svh - 148px); overflow-y: auto; overscroll-behavior: contain; padding: 22px 22px 0;
      background: var(--papel); color: var(--tinta); border-radius: var(--radio); box-shadow: 0 0 0 1px rgb(0 0 0 / .08), 0 18px 48px -12px rgb(0 0 0 / .35);
      font: 400 1rem/1.5 system-ui; font-family: var(--aviso-letra, inherit); -webkit-text-size-adjust: 100%; }
    h2 { margin: 0 0 6px; font-size: 1.125rem; font-weight: 700; line-height: 1.3; }
    h2:focus { outline: none; }
    p { margin: 0; text-wrap: pretty; overflow-wrap: anywhere; }
    a { color: inherit; font-weight: 600; text-underline-offset: 3px; white-space: nowrap; }
    .numero { margin-top: 8px; font-size: .9375rem; }
    ul { display: grid; margin: 0; padding: 0; list-style: none; }
    li { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 2px 16px; padding: 12px 0; border-top: 1px solid var(--linea); }
    label { font-weight: 600; cursor: pointer; }
    li p { grid-column: 1 / -1; font-size: .9375rem; line-height: 1.45; }
    input { appearance: none; position: relative; width: 46px; height: 26px; margin: 0; border: 2px solid var(--tinta); border-radius: 99px; background: var(--papel); cursor: pointer; }
    input::before { content: ""; position: absolute; inset: 3px auto 3px 3px; width: 16px; border-radius: 50%; background: var(--tinta); }
    input::after { content: ""; position: absolute; inset: -11px -8px; }
    input:checked { background: var(--tinta); }
    input:checked::before { background: var(--papel); transform: translateX(20px); }
    .botones { position: sticky; bottom: 0; z-index: 1; display: grid; grid-template-columns: 1fr 1fr; gap: 10px; padding-bottom: 22px; background: var(--papel); }
    button { min-width: 0; min-height: 46px; margin: 0; padding: 9px 14px; border: 2px solid var(--marca); border-radius: var(--aviso-boton, min(var(--radio), 10px)); background: var(--marca); color: var(--sobre);
      font: inherit; font-weight: 600; line-height: 1.25; cursor: pointer; touch-action: manipulation; }
    .ancho { grid-column: 1 / -1; background: none; border-color: var(--linea); color: var(--tinta); }
    :is(button, a, input):focus-visible { outline: 3px solid var(--tinta); outline-offset: 3px; }
    @media (hover: hover) { button:hover { filter: brightness(.94); } }
    @media (prefers-reduced-motion: no-preference) {
      section { animation: entra .28s cubic-bezier(.2, .8, .2, 1); }
      input::before { transition: transform .16s ease-out; }
      @keyframes entra { from { opacity: 0; transform: translateY(12px); } }
    }
    @media (max-width: 699px), (max-height: 34rem) {
      :host { inset: auto 0 var(--aviso-abajo, 0px); width: auto; }
      section { gap: 14px; max-height: calc(100vh - 140px - var(--aviso-abajo, 0px)); max-height: calc(100svh - 140px - var(--aviso-abajo, 0px)); padding: 18px 20px 0; border-radius: var(--radio) var(--radio) 0 0; box-shadow: 0 0 0 1px rgb(0 0 0 / .08), 0 -14px 40px -16px rgb(0 0 0 / .35); }
      .botones { padding-bottom: max(16px, env(safe-area-inset-bottom)); }
    }
    @media (max-height: 34rem) and (min-width: 700px) {
      section { display: grid; grid-template-columns: 1fr auto; align-items: center; column-gap: 28px; padding-block: 14px; }
      ul { grid-column: 1 / -1; order: 1; }
      .botones { position: static; grid-template-columns: 9rem 9rem; padding: 0; }
    }
    @media print { :host { display: none; } }`;

  const crear = (nombre, texto, datos = {}) => {
    const el = Object.assign(document.createElement(nombre), datos);
    if (texto) el.textContent = texto;
    return el;
  };
  const en = (selector) => caja.shadowRoot.querySelector(selector);

  function montar() {
    caja = document.createElement("aviso-cookies");
    caja.hidden = true;
    const hoja = new CSSStyleSheet();
    hoja.replaceSync(CSS);
    const raiz = caja.attachShadow({ mode: "open" });
    raiz.adoptedStyleSheets = [hoja];

    const seccion = crear("section", "", { lang: "es" });
    seccion.setAttribute("aria-labelledby", "t");
    const mensaje = crear("div");
    const { titulo, texto: aviso, botones: rotulos, categorias } = ajustes.mostrado;
    const texto = crear("p", `${aviso} `);
    texto.append(crear("a", ajustes.politica[0], { href: ajustes.politica[1] }));
    mensaje.append(crear("h2", titulo, { id: "t", tabIndex: -1 }), texto, crear("p", "", { className: "numero", hidden: true }));

    const todas = categorias.map(({ id }) => id);
    const lista = crear("ul", "", { id: "categorias", hidden: true });
    lista.setAttribute("role", "list");
    for (const { id, nombre, nota, empresas } of categorias) {
      const fila = crear("li");
      const casilla = crear("input", "", { type: "checkbox", id: `c-${id}`, value: id });
      casilla.setAttribute("role", "switch");
      casilla.setAttribute("aria-describedby", `n-${id}`);
      fila.append(crear("label", nombre, { htmlFor: `c-${id}` }), casilla, crear("p", nota, { id: `n-${id}` }), ...(empresas ? [crear("p", empresas)] : []));
      lista.append(fila);
    }

    const botones = crear("div", "", { className: "botones" });
    const boton = (rotulo, hacer, datos) => {
      const b = crear("button", rotulo, { type: "button", ...datos });
      b.addEventListener("click", hacer);
      botones.append(b);
      return b;
    };
    boton(rotulos.rechazar, () => elegir([]));
    boton(rotulos.aceptar, () => elegir(todas));
    // With one category there is nothing to set apart: yes or no.
    if (todas.length > 1) {
      const configurar = boton(rotulos.configurar, () => { desplegar(true); en("input").focus(); }, { className: "ancho", id: "configurar" });
      configurar.setAttribute("aria-expanded", "false");
      configurar.setAttribute("aria-controls", "categorias");
      boton(rotulos.guardar, () => elegir([...raiz.querySelectorAll("input:checked")].map(({ value }) => value)), { className: "ancho", id: "guardar", hidden: true });
      seccion.append(mensaje, lista, botones);
    } else seccion.append(mensaje, botones);
    raiz.append(seccion);
    // The first thing in the page for a screen reader and for the keyboard.
    document.body.prepend(caja);
    new ResizeObserver(dejarSitio).observe(seccion);
  }

  function desplegar(si) {
    if (ajustes.mostrado.categorias.length < 2) return;
    en("#categorias").hidden = !si;
    en("#guardar").hidden = !si;
    en("#configurar").hidden = si;
    en("#configurar").setAttribute("aria-expanded", String(si));
  }

  /** It is not a wall: the page can be used under it, and what gets the focus is never left behind it (WCAG 2.4.11). */
  function dejarSitio() {
    if (caja.hidden) html.style.removeProperty("scroll-padding-bottom");
    else html.style.setProperty("scroll-padding-bottom", `${Math.ceil(innerHeight - caja.getBoundingClientRect().top) + 8}px`);
    if (!html.getAttribute("style")) html.removeAttribute("style");
  }
  function alEnfocar({ target: el }) {
    if (!caja || caja.hidden || el === caja || !(el instanceof HTMLElement)) return;
    const [a, b] = [el.getBoundingClientRect(), caja.getBoundingClientRect()];
    if (a.bottom > b.top && a.top < b.bottom && a.right > b.left && a.left < b.right) el.scrollIntoView({ block: "nearest" });
  }

  function cerrar() {
    if (!caja || caja.hidden) return;
    const dentro = document.activeElement === caja;
    caja.hidden = true;
    dejarSitio();
    const destino = vuelta?.isConnected ? vuelta : dentro ? document.querySelector("main") : null;
    if (destino && destino !== vuelta && !destino.hasAttribute("tabindex")) destino.tabIndex = -1;
    destino?.focus({ preventScroll: true });
    vuelta = null;
  }

  function abrir(desde = null) {
    if (!caja) montar();
    const aceptadas = guardada()?.c ?? [];
    for (const casilla of caja.shadowRoot.querySelectorAll("input")) casilla.checked = aceptadas.includes(casilla.value);
    const numero = en(".numero");
    numero.hidden = true;
    desplegar(Boolean(desde));
    caja.hidden = false;
    dejarSitio();
    if (!desde) return;
    vuelta = desde;
    en("h2").focus({ preventScroll: true });
    if (!mide() || !aceptadas.includes("analitica")) return;
    // So that whoever is measured can ask for their data.
    pedir("/.nubimio/m", { t: "numero" }).then((r) => r.json()).then(({ n }) => {
      if (!n) return;
      numero.textContent = `${ajustes.numero} ${n}`;
      numero.hidden = false;
    }).catch(() => {});
  }

  // ---------- start ----------

  function arrancar() {
    try {
      ajustes = JSON.parse(document.querySelector("script[data-cookies-ajustes]").textContent);
    } catch {
      // Without its settings, no tool is loaded and the site works as it is.
      return;
    }
    try {
      porEnviar = JSON.parse(localStorage.getItem(envios())) ?? [];
    } catch {
      // Nothing left to send.
    }
    window.avisoCookies = { permitido, cargar, soltar: (id) => sueltas.delete(id), abrir: () => abrir(document.activeElement) };
    const conAviso = !ajustes.soloBoton;
    if (conAviso && !document.querySelector("[data-cookies-abrir]")) {
      const p = crear("p");
      p.append(crear("a", "Preferencias de cookies", { href: ajustes.politica[1] }));
      p.firstChild.dataset.cookiesAbrir = "";
      (document.querySelector("body > footer, footer") ?? document.body).append(p);
    }
    document.addEventListener("click", (ev) => {
      const el = ev.target instanceof Element ? ev.target.closest("[data-cookies-abrir], [data-cookies-cargar]") : null;
      if (!el) return;
      ev.preventDefault();
      if ("cookiesAbrir" in el.dataset) conAviso && abrir(el);
      else cargar(el.closest("[data-cookies-bloque]").dataset.cookiesBloque);
    });
    // Escape closes it only when there is an answer: without one, it stays.
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && guardada()) cerrar();
    });
    document.addEventListener("focusin", alEnfocar);
    document.addEventListener("nubimio:sin-permiso", () => {
      const e = guardada();
      if (e && Date.now() - e.f >= UN_DIA && (!caja || caja.hidden)) abrir();
    });
    for (const b of document.querySelectorAll("[data-cookies-cargar][hidden]")) b.hidden = false;
    if (porEnviar.length) enviar();
    if (!conAviso) return;
    aplicar(false);
    if (!guardada()) abrir();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", arrancar);
  else arrancar();
})();
