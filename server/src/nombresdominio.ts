/**
 * Nombres de dominio para el negocio del cliente, sin IA y sin coste: reglas
 * fijas a partir del nombre del negocio y su municipio, y después la
 * disponibilidad real (`registrador.ts`). El correo «Elija el nombre de su web»
 * enseña las opciones que salen de `elegirOpciones`.
 */
import { Disponibilidad } from './registrador';

export interface Opcion {
  dominio: string;
  /** Precio del primer año en céntimos de euro. */
  precioCents: number;
  /** Lo que paga el cliente de más sobre el Pack (0 si entra en el tope). */
  sobrecosteCents: number;
  extension: 'es' | 'com';
}

/** Formas jurídicas que no forman parte del nombre comercial. */
const FORMAS_JURIDICAS = /\b(s\.?\s?l\.?\s?u\.?|s\.?\s?l\.?\s?l\.?|s\.?\s?l\.?|s\.?\s?a\.?\s?u\.?|s\.?\s?a\.?|s\.?\s?c\.?\s?p\.?|s\.?\s?coop\.?|c\.?\s?b\.?|scp|sociedad limitada|sociedad anonima)(?=\s|$|[,.])/g;
/** Palabras que sobran en un dominio («panaderia-de-la-plaza» → «panaderiaplaza»). */
const VACIAS = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'en', 'a', 'al', 'the', 'and']);
/** Genéricos que se quitan si queda un nombre propio suficiente («Bar Manolo» → «manolo»). */
const GENERICOS = new Set(['bar', 'restaurante', 'cafeteria', 'cafe', 'taberna', 'meson']);

/**
 * Marcas de otros que aparecen en el nombre de talleres, distribuidores y
 * servicios técnicos: nunca se propone un dominio con ellas. «Mercedes» no
 * está porque también es un nombre de persona.
 */
const MARCAS = new Set(
  ('abarth alfaromeo audi bmw citroen cupra dacia fiat ford honda hyundai iveco jeep kawasaki kia lexus mazda mitsubishi nissan opel peugeot piaggio porsche renault seat ' +
    'skoda subaru suzuki tesla toyota vespa volkswagen volvo yamaha michelin bridgestone pirelli ' +
    'aeg balay bosch candy daikin electrolux fagor fujitsu junkers lg miele panasonic philips roca samsung saunier siemens smeg sony teka vaillant whirlpool zanussi ' +
    'adidas amazon android apple bimbo booking canon cepsa cocacola correos epson facebook glovo google hp huawei ikea instagram iphone ipad lego loreal microsoft movistar ' +
    'nespresso netflix nike nintendo nivea orange playstation repsol schwarzkopf tiktok vodafone wella whatsapp xiaomi youtube zara').split(' '),
);

/** Minúsculas ASCII: sin tildes y con la «ñ» como «n». */
export function sinTildes(texto: string): string {
  return texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function palabras(texto: string): string[] {
  return sinTildes(texto)
    .replace(/&/g, ' y ')
    .replace(FORMAS_JURIDICAS, ' ')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const ETIQUETA_RE = /^(?!-)(?!.*--)[a-z0-9-]{3,63}(?<!-)$/;

/**
 * Convierte lo que escribe una persona en un dominio: «www.Panadería Ruiz.es»
 * → «panaderiaruiz.es». Solo .es y .com; null si no queda un nombre válido.
 */
export function normalizarDominio(texto: string): string | null {
  let t = sinTildes(texto.trim()).replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0].trim();
  t = t.replace(/^www\s*\.\s*/, '').replace(/\.$/, '');
  const m = /^(.*)\.\s*(es|com)$/.exec(t);
  if (!m) return null;
  const etiqueta = m[1]
    .replace(/[\s_.]+/g, '')
    .replace(/[^a-z0-9-]/g, '');
  if (!ETIQUETA_RE.test(etiqueta)) return null;
  return `${etiqueta}.${m[2]}`;
}

/** A partir de aquí, un nombre es incómodo de escribir: se proponen además versiones con menos palabras. */
const LARGO_COMODO = 30;

/**
 * Candidatos en orden de preferencia: el nombre corto primero, luego con
 * guiones y con el municipio; si es muy largo, también con sus primeras
 * palabras. Cada uno en .es y en .com.
 */
export function candidatosDominio(negocio: string, municipio?: string | null): string[] {
  const todas = palabras(negocio).filter((p) => !MARCAS.has(p));
  const llenas = todas.filter((p) => !VACIAS.has(p));
  const sinGenerico = llenas.filter((p) => !GENERICOS.has(p));
  // El genérico se quita solo si queda un nombre propio con cuerpo.
  const nucleo = sinGenerico.length > 0 && sinGenerico.join('').length >= 4 ? sinGenerico : llenas;
  const lugar = municipio ? palabras(municipio).filter((p) => !VACIAS.has(p)) : [];

  const bases: string[] = [];
  const anadir = (partes: string[], sep: '' | '-') => {
    const b = partes.join(sep);
    if (ETIQUETA_RE.test(b) && !bases.includes(b)) bases.push(b);
  };
  anadir(nucleo, '');
  if (nucleo.length > 1) anadir(nucleo, '-');
  if (nucleo !== llenas) anadir(llenas, '');
  if (lugar.length) {
    anadir([...nucleo, ...lugar], '');
    anadir([nucleo.join(''), lugar.join('')], '-');
  }
  if (nucleo !== llenas && llenas.length > 1) anadir(llenas, '-');

  if (nucleo.join('').length > LARGO_COMODO) {
    // De más a menos palabras, y nunca una sola: «panaderia» no identifica al negocio.
    for (let k = nucleo.length - 1; k >= 2; k--) {
      const partes = nucleo.slice(0, k);
      if (partes.join('').length <= LARGO_COMODO) anadir(partes, '');
    }
  }

  const out: string[] = [];
  for (const b of bases) for (const ext of ['es', 'com'] as const) out.push(`${b}.${ext}`);
  return out;
}

function etiqueta(dominio: string): string {
  return dominio.replace(/\.(es|com)$/, '');
}

/**
 * Hasta 3 .es y 3 .com libres que entran en el tope (sin sobrecoste), en el
 * orden recibido. Además, como mucho UNA opción más cara (o premium), y solo si
 * su nombre es más corto que el mejor de los normales: un dominio caro solo se
 * propone cuando aporta algo (decisión de Eduardo, 21-12-2026). Su sobrecoste
 * se redondea al euro hacia arriba.
 */
export function elegirOpciones(d: Disponibilidad[], topeCents: number): Opcion[] {
  const libres = d.filter((x) => x.libre && x.precioCents !== null && x.registrador);
  const normales: Opcion[] = [];
  const cuenta = { es: 0, com: 0 };
  for (const x of libres) {
    const ext = x.dominio.endsWith('.es') ? 'es' : x.dominio.endsWith('.com') ? 'com' : null;
    if (!ext || x.premium || x.precioCents! > topeCents || cuenta[ext] >= 3) continue;
    cuenta[ext]++;
    normales.push({ dominio: x.dominio, precioCents: x.precioCents!, sobrecosteCents: 0, extension: ext });
  }
  const masCorto = normales.length ? Math.min(...normales.map((o) => etiqueta(o.dominio).length)) : Infinity;
  const caras = libres
    .filter((x) => (x.premium || x.precioCents! > topeCents) && etiqueta(x.dominio).length < masCorto)
    .sort((a, b) => etiqueta(a.dominio).length - etiqueta(b.dominio).length || a.precioCents! - b.precioCents!);
  const cara = caras[0];
  if (cara) {
    const ext = cara.dominio.endsWith('.es') ? 'es' : 'com';
    const extra = Math.max(0, cara.precioCents! - topeCents);
    normales.push({
      dominio: cara.dominio,
      precioCents: cara.precioCents!,
      sobrecosteCents: Math.ceil(extra / 100) * 100,
      extension: ext,
    });
  }
  return normales;
}
