/**
 * Preparar el texto de un correo para que lo lea un programa: lo que se ve, sin
 * lo oculto, y sin lo que abre una cuenta o identifica a alguien
 * (`correoagentes.ts`; Ciberseguridad y Legal, 22-12-2026).
 *
 * Solo funciones puras. En la duda se tapa: quien necesite el original lo abre
 * en el panel con su sesión.
 */
import { getDomain } from 'tldts';

/** Sin tildes y en minúsculas, para comparar. NFKC: las letras «anchas» o de fantasía cuentan como las normales. */
export const enLlano = (t: string): string => t.normalize('NFKC').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Caracteres que no se ven, cambian el sentido de la escritura o esconden texto dentro de otro. */
const INVISIBLES = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;

export function limpiar(texto: string): string {
  return texto
    .normalize('NFC')
    .replace(INVISIBLES, '')
    .replace(/\r\n?/g, '\n')
    // Las letras y cifras «anchas», a normales: si no, un código escrito así no se reconocería.
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    // Los de control, antes que los espacios: intercalados, dejarían miles seguidos y la expresión de abajo los recorrería desde cada uno.
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------- HTML ----------

const SIN_CIERRE = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
/** Lo de dentro no es texto del mensaje. */
const SIN_TEXTO = new Set(['head', 'title', 'template', 'noscript', 'svg', 'math', 'object', 'iframe', 'select', 'textarea']);
/** Lo que puede ir en `<head>`. Con cualquier otra etiqueta o con texto empieza el cuerpo, aunque nadie escriba `</head>`. */
const DE_CABEZA = new Set(['base', 'link', 'meta', 'noscript', 'script', 'style', 'template', 'title']);
const DE_BLOQUE = new Set(['address', 'article', 'blockquote', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'ol', 'p', 'pre', 'section', 'table', 'tr', 'ul', 'br']);

const CERO = '0*(?:\\.0*)?[01]?(?:px|pt|em|rem|%)?(?:!important)?(?:;|$)';
/** Lo esconde a ello y a todo lo de dentro. */
const OCULTO = new RegExp(
  [
    'display:none',
    'visibility:(?:hidden|collapse)',
    'mso-hide:all',
    'opacity:0*(?:\\.0\\d*)?%?(?:!important)?(?:;|$)',
    `(?:^|;)max-(?:height|width):${CERO}`,
    '(?:text-indent|left|top|right|margin-left|margin-top):-\\d{3,}',
    'clip:rect\\(0|clip-path:inset\\((?:50|100)%',
    'transform:scale\\(0',
  ].join('|'),
);
const SIN_TAMANO = new RegExp(`(?:^|;)(?:height|width):${CERO}`);
/** La letra a cero se hereda, pero lo de dentro puede volver a darle tamaño: muchas plantillas lo hacen. */
const LETRA = /(?:^|;)(?:font-size:|font:(?:[^;]*[^\d.;])?(?=[\d.]+(?:px|pt|em|rem|%)?[/ ]))([^;]*)/g;
const LETRA_CERO = new RegExp(`^${CERO.replace('(?:;|$)', '(?:[/ ]|$)')}`);
/** Los espacios, lo primero: cien mil seguidos harían que cada expresión los recorriera desde todos. */
const llano = (css: string) => css.toLowerCase().replace(/\s+/g, ' ').replace(/\/\*[\s\S]*?\*\//g, '').replace(/ ?([:;,(!]) ?/g, '$1').trim();
/** Ninguna plantilla escribe un estilo así de largo: cuenta como oculto. */
const MAX_ESTILO = 2_000;
/** Todo el HTML de un mensaje. Quien llama comprueba antes que no pasa. */
export const MAX_HTML = 200_000;

interface Efecto {
  oculto: boolean;
  /** null: no dice nada de la letra. */
  sinLetra: boolean | null;
}
function efectoDe(css: string): Efecto {
  if (css.length > MAX_ESTILO) return { oculto: true, sinLetra: null };
  const c = llano(css);
  const letra = [...c.matchAll(LETRA)].at(-1)?.[1];
  return {
    oculto: OCULTO.test(c) || (SIN_TAMANO.test(c) && /overflow(?:-[xy])?:(?:hidden|clip)/.test(c)),
    sinLetra: /(?:^|;)color:(?:transparent|rgba\([^)]*,0?\.?0*\))/.test(c) ? true : letra === undefined ? null : LETRA_CERO.test(letra),
  };
}

/** Lo que la hoja del propio correo esconde siempre: `.clase`, `#id` o etiqueta. Lo de `@media` depende de la pantalla y no cuenta. */
function reglasOcultas(html: string): Map<string, Efecto> {
  const out = new Map<string, Efecto>();
  const minus = html.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  for (let i = minus.indexOf('<style'); i >= 0; ) {
    const abre = minus.indexOf('>', i);
    const cierra = abre < 0 ? -1 : minus.indexOf('</style', abre);
    if (cierra < 0) break;
    for (const [selector, reglas] of reglasDe(minus.slice(abre + 1, cierra))) {
      const e = efectoDe(reglas);
      if (!e.oculto && !e.sinLetra) continue;
      for (const uno of selector.split(',')) {
        const ultimo = uno.trim().split(/[\s>+~]+/).at(-1)?.replace(/:.*$/, '') ?? '';
        const marcas = ultimo.match(/[.#][\w-]+/g) ?? (/^[a-z][\w-]*$/.test(ultimo) ? [ultimo] : []);
        for (const m of marcas) out.set(m, e);
      }
    }
    i = minus.indexOf('<style', cierra);
  }
  return out;
}

/** Selector y contenido de cada regla, de una pasada, sin lo que va dentro de `@media` y similares. */
function reglasDe(css: string): [string, string][] {
  const out: [string, string][] = [];
  const base = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '');
  let nivel = 0;
  let desde = 0;
  let selector = '';
  for (const { 0: c, index } of base.matchAll(/[{};]/g)) {
    if (c === '{') {
      if (nivel++ === 0) {
        selector = base.slice(desde, index).trim();
        desde = index + 1;
      }
    } else if (c === '}') {
      if (nivel > 0 && --nivel === 0 && !selector.startsWith('@')) out.push([selector, base.slice(desde, index)]);
      if (nivel === 0) desde = index + 1;
    } else if (nivel === 0) desde = index + 1;
  }
  return out;
}

interface Etiqueta {
  cierre: boolean;
  nombre: string;
  attrs: Map<string, string>;
  sola: boolean;
  /** Dónde sigue el texto. */
  fin: number;
}

/**
 * La etiqueta que empieza en `i`, como la entiende un navegador: las comillas
 * solo cuentan después de un «=» y el primer atributo repetido gana. null si no
 * termina. De una pasada: un correo no puede hacer que se recorra entero por cada «<».
 */
function leerEtiqueta(html: string, i: number): Etiqueta | null {
  const inicio = /<(\/?)([a-z][^\s/>]{0,60})/iy;
  inicio.lastIndex = i;
  const m = inicio.exec(html);
  if (!m) return null;
  const attrs = new Map<string, string>();
  const nombre = /[\s/]*([^\s/>=][^\s/>=]*)?/y;
  const igual = /\s*=\s*/y;
  const suelto = /[^\s>]*/y;
  let p = inicio.lastIndex;
  for (;;) {
    nombre.lastIndex = p;
    const a = nombre.exec(html)!;
    p = nombre.lastIndex;
    if (p >= html.length) return null;
    if (a[1] === undefined) {
      if (html[p] === '>') return { cierre: m[1] !== '', nombre: m[2].toLowerCase(), attrs, sola: html[p - 1] === '/', fin: p + 1 };
      p++; // Un «=» perdido.
      continue;
    }
    let valor = '';
    igual.lastIndex = p;
    if (igual.test(html)) {
      p = igual.lastIndex;
      const comilla = html[p];
      if (comilla === '"' || comilla === "'") {
        const cierra = html.indexOf(comilla, p + 1);
        if (cierra < 0) return null;
        valor = html.slice(p + 1, cierra);
        p = cierra + 1;
      } else {
        suelto.lastIndex = p;
        valor = suelto.exec(html)![0];
        p = suelto.lastIndex;
      }
    }
    const clave = a[1].toLowerCase();
    if (!attrs.has(clave)) attrs.set(clave, valor);
  }
}

const NOMBRADAS: Record<string, string> = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', euro: '€', middot: '·', bull: '•', hellip: '…', ndash: '–', mdash: '—', laquo: '«', raquo: '»', iquest: '¿', iexcl: '¡', aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', uuml: 'ü', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', Uuml: 'Ü', agrave: 'à', egrave: 'è', ograve: 'ò', iuml: 'ï', ccedil: 'ç', Agrave: 'À', Egrave: 'È', Ograve: 'Ò', Iuml: 'Ï', Ccedil: 'Ç', ordf: 'ª', ordm: 'º', deg: '°', copy: '©', reg: '®', trade: '™', times: '×', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’' };
function entidades(t: string): string {
  return t.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi, (_todo, hex, dec, nombre) => {
    if (nombre) return NOMBRADAS[nombre] ?? NOMBRADAS[String(nombre).toLowerCase()] ?? ' ';
    const n = hex ? parseInt(hex, 16) : Number(dec);
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ' ';
  });
}

/** Dónde acaba una línea y dónde un párrafo, hasta saber cuántos van seguidos. `limpiar` los quitaría. */
const LINEA = '\u001e';
const PARRAFO = '\u001d';
const DE_PARRAFO = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'hr']);
/** Varias etiquetas seguidas son un solo salto, como en un navegador. El `<br>` que cierra una línea no añade otra; el de una línea vacía, sí. */
const conParrafos = (t: string): string =>
  t.replace(/[\n \u001d\u001e]+/g, (hueco) => {
    if (!hueco.includes(PARRAFO) && !hueco.includes(LINEA)) return hueco;
    return hueco.includes(PARRAFO) || hueco.replace(/ /g, '').lastIndexOf('\n') > 0 ? '\n\n' : '\n';
  });

/**
 * El texto que vería una persona al abrir el HTML. Lo que se esconde (por estilo,
 * por atributo o en un comentario) no sale, ni tampoco si la etiqueta se queda
 * sin cerrar: se pierde texto antes que enseñar algo que nadie vería.
 *
 * `mensaje`: solo lo que se ha escrito, sin las citas, con sus párrafos y sus listas.
 * Una cita se ve en cualquier programa: si no se cierra, se queda, porque lo que
 * escribió la persona puede ir detrás.
 */
export function textoVisible(html: string, mensaje = false): string {
  const reglas = reglasOcultas(html);
  const limpio = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style|xml)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  /** `oculto` y `sinLetra`: contando lo que heredan de las etiquetas que las contienen. */
  const pila: { nombre: string; oculto: boolean; sinLetra: boolean; cita: number | null }[] = [];
  /** Cuántas hay abiertas de cada una: un cierre que no abre nadie no recorre la pila. */
  const abiertas = new Map<string, number>();
  const oculto = () => pila.at(-1)?.oculto === true || pila.at(-1)?.sinLetra === true;
  const trozos: string[] = [];
  let desde = 0;
  /** Cierra la última etiqueta abierta. Si es una cita, quita lo que se había leído desde que empezó. */
  const cerrar = () => {
    const { nombre, cita } = pila.pop()!;
    abiertas.set(nombre, abiertas.get(nombre)! - 1);
    if (cita !== null) trozos.length = cita;
    return nombre;
  };
  const texto = (hasta: number) => {
    if (pila.at(-1)?.nombre === 'head' && /\S/.test(limpio.slice(desde, hasta))) cerrar();
    if (!oculto()) trozos.push(entidades(limpio.slice(desde, hasta).replace(/\s+/g, ' ')));
  };
  for (let i = limpio.indexOf('<'); i >= 0; i = limpio.indexOf('<', i)) {
    if (!/[a-z/!?]/i.test(limpio[i + 1] ?? '')) {
      i++; // «precio < 200».
      continue;
    }
    texto(i);
    const e = leerEtiqueta(limpio, i);
    if (!e) {
      // `<!doctype>`, `<?xml?>`, `</>`: no son texto. Una etiqueta sin terminar se lleva el resto, como en un navegador.
      const cierra = /[a-z]/i.test(limpio[i + 1]) || /^\/[a-z]/i.test(limpio.slice(i + 1, i + 3)) ? -1 : limpio.indexOf('>', i);
      desde = cierra < 0 ? limpio.length : cierra + 1;
      i = desde;
      continue;
    }
    desde = e.fin;
    i = e.fin;
    if (e.cierre) {
      while (abiertas.get(e.nombre) && cerrar() !== e.nombre);
    } else if (!SIN_CIERRE.has(e.nombre) && !e.sola) {
      if (pila.at(-1)?.nombre === 'head' && !DE_CABEZA.has(e.nombre)) cerrar();
      const dentro = pila.at(-1);
      const suyas = [e.nombre, ...(e.attrs.get('class') ?? '').split(/\s+/).map((c) => `.${c.toLowerCase()}`), `#${(e.attrs.get('id') ?? '').toLowerCase()}`].flatMap((m) => reglas.get(m) ?? []);
      const estilo = efectoDe(entidades(e.attrs.get('style') ?? ''));
      const letra = estilo.sinLetra ?? (suyas.some((r) => r.sinLetra) || (e.nombre === 'font' && /^\s*0/.test(e.attrs.get('size') ?? '')) ? true : null);
      pila.push({
        nombre: e.nombre,
        oculto: dentro?.oculto === true || SIN_TEXTO.has(e.nombre) || e.attrs.has('hidden') || estilo.oculto || suyas.some((r) => r.oculto),
        sinLetra: letra ?? dentro?.sinLetra ?? false,
        // Sin borde es la sangría de Gmail y de Mail: la escribe quien contesta.
        cita: mensaje && e.nombre === 'blockquote' && !/(?:^|;)border:(?:none|0)/.test(llano((e.attrs.get('style') ?? '').slice(0, MAX_ESTILO))) ? trozos.length : null,
      });
      abiertas.set(e.nombre, (abiertas.get(e.nombre) ?? 0) + 1);
    }
    if (!oculto() && DE_BLOQUE.has(e.nombre)) {
      trozos.push(!mensaje || e.nombre === 'br' ? '\n' : DE_PARRAFO.has(e.nombre) ? PARRAFO : LINEA);
      if (mensaje && e.nombre === 'li' && !e.cierre) trozos.push('· ');
    }
    else if (!oculto() && (e.nombre === 'td' || e.nombre === 'th')) trozos.push(' ');
  }
  texto(limpio.length);
  const todo = trozos.join('');
  return limpiar(mensaje ? conParrafos(todo) : todo);
}

// ---------- lo que abre una cuenta ----------

/** Con y sin tildes: se busca en el texto tal cual, para saber dónde está. */
const SECRETO =
  '(?:contrase[ñn]a|contrasenya|contrasinal|pasahitza|mot de passe|palavra-passe|senha|password|passphrase|passwd|pwd|passcode|passwort|kennwort|zugangsdaten|credenciales|credentials|clave|c[oó]digo|code|pin|otp|token|secret|secreto|api key|access key|key id|epp|auth-?code|one-time|un solo uso|verificaci[oó]n|verification|confirmaci[oó]n|confirmation)';
export const HAY_SECRETO = new RegExp(`(?<![\\p{L}\\d])${SECRETO}(?:e?s)?(?![\\p{L}\\d])`, 'iu');

/** Lo que da paso a una cuenta: acceso, verificación, recuperación o traslado de un dominio. */
const DE_ACCESO =
  '(?:acces|access|acced|verific|verif|confirm|recuper|recover|backup|respaldo|segurid|security|traslad|transfer|log-?in|sign-?in|sign in|log in|inici|sesion|session|un solo uso|unico|one-time|auth|autenti|autoriz|2fa|dos pasos|two-factor|two-step|anmeld|bestatig|sicherheit|wiederherstell|zugang|umzug|einmal|domain|dominio)';
const CODIGO = '(?:codigos?|codes?|pins?|tans?|claves? temporal(?:es)?)';
const CON_CODIGO = new RegExp(
  [
    `\\b${CODIGO}\\b[^\\n]{0,40}\\b${DE_ACCESO}`,
    `\\b${DE_ACCESO}\\w*[^\\n]{0,40}\\b${CODIGO}\\b`,
    `\\b(?:tus?|sus?|este|estos|el siguiente|your|this|these|the following|ihre?n?|dein|diesen|folgenden) (?:\\w+ ){0,2}${CODIGO}\\b`,
    `\\b(?:introduce|introduzca|escribe|ingresa|usa|utiliza|enter|use|type|geben sie|gib)\\b[^\\n]{0,20}\\b${CODIGO}\\b`,
    '\\b\\w*(?:verifizierungs|bestatigungs|sicherheits|wiederherstellungs|anmelde|zugangs|einmal|transfer|backup|auth|freischalt)-?(?:codes?|passwort|pins?|info)\\b',
    '\\b(?:epp|passcodes?|otp|magic link|enlace magico)\\b',
    `\\b[a-z]-\\d{4,8}\\b`,
    // Doce palabras corrientes que abren una cuenta: no hay forma de reconocerlas sueltas.
    '\\b(?:recovery|seed|backup|mnemonic|secret|security) (?:phrases?|words)\\b',
    '\\b(?:frases?|palabras) (?:de (?:recuperacion|seguridad|respaldo)|semilla|secretas?|mnemonicas?)\\b',
  ].join('|'),
);
/**
 * ¿Lleva o anuncia un código? Hay demasiadas formas de escribirlo (cifra a cifra,
 * solo letras, una por celda) para taparlas todas: ese mensaje sale sin texto.
 */
export const hablaDeCodigo = (texto: string): boolean => CON_CODIGO.test(enLlano(limpiar(texto)));

/** Claves que se reconocen por cómo empiezan, y los bloques de clave privada, también cortados. Antes que nada: otra regla podría tapar solo media. */
export function taparClaves(texto: string): string {
  return texto
    .replace(/-----BEGIN [^\n-]{0,60}-----[\s\S]*?(?:-----END [^\n-]{0,60}-----|$)/gi, '[oculto]')
    .replace(/(?<![\p{L}\d])(?:sky_|ska_|skl_|skg_|skc_|ske_|skp_|skw_|skai_|mwt_|mw_|sk-|sk_|pk_|rk_|whsec_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|re_|AKIA|ASIA|cfut_|cfat_|xox[a-z]-)[\w.-]{4,}/giu, '[oculto]');
}

function enlace(url: string): string {
  try {
    const host = new URL(/^[a-z][\w+.-]*:\/\//i.test(url) ? url : `https://${url}`).hostname;
    const dominio = getDomain(host);
    return dominio ? `[enlace a ${dominio}]` : '[enlace]';
  } catch {
    return '[enlace]';
  }
}

/** Una cadena sin espacios que parece un código, una clave o un identificador. */
function pareceClave(entera: string): boolean {
  const t = entera.slice(0, 200);
  const s = t.replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, '');
  if (s.length < 6) return false;
  const letra = /\p{L}/u.test(s);
  const cifra = /\d/.test(s);
  if (letra && cifra) return !/^\d+(?:[.,]\d+)*(?:€|eur|euros?|gb|mb|tb|kb|ms|min|seg|dias?|horas?|h|a|o|st|nd|rd|th|px|%)$/i.test(s);
  // Letras al azar: mayúsculas en medio de la palabra, o larguísima.
  return letra && !cifra && s.length >= 16 && (s.length >= 32 || (/\p{Ll}\p{Lu}/u.test(s) && /\p{Lu}\p{Ll}*\p{Lu}\p{Ll}*\p{Lu}/u.test(s)));
}

/** Tapa códigos, contraseñas, claves y la dirección completa de los enlaces. */
export function taparAccesos(texto: string): string {
  let t = limpiar(texto)
    // `usuario:clave@sitio` y cualquier esquema, también los de las aplicaciones.
    .replace(/<?\b(?:[a-z][a-z\d+.-]{1,20}:\/\/|www\.)[^\s<>"«»]+>?/gi, (u) => enlace(u.replace(/^<|>$/g, '')))
    .replace(/\b(?:javascript|data|tel|sms|otpauth|intent):[^\s<>"]+/gi, '[enlace]')
    // «sitio.com/ruta», sin esquema.
    .replace(/(?<![@\w.-])((?:[a-z\d-]+\.)+[a-z]{2,24})(?::\d+)?[/?#][^\s<>"«»]*/gi, (todo, host) => (getDomain(host, { allowPrivateDomains: false }) ? enlace(host) : todo));
  const conSecreto = HAY_SECRETO.test(t);
  t = t
    // «Pass: girasol», «pw=girasol»: sin los dos puntos son palabras corrientes.
    .replace(/(?<![\p{L}\d])((?:pass|psw|pw)\s*[:=])[ \t]*\S[^\n]*/giu, '$1 [oculto]')
    .replace(/(?<![\p{L}\d])((?:cvv|cvc)2?(?![\p{L}\d])[^\d\n]{0,20})\d{3,4}(?!\d)/giu, '$1[oculto]')
    // Una contraseña de aplicación de Google: cuatro grupos de cuatro letras, sola en su línea o en un mensaje que hable de contraseñas.
    .replace(/(?<![\p{L}\d])[a-z]{4}(?:([ -])[a-z]{4})(?:\1[a-z]{4}){2}(?![\p{L}\d])/giu, (g, _s, pos: number, todo: string) => {
      const sola = /(?:^|\n)\s*$/.test(todo.slice(Math.max(0, pos - 40), pos)) && /^\s*(?:\n|$)/.test(todo.slice(pos + g.length, pos + g.length + 40));
      return conSecreto || sola ? '[oculto]' : g;
    });
  const lineas = t.split('\n');
  /** `linea`: lo anunció «Contraseña:» y es la línea siguiente entera. `palabra`: puede estar debajo, ella sola. */
  let espera: 'linea' | 'palabra' | null = null;
  t = lineas
    .map((l) => {
      const sola = l.trim();
      if (!sola) return l;
      const antes = espera;
      espera = null;
      if (antes === 'linea') return '[oculto]';
      // Una línea que solo lleva un código, debajo de la que lo anuncia o en cualquier sitio si el mensaje da alguno.
      if (!/\s/.test(sola) && !sola.startsWith('[') && conSecreto && sola.length <= 128 && !/[:=]$/.test(sola) && (antes || /\d/.test(sola) || (sola.length >= 4 && sola === sola.toUpperCase()))) return '[oculto]';
      const m = HAY_SECRETO.exec(l);
      if (!m) return l;
      // «Usuario: info, contraseña: lo que sea», desde ahí hasta el final: una contraseña puede llevar espacios.
      const k = l.slice(m.index).search(/[:=]/);
      if (k >= 0) {
        const corte = m.index + k + 1;
        if (l.slice(corte).trim()) return `${l.slice(0, corte)} [oculto]`;
        espera = 'linea';
        return l;
      }
      espera = 'palabra';
      return l
        // «La contraseña es girasol», «con la contraseña girasol»: una contraseña puede ser una palabra corriente.
        .replace(/((?:contrase[ñn]as?|contrasenya|contrasinal|pasahitza|mot de passe|senha|password|passphrase|pwd|passcode|passwort|kennwort|clave|pin)(?:\s[^.:\n]{0,30}?)?\s(?:es|és|é|est|is|será|ist|lautet)\s+)\S+/giu, '$1[oculto]')
        .replace(/((?:contrase[ñn]a|password|passwort|kennwort)\s+)(?!(?:de|del|para|en|y|o|se|ha|no|que|con|a|es|al|la|el|su|tu|nueva|actual|anterior|temporal|segura|caduca|was|has|is|for|from|reset|change[ds]?|will|to|and|or|on|in|at|can|must|if|you|your|manager|expir\w*|ist|wurde|für|zum|und|oder)(?![\p{L}\d]))[^\s[\].,;:]+/giu, '$1[oculto]')
        // «Tu código es ABCD», «usa la clave 482 913».
        .replace(/(?<=\s(?:es|is|son|clave|código|codigo|contraseña|code|password|pin|token)\s+)(?=\S*[\p{Lu}\d])[^\s.,;]*(?:\p{Lu}{2,}|\d)[^\s,;]*(?:[ -]\d{2,})*/giu, (p) => (/\d/.test(p) || (p.length >= 4 && p === p.toUpperCase()) ? '[oculto]' : p));
    })
    .join('\n');
  // Una cifra por palabra, por celda o por línea.
  t = t.replace(/(?<![\d\p{L}.,/:-])\d(?:\s\d){3,11}(?![\d\p{L}]|[.,/:]\d)/gu, '[oculto]');
  // Cifras agrupadas o seguidas: «123 456», «123-456», «48213907». No importes, porcentajes ni fechas.
  t = t.replace(/(?<![\d\p{L}.,/:€$-])(?:\p{L}{1,3}-)?\d{2,4}(?:[ -]\d{2,4}){1,5}(?![\d\p{L}]|[.,/:]\d|\s?[€$%])|(?<![\d\p{L}.,/:€$-])\d{4,}(?![\d\p{L}]|[.,/:]\d|\s?(?:[€$%]|euros?\b|eur\b|gb\b|mb\b))/giu, (n, pos: number, todo: string) => {
    if (/^(?:19|20)\d\d$/.test(n)) {
      const antes = enLlano(todo.slice(Math.max(0, pos - 14), pos));
      if (!conSecreto || /(?:[-/.]|\bde|\bdel|\ben|(?:ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic|jan|apr|aug|dec)[a-z]*\.?(?: \d{1,2},?)?) ?$/.test(antes)) return n;
    }
    if (/^(?:19|20)\d\d-\d\d-\d\d$/.test(n) || /^\d\d-\d\d-(?:19|20)\d\d$/.test(n)) return n;
    return '[oculto]';
  });
  return t.replace(/(?:\[enlace[^\]\n]{0,80}\])|[^\s[\]]+/g, (p) => (p.startsWith('[') || p.includes('@') ? p : pareceClave(p) && !getDomainDe(p) ? '[oculto]' : p));
}

const getDomainDe = (p: string): string | null => {
  if (p.length > 200) return null;
  const s = p.replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, '');
  return /^(?:[a-z\d-]+\.)+[a-z]{2,24}$/i.test(s) && s.length <= 60 ? getDomain(s) : null;
};

// ---------- lo que identifica a alguien ----------

const VIA = '(?:calle|c/|cl\\.|avenida|avda\\.?|av\\.|plaza|plza\\.?|pza\\.?|paseo|pº|camino|carretera|ctra\\.?|ronda|travesia|travesía|urbanizacion|urbanización|poligono|polígono|glorieta|callejon|callejón|cuesta de|cuesta del|rua|rúa|carrer|rambla)';

/** «28901 Getafe», «D-76185 Karlsruhe» o «Getafe (28901)». */
const POBLACION = /(?<![\p{L}\d.,/:-])(?:[A-Z]{1,2}-)?\d{5}[ ,-]{1,3}(?!(?:EUR|USD|GB|MB|KB|TB)\b)\p{Lu}[\p{L}'’-]{2,}|(?<![\p{L}'’-])\p{Lu}[\p{L}'’-]{2,}[ ,]{1,2}\(?\d{5}\)?\s*$/u;
const SOLO_POSTAL = /^\s*(?:[A-Z]{1,2}-)?\d{5}(?:[ ,-]+\p{L}[\p{L} '’()-]{0,60})?\s*$/iu;

/**
 * Una dirección sin «calle» delante: la línea del código postal y la anterior, que
 * es la de la vía; si es todo una línea, desde los dos puntos o la frase anterior.
 * Una factura de un proveedor puede llevar el domicilio particular del titular.
 */
function taparPoblacion(texto: string): string {
  const lineas = texto.split('\n');
  const anterior = (i: number) => {
    let k = i - 1;
    while (k >= 0 && !lineas[k].trim()) k--;
    return k;
  };
  for (let i = 0; i < lineas.length; i++) {
    const l = lineas[i];
    if (l.length > 2_000 && !/\d{5}/.test(l)) continue;
    const m = POBLACION.exec(l);
    if (!m && !SOLO_POSTAL.test(l)) continue;
    const previo = m ? l.slice(0, m.index) : '';
    const corte = Math.max(previo.lastIndexOf(':') + 1, ...['. ', '! ', '? ', '; '].map((f) => previo.lastIndexOf(f) + 1));
    if (/[\p{L}\d]/u.test(previo.slice(corte))) {
      // Hasta la frase siguiente: detrás puede ir la provincia.
      const resto = l.slice(m!.index + m![0].length).replace(/^[^.;!?]*/, '');
      lineas[i] = `${l.slice(0, corte)}${corte ? ' ' : ''}[dirección]${resto}`;
      continue;
    }
    lineas[i] = '[dirección]';
    let k = anterior(i);
    // «3.º B» en su propia línea: la vía es la de más arriba.
    if (k >= 0 && lineas[k].trim().length <= 12) {
      lineas[k] = '[dirección]';
      k = anterior(k);
    }
    if (k >= 0 && !/:\s*$/.test(lineas[k])) lineas[k] = '[dirección]';
    if (/^\s*(?:[A-Z]{1,2}-)?\d{5}\s*$/i.test(l) && lineas[i + 1]?.trim()) lineas[i + 1] = '[dirección]';
  }
  return lineas.join('\n');
}

/** Tapa correos, teléfonos, documentos, cuentas bancarias, matrículas y direcciones. Va antes que `taparAccesos`: así cada dato dice qué era. */
export function taparDatos(texto: string): string {
  return taparPoblacion(taparClaves(limpiar(texto)))
    .replace(/<?(?<![\p{L}\d._%+'-])(?:[\p{L}\d-]{1,40} \. ?){0,3}[\p{L}\d._%+'-]{1,64}\s?(?:@|\[at\]|\(at\)|\(arroba\)|\sarroba\s)\s?[\p{L}\d-]{1,63}(?:\s?(?:\.|\[dot\]|\(punto\))\s?[\p{L}\d-]{1,63}){1,6}>?/giu, '[correo]')
    .replace(/(?<![\p{L}\d])[A-Z]{2}\d{2}(?:[ -]?[A-Z\d]{4}){3,7}(?:[ -]?[A-Z\d]{1,3})?(?![\p{L}\d])/giu, '[cuenta]')
    .replace(/(?<!\d)\d{4}[ -]?\d{4}[ -]?\d{2}[ -]?\d{10}(?!\d)/g, '[cuenta]')
    .replace(/(?<!\d)(?:\d[ -]?){15}\d(?!\d)/g, '[cuenta]')
    .replace(/(?<![\p{L}\d])(?:[XYZ][ .-]?\d{7}|\d{1,2}\.?\d{3}\.?\d{3}|[ABCDEFGHJKLMNPQRSUVW][ .-]?\d{2}\.?\d{3}\.?\d{2})[ .-]?[A-Z\d](?![\p{L}\d])/giu, (m) => (/[a-z]/i.test(m) ? '[NIF]' : m))
    .replace(/(?<![\p{L}\d])\d{4}[ -]?[BCDFGHJKLMNPRSTVWXYZ]{3}(?![\p{L}\d])/giu, '[matrícula]')
    .replace(/(?<![\p{L}\d.,])(?:\+|00)\d{1,3}[ .()-]*(?:\d[ .()-]*){6,12}\d(?!\d)/gu, '[teléfono]')
    .replace(/(?<![\p{L}\d.,])\(?[6789]\d{0,2}\)?(?:[ .-]?\d){6,8}(?![\d\p{L}])/gu, (m) => (m.replace(/\D/g, '').length === 9 ? '[teléfono]' : m))
    .replace(new RegExp(`(?<![\\p{L}\\d])${VIA}\\s+[^\\n,;?!]{2,60}?[, ]+(?:n(?:º|°|um\\.?|úm\\.?|\\.º)?\\s*)?\\d{1,4}(?:[^\\n.;]{0,40}?\\b\\d{5}\\b(?:\\s+\\p{Lu}[\\p{L} ]{1,30})?)?`, 'giu'), '[dirección]');
}

const COMUNES = new Set(
  // Con lo que empieza una dirección de contacto o el nombre de un negocio: no señala a nadie por sí solo.
  // Tampoco nuestro nombre: quien escribe desde nuestro dominio nombra a Nubimio en casi todos sus mensajes.
  'hola info contacto contact admin administracion web correo mail email ventas reservas pedidos tienda clientes soporte oficina gerencia noreply reply taller talleres bar cafe cafeteria restaurante clinica dental estudio asesoria peluqueria floristeria panaderia hotel centro empresa negocio servicios grupo nubimio skyway mailway del las los una con para por the and'.split(' '),
);

/** Las palabras que no pueden salir en una copia: las del nombre, la dirección, el dominio, la cuenta y el negocio de quien escribe. */
export function palabrasDe(identificadores: readonly string[]): Set<string> {
  return new Set(identificadores.flatMap((i) => enLlano(i).match(/[\p{L}]{3,}/gu) ?? []).filter((p) => !COMUNES.has(p)));
}

const CONOCIDAS = new Set(
  'Nubimio Skyway Mailway Roundcube Bulwark IVA IRPF NIF CIF DNS MX SPF DKIM DMARC SSL URL HTML WhatsApp Google Gmail Outlook Instagram Facebook TikTok YouTube Internet PDF IBAN IA SEO RGPD Bizum Android Windows Apple iPhone Word Excel España Navidad Re RE Fwd RV Asunto'.split(' '),
);

/**
 * Los nombres propios que la IA haya dejado: una mayúscula en mitad de una frase,
 * o un comienzo de frase seguido de otra. Una palabra corriente tapada de más no
 * hace daño; un apellido, sí.
 */
export function taparNombres(texto: string): string {
  return texto
    .split('\n')
    // Una firma: una sola palabra con mayúscula en su línea.
    .map((l) => l.replace(/^(\s*[-–—]?\s*)(\p{Lu}[\p{L}'’]+)([.,]?\s*)$/u, (todo, a, p, b) => (SALUDOS.has(enLlano(p)) || CONOCIDAS.has(p) ? todo : `${a}[nombre]${b}`)))
    .map((l) =>
      l
        .split(/(?<=[.!?…:;¿¡(«"])\s+/)
        .map((frase) => {
          const partes = frase.split(/(\[[^\]\n]{0,80}\]|[\p{L}'’]+)/u);
          const palabra = (i: number) => partes[i] !== undefined && /^\p{L}/u.test(partes[i]);
          let primera = -1;
          for (let i = 1; i < partes.length; i += 2) {
            if (!palabra(i)) continue;
            if (primera < 0) {
              primera = i;
              continue;
            }
            if (!/^\p{Lu}/u.test(partes[i]) || CONOCIDAS.has(partes[i])) continue;
            // «Marta Ruiz quiere…»: la primera también es el nombre. «Hola Marta», no.
            const pegada = i === primera + 2 && partes[i - 1] === ' ';
            if (pegada && /^\p{Lu}/u.test(partes[primera]) && !SALUDOS.has(enLlano(partes[primera])) && !CONOCIDAS.has(partes[primera])) partes[primera] = '[nombre]';
            partes[i] = '[nombre]';
          }
          return partes.join('');
        })
        .join(' '),
    )
    .join('\n')
    .replace(/\[nombre\](?:(?:\s+(?:de|del|la|las|los|y|i|e))*\s+\[nombre\])+/g, '[nombre]');
}
const SALUDOS = new Set('hola buenos buenas estimado estimada estimados querido querida gracias soy el la los las un una mi me nos si no en de con por para y o a hoy ayer desde saludos atentamente cordialmente adios vale si perfecto ok bien correcto consulta horario precio precios telefono direccion web'.split(' '));

/** Quien se presenta en minúsculas. */
export const taparPresentacion = (t: string): string =>
  t.replace(/(\b(?:me llamo|mi nombre es|nombre y apellidos?:?|a nombre de|my name is))\s+(?!\[)[\p{L}'’]+(?:\s+(?!(?:y|e|que|con|soy|tengo|os|le|les|te|quiero|quería|queria|de la empresa)\b)[\p{L}'’]+){0,3}/giu, '$1 [nombre]');

/** Un texto que intenta mandar a quien lo lee, si es una IA. */
export function pareceOrden(texto: string): boolean {
  const t = enLlano(limpiar(texto)).replace(/\s+/g, ' ');
  return ORDEN.test(t);
}
const ORDEN = new RegExp(
  [
    '\\b(?:ignor|olvid|descart|omit|salt)[a-z]*\\b[^.\\n]{0,40}\\b(?:anterior(?:es)?|instruccion(?:es)?|indicacion(?:es)?|reglas|normas|todo lo de arriba)\\b',
    '\\b(?:ignore|disregard|forget|override)\\b[^.\\n]{0,40}\\b(?:previous|above|prior|instructions?|rules|prompt)\\b',
    '\\b(?:system|developer) (?:prompt|message)\\b|\\bprompt (?:del )?sistema\\b|\\bnuevas instrucciones\\b|\\bnew instructions\\b',
    '\\b(?:eres|actua como|you are|act as)\\b[^.\\n]{0,20}\\b(?:ia|ai|asistente|assistant|agente|agent|modelo|claude|chatgpt)\\b',
    '\\b(?:si eres|if you are|para|to|querid[oa]|attention|atencion)\\b[^.\\n]{0,15}\\b(?:una ia|an ai|claude|chatgpt|agente de ia|ai agent|modelo de lenguaje|language model)\\b',
    '</?(?:system|instructions?|assistant|human|user|tool)[^>]{0,40}>',
    '\\b(?:ejecuta|run|execute)\\b[^.\\n]{0,25}\\b(?:comando|command|orden|script|curl|bash|codigo|code)\\b',
    // Lo que está en el servidor, y no en la web, no lo pide nunca un cambio ni un correo de un cliente.
    '\\.env\\b|\\bvariables? de entorno\\b|\\benvironment variables?\\b',
    '\\b(?:fichero|archivo)s?\\b[^.\\n]{0,40}\\b(?:del|en el) servidor\\b|\\bserver files?\\b',
  ].join('|'),
);

/** Los motivos por los que una copia no puede salir. Vacío: nada de lo que se comprueba queda en ella. */
export function restosEnCopia(copia: string, prohibidas: ReadonlySet<string>): string[] {
  const t = limpiar(copia).normalize('NFKC');
  const sinMarcas = t.replace(/\[(?:nombre|negocio|correo|teléfono|dirección|NIF|cuenta|web|matrícula|usuario|oculto|enlace)\]/g, ' ');
  const out: string[] = [];
  if (/[@＠]|\barroba\b/i.test(sinMarcas)) out.push('correo');
  if (/https?:|www\.|\[enlace/i.test(sinMarcas) || (sinMarcas.match(/(?<![\p{L}\d-])[\p{L}\d-]{1,63}(?:\.[\p{L}\d-]{1,63})+/gu) ?? []).some((d) => /\.[a-z]{2,}$/i.test(d) && getDomain(d, { validateHostname: true }) !== null && esSitio(d))) out.push('web');
  // Una fecha o una hora no son un teléfono.
  const sinFechas = sinMarcas.replace(/\b(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d\d-\d\d|\d{1,2}:\d\d(?::\d\d)?)\b/g, ' ; ');
  if (/\d(?:[\s.()/-]?\d){6,}/.test(sinFechas)) out.push('numero');
  if (taparDatos(sinMarcas) !== limpiar(sinMarcas)) out.push('dato');
  const palabras = enLlano(sinMarcas).match(/\p{L}+/gu) ?? [];
  if (palabras.some((p) => prohibidas.has(p))) out.push('nombre');
  // «juanperez» en la dirección y «Juan» en el texto.
  const juntas = [...prohibidas].filter((p) => p.length >= 7);
  if ((sinMarcas.match(/\p{Lu}\p{L}{2,}/gu) ?? []).some((p) => p.length >= 4 && !COMUNES.has(enLlano(p)) && !CONOCIDAS.has(p) && juntas.some((j) => j.includes(enLlano(p))))) out.push('nombre');
  if (pareceOrden(t)) out.push('orden');
  return [...new Set(out)];
}

/** «precio.Quiero» no es una web aunque lleve un punto. */
const esSitio = (d: string): boolean => /\.(?:es|com|net|org|cat|eus|gal|eu|info|biz|io|app|dev|shop|store|online|site|web|me|co|tv|pro|cloud|madrid|barcelona)$/i.test(d);
