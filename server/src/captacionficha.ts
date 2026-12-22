/**
 * Lo que Skyway usa de la ficha de una oportunidad de captación. La ficha
 * (`datos`) es de la herramienta de prospección y aquí se lee sin fiarse de su
 * forma: un campo que falta o cambia queda vacío.
 */
import { normalizarCorreo, normalizarDominio } from './captacionbajas';
import type { CaptacionOportunidadRow } from './db';
import { safeParse } from './util';

export interface ContactoOportunidad {
  correos: string[];
  telefono: string;
  direccion: string;
  web: string;
  sector: string;
  zona: string;
  /** Grupo de Ventas: «A» tiene web propia y correo gratuito, y se le ofrece «Solo correo». */
  segmento: string;
}

/** Lo que se usa de la ficha, que Skyway guarda tal cual la lleva la herramienta. */
export function contactoDe(o: Pick<CaptacionOportunidadRow, 'datos'>): ContactoOportunidad {
  const d = safeParse<Record<string, any>>(o.datos, {}) ?? {};
  const texto = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');
  const contenido = d.auditoria?.contenido ?? {};
  // El de la fuente primero: el mismo orden que `correoDe` de la herramienta.
  const correos = [d.correo, ...(Array.isArray(contenido.correos) ? contenido.correos : [])]
    .map((c) => (typeof c === 'string' ? normalizarCorreo(c) : null))
    .filter((c): c is string => c !== null);
  return {
    correos: [...new Set(correos)],
    telefono: texto(d.telefono, 40),
    direccion: texto(d.direccion, 400) || texto(contenido.direccion, 400),
    web: texto(d.web, 300),
    sector: texto(d.sector, 80),
    zona: texto(d.zona, 120) || texto(d.municipio, 120),
    segmento: texto(d.segmento, 10).toUpperCase(),
  };
}

/** Correos de proveedor: su dominio no dice de qué negocio son. */
export const CORREO_COMUN =
  /^(gmail|googlemail|hotmail|outlook|live|msn|yahoo|ymail|icloud|me|mac|aol|gmx|proton|protonmail|telefonica|movistar|terra|orange|vodafone|ono|wanadoo|euskaltel|jazztel)\.[a-z.]+$/i;

export const dominioDe = (correo: string) => correo.split('@').pop() ?? '';

/** Dominio propio del negocio: el de su web cuando su correo usa el mismo (así no es una red social ni un directorio). */
export function dominioPropio(c: { correos: string[]; web: string }): string | null {
  const web = normalizarDominio(c.web);
  return web && !CORREO_COMUN.test(web) && c.correos.some((x) => dominioDe(x) === web) ? web : null;
}
