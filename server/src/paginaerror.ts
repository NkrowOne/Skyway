/**
 * Páginas de error de las webs alojadas.
 *
 * Lo que ve quien visita una web alojada en Skyway cuando la web no carga: el
 * código en grande y, detrás, un cursor que lo teclea («404_»); debajo, qué
 * pasa y qué se puede hacer. Es el mismo diseño que las páginas de error de
 * nubimio.com, sin marca: sale en webs de clientes, así que no lleva logo, ni
 * nombre, ni enlaces a otro sitio.
 *
 * Se usa en cuatro sitios:
 *  - **Nadie sirve el dominio** (servicio parado, sin desplegar o un nombre
 *    que no es de ninguna web): Traefik pide la página a Skyway
 *    (`paginaerrortraefik.ts`, `routes/paginaerror.ts`).
 *  - **El contenedor no responde** (502 y 504): igual, por un middleware que
 *    lleva cada servicio en sus etiquetas.
 *  - **Webs estáticas**: la página va dentro de la imagen (`webestatica.ts`).
 *  - **El escudo ha cortado la petición**: Traefik la lee de `escudo/bloqueado.html`.
 *
 * Por eso cada página es un único HTML sin nada fuera: la hoja de estilos y la
 * letra van dentro. Se sirve en el dominio de una web que no responde, y
 * cualquier fichero que pidiera fallaría igual. Sin JavaScript: el tecleo es
 * CSS (opacidad y transform, a saltos) y, con movimiento reducido, el código
 * sale escrito y nada parpadea.
 *
 * Nada de lo que se pinta viene de la petición: ni la dirección, ni el
 * dominio, ni el detalle del fallo. «Volver a intentarlo» es un enlace a la
 * dirección de la propia página (`href` vacío).
 *
 * Este módulo es puro: no lee la base ni el entorno.
 */
import crypto from 'crypto';
import { LETRA_WOFF2_BASE64 } from './paginaerrorletra';

/** Qué se ofrece debajo del mensaje. */
export type AccionesError =
  /** «Volver al inicio». La dirección no sirve; la web, sí. */
  | 'inicio'
  /** «Volver a intentarlo» y «Volver al inicio». Un fallo que puede ser de una sola página. */
  | 'reintentar'
  /** Solo «Volver a intentarlo»: el inicio fallaría igual. */
  | 'solo-reintentar'
  /** Nada: no hay web a la que volver. */
  | 'ninguna';

export interface FichaError {
  /** Código HTTP con el que se responde y que se pinta. */
  codigo: number;
  /** El título, en dos pesos: la primera parte en grueso. */
  titulo: { grueso: string; resto: string };
  texto: string;
  acciones: AccionesError;
}

/** Textos comunes de la página. */
export const TEXTOS_ERROR = {
  reintentar: 'Volver a intentarlo',
  inicio: 'Volver al inicio',
  /** Lo que oye un lector de pantalla en lugar de las cifras. */
  codigo: (codigo: number) => `Error ${codigo}`,
} as const;

const EN_UNOS_MINUTOS = 'Vuelve a intentarlo en unos minutos.';

/** Los códigos con ficha propia. Los demás salen con la de su familia (`fichaDe`). */
const FICHAS: readonly FichaError[] = [
  {
    codigo: 400,
    titulo: { grueso: 'Petición', resto: 'no válida' },
    texto: 'La dirección no tiene un formato válido. Comprueba el enlace.',
    acciones: 'inicio',
  },
  {
    codigo: 401,
    titulo: { grueso: 'Acceso', resto: 'restringido' },
    texto: 'Esta página solicita usuario y contraseña.',
    acciones: 'solo-reintentar',
  },
  {
    codigo: 403,
    titulo: { grueso: 'Acceso', resto: 'no permitido' },
    texto: 'No tienes permiso para abrir esta página o completar esta acción.',
    acciones: 'inicio',
  },
  {
    codigo: 404,
    titulo: { grueso: 'Esta página', resto: 'no existe' },
    texto: 'La dirección ha cambiado o no es correcta.',
    acciones: 'inicio',
  },
  {
    codigo: 405,
    titulo: { grueso: 'Acción', resto: 'no permitida' },
    texto: 'Esta dirección no admite ese tipo de petición.',
    acciones: 'inicio',
  },
  {
    codigo: 429,
    titulo: { grueso: 'Demasiadas', resto: 'peticiones' },
    texto: 'Se ha superado el límite de peticiones. Espera unos minutos antes de volver a intentarlo.',
    acciones: 'solo-reintentar',
  },
  {
    codigo: 500,
    titulo: { grueso: 'Error', resto: 'del servidor' },
    texto: `No se ha podido cargar la página. ${EN_UNOS_MINUTOS}`,
    acciones: 'reintentar',
  },
  {
    codigo: 502,
    titulo: { grueso: 'Error', resto: 'de conexión' },
    texto: `Un servicio necesario para cargar la página no ha respondido correctamente. ${EN_UNOS_MINUTOS}`,
    acciones: 'reintentar',
  },
  {
    codigo: 503,
    titulo: { grueso: 'Servicio', resto: 'no disponible' },
    texto: `La web no está disponible en este momento. ${EN_UNOS_MINUTOS}`,
    acciones: 'reintentar',
  },
  {
    codigo: 504,
    titulo: { grueso: 'Tiempo de espera', resto: 'agotado' },
    texto: `La página ha tardado demasiado en responder. ${EN_UNOS_MINUTOS}`,
    acciones: 'reintentar',
  },
];

const POR_CODIGO = new Map(FICHAS.map((f) => [f.codigo, f]));

/** Códigos con ficha propia, en orden. */
export const CODIGOS_CON_FICHA: readonly number[] = FICHAS.map((f) => f.codigo);

/** ¿Es un código de error HTTP (400 a 599)? */
export function esCodigoDeError(codigo: number): boolean {
  return Number.isInteger(codigo) && codigo >= 400 && codigo <= 599;
}

/**
 * La ficha de un código de error. Uno sin ficha propia sale con la de su
 * familia y con su propio número: un 418 es «Página no disponible»; un 507,
 * «Error del servidor». Lo que no es un código de error, como un 500.
 */
export function fichaDe(codigo: number): FichaError {
  const propia = POR_CODIGO.get(codigo);
  if (propia) return propia;
  if (!esCodigoDeError(codigo)) return POR_CODIGO.get(500)!;
  if (codigo >= 500) return { ...POR_CODIGO.get(500)!, codigo };
  return {
    codigo,
    titulo: { grueso: 'Página', resto: 'no disponible' },
    texto: 'No se ha podido abrir esta página.',
    acciones: 'inicio',
  };
}

/**
 * Nadie sirve este nombre y no es de ninguna web de Skyway: un dominio que
 * apunta al servidor sin web, o la IP del servidor. No hay inicio al que volver.
 */
export const FICHA_SIN_WEB: FichaError = {
  codigo: 404,
  titulo: { grueso: 'Web', resto: 'no encontrada' },
  texto: 'En esta dirección no hay ninguna web publicada.',
  acciones: 'ninguna',
};

/**
 * El nombre es de una web de Skyway, pero ahora no la sirve nadie: el servicio
 * está parado, no se ha desplegado todavía o está entre dos versiones. Es un
 * 503 y no un 404: la web existe, y un buscador que pase en ese momento no la
 * da por eliminada.
 */
export const FICHA_PARADA: FichaError = { ...POR_CODIGO.get(503)!, acciones: 'solo-reintentar' };

/**
 * El escudo ha cortado la petición o tiene bloqueada la conexión (docs/ESCUDO.md).
 * Traefik la sirve desde un fichero, `escudo/bloqueado.html`, porque tiene que
 * salir aunque Skyway esté parado: `npx vitest run test/escudo.test.ts -u` lo rehace.
 */
export const FICHA_BLOQUEADA: FichaError = {
  codigo: 403,
  titulo: { grueso: 'Acceso', resto: 'bloqueado' },
  texto:
    'El sistema de seguridad de esta web ha bloqueado el acceso de forma preventiva. Si crees que se trata de un error, vuelve a intentarlo dentro de unas horas o desde otra conexión.',
  acciones: 'inicio',
};

// ---------- alineación óptica ----------

/**
 * El aire que deja cada letra de Figtree en grueso a su izquierda dentro de su
 * caja, en centésimas de em. La primera palabra del título se adelanta eso
 * (clases `.oN` de la hoja: un estilo en línea no pasaría la política de
 * contenido), y su tinta cae en la misma vertical que la del código. Lo que no
 * está aquí no se mueve.
 */
const AIRE_GRUESO: readonly (readonly [string, number])[] = [
  ['BDEFHIKLMNPRÉÑ¡', 8],
  ['UÚ', 7],
  ['Íbhiklmnpr', 6],
  ['uúí1«', 5],
  ['CGOQÓSZ03568', 4],
  ['acdegoqsáéóz479', 3],
  ['f2', 2],
  ['AJTVWXYÁtvwxy¿', 1],
];

function aireDe(texto: string): number {
  const letra = texto.trimStart().charAt(0);
  return AIRE_GRUESO.find(([letras]) => letra !== '' && letras.includes(letra))?.[1] ?? 0;
}

// ---------- la hoja ----------

/**
 * Los colores y las medidas son los de nubimio.com («Papel y cursor»): papel
 * frío, tinta azul noche y el cian solo en el cursor. Con el sistema en oscuro,
 * la noche de esa misma paleta.
 *
 * El código: las cifras van en cajas del ancho de una cifra tabular de Figtree
 * en grueso (0,632 em), así las tres ocupan lo mismo con cualquier código y con
 * la letra de reserva, y el cursor sabe cuánto avanza al teclear. La tinta de
 * la primera cifra cae en el margen (`--aire`: lo que deja a su izquierda; un
 * código de error empieza por 4 o por 5). Con las juntas y el cursor, «404_»
 * mide `--ancho` em: el cuerpo se saca del ancho de la página para ir de margen
 * a margen, sin pasar del 58 % del alto de la pantalla (el mensaje y los
 * botones caben debajo) ni de 23 rem (en escritorio, grande y no gigante).
 */
const HOJA = `@font-face{font-family:"Figtree error";src:url(data:font/woff2;base64,${LETRA_WOFF2_BASE64}) format("woff2");font-weight:400 700;font-style:normal;font-display:swap}
@font-face{font-family:"Figtree reserva";src:local("Arial"),local("Helvetica Neue"),local("Liberation Sans");size-adjust:100.65%;ascent-override:94.39%;descent-override:24.84%;line-gap-override:0%}
:root{color-scheme:light dark;--fondo:#f4f4f7;--texto:#131928;--texto-2:#4b5264;--cursor:#0bb5d8;--foco:#131928;--boton:#131928;--boton-texto:#fff;--boton-encima:#2a3349;--seleccion:#131928;--seleccion-texto:#f4f4f7;--margen:max(clamp(1rem,3.2vw,3rem),calc((100vw - 74rem)/2),env(safe-area-inset-left,0px),env(safe-area-inset-right,0px));--vw-marco:min(1vw,.78rem)}
@media (prefers-color-scheme:dark){:root{--fondo:#131928;--texto:#f4f4f7;--texto-2:#a7aebe;--foco:#0bb5d8;--boton:#f4f4f7;--boton-texto:#131928;--boton-encima:#fff;--seleccion:#0bb5d8;--seleccion-texto:#131928}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%;background:var(--fondo);-webkit-tap-highlight-color:transparent}
body{margin:0;display:grid;min-height:100vh;min-height:100svh;background:var(--fondo);color:var(--texto);font-family:"Figtree error","Figtree reserva",system-ui,sans-serif;font-size:clamp(.9375rem,.88rem + .25vw,1rem);font-weight:400;line-height:1.55;font-kerning:normal;overflow-wrap:break-word;font-synthesis-weight:none;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility}
h1,p{margin:0}
::selection{background:var(--seleccion);color:var(--seleccion-texto)}
:focus-visible{outline:2px solid var(--foco);outline-offset:2px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
main{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));column-gap:clamp(1rem,calc(1.6*var(--vw-marco)),1.5rem);row-gap:clamp(2rem,calc(3.2*var(--vw-marco)),3rem);align-content:center;padding:max(2rem,env(safe-area-inset-top,0px)) var(--margen) max(4rem,env(safe-area-inset-bottom,0px))}
main>*{grid-column:1/-1;min-width:0}
.codigo{--cifra:.632em;--junta:-.04em;--paso:calc(var(--cifra) + var(--junta));--aire:.0275em;--ancho:2.2885;font-size:min(calc((100vw - 2*var(--margen))/var(--ancho)),58vh,23rem);font-size:min(calc((100vw - 2*var(--margen))/var(--ancho)),58svh,23rem);font-weight:700;line-height:.74;font-variant-numeric:tabular-nums;white-space:nowrap}
.codigo--5{--aire:.0688em;--ancho:2.2472}
.cifras{display:inline-block;margin-left:calc(-1*var(--aire))}
.cifra{display:inline-block;width:var(--cifra);text-align:center}
.cifra+.cifra{margin-left:var(--junta)}
.guion{display:inline-block}
.cursor{display:inline-block;width:.47em;height:.133em;margin-left:.03em;vertical-align:-.151em;background:var(--cursor);pointer-events:none}
@media (prefers-reduced-motion:no-preference){.codigo{--espera:260ms;--tecla:120ms}.cifra{animation:tecla 1ms step-end backwards}.cifra--1{animation-delay:calc(var(--espera) + var(--tecla))}.cifra--2{animation-delay:calc(var(--espera) + 2*var(--tecla))}.cifra--3{animation-delay:calc(var(--espera) + 3*var(--tecla))}.guion{animation:avanza calc(3*var(--tecla)) step-end backwards;animation-delay:var(--espera)}.cursor{animation:parpadeo 1.05s steps(1,end) 4;animation-delay:calc(var(--espera) + 3*var(--tecla) + 80ms)}}
@keyframes tecla{from{opacity:0}}
@keyframes avanza{from{transform:translateX(calc(-3*var(--paso) + var(--junta) - .03em + var(--aire)))}33.33%{transform:translateX(calc(-2*var(--paso)))}66.67%{transform:translateX(calc(-1*var(--paso)))}}
@keyframes parpadeo{from{opacity:1}50%{opacity:0}to{opacity:0}}
.mensaje{display:grid;gap:1rem}
h1{font-size:clamp(1.875rem,1.2rem + 2.1vw,2.75rem);font-weight:400;line-height:1.02;letter-spacing:-.035em;text-wrap:balance;overflow-wrap:anywhere}
h1 b{font-weight:700}
.o1{margin-left:-.01em}.o2{margin-left:-.02em}.o3{margin-left:-.03em}.o4{margin-left:-.04em}.o5{margin-left:-.05em}.o6{margin-left:-.06em}.o7{margin-left:-.07em}.o8{margin-left:-.08em}
.texto{max-width:56ch;color:var(--texto-2);font-size:clamp(1.0625rem,.98rem + .32vw,1.25rem);line-height:1.35;letter-spacing:-.012em;text-wrap:balance}
.acciones{display:flex;flex-wrap:wrap;gap:.75rem}
.boton{display:inline-flex;flex-shrink:0;align-items:center;justify-content:center;max-width:100%;min-height:2.75rem;padding:.5rem 1.375rem;background:var(--boton);color:var(--boton-texto);border-radius:999px;font-size:clamp(.9375rem,.88rem + .25vw,1rem);font-weight:600;line-height:1.2;letter-spacing:-.005em;text-align:center;text-decoration:none;text-wrap:balance;overflow-wrap:anywhere;touch-action:manipulation;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;transition:transform 140ms cubic-bezier(.23,1,.32,1)}
.boton:active{transform:scale(.97)}
.boton--contorno{background:transparent;color:var(--texto);border:1.5px solid var(--texto)}
@media (hover:hover) and (pointer:fine){.boton:hover{background:var(--boton-encima)}.boton--contorno:hover{background:color-mix(in srgb,var(--texto) 7%,transparent)}}
@media (max-width:699px){main{align-content:start;padding-top:max(3rem,env(safe-area-inset-top,0px))}.acciones{flex-direction:column}}
@media (min-width:1100px){main{padding-bottom:6rem}.mensaje{grid-column:1/8}.acciones{grid-column:8/-1;align-self:end;justify-content:flex-end}}
@media (forced-colors:active){.boton{border:2px solid ButtonText}.cursor{forced-color-adjust:none;background:CanvasText}:focus-visible{outline-color:Highlight}}
@media print{.cifra,.guion,.cursor{animation:none}}
`;

/**
 * Política de contenido con la que Skyway sirve estas páginas: nada de fuera,
 * solo esta hoja (por su huella, no «cualquier estilo en línea») y la letra
 * que lleva dentro.
 */
export const CSP_PAGINA_ERROR = [
  "default-src 'none'",
  `style-src 'sha256-${crypto.createHash('sha256').update(HOJA).digest('base64')}'`,
  'font-src data:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

// ---------- la página ----------

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function html(texto: string): string {
  return texto.replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

/** El título completo, en una línea. */
export function tituloDe(ficha: FichaError): string {
  return `${ficha.titulo.grueso} ${ficha.titulo.resto}`;
}

function acciones(ficha: FichaError): string {
  const reintentar = (clase = '') => `<a class="boton${clase}" href="">${html(TEXTOS_ERROR.reintentar)}</a>`;
  const inicio = (clase = '') => `<a class="boton${clase}" href="/">${html(TEXTOS_ERROR.inicio)}</a>`;
  const botones =
    ficha.acciones === 'reintentar'
      ? [reintentar(), inicio(' boton--contorno')]
      : ficha.acciones === 'solo-reintentar'
        ? [reintentar()]
        : ficha.acciones === 'inicio'
          ? [inicio()]
          : [];
  return botones.length > 0 ? `<div class="acciones">\n${botones.join('\n')}\n</div>\n` : '';
}

const paginas = new Map<string, string>();

/**
 * El HTML completo de una página de error. Las fichas son unas pocas y no
 * cambian: cada página se compone una vez y se guarda.
 */
export function paginaDeError(ficha: FichaError): string {
  const clave = JSON.stringify([ficha.codigo, ficha.titulo.grueso, ficha.titulo.resto, ficha.texto, ficha.acciones]);
  const hecha = paginas.get(clave);
  if (hecha !== undefined) return hecha;

  const codigo = esCodigoDeError(ficha.codigo) ? ficha.codigo : 500;
  const cifras = [...String(codigo)];
  const aire = aireDe(ficha.titulo.grueso);
  const pagina = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${html(tituloDe(ficha))} · ${html(TEXTOS_ERROR.codigo(codigo))}</title>
<style>${HOJA}</style>
</head>
<body>
<main>
<p class="codigo codigo--${cifras[0]}"><span class="sr">${html(TEXTOS_ERROR.codigo(codigo))}</span><span class="cifras" aria-hidden="true">${cifras
    .map((cifra, i) => `<span class="cifra cifra--${i + 1}">${cifra}</span>`)
    .join('')}<span class="guion"><span class="cursor"></span></span></span></p>
<div class="mensaje">
<h1><b${aire > 0 ? ` class="o${aire}"` : ''}>${html(ficha.titulo.grueso)}</b> ${html(ficha.titulo.resto)}</h1>
<p class="texto">${html(ficha.texto)}</p>
</div>
${acciones(ficha)}</main>
</body>
</html>
`;
  paginas.set(clave, pagina);
  return pagina;
}

// ---------- qué se responde a quién ----------

export type FormatoError = 'html' | 'json' | 'texto';

/**
 * Qué formato espera quien hizo la petición, por su cabecera `Accept`. Un
 * navegador pide `text/html`; el `fetch` de una aplicación o un script, no, y
 * una página entera no les sirve de nada: reciben el título, en JSON si lo
 * piden y si no en texto.
 */
export function formatoDeError(accept: unknown): FormatoError {
  const pedido = typeof accept === 'string' ? accept.toLowerCase() : '';
  if (pedido.includes('text/html') || pedido.includes('application/xhtml+xml')) return 'html';
  if (pedido.includes('application/json') || pedido.includes('+json')) return 'json';
  return 'texto';
}
