/**
 * El texto de un documento legal a partir de la página que lo publica, y sus
 * huellas. Sin base de datos ni red: lo usa `legalweb.ts`.
 *
 * La web marca lo que se acepta (`data-legal`) y calcula las mismas huellas
 * (`docs/PLATAFORMA.md` de Nubimio, «Huella de los textos legales»): si se
 * cambia la normalización de un lado, se cambia en los dos.
 */
import crypto from 'crypto';

/** SHA-256 en hexadecimal. */
export interface HuellasLegales {
  /** Las cláusulas y los subencargados: si cambian, sube la versión. */
  texto: string;
  /** Los datos de Nubimio (titular, NIF, domicilio): si cambian, la versión sigue. */
  partes: string;
}

const ENTIDADES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Sin etiquetas (cada una es un espacio), con las entidades resueltas y los espacios de uno en uno. */
function soloTexto(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (todo, dec, hex, nombre) => {
      if (nombre) return ENTIDADES[String(nombre).toLowerCase()] ?? todo;
      const punto = dec ? Number(dec) : parseInt(hex, 16);
      return punto <= 0x10ffff ? String.fromCodePoint(punto) : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/** A dónde lleva un enlace también se acepta (las condiciones del registrador): forma parte del texto. */
const conEnlaces = (html: string): string => html.replace(/<a\b[^>]*?\shref="([^"]*)"[^>]*>/gi, ' $1 ');

const RE_DOCUMENTO = /<div\b[^>]*\bdata-legal="texto"[^>]*>([\s\S]*?)<\/div>/;
const RE_PARTES = /<([a-z][a-z0-9]*)\b[^>]*\bdata-legal="partes"[^>]*>([\s\S]*?)<\/\1>/g;

/**
 * El texto del contenido principal de la página, sin menús: la copia que se
 * guarda. Si la página marca el documento, con la dirección de cada enlace; si
 * no, sin ella, para que las copias de una web anterior sigan siendo iguales.
 */
export function textoDePagina(html: string): string {
  const desde = html.search(/<main[\s>]/i);
  const hasta = html.lastIndexOf('</main>');
  if (desde < 0 || hasta < desde) return '';
  const contenido = html.slice(desde, hasta).replace(/<(script|style|nav)\b[\s\S]*?<\/\1>/gi, ' ');
  return soloTexto(RE_DOCUMENTO.test(contenido) ? conEnlaces(contenido) : contenido);
}

export const sha256 = (texto: string): string => crypto.createHash('sha256').update(texto, 'utf8').digest('hex');

/** Las huellas de lo que la página marca como documento, o null si no lo marca (una web anterior). */
export function huellasDePagina(html: string): HuellasLegales | null {
  const documento = RE_DOCUMENTO.exec(html)?.[1];
  if (documento === undefined) return null;
  const partes: string[] = [];
  const texto = soloTexto(
    conEnlaces(documento).replace(RE_PARTES, (_todo, _etiqueta, dentro: string) => {
      partes.push(soloTexto(dentro));
      return ' ';
    }),
  );
  return texto ? { texto: sha256(texto), partes: sha256(partes.join('\n')) } : null;
}
