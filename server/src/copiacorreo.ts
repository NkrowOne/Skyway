/**
 * La copia del texto de un correo que se guarda en `mail_log` para que la
 * administración vea qué se ha enviado. Lo que abre una cuenta no se guarda:
 * claves, códigos, contraseñas y la parte secreta de los enlaces. Es solo texto
 * (sin HTML ni adjuntos) y se borra a los 30 días, como el asunto (`plazos.ts`).
 */
import { taparClaves } from './textocorreo';

const MAX_COPIA = 20_000;

/** Un tramo de ruta que parece un identificador de un solo uso, no una palabra. */
const esSecreto = (s: string): boolean =>
  /^[0-9a-f]{16,}$/i.test(s) || (s.length >= 16 && /\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s)) || (s.length >= 32 && !s.includes('-'));

/** El sitio y la página se ven; los parámetros, el ancla y los identificadores, no. */
function taparEnlace(url: string): string {
  const final = /(?<![.,;:)»])[.,;:)»]+$/.exec(url)?.[0] ?? '';
  const limpia = url.slice(0, url.length - final.length);
  const corte = limpia.search(/[?#]/);
  const base = corte < 0 ? limpia : limpia.slice(0, corte);
  const [esquema, resto] = base.split('://');
  const partes = resto.split('/');
  // Lo que sigue a estas tres rutas es un enlace secreto, tenga la forma que tenga.
  const tramos = partes.map((t, i) => (i === 0 ? t.slice(t.lastIndexOf('@') + 1) : t && (esSecreto(t) || /^(?:presupuesto|dominio|conectar)$/.test(partes[i - 1])) ? '[oculto]' : t));
  return `${esquema}://${tramos.join('/')}${corte < 0 ? '' : `${limpia[corte]}[oculto]`}${final}`;
}

export function copiaDeCorreo(texto: string): string {
  // Se recorta antes de buscar nada: ninguna expresión recorre una entrada de megas.
  return taparClaves(texto.slice(0, MAX_COPIA))
    .replace(/(?<![a-z\d+.-])[a-z][a-z\d+.-]{1,20}:\/\/[^\s<>"«]+/gi, taparEnlace)
    // «Código: ABC123», «Contraseña: lo que sea». El código de cliente no abre nada.
    .replace(/^([^\n:]{0,60}?(?<!\p{L})(?:c[oó]digo|contrase[ñn]a|clave|pin)(?!\p{L})(?![ \t]+de[ \t]+cliente)[^\n:]{0,40}:[ \t]*)(?![a-z]+:\/\/)\S.*$/gimu, '$1[oculto]')
    // «Tu contraseña es girasol».
    .replace(/((?<!\p{L})(?:contrase[ñn]a|clave)[ \t]+es[ \t]+)\S+/giu, '$1[oculto]')
    // «Tu código de verificación es 482913».
    .replace(/((?<!\p{L})(?:c[oó]digo|pin)(?!\p{L})(?![ \t]+de[ \t]+cliente)[^\n.]{0,60}?)(?<![\d\p{L}])\d{4,8}(?![\d\p{L}])/giu, '$1[oculto]')
    .slice(0, MAX_COPIA);
}
