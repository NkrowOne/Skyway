/**
 * Las direcciones de un cambio de servidor en las herramientas de terminal
 * (`copias.ts repuntar` y `mudanza.ts dns`): las mismas opciones, con la misma
 * validación, y el texto de un registro que no se ha podido cambiar.
 */
import { z } from 'zod';
import type { CambioDns, Direcciones } from '../dnsservidor';
import { esIpv6Publicable, mismaIpv6 } from '../domains';
import { ErrorHerramienta } from './argumentos';

export const OPCIONES_DIRECCIONES = ['ip-anterior', 'ip-nueva', 'ipv6-anterior', 'ipv6-nueva'] as const;

/**
 * Direcciones que no pueden ser las de un servidor en el DNS: 0.0.0.0/8,
 * 127.0.0.0/8 y de 224.0.0.0 en adelante (multidifusión, reservadas y la de
 * difusión). Una errata aquí cambiaría todos los registros A de todas las
 * zonas, así que se rechaza antes de tocar nada.
 */
function esDireccionDeServidor(ip: string): boolean {
  const primero = Number(ip.split('.')[0]);
  return primero !== 0 && primero !== 127 && primero < 224;
}

/**
 * IPv4 en su forma canónica (sin ceros a la izquierda): es como la guardan
 * Ajustes y Cloudflare, y la comparación con el destino de cada registro es
 * exacta.
 */
const ipv4 = (opcion: string, falta: string) =>
  z
    .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? falta : undefined) : undefined })
    .trim()
    .pipe(z.ipv4({ error: `La IP de --${opcion} no es una dirección IPv4 válida (por ejemplo, 203.0.113.10).` }))
    .refine(
      esDireccionDeServidor,
      `La IP de --${opcion} no es la de un servidor: las direcciones 0.x.x.x, 127.x.x.x y a partir de 224.0.0.0 no se publican en el DNS.`,
    );

/** Solo las direcciones globales (2000::/3): las locales y las de enlace no se publican. */
const esIpv6Global = (v: string) => esIpv6Publicable(v) && /^[23]/.test(new URL(`http://[${v}]`).hostname.slice(1)) && !/^::/.test(v);

const ipv6 = (opcion: string) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => (opcion === 'ipv6-nueva' && v === 'ninguna') || esIpv6Global(v), {
      message: `La dirección de --${opcion} no es una IPv6 pública (por ejemplo, 2001:db8::10)${opcion === 'ipv6-nueva' ? ' ni «ninguna»' : ''}.`,
    });

export const direccionesShape = {
  'ip-anterior': ipv4('ip-anterior', 'Indica la IP anterior del servidor con --ip-anterior.'),
  'ip-nueva': ipv4('ip-nueva', 'Indica la IP nueva del servidor con --ip-nueva.'),
  'ipv6-anterior': ipv6('ipv6-anterior').optional(),
  'ipv6-nueva': ipv6('ipv6-nueva').optional(),
};

type OpcionesDirecciones = { 'ip-anterior': string; 'ip-nueva': string; 'ipv6-anterior'?: string; 'ipv6-nueva'?: string };

/** Para `.refine(...ipsDistintas)`. */
export const ipsDistintas: [(o: OpcionesDirecciones) => boolean, string] = [
  (o) => o['ip-anterior'] !== o['ip-nueva'],
  'La IP nueva es la misma que la anterior: no hay nada que cambiar.',
];

/** `deAjustes`: la IPv6 del servidor en Ajustes, que vale como anterior si no se indica otra. */
export function direccionesDe(o: OpcionesDirecciones, deAjustes: string | null): Direcciones {
  const nueva = o['ipv6-nueva'] ?? null;
  const guardada = deAjustes && esIpv6Global(deAjustes) ? deAjustes.toLowerCase() : null;
  // Tras un cambio ya aplicado, Ajustes guarda la nueva: repetir la orden no puede tomarla por la anterior.
  const anterior = o['ipv6-anterior'] ?? (guardada && nueva && mismaIpv6(guardada, nueva) ? null : guardada);
  if (anterior && nueva && nueva !== 'ninguna' && mismaIpv6(anterior, nueva)) {
    throw new ErrorHerramienta('La dirección IPv6 nueva es la misma que la anterior.');
  }
  return { ipAnterior: o['ip-anterior'], ipNueva: o['ip-nueva'], ipv6Anterior: anterior, ipv6Nueva: nueva };
}

export function falloDe(c: Pick<CambioDns, 'accion' | 'tipo' | 'nombre' | 'zona' | 'error'>): string {
  return `No se ha podido ${c.accion} el registro ${c.tipo} de ${c.nombre} (zona ${c.zona}): ${c.error}`;
}
