/**
 * Subredes pequeñas para las redes que crea Skyway.
 *
 * Sin pedir una, cada red se lleva un bloque entero del espacio de Docker (un /16
 * o un /20) y con la configuración de fábrica solo hay unos 30: hacia el proyecto
 * número veinticinco, el siguiente despliegue falla con «all predefined address
 * pools have been fully subnetted». Aquí se le pide a Docker un bloque libre una
 * vez y se reparte en trozos pequeños entre las redes privadas y las de borde.
 */
import crypto from 'crypto';
import { docker, dockerQuery } from './client';
import { dockerErrorText } from './resources';

/** Trozo del espacio de direcciones de Docker del que sale la subred de una red de Skyway. */
const ETIQUETA_TROZO = 'skyway.edge.pool';
/** Prefijo de la red de un momento con la que se le pide a Docker un trozo libre. */
export const PREFIJO_SONDA = 'skyway_edge__sonda_';

export interface Cidr {
  /** Dirección de red, como entero sin signo de 32 bits. */
  base: number;
  bits: number;
}

/** `172.18.0.0/16`. Solo IPv4: estas redes no llevan IPv6. */
export function parseCidr(texto: unknown): Cidr | null {
  if (typeof texto !== 'string') return null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(texto.trim());
  if (!m) return null;
  const o = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (o.some((x) => x > 255) || bits > 32) return null;
  const ip = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  return { base: (bits === 0 ? 0 : (ip & (0xffffffff << (32 - bits))) >>> 0) >>> 0, bits };
}

export function cidrTexto(c: Cidr): string {
  return `${c.base >>> 24}.${(c.base >>> 16) & 255}.${(c.base >>> 8) & 255}.${c.base & 255}/${c.bits}`;
}

function tamano(c: Cidr): number {
  return 2 ** (32 - c.bits);
}

export function seSolapan(a: Cidr, b: Cidr): boolean {
  return a.base < b.base + tamano(b) && b.base < a.base + tamano(a);
}

/** Primer bloque `/bits` del trozo que no pisa ninguna subred en uso; null si no queda ninguno. */
export function primerBloqueLibre(trozo: Cidr, bits: number, usadas: readonly Cidr[]): Cidr | null {
  if (bits < trozo.bits) return null;
  const paso = 2 ** (32 - bits);
  const fin = trozo.base + tamano(trozo);
  for (let base = trozo.base; base < fin; base += paso) {
    const bloque = { base, bits };
    if (!usadas.some((u) => seSolapan(u, bloque))) return bloque;
  }
  return null;
}

interface Eleccion {
  subred: string;
  trozo: string;
}

/**
 * Subred para una red nueva: el primer bloque libre de un trozo que ya use
 * otra red de Skyway o, si no queda, de uno nuevo que se le pide a
 * Docker con una red de un momento. Así el trozo es uno que Docker ha dado por
 * bueno (no pisa otra red ni una ruta del servidor: una VPN, la red privada
 * del proveedor) y Docker deja de ofrecerlo para otras redes mientras quede
 * una de Skyway dentro. Null: que elija Docker la subred entera.
 */
async function elegirSubred(bits: number, descartadas: ReadonlySet<string>): Promise<Eleccion | null> {
  const redes = (await dockerQuery.listNetworks()) as { Labels?: Record<string, string> | null; IPAM?: { Config?: { Subnet?: string }[] | null } | null }[];
  const usadas: Cidr[] = [];
  const trozos = new Map<string, Cidr>();
  for (const red of redes) {
    for (const cfg of red.IPAM?.Config ?? []) {
      const c = parseCidr(cfg?.Subnet);
      if (c) usadas.push(c);
    }
    const trozo = parseCidr(red.Labels?.[ETIQUETA_TROZO]);
    if (trozo) trozos.set(cidrTexto(trozo), trozo);
  }
  for (const d of descartadas) {
    const c = parseCidr(d);
    if (c) usadas.push(c);
  }
  for (const [texto, trozo] of trozos) {
    const libre = primerBloqueLibre(trozo, bits, usadas);
    if (libre) return { subred: cidrTexto(libre), trozo: texto };
  }

  const sonda = `${PREFIJO_SONDA}${crypto.randomBytes(4).toString('hex')}`;
  let dado: Cidr | null = null;
  try {
    const red = await docker.createNetwork({ Name: sonda, Driver: 'bridge', Labels: { 'skyway.managed': 'true' } });
    try {
      const info = (await red.inspect()) as { IPAM?: { Config?: { Subnet?: string }[] | null } };
      dado = (info.IPAM?.Config ?? []).map((c) => parseCidr(c?.Subnet)).find((c): c is Cidr => c !== null) ?? null;
    } finally {
      await red.remove().catch(() => undefined);
    }
  } catch {
    return null;
  }
  if (!dado) return null;
  const texto = cidrTexto(dado);
  // Un trozo tan pequeño como la subred (o más): entero. Es lo que da un
  // Docker con `default-address-pools` de /24 o más fino.
  if (dado.bits >= bits) return descartadas.has(texto) ? null : { subred: texto, trozo: texto };
  const libre = primerBloqueLibre(dado, bits, usadas);
  return libre ? { subred: cidrTexto(libre), trozo: texto } : null;
}

/** Las altas de redes, de una en una: dos a la vez elegirían el mismo bloque. */
let colaDeAltas: Promise<unknown> = Promise.resolve();

function enSerie<T>(fn: () => Promise<T>): Promise<T> {
  const turno = colaDeAltas.then(fn, fn);
  colaDeAltas = turno.catch(() => undefined);
  return turno;
}

/** Crea la red con una subred de `/bits` de un bloque libre; si no se puede, con la que elija Docker. */
export function crearRedAcotada(nombre: string, etiquetas: Record<string, string>, bits: number): Promise<void> {
  return enSerie(async () => {
    const descartadas = new Set<string>();
    for (let intento = 0; intento < 4; intento++) {
      const eleccion = await elegirSubred(bits, descartadas);
      try {
        await docker.createNetwork({
          Name: nombre,
          Driver: 'bridge',
          Labels: eleccion ? { ...etiquetas, [ETIQUETA_TROZO]: eleccion.trozo } : etiquetas,
          ...(eleccion ? { IPAM: { Driver: 'default', Config: [{ Subnet: eleccion.subred }] } } : {}),
        });
        return;
      } catch (err) {
        // Otro proceso la creó a la vez.
        if (/already exists/i.test(dockerErrorText(err))) return;
        if (!eleccion) throw err;
        // El bloque se ocupó entre la consulta y el alta (otra red, otra
        // instancia): se prueba el siguiente y, al final, sin subred.
        descartadas.add(eleccion.subred);
      }
    }
    try {
      await docker.createNetwork({ Name: nombre, Driver: 'bridge', Labels: etiquetas });
    } catch (err) {
      if (!/already exists/i.test(dockerErrorText(err))) throw err;
    }
  });
}

/**
 * Tamaño de la subred de la red privada de un proyecto. Con /23 caben 509
 * contenedores (bases de datos incluidas) y 128 proyectos en un /16.
 */
export function bitsDeSubredPrivada(raw: string | undefined = process.env.SKYWAY_PROJECT_SUBNET_BITS): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 20 && n <= 28 ? n : 23;
}
