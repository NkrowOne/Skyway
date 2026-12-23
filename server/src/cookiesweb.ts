/**
 * El aviso de cookies de las webs estáticas de los clientes: solo en las que
 * llevan algo que necesita permiso (un mapa o las reseñas de Google).
 *
 * La web marca el sitio de cada herramienta con `data-cookies-bloque` y guarda
 * su contenido en un `<template>`, que el navegador no carga. Aquí se añade lo
 * demás: el aviso, los enlaces del pie, la política de cookies y los párrafos
 * del aviso legal (`avisoweb.ts`). La pieza es del kit de skyway-tools
 * (`cookies/ORIGEN.json`) y sus textos, de Legal: aquí no se cambian.
 *
 * Se puede repetir sobre una web publicada: lo que se añadió antes va entre
 * marcas y se sustituye. Funciones puras, salvo la lectura del programa.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RUTA_COOKIES, SeccionAviso, enElPie, paginaAviso, parrafoDe } from './avisoweb';
import { AjustesCookies, Cookie, Herramienta, comoJson, configAviso, erroresDe, politicaDe } from './cookies/kit';

export const RUTA_PROGRAMA_COOKIES = 'aviso-cookies.js';
export const programaCookies = (): Buffer => fs.readFileSync(path.resolve(__dirname, '../cookies/aviso.js'));

/**
 * Qué se guardó en el navegador al cargar cada herramienta, y cuándo se miró.
 * Se repite cada tres meses y cuando cambie el mapa o el recuadro de las reseñas. Una herramienta que no está aquí no se
 * publica sola: antes se mide y lo ve Legal.
 */
const COMPROBADAS: Partial<Record<Herramienta, { fecha: string; cookies: Cookie[] }>> = {
  mapa: { fecha: '2026-12-23', cookies: [] },
  resenas: { fecha: '2026-12-23', cookies: [] },
};

const BLOQUE = /\bdata-cookies-bloque="([^"]*)"/g;
const bloquesDe = (paginas: string[]): string[] => [...new Set(paginas.flatMap((p) => [...p.matchAll(BLOQUE)].map((m) => m[1])))];
export const tieneResenas = (paginas: string[]): boolean => bloquesDe(paginas).includes('resenas');
const INICIO = '<!--nubimio:cookies-->';
const FIN = '<!--/nubimio:cookies-->';
const marcado = (html: string): string => `${INICIO}${html}${FIN}`;

/** La página sin el aviso que se le añadió. */
export const sinAvisoDeCookies = (html: string): string => html.split(INICIO).map((parte, i) => (i === 0 ? parte : parte.slice(parte.indexOf(FIN) + FIN.length))).join('');

/**
 * Los ajustes del aviso según lo que llevan las páginas, o null si no llevan
 * nada. Lanza con el motivo si llevan algo que no se puede publicar así.
 * `delicada`: visitar la web dice algo de la salud o de los problemas legales de alguien. `resenas`: el negocio ha
 * elegido su ficha de Google; sin ella, su apartado no se enseña y no hay permiso que pedir.
 */
export function ajustesDeCookies(paginas: string[], o: { delicada: boolean; resenas: boolean }): AjustesCookies | null {
  const usadas = bloquesDe(paginas).filter((id) => id !== 'resenas' || o.resenas).sort() as Herramienta[];
  if (usadas.length === 0) return null;
  const miradas = usadas.map((id) => COMPROBADAS[id]);
  const falta = usadas.find((_, i) => !miradas[i]);
  if (falta !== undefined) throw new Error(`la herramienta «${falta}» no está comprobada para las webs en serie`);
  const ajustes: AjustesCookies = {
    herramientas: usadas,
    trato: paginas.some((p) => /\bdata-cookies-trato="tu"/.test(p)) ? 'tu' : 'usted',
    delicada: o.delicada,
    detectadas: miradas.flatMap((m) => m!.cookies),
    // La política habla de lo que se comprobó: vale la fecha más antigua.
    actualizada: miradas.map((m) => m!.fecha).sort()[0],
  };
  const errores = erroresDe(ajustes);
  if (errores.length > 0) throw new Error(errores.join('; '));
  return ajustes;
}

/**
 * Los marcos de Google que puede guardar un `<template>`, siempre con la calle y el número (con el nombre, Google enseña
 * la nota del negocio): con otra dirección u
 * otro atributo siguen siendo «contenido incrustado» para `fueraDelModelo`.
 */
const MARCO_PERMITIDO = /<template>\s*<iframe src="https:\/\/www\.google\.com\/maps(?:\/embed)?\?[^"<>\s]*" title="[^"<>]*" loading="lazy"(?: allowfullscreen)?><\/iframe>\s*<\/template>/g;
export const sinMarcosPermitidos = (html: string): string => html.replace(MARCO_PERMITIDO, '');

/**
 * Los colores de las webs del generador. Cada mezcla deja el color como está, pero necesita los dos de la pareja: en una
 * web que solo tenga uno, el aviso usa los suyos y se lee siempre.
 */
const mezcla = (color: string, con: string) => `color-mix(in srgb,var(${color}) 100%,var(${con}) 0%)`;
const ASPECTO = `<style>:root{--aviso-papel:${mezcla('--fondo', '--tinta')};--aviso-tinta:${mezcla('--tinta', '--fondo')};--aviso-marca:${mezcla('--acento', '--sobre-acento')};--aviso-sobre-marca:${mezcla('--sobre-acento', '--acento')};--aviso-boton:var(--radio-boton)}</style>`;

/** La página con el aviso y sus enlaces del pie. Sin ajustes, solo quita los anteriores. */
export function conAvisoDeCookies(html: string, negocio: string, ajustes: AjustesCookies | null): string {
  const limpia = sinAvisoDeCookies(html);
  if (!ajustes) return limpia;
  const politica = `/${RUTA_COOKIES}`;
  const cabeza = `${ASPECTO}<script type="application/json" data-cookies-ajustes>${comoJson(configAviso(negocio, ajustes, politica))}</script><script src="/${RUTA_PROGRAMA_COOKIES}" async></script>`;
  const preferencias = ajustes.delicada ? '' : `<p><a href="${politica}" data-cookies-abrir>Preferencias de cookies</a></p>`;
  const conPie = enElPie(limpia, marcado(`<p><a href="${politica}">Política de cookies</a></p>${preferencias}`));
  return conPie.replace(/<\/head>/i, () => `${marcado(cabeza)}</head>`);
}

/** `cookies.html`, con el aspecto de la portada. */
export function paginaCookies(negocio: string, ajustes: AjustesCookies, portada: string): string {
  const secciones: SeccionAviso[] = politicaDe(negocio, ajustes).map(({ titulo, tabla, parrafos }) => ({
    titulo,
    datos: tabla?.map((c) => ({ nombre: c.nombre, valor: `${c.finalidad}. La gestiona ${c.gestiona}. Duración: ${c.duracion}.` })),
    parrafos: parrafos.map((p) => parrafoDe(p)),
  }));
  return conAvisoDeCookies(paginaAviso(secciones, negocio, portada, 'Política de cookies'), negocio, ajustes);
}
