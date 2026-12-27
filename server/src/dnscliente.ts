/**
 * Registros DNS que un cliente añade a su propio dominio desde su Área de
 * clientes: una verificación, un subdominio en otro servicio, el DKIM de una
 * herramienta de envíos.
 *
 * Lo que mantiene la web y el correo en marcha no se toca desde aquí:
 * - solo se eliminan los que añadió el cliente (llevan `COMENTARIO_CLIENTE`);
 *   los demás se ven y nada más;
 * - no se crea nada sobre un nombre que ya usa la plataforma, ni en los nombres
 *   reservados para ella, ni un segundo SPF;
 * - la dirección principal del dominio solo admite TXT.
 *
 * Aislamiento: el dominio sale de `registros_dominio` con la cuenta comprobada, y
 * la zona tiene que llamarse EXACTAMENTE como él. Sin esa comprobación, un nombre
 * que cuelga de otra zona de la plataforma acabaría escribiendo en ella.
 */
import net from 'net';
import { z } from 'zod';
import { COMENTARIO_CLIENTE, CfRegistro, CloudflareClient, CloudflareError } from './cloudflare';
import { tokenCloudflareGuardado } from './cloudflareconfig';
import { serviceIdsForDomain } from './db';
import { esLoopback, esPrivada } from './proxyconfianza';

export const TIPOS_DNS = ['A', 'AAAA', 'CNAME', 'TXT', 'MX'] as const;
export type TipoDns = (typeof TIPOS_DNS)[number];
/** Registros propios que puede tener un dominio: de sobra para su uso y lejos del tope de la zona. */
export const MAX_REGISTROS_CLIENTE = 30;

export class DnsClienteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface RegistroDeCliente {
  id: string;
  tipo: string;
  /** Relativo al dominio; «@» es el propio dominio. */
  nombre: string;
  valor: string;
  prioridad: number | null;
  /** Lo añadió el cliente: puede eliminarlo. */
  propio: boolean;
}

export type DnsDeDominio = { disponible: true; registros: RegistroDeCliente[] } | { disponible: false; registros: [] };

const ETIQUETA = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
const NOMBRE_RE = new RegExp(`^${ETIQUETA}(?:\\.${ETIQUETA}){0,5}$`);
const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
/** Los que usa o puede usar la plataforma para la web y el correo, aunque ahora no existan. */
const RESERVADOS = new Set(['www', 'mail', 'webmail', 'correo', 'smtp', 'imap', 'pop', 'pop3', 'autoconfig', 'autodiscover', 'mta-sts', '_mta-sts', '_smtp._tls', '_dmarc', '_acme-challenge', 'ns1', 'ns2']);

export const registroSchema = z
  .object({
    tipo: z.enum(TIPOS_DNS, { errorMap: () => ({ message: 'Elige un tipo de registro de la lista.' }) }),
    nombre: z.string().trim().toLowerCase().max(253, 'El nombre es demasiado largo.').default('@'),
    valor: z.string().trim().min(1, 'Indica el valor del registro.').max(2048, 'El valor no puede superar los 2.048 caracteres.'),
    prioridad: z.number().int().min(0).max(65_535, 'La prioridad es un número entre 0 y 65.535.').optional(),
  })
  .strict();

/** Un cambio a la vez en cada dominio; el que falla no detiene al siguiente. */
const enCurso = new Map<string, Promise<unknown>>();
function deUnoEnUno<T>(dominio: string, f: () => Promise<T>): Promise<T> {
  const turno = (enCurso.get(dominio) ?? Promise.resolve()).then(f, f);
  enCurso.set(dominio, turno);
  const soltar = () => {
    if (enCurso.get(dominio) === turno) enCurso.delete(dominio);
  };
  turno.then(soltar, soltar);
  return turno;
}

const error = (status: number, code: string, message: string) => new DnsClienteError(status, code, message);
const noValido = (message: string) => error(400, 'dns_invalid', message);

/** Relativo al dominio: quita el dominio si lo han escrito entero. */
function relativo(nombre: string, dominio: string): string {
  const n = nombre.replace(/\.$/, '');
  if (n === '' || n === '@' || n === dominio) return '@';
  return n.endsWith(`.${dominio}`) ? n.slice(0, -dominio.length - 1) : n;
}

const completo = (nombre: string, dominio: string): string => (nombre === '@' ? dominio : `${nombre}.${dominio}`);
/** Cloudflare devuelve los TXT entre comillas, y los largos en varios trozos. */
const sinComillas = (texto: string): string => (/^".*"$/s.test(texto) ? texto.slice(1, -1).replace(/"\s+"/g, '') : texto);
const esPropio = (r: CfRegistro): boolean => r.comment === COMENTARIO_CLIENTE;

const esSpf = (texto: string): boolean => /^v=spf1(\s|$)/i.test(texto);

/**
 * Los copiados de su proveedor también son suyos, y de algunos depende su web o su correo. Uno que después no podría
 * volver a crear no se elimina mientras se traslada el dominio.
 */
function irrecuperable(r: CfRegistro, dominio: string): boolean {
  const nombre = relativo(r.name, dominio);
  return RESERVADOS.has(nombre) || !(TIPOS_DNS as readonly string[]).includes(r.type) || (nombre === '@' && (r.type !== 'TXT' || esSpf(sinComillas(r.content))));
}

function vista(r: CfRegistro, dominio: string, enTraslado = false): RegistroDeCliente {
  return { id: r.id, tipo: r.type, nombre: relativo(r.name, dominio), valor: r.type === 'TXT' ? sinComillas(r.content) : r.content, prioridad: r.priority, propio: esPropio(r) && !(enTraslado && irrecuperable(r, dominio)) };
}

/** El valor tal como se guarda, o el motivo por el que no vale. */
function valorValido(tipo: TipoDns, valor: string, propio: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(valor)) throw noValido('El valor no puede contener saltos de línea.');
  if (tipo === 'A' || tipo === 'AAAA') {
    const ip = valor.toLowerCase();
    if (tipo === 'A' ? !net.isIPv4(ip) : !net.isIPv6(ip)) throw noValido(tipo === 'A' ? 'Un registro A lleva una dirección IPv4, como 203.0.113.10.' : 'Un registro AAAA lleva una dirección IPv6.');
    if (esLoopback(ip) || esPrivada(ip) || /^(0|22[4-9]|2[3-5]\d)\./.test(ip) || /^(::|ff)/.test(ip)) throw noValido('Esa dirección no es pública: no se puede llegar a ella desde internet.');
    return ip;
  }
  if (tipo === 'TXT') {
    const texto = sinComillas(valor).trim();
    // Con comillas dentro, lo que se publica no es lo que se comprueba aquí: así se colaría un segundo SPF.
    if (!texto || texto.includes('"')) throw noValido('Escribe el valor sin comillas.');
    return texto;
  }
  const destino = valor.toLowerCase().replace(/\.$/, '');
  if (net.isIP(destino)) throw noValido('Este tipo de registro lleva un nombre, no una dirección IP. Usa el tipo A.');
  if (!HOST_RE.test(destino)) throw noValido('El valor tiene que ser un nombre completo, como destino.ejemplo.com.');
  if (destino === propio) throw noValido('Un registro no puede apuntar a sí mismo.');
  return destino;
}

async function zonaDe(dominio: string): Promise<{ cf: CloudflareClient; zonaId: string } | null> {
  const token = tokenCloudflareGuardado();
  if (!token) return null;
  const cf = new CloudflareClient(token);
  const zona = await cf.findZoneFor(dominio);
  return zona && zona.name === dominio && zona.status === 'active' ? { cf, zonaId: zona.id } : null;
}

/** Los errores de Cloudflare hablan del token y de permisos: al cliente no le dicen nada. */
async function traducir<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (err) {
    if (!(err instanceof CloudflareError)) throw err;
    if (err.code === 'cloudflare_invalid_record') throw noValido('El registro no es válido. Revisa el nombre y el valor.');
    if (err.code === 'cloudflare_identical' || err.code === 'cloudflare_exists') throw enUso();
    throw error(502, 'dns_unavailable', 'No se ha podido consultar el DNS en este momento. Vuelve a intentarlo en unos minutos.');
  }
}

const enUso = () => error(409, 'dns_name_in_use', 'Ese nombre ya tiene un registro que no puede convivir con el nuevo.');
const sinZona = () => error(409, 'dns_not_available', 'El DNS de este dominio no está en Nubimio: se gestiona en el proveedor que tiene ahora.');

export async function dnsDeDominio(dominio: string, enTraslado = false): Promise<DnsDeDominio> {
  return traducir(async () => {
    const z = await zonaDe(dominio);
    if (!z) return { disponible: false, registros: [] };
    const registros = (await z.cf.listRecords(z.zonaId)).map((r) => vista(r, dominio, enTraslado));
    // Primero los suyos, que son los que puede cambiar.
    registros.sort((a, b) => Number(b.propio) - Number(a.propio) || a.nombre.localeCompare(b.nombre) || a.tipo.localeCompare(b.tipo));
    return { disponible: true, registros };
  });
}

/** De uno en uno: dos altas a la vez no pasan las dos del máximo ni de la comprobación del nombre. */
export async function crearRegistroCliente(dominio: string, i: z.infer<typeof registroSchema>): Promise<RegistroDeCliente> {
  const nombre = relativo(i.nombre, dominio);
  const host = completo(nombre, dominio);
  if (nombre !== '@' && (!NOMBRE_RE.test(nombre) || host.length > 253)) throw noValido('El nombre solo admite letras sin tildes, números, guiones y puntos.');
  if (RESERVADOS.has(nombre)) throw error(409, 'dns_reserved', `El nombre «${nombre}» está reservado para la web y el correo que gestiona Nubimio.`);
  if (nombre === '@' && i.tipo !== 'TXT') throw error(409, 'dns_reserved', 'La dirección principal del dominio la gestiona Nubimio. Ahí solo puedes añadir registros TXT.');
  const valor = valorValido(i.tipo, i.valor, host);
  if (i.tipo === 'TXT' && nombre === '@' && esSpf(valor)) {
    throw error(409, 'dns_reserved', 'Un dominio solo puede tener un registro SPF y el tuyo lo gestiona Nubimio. Escríbenos desde «Ayuda» y añadimos tu servicio.');
  }
  // Una web publicada en la plataforma, aunque su registro todavía no exista.
  if (i.tipo !== 'TXT' && serviceIdsForDomain(host).length > 0) throw enUso();

  return deUnoEnUno(dominio, () =>
    traducir(async () => {
      const zona = await zonaDe(dominio);
      if (!zona) throw sinZona();
      const todos = await zona.cf.listRecords(zona.zonaId);
      if (todos.filter(esPropio).length >= MAX_REGISTROS_CLIENTE) {
        throw error(409, 'dns_limit', `Puedes añadir hasta ${MAX_REGISTROS_CLIENTE} registros. Elimina alguno antes de crear otro.`);
      }
      const mismos = todos.filter((r) => r.name === host);
      const DIRECCION = ['A', 'AAAA', 'CNAME'];
      const choca =
        i.tipo === 'CNAME'
          ? mismos.length > 0
          : mismos.some((r) => r.type === 'CNAME' || (!esPropio(r) && (r.type === 'NS' || (r.type === i.tipo && i.tipo === 'MX') || (DIRECCION.includes(i.tipo) && DIRECCION.includes(r.type)))));
      if (choca) throw enUso();
      const creado = await zona.cf.createRecord(zona.zonaId, {
        type: i.tipo,
        name: host,
        content: valor,
        ttl: 1,
        proxied: false,
        comment: COMENTARIO_CLIENTE,
        ...(i.tipo === 'MX' ? { priority: i.prioridad ?? 10 } : {}),
      });
      return vista(creado, dominio);
    }),
  );
}

/** null = no existe en ese dominio. Uno que no añadió el cliente se rechaza aunque exista. */
export async function eliminarRegistroCliente(dominio: string, registroId: string, enTraslado = false): Promise<RegistroDeCliente | null> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(registroId)) return null;
  return deUnoEnUno(dominio, () =>
    traducir(async () => {
      const zona = await zonaDe(dominio);
      if (!zona) throw sinZona();
      const r = await zona.cf.getRecord(zona.zonaId, registroId);
      if (!r) return null;
      if (!esPropio(r)) throw error(409, 'dns_reserved', 'Ese registro lo gestiona Nubimio y mantiene en marcha la web o el correo.');
      if (enTraslado && irrecuperable(r, dominio)) throw error(409, 'dns_reserved', 'Tu web o tu correo dependen de ese registro mientras se traslada el dominio. Escríbenos desde «Ayuda» para cambiarlo.');
      await zona.cf.deleteRecord(zona.zonaId, r.id);
      return vista(r, dominio);
    }),
  );
}
