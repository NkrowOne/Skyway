/**
 * Los errores de las aplicaciones de Nubimio, sin su registro.
 *
 * El registro de una aplicación en marcha lleva nombres, correos e IP, y la
 * clave de los agentes no lo lee (docs/AGENTES.md). Pero sin saber qué ha
 * fallado, un error en producción esperaría a que una persona copiara el texto.
 * Aquí sale solo lo que escribe el código: la clase del error, su código, la
 * etiqueta del módulo y en qué ficheros ha ocurrido. Nunca el mensaje ni la línea.
 *
 * Cada dato sale únicamente si tiene su forma. Quien visita una web puede
 * escribir algo que acabe en el registro, así que ninguno admite espacios.
 */
import { constants as sistema } from 'node:os';

/** Los del sistema y del DNS. Con solo mayúsculas entre paréntesis, un nombre pasaría por código. */
const CODIGOS = new Set([...Object.keys(sistema.errno), 'ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'EREFUSED', 'EAI_AGAIN', 'EAI_FAIL']);
const PROPIO = /^(?:ERR|UND_ERR|SQLITE)_[A-Z_]+$/;
const SQLSTATE = /^\d[0-9A-Z]{4}$/;
const esCodigo = (v: string): boolean => CODIGOS.has(v) || PROPIO.test(v);

const MAX_LUGARES = 6;
const MAX_GRUPOS = 40;
/** De cada línea se mira solo el principio: buscar en una de varios megas detendría el panel. */
const MAX_LINEA = 1000;
const COLORES = /\u001b\[[0-9;]*m/g;
/** La que antepone Astro. */
const HORA = /^\d{2}:\d{2}:\d{2}\s+/;

const ETIQUETA = /^\[([a-z][a-z-]{1,30}|ERROR)\]/;
/** La clase, solo donde la escribe Node: al empezar la línea o detrás de la etiqueta. */
const CLASE = /^(?:\[[A-Za-z-]{2,31}\]\s+)?(?:Uncaught\s+)?([A-Z][A-Za-z]{1,40}(?:Error|Exception)|Error)(?=[:\s[{]|$)/;
/** Como lo escribe Node: en su propia línea, debajo de la pila. */
const CODIGO = /^\s*code: '([0-9A-Z_]{3,40})'/;
/** Como lo escriben nuestros módulos: `[almacen] No se ha podido leer (ECONNREFUSED)`. */
const CODIGO_CORTO = /\(([A-Z][A-Z_]{2,39})\)/g;
/** La arroba, solo al empezar una carpeta (`node_modules/@ambito`): en otro sitio podría ser un correo. */
const PASO = /^\s*at\s.*?((?:file:\/\/)?\/app\/(?:[\w.+-]|\/@?){1,160}\.(?:[cm]?[jt]sx?|astro)|node:[a-z_/]{2,60}):(\d{1,7}):\d{1,7}\)?(?:\s\{)?$/;
/** Lo que escribe un módulo cuando algo no ha salido, sin que haya un error detrás. */
const AVISO = /\b(?:error|fallo|fallado|no se han? podido|rechazad[oa]|no responde|no es válid[oa])\b/i;

export interface ErrorDeAplicacion {
  /** Módulo que lo escribe (`[gestion] …`). */
  modulo: string | null;
  clase: string | null;
  codigo: string | null;
  /** Fichero y línea de cada paso, del más cercano al más lejano. */
  lugares: string[];
  veces: number;
  primera: string | null;
  ultima: string | null;
}

interface Linea {
  cursor: string | null;
  line: string;
}

function codigoDe(texto: string, deModulo: boolean): string | null {
  const propio = CODIGO.exec(texto)?.[1];
  if (propio) return esCodigo(propio) || SQLSTATE.test(propio) ? propio : null;
  return deModulo ? ([...texto.matchAll(CODIGO_CORTO)].map((m) => m[1]).find(esCodigo) ?? null) : null;
}

/** Un registro en JSON (Fastify) lleva la pila en una sola línea: se abre como si fuera texto. */
function enLineas(l: Linea): Linea[] {
  if (!l.line.startsWith('{')) return [l];
  try {
    const { err } = JSON.parse(l.line) as { err?: { type?: unknown; code?: unknown; stack?: unknown } };
    if (typeof err?.stack !== 'string') return [];
    const codigo = typeof err.code === 'string' ? `code: '${err.code}'` : '';
    return [...err.stack.split('\n'), codigo].map((line) => ({ cursor: l.cursor, line }));
  } catch {
    return [];
  }
}

/** Agrupa los errores de unas líneas del registro, del más reciente al más antiguo. */
export function erroresDelRegistro(registro: readonly Linea[]): ErrorDeAplicacion[] {
  const sueltos: ErrorDeAplicacion[] = [];
  let actual: ErrorDeAplicacion | null = null;
  for (const { cursor, line } of registro.flatMap(enLineas)) {
    const texto = line.slice(0, MAX_LINEA).replace(COLORES, '').replace(HORA, '').trimEnd();
    const paso = PASO.exec(texto);
    if (paso) {
      if (actual && actual.lugares.length < MAX_LUGARES) actual.lugares.push(`${paso[1].replace(/^(?:file:\/\/)?\/app\//, '')}:${paso[2]}`);
      continue;
    }
    const clase = CLASE.exec(texto)?.[1] ?? null;
    const modulo = ETIQUETA.exec(texto)?.[1].toLowerCase() ?? null;
    if (clase || (modulo && AVISO.test(texto))) {
      actual = { modulo, clase, codigo: null, lugares: [], veces: 1, primera: cursor, ultima: cursor };
      sueltos.push(actual);
    }
    if (actual) actual.codigo ??= codigoDe(texto, modulo !== null);
  }

  const grupos = new Map<string, ErrorDeAplicacion>();
  for (const e of sueltos) {
    const clave = JSON.stringify([e.modulo, e.clase, e.codigo, e.lugares[0]]);
    const g = grupos.get(clave);
    if (!g) grupos.set(clave, e);
    else {
      g.veces += 1;
      g.ultima = e.ultima;
    }
  }
  return [...grupos.values()].sort((a, b) => (b.ultima ?? '').localeCompare(a.ultima ?? '')).slice(0, MAX_GRUPOS);
}
