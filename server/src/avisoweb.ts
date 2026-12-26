/**
 * «Aviso legal y privacidad» de la web de un cliente (`altaweb.ts` la publica).
 *
 * El texto es el modelo del departamento Legal de Nubimio (22-12-2026) para una
 * web sin formularios, cookies ni contenido incrustado: solo se cambia con su
 * visto bueno. Los datos salen de la cuenta (los que aceptó el cliente en el
 * presupuesto) y de lo que el cliente confirma en su página del alta; nunca de
 * la maqueta. Sin titular, NIF, domicilio o correo (y, en una sociedad, sin sus
 * datos registrales) no hay página, y sin página la web no se publica (artículo
 * 10 de la LSSI).
 *
 * Funciones puras: ni base de datos ni red.
 */
import { AjustesCookies, Trozo, parrafosLegales } from './cookies/kit';
import type { ExigeRegistro } from './registrador';

export interface ProfesionAviso {
  /** Título y país en el que se obtuvo. */
  titulo: string;
  normas: string;
  /** Null si su profesión no exige colegiación. */
  colegiado: { colegio: string; numero: string } | null;
  /** Homologación o reconocimiento de un título de otro país. */
  homologacion: string;
}

/** Lo que confirma el cliente. Se guarda en `altas_web.aviso_legal`. */
export interface ConfirmacionAviso {
  /** El titular y el NIF de la cuenta que el cliente vio al confirmar; si cambian antes de publicar, confirma otra vez. */
  titular?: string;
  nif?: string;
  /** El que se enseña: el de la actividad, que puede no ser el de facturación. */
  domicilio: string;
  /** Cuándo son obligatorios: `exigeRegistro`. */
  registrales: string;
  /** Ha declarado que la entidad no consta en ningún registro. */
  sinRegistro: boolean;
  /** Actividad que necesita autorización administrativa previa: sus datos y quién la supervisa. */
  autorizacion: { datos: string; organo: string } | null;
  /** Solo profesiones reguladas (sanidad, abogacía, arquitectura…). */
  profesion: ProfesionAviso | null;
  confirmadoAt: number;
}

export interface DatosAviso extends Omit<ConfirmacionAviso, 'confirmadoAt'> {
  titular: string;
  nombreComercial: string;
  nif: string;
  correo: string;
  telefono: string;
  registro: ExigeRegistro;
}

export interface SeccionAviso {
  titulo: string;
  datos?: { nombre: string; valor: string }[];
  /** `trozos`: el mismo texto con sus enlaces, para la página. */
  parrafos: ParrafoAviso[];
}

export interface ParrafoAviso {
  /** Para los enlaces a este párrafo. */
  id?: string;
  titulo?: string;
  texto: string;
  trozos?: Trozo[];
}

export const RUTA_COOKIES = 'cookies.html';

/** Un párrafo con enlaces del aviso de cookies. */
export const parrafoDe = (trozos: Trozo[], titulo?: string): ParrafoAviso => ({
  titulo,
  texto: trozos.map((t) => (typeof t === 'string' ? t : t[0])).join(''),
  trozos,
});

export const RUTA_AVISO = 'aviso-legal.html';
const TITULO = 'Aviso legal y privacidad';

/** Los datos obligatorios que faltan, con su nombre para la administración. */
export function faltanEnAviso(d: Pick<DatosAviso, 'titular' | 'nif' | 'domicilio' | 'correo' | 'registrales' | 'sinRegistro' | 'registro'>): string[] {
  const obligatorios: [string, string][] = [
    ['el titular', d.titular],
    ['el NIF', d.nif],
    ['el domicilio', d.domicilio],
    ['el correo', d.correo],
    ...(d.registro === 'obligatorio' || (d.registro === 'declarado' && !d.sinRegistro) ? ([['los datos registrales, que indica el cliente en la página de su alta', d.registrales]] as [string, string][]) : []),
  ];
  return obligatorios.filter(([, v]) => !v.trim()).map(([n]) => n);
}

const sinPunto = (t: string) => t.trim().replace(/\.+$/, '');

/**
 * El modelo de Legal con los datos puestos. `visitas`: la web cuenta visitas (totales diarios, sin cookies). `cookies`: la
 * web lleva un mapa, un vídeo o reseñas, con su aviso (`cookiesweb.ts`).
 */
export function seccionesAviso(d: DatosAviso, o: { visitas: boolean; cookies?: AjustesCookies }): SeccionAviso[] {
  const legales = o.cookies ? parrafosLegales(o.cookies) : { privacidad: [], condiciones: [], cesion: undefined };
  const conTitulo = (apartados: typeof legales.privacidad): ParrafoAviso[] => apartados.flatMap(({ titulo, id, parrafos }) => parrafos.map((p) => ({ ...parrafoDe(p, titulo), id })));
  const datos = [
    { nombre: 'Titular', valor: d.titular },
    { nombre: 'Nombre comercial', valor: d.nombreComercial },
    { nombre: 'NIF', valor: d.nif },
    { nombre: 'Domicilio', valor: d.domicilio },
    { nombre: 'Correo electrónico', valor: d.correo },
    { nombre: 'Teléfono', valor: d.telefono },
    { nombre: 'Datos registrales', valor: d.registrales },
    { nombre: 'Autorización administrativa', valor: d.autorizacion ? `${sinPunto(d.autorizacion.datos)}. Órgano supervisor: ${sinPunto(d.autorizacion.organo)}.` : '' },
  ].filter((x) => x.valor.trim());
  const p = d.profesion;
  const profesion = p && [
    `Título: ${sinPunto(p.titulo)}.`,
    ...(p.homologacion ? [`Homologación o reconocimiento del título: ${sinPunto(p.homologacion)}.`] : []),
    ...(p.colegiado ? [`Colegio profesional: ${p.colegiado.colegio} y número de colegiado: ${sinPunto(p.colegiado.numero)}.`] : []),
    `Las normas de la profesión pueden consultarse en ${p.normas}.`,
  ];
  return [
    { titulo: 'Titular de la web', datos, parrafos: [] },
    ...(profesion ? [{ titulo: 'Datos profesionales', parrafos: [{ texto: profesion.join(' ') }] }] : []),
    {
      titulo: 'Uso de la web',
      parrafos: [
        {
          texto: `Esta web informa sobre ${d.nombreComercial} y sus servicios. Los textos, las imágenes y el logotipo pertenecen a su titular o se utilizan con permiso, y no pueden reutilizarse sin autorización. Los enlaces a otras webs se rigen por las condiciones de esas webs.`,
        },
        ...conTitulo(legales.condiciones),
      ],
    },
    {
      titulo: 'Protección de datos',
      parrafos: [
        { texto: 'El responsable de los datos es el titular indicado arriba.' },
        {
          titulo: 'Si nos escribe o nos llama',
          texto:
            'Utilizamos sus datos para atender su consulta o prestarle el servicio que nos pida. La base jurídica es la aplicación, a petición suya, de medidas previas a un contrato o el propio contrato (artículo 6.1.b del RGPD). Los conservamos mientras dure la consulta o la relación y, después, durante los plazos que exige la ley.',
        },
        {
          titulo: 'Al visitar esta web',
          texto:
            'El servidor trata la dirección IP y los datos técnicos de la conexión para mostrarla y protegerla. La base jurídica es el interés legítimo en la seguridad de la web (artículo 6.1.f del RGPD). Estos registros se conservan solo el tiempo necesario para ese fin y se eliminan de forma periódica.',
        },
        ...(o.visitas
          ? [
              {
                titulo: 'Estadísticas de visitas',
                texto:
                  'Esta web cuenta las visitas que recibe con totales diarios de visitas, páginas vistas, web de procedencia y tipo de dispositivo. No utiliza cookies ni otros identificadores para ello, no guarda la dirección IP con ese fin y los totales no permiten identificar a nadie. La base jurídica es el interés legítimo del titular en conocer el uso de su web (artículo 6.1.f del RGPD).',
              },
            ]
          : []),
        ...conTitulo(legales.privacidad),
        {
          titulo: 'Quién accede a los datos',
          texto:
            'Nubimio (nubimio.com) aloja la web y el correo por cuenta del titular, en servidores de la Unión Europea, con un contrato de protección de datos. ' +
            (legales.cesion ?? 'No se ceden datos a terceros, salvo obligación legal.'),
        },
        {
          titulo: 'Sus derechos',
          texto: `Puede solicitar el acceso, la rectificación, la supresión, la oposición, la limitación y la portabilidad de sus datos en ${d.correo || 'el correo indicado'} o en el domicilio indicado. Si considera que no se han atendido bien, puede reclamar ante la Agencia Española de Protección de Datos (www.aepd.es).`,
        },
      ],
    },
    { titulo: 'Cookies', parrafos: [o.cookies ? parrafoDe(['La información está en la ', ['política de cookies', `/${RUTA_COOKIES}`], '.']) : { texto: 'Esta web no utiliza cookies.' }] },
  ];
}

/** `https://…` o `//…`: otra web. Dentro de una lista (`srcset`), en cualquier posición. */
const OTRA_WEB = /(?:^|[\s,])(?:https?:)?\/\/[^\s/]/i;
const ETIQUETA_CON_RECURSO = /<(link|img|source|video|audio|track|input|image|use|body|table|td)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const ATRIBUTO = /([a-z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
/** Atributos que descargan algo al abrir la página. El `href` de un `<link>` solo si su `rel` lo descarga. */
const DESCARGA = /^(?:(?:data-)?(?:src|srcset|poster|background)|(?:xlink:)?href|imagesrcset)$/i;
const REL_QUE_CONECTA = /\b(stylesheet|icon|apple-touch-icon|mask-icon|preload|modulepreload|prefetch|prerender|preconnect|dns-prefetch|manifest)\b/i;

/**
 * Si al abrir la página se pide algo a otra web: esa web recibe la IP del
 * visitante, y el aviso no la nombra. Un enlace normal (`<a href>`), la dirección
 * canónica o los datos estructurados no descargan nada.
 */
function pideAOtraWeb(contenido: string): boolean {
  if (/url\(\s*["']?\s*(?:https?:)?\/\/|@import\s+["']\s*(?:https?:)?\/\//.test(contenido)) return true;
  if (/\b(?:fetch|import|importScripts|sendBeacon|EventSource|WebSocket)\s*\(\s*["'`]\s*(?:(?:https?|wss?):)?\/\/|\.open\(\s*["'`]\w+["'`]\s*,\s*["'`](?:https?:)?\/\/|\bfrom\s*["']https?:\/\/|\.(?:src|srcset|poster)\s*=\s*["'`]\s*(?:https?:)?\/\//.test(contenido)) return true;
  for (const [, etiqueta, resto] of contenido.matchAll(ETIQUETA_CON_RECURSO)) {
    const atributos = [...resto.matchAll(ATRIBUTO)].map((m) => ({ nombre: m[1].toLowerCase(), valor: m[2] ?? m[3] ?? m[4] ?? '' }));
    if (etiqueta.toLowerCase() === 'link' && !REL_QUE_CONECTA.test(atributos.find((x) => x.nombre === 'rel')?.valor ?? '')) continue;
    if (atributos.some((x) => DESCARGA.test(x.nombre) && OTRA_WEB.test(x.valor))) return true;
  }
  return false;
}

/**
 * Lo que tiene un fichero de la web (página, programa u hoja de estilos) que el
 * modelo no cubre (regla 6 de Legal), o null. El texto dice que no hay cookies ni
 * formularios, y no nombra a terceros: si los hay, hace falta otro.
 */
export function fueraDelModelo(contenido: string): string | null {
  if (/<form\b/i.test(contenido)) return 'un formulario';
  if (/<(iframe|embed|object)\b/i.test(contenido)) return 'contenido incrustado de otra web';
  if (/<script\b[^>]*\bsrc\s*=\s*["']?\s*(https?:)?\/\//i.test(contenido)) return 'un programa de otra web';
  if (/document\s*\.\s*cookie|cookieStore|localStorage|sessionStorage|indexedDB/.test(contenido)) return 'cookies o datos guardados en el navegador';
  if (pideAOtraWeb(contenido)) return 'imágenes, estilos, letras u otros recursos de otra web';
  return null;
}

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const textoHtml = (p: ParrafoAviso): string =>
  p.trozos ? p.trozos.map((t) => (typeof t === 'string' ? esc(t) : `<a href="${esc(t[1])}" rel="noopener">${esc(t[0])}</a>`)).join('') : esc(p.texto);

/**
 * La página, con la cabecera (hoja de estilos, icono, color) y las clases de la portada para que se vea como el resto.
 * El papel es siempre blanco: en muchas webs el color de cada sección lo pone la sección, y el del cuerpo es oscuro.
 * También la de la política de cookies.
 */
export function paginaAviso(secciones: SeccionAviso[], nombre: string, portada: string, titulo = TITULO): string {
  // Solo las etiquetas de aspecto: ni datos estructurados, ni programas, ni la descripción de la portada.
  const cabeza = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(portada)?.[1] ?? '';
  const aspecto = [
    ...(cabeza.match(/<link\b[^>]*\brel=["'](?:stylesheet|icon|preload)["'][^>]*>/gi) ?? []),
    ...(cabeza.match(/<meta\b[^>]*\bname=["']theme-color["'][^>]*>/gi) ?? []),
    ...(cabeza.match(/<style\b[\s\S]*?<\/style>/gi) ?? []),
  ];
  const clases = /<body\b[^>]*\bclass=["']([^"']*)["']/i.exec(portada)?.[1] ?? '';
  const cuerpo = secciones
    .map((s, i) => {
      const datos = s.datos?.length ? `<ul>${s.datos.map((d) => `<li><strong>${esc(d.nombre)}:</strong> ${esc(d.valor)}</li>`).join('')}</ul>` : '';
      return `<section><h2>${i + 1}. ${esc(s.titulo)}</h2>${datos}${s.parrafos.map((p) => `<p${p.id ? ` id="${esc(p.id)}"` : ''}>${p.titulo ? `<strong>${esc(p.titulo)}.</strong> ` : ''}${textoHtml(p)}</p>`).join('')}</section>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>${esc(`${titulo} · ${nombre}`)}</title>
${aspecto.join('\n')}
<style>
body { background: #fff !important; color: #1b1b1b !important; }
.aviso-legal :is(h1, h2, p, li, strong, a) { color: inherit; text-align: start; }
/* La web puede sangrar sus titulares: aquí van alineados con el texto. */
.aviso-legal :is(h1, h2) { padding: 0; }
.aviso-legal { max-width: 46rem; margin-inline: auto; padding: 2.5rem 1.25rem 4rem; line-height: 1.6; overflow-wrap: anywhere; }
.aviso-legal h1 { font-size: clamp(1.75rem, 5vw, 2.5rem); line-height: 1.15; margin: 1.5rem 0 1rem; }
.aviso-legal h2 { font-size: 1.25rem; line-height: 1.3; margin: 2rem 0 0.5rem; }
.aviso-legal p, .aviso-legal li { margin: 0 0 0.75rem; }
.aviso-legal ul { margin: 0; padding: 0; list-style: none; }
</style>
</head>
<body class="${esc(clases)}">
<main class="aviso-legal">
<p><a href="/">Volver a la web</a></p>
<h1>${esc(titulo)}</h1>
${cuerpo}
</main>
</body>
</html>
`;
}

/** El enlace al aviso en el pie de una página (o al final, si no tiene pie). */
export function conEnlaceAlAviso(html: string): string {
  return enElPie(html, `<p><a href="/${RUTA_AVISO}">${TITULO}</a></p>`);
}

/** Añade algo al final del pie de una página (o de la página, si no tiene pie). */
export function enElPie(html: string, enlace: string): string {
  // Dentro del contenedor del pie, si lo hay, para que siga sus márgenes.
  const cierre = [...html.matchAll(/(?:<\/div>\s*)?<\/footer>/gi)].at(-1) ?? [...html.matchAll(/<\/body>/gi)].at(-1);
  return cierre ? html.slice(0, cierre.index) + enlace + html.slice(cierre.index) : html + enlace;
}
