/**
 * ¿Están nuestras direcciones en una lista de bloqueo de correo? Se consulta por
 * DNS: si el nombre existe, está en la lista.
 *
 * - Cada lista tiene un valor de prueba que siempre está dentro. Se pregunta
 *   primero: si no aparece, la lista no nos contesta de verdad y el resultado es
 *   «sin respuesta», nunca «limpia».
 * - Spamhaus rechaza las consultas que llegan desde un DNS compartido, así que se
 *   pregunta antes a los servidores de la propia lista, desde nuestra dirección.
 */
import dns from 'dns';
import { isIPv4, isIPv6 } from 'net';

export type EstadoLista = 'limpia' | 'en_lista' | 'sin_respuesta';
export interface ResultadoLista {
  objetivo: string;
  lista: string;
  estado: EstadoLista;
}

interface Lista {
  zona: string;
  nombre: string;
  admite: (objetivo: string) => boolean;
  /** Lo que siempre está en la lista. */
  prueba: string;
}

const esDominio = (o: string) => !isIPv4(o) && !isIPv6(o);
const LISTAS: readonly Lista[] = [
  { zona: 'zen.spamhaus.org', nombre: 'Spamhaus', admite: (o) => !esDominio(o), prueba: '127.0.0.2' },
  { zona: 'bl.spamcop.net', nombre: 'SpamCop', admite: isIPv4, prueba: '127.0.0.2' },
  { zona: 'b.barracudacentral.org', nombre: 'Barracuda', admite: isIPv4, prueba: '127.0.0.2' },
  { zona: 'dbl.spamhaus.org', nombre: 'Spamhaus (dominios)', admite: esDominio, prueba: 'dbltest.com' },
];

type Resolver = dns.promises.Resolver;
const nuevoResolver = (): Resolver => new dns.promises.Resolver({ timeout: 3_000, tries: 2 });

/** Las direcciones que devuelve un nombre; vacío, si no existe. Lanza si no hay respuesta. */
type Pregunta = (nombre: string) => Promise<string[]>;

const NO_EXISTE = new Set(['ENOTFOUND', 'ENODATA']);

const preguntaCon =
  (r: Resolver): Pregunta =>
  async (nombre) => {
    try {
      return await r.resolve4(nombre);
    } catch (err) {
      if (NO_EXISTE.has((err as NodeJS.ErrnoException).code ?? '')) return [];
      throw err;
    }
  };

/** Los servidores de la propia lista. La delegación puede estar un nivel más arriba. */
async function servidoresDe(zona: string, sistema: Resolver): Promise<string[]> {
  for (const nombre of [zona, zona.split('.').slice(1).join('.')]) {
    const ns = await sistema.resolveNs(nombre).catch(() => []);
    const ips = (await Promise.all(ns.slice(0, 4).map((n) => sistema.resolve4(n).catch(() => [])))).flat();
    if (ips.length) return ips.slice(0, 4);
  }
  return [];
}

/** Cómo preguntar a una lista, de la forma más fiable a la menos. */
async function viasDe(zona: string): Promise<Pregunta[]> {
  const sistema = nuevoResolver();
  const ips = await servidoresDe(zona, sistema);
  if (!ips.length) return [preguntaCon(sistema)];
  const directa = nuevoResolver();
  directa.setServers(ips);
  return [preguntaCon(directa), preguntaCon(sistema)];
}

/** «1.2.3.4» → «4.3.2.1»; una IPv6, cifra a cifra; un dominio, tal cual. */
export function invertir(objetivo: string): string {
  if (isIPv4(objetivo)) return objetivo.split('.').reverse().join('.');
  if (!isIPv6(objetivo)) return objetivo.toLowerCase();
  const [antes, despues = ''] = objetivo.toLowerCase().split('::');
  const grupos = (t: string) => (t ? t.split(':') : []);
  const faltan = objetivo.includes('::') ? 8 - grupos(antes).length - grupos(despues).length : 0;
  const cifras = [...grupos(antes), ...Array<string>(faltan).fill('0'), ...grupos(despues)].map((g) => g.padStart(4, '0')).join('');
  return [...cifras].reverse().join('.');
}

async function preguntar(p: Pregunta, objetivo: string, zona: string): Promise<EstadoLista> {
  try {
    const r = await p(`${invertir(objetivo)}.${zona}`);
    if (!r.length) return 'limpia';
    // 127.255.255.x es un rechazo de la consulta. Fuera de 127.0.0.0/16, un DNS que contesta a todo.
    return r.some((ip) => ip.startsWith('127.0.')) ? 'en_lista' : 'sin_respuesta';
  } catch {
    return 'sin_respuesta';
  }
}

async function consultarLista(l: Lista, objetivos: readonly string[]): Promise<ResultadoLista[]> {
  const suyos = objetivos.filter(l.admite);
  if (!suyos.length) return [];
  for (const p of await viasDe(l.zona)) {
    if ((await preguntar(p, l.prueba, l.zona)) !== 'en_lista') continue;
    const estados = await Promise.all(suyos.map((o) => preguntar(p, o, l.zona)));
    if (estados.includes('sin_respuesta')) continue;
    return suyos.map((objetivo, i) => ({ objetivo, lista: l.nombre, estado: estados[i] }));
  }
  return suyos.map((objetivo) => ({ objetivo, lista: l.nombre, estado: 'sin_respuesta' }));
}

/** Cada dirección en cada lista que la admite. Nunca lanza. */
export async function consultarListas(objetivos: readonly string[]): Promise<ResultadoLista[]> {
  return (await Promise.all(LISTAS.map((l) => consultarLista(l, objetivos)))).flat();
}
