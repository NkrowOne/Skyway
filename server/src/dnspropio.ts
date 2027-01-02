/**
 * El DNS que tiene hoy el dominio propio de un cliente: en qué empresa se cambia
 * (para darle los pasos de esa empresa) y una copia de sus registros, para que
 * pueda cambiar los servidores DNS a los de Nubimio sin perder el correo.
 *
 * El DNS no permite pedir la lista entera: se pregunta por los nombres
 * habituales. Lo que no se ha podido leer nunca se da por vacío (`DnsPropioError`),
 * y el cliente ve la copia antes de cambiar nada.
 */
import { randomBytes } from 'crypto';
import dns from 'dns';
import { CfRegistro, CfRegistroNuevo, CloudflareClient, COMENTARIO_CLIENTE } from './cloudflare';
import { servidoresEnRegistro } from './dnsregistro';
import { servidoresDelDominio } from './domains';

export type ProveedorDns = 'ionos' | 'arsys' | 'strato' | 'godaddy' | 'hostinger' | 'ovh' | 'dinahosting' | 'dondominio' | 'cdmon' | 'cloudflare';

/** Por el final del nombre de sus servidores DNS. Los de Arsys y Strato son de IONOS, con su propio prefijo: van antes. */
const PROVEEDORES: [RegExp, ProveedorDns][] = [
  [/^ns\d*-arsys\.ui-dns\.|\.(servidoresdns\.net|arsys\.(es|net))$/, 'arsys'],
  [/^ns\d*-strato\.ui-dns\.|\.(rzone\.de|strato-hosting\.\w+)$/, 'strato'],
  [/\.ui-dns\.(com|org|de|biz|es)$|\.1and1\.\w+$/, 'ionos'],
  [/\.domaincontrol\.com$/, 'godaddy'],
  [/\.(dns-parking|hostinger)\.com$/, 'hostinger'],
  [/\.(ovh\.(net|ca)|anycast\.me)$/, 'ovh'],
  [/\.dinahosting\.com$/, 'dinahosting'],
  [/\.dondominio\.com$/, 'dondominio'],
  [/\.cdmon\.(com|net|org)$/, 'cdmon'],
  [/\.ns\.cloudflare\.com$/, 'cloudflare'],
];

export class DnsPropioError extends Error {}

const limpio = (host: string): string => host.trim().toLowerCase().replace(/\.$/, '');

export function proveedorDe(nameServers: string[]): ProveedorDns | null {
  for (const [re, id] of PROVEEDORES) if (nameServers.some((n) => re.test(limpio(n)))) return id;
  return null;
}

/** Los servidores DNS que tiene hoy el dominio: vacío solo si el DNS dice que no existe, `null` si no se ha podido leer. */
export async function leerServidores(dominio: string): Promise<string[] | null> {
  const delRegistro = await servidoresEnRegistro(dominio);
  if (delRegistro) return delRegistro.map(limpio);
  const r = new dns.promises.Resolver({ timeout: 4000, tries: 2 });
  try {
    return (await r.resolveNs(dominio)).map(limpio);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOTFOUND' ? [] : null;
  }
}

/** Los servidores DNS que tiene hoy el dominio; vacío si no contesta. */
export const servidoresActuales = async (dominio: string): Promise<string[]> => (await leerServidores(dominio)) ?? [];

/** ¿Usa ya los servidores que se le dieron? Con uno solo de los anteriores, parte de las visitas verían el DNS viejo. */
export function usaServidores(actuales: string[], nuestros: string[]): boolean {
  const deAqui = nuestros.map(limpio);
  return actuales.length > 0 && actuales.every((n) => deAqui.includes(n));
}

/** `cd`: sin validar la firma, para que conteste también cuando está mal puesta. */
async function hayRegistroDnssec(dominio: string, tipo: 'DS' | 'DNSKEY'): Promise<boolean> {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?${new URLSearchParams({ name: dominio, type: tipo, ...(tipo === 'DNSKEY' ? { cd: '1' } : {}) })}`, { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(10_000) });
    const c = (await r.json()) as { Status?: unknown; Answer?: { type?: unknown }[] };
    if (!r.ok || (c.Status !== 0 && c.Status !== 3)) throw new Error('sin respuesta');
    return (c.Answer ?? []).some((x) => x.type === (tipo === 'DS' ? 43 : 48));
  } catch {
    throw new DnsPropioError('No se ha podido comprobar si el dominio tiene DNSSEC.');
  }
}

/** ¿Tiene DNSSEC en el registro? Con él puesto, al cambiar los servidores DNS el dominio dejaría de responder. */
export const tieneDnssec = (dominio: string): Promise<boolean> => hayRegistroDnssec(dominio, 'DS');

/** ¿Sus servidores DNS siguen firmando? Quien recuerde el DNSSEC recién retirado solo acepta respuestas firmadas. */
export const sigueFirmado = (dominio: string): Promise<boolean> => hayRegistroDnssec(dominio, 'DNSKEY');

export interface RegistroCopiado {
  tipo: 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'SRV';
  /** Completo, sin punto final. */
  nombre: string;
  valor: string;
  prioridad?: number;
  srv?: { priority: number; weight: number; port: number; target: string };
}

/** Los nombres que utilizan las webs y los servicios de correo más habituales (IONOS, Microsoft 365, Google, boletines). */
const NOMBRES = [
  'www', 'mail', 'correo', 'webmail', 'smtp', 'imap', 'pop', 'pop3', 'mx', 'ftp', 'autodiscover', 'autoconfig', 'cpanel', 'webdisk', 'whm',
  'lyncdiscover', 'sip', 'msoid', 'enterpriseregistration', 'enterpriseenrollment',
  'blog', 'tienda', 'shop', 'store', 'app', 'api', 'm', 'intranet', 'crm', 'erp', 'cloud', 'nube', 'vpn', 'remoto', 'reservas', 'citas', 'clientes', 'info', 'news', 'newsletter', 'email', 'em', 'send', 'bounce', 'test', 'dev', 'staging',
  '_dmarc', '_domainkey', '_mta-sts', 'mta-sts', '_smtp._tls',
  ...['default', 'dkim', 'mail', 'email', 'google', 'selector1', 'selector2', 's1', 's2', 'k1', 'k2', 'k3', 'x', 'key1', 'key2', 'mandrill', 'mxvault', 'zoho', 'zmail', 'resend', 'brevo1', 'brevo2', 'sib', 'mlsend', 'mailjet', 'sm', 'protonmail', 'protonmail2', 'protonmail3', 's1-ionos', 's2-ionos', 's42582890', 'arsys', 'strato-dkim-0002', 'strato-dkim-0003', 'ovhmo-selector-1', 'hostingermail1', 'hostingermail2', 'hostingermail3', 'hostingermail-a', 'hostingermail-b', 'hostingermail-c', 'fm1', 'fm2', 'fm3'].map((s) => `${s}._domainkey`),
];
const SERVICIOS = ['_autodiscover._tcp', '_sip._tls', '_sipfederationtls._tcp', '_imap._tcp', '_imaps._tcp', '_submission._tcp', '_submissions._tcp', '_pop3._tcp', '_pop3s._tcp', '_caldavs._tcp', '_carddavs._tcp'];
/** El nombre de un registro SRV. `_smtp._tls` es un TXT y está entre los nombres. */
const ES_SERVICIO = /^_[a-z0-9-]+\._(?:tcp|udp|tls)$/;

const VACIO = new Set(['ENODATA', 'ENOTFOUND']);
const A_LA_VEZ = 12;

/**
 * Copia de los registros del dominio, preguntando a sus propios servidores DNS. Lanza si alguno no contesta. `otros`: nombres que
 * ha añadido el cliente, sin el dominio.
 */
export async function leerRegistros(dominio: string, otros: string[] = []): Promise<RegistroCopiado[]> {
  const r = new dns.promises.Resolver({ timeout: 4000, tries: 3 });
  try {
    r.setServers(await servidoresDelDominio(dominio));
  } catch {
    throw new DnsPropioError(`No se han podido consultar los servidores DNS de ${dominio}.`);
  }
  const pedir = async <T>(f: Promise<T[]>): Promise<T[]> =>
    f.catch((err: NodeJS.ErrnoException) => {
      if (VACIO.has(err.code ?? '')) return [];
      throw new DnsPropioError(`Los servidores DNS de ${dominio} no han contestado a todas las consultas.`);
    });
  const deNombre = async (nombre: string): Promise<RegistroCopiado[]> => {
    const [alias] = nombre === dominio ? [] : await pedir(r.resolveCname(nombre));
    // Un alias no convive con nada más.
    if (alias) return [{ tipo: 'CNAME', nombre, valor: limpio(alias) }];
    const [a, aaaa, mx, txt] = await Promise.all([pedir(r.resolve4(nombre)), pedir(r.resolve6(nombre)), pedir(r.resolveMx(nombre)), pedir(r.resolveTxt(nombre))]);
    return [
      ...a.map((valor) => ({ tipo: 'A' as const, nombre, valor })),
      ...aaaa.map((valor) => ({ tipo: 'AAAA' as const, nombre, valor })),
      ...mx.filter((m) => m.exchange).map((m) => ({ tipo: 'MX' as const, nombre, valor: limpio(m.exchange), prioridad: m.priority })),
      ...txt.map((partes) => ({ tipo: 'TXT' as const, nombre, valor: partes.join('') })),
    ];
  };
  const deServicio = async (s: string): Promise<RegistroCopiado[]> =>
    (await pedir(r.resolveSrv(`${s}.${dominio}`))).map((x) => {
      const target = limpio(x.name) || '.';
      return { tipo: 'SRV' as const, nombre: `${s}.${dominio}`, valor: `${x.priority} ${x.weight} ${x.port} ${target}`, srv: { priority: x.priority, weight: x.weight, port: x.port, target } };
    });

  // Un comodín contesta por cualquier nombre: se copia como tal, y no un registro por cada uno que se pregunta.
  const comodin = await deNombre(`nubimio-${randomBytes(6).toString('hex')}.${dominio}`);
  const igualQueComodin = (xs: RegistroCopiado[]) => comodin.length > 0 && huella(xs) === huella(comodin);
  const nombres = [...new Set([...NOMBRES, ...otros.filter((n) => !ES_SERVICIO.test(n))])];
  const servicios = [...new Set([...SERVICIOS, ...otros.filter((n) => ES_SERVICIO.test(n))])];
  const tareas = [() => deNombre(dominio), ...nombres.map((n) => () => deNombre(`${n}.${dominio}`)), ...servicios.map((s) => () => deServicio(s))];
  const out: RegistroCopiado[] = comodin.map((x) => ({ ...x, nombre: `*.${dominio}` }));
  for (let i = 0; i < tareas.length; i += A_LA_VEZ) {
    for (const xs of await Promise.all(tareas.slice(i, i + A_LA_VEZ).map((t) => t()))) if (!igualQueComodin(xs)) out.push(...xs);
  }
  return out;
}

const huella = (xs: RegistroCopiado[]): string => xs.map((x) => `${x.tipo} ${x.prioridad ?? ''} ${x.valor}`).sort().join('\n');

/** Un TXT como lo guarda Cloudflare: entre comillas y en trozos de 255. */
const entreComillas = (texto: string): string => (texto.match(/[\s\S]{1,255}/g) ?? ['']).map((t) => `"${t.replace(/[\\"]/g, '\\$&')}"`).join(' ');

const clave = (tipo: string, nombre: string, valor: string): string => {
  // De un SRV solo cuenta el nombre: Cloudflare escribe su valor de otra forma.
  if (tipo === 'SRV') return `SRV ${nombre}`;
  const v = tipo === 'TXT' ? (/^".*"$/s.test(valor) ? valor.slice(1, -1).replace(/"\s+"/g, '').replace(/\\(.)/g, '$1') : valor) : limpio(valor);
  return `${tipo} ${nombre} ${v}`;
};

/**
 * Deja en la zona nueva la misma copia que tiene hoy el dominio: añade lo que falta y quita lo copiado que ya no
 * está. Van con la marca del cliente: son suyos, y los cambia en su Área de clientes.
 */
export async function copiarEnZona(cf: CloudflareClient, zonaId: string, registros: RegistroCopiado[]): Promise<void> {
  const hay = await cf.listRecords(zonaId);
  const quiere = new Set(registros.map((x) => clave(x.tipo, x.nombre, x.valor)));
  const tiene = new Set(hay.map((x) => clave(x.type, x.name, x.content)));
  const deletes = hay.filter((x) => x.comment === COMENTARIO_CLIENTE && !quiere.has(clave(x.type, x.name, x.content))).map((x) => ({ id: x.id }));
  const posts = registros.filter((x) => !tiene.has(clave(x.tipo, x.nombre, x.valor))).map(nuevo);
  if (deletes.length + posts.length > 0) await cf.batch(zonaId, { deletes, posts });
}

function nuevo(x: RegistroCopiado): CfRegistroNuevo {
  return {
    type: x.tipo,
    name: x.nombre,
    ttl: 1,
    proxied: false,
    comment: COMENTARIO_CLIENTE,
    ...(x.srv ? { data: x.srv } : { content: x.tipo === 'TXT' ? entreComillas(x.valor) : x.valor }),
    ...(x.tipo === 'MX' ? { priority: x.prioridad ?? 10 } : {}),
  };
}

/** Añade un TXT de la plataforma si todavía no está. */
export async function asegurarTxt(cf: CloudflareClient, zonaId: string, nombre: string, valor: string, comentario: string): Promise<boolean> {
  const hay = await cf.listRecords(zonaId, { type: 'TXT', name: nombre });
  if (hay.some((x) => clave('TXT', nombre, x.content) === clave('TXT', nombre, valor))) return false;
  await cf.createRecord(zonaId, { type: 'TXT', name: nombre, content: entreComillas(valor), ttl: 1, proxied: false, comment: comentario });
  return true;
}

/** Quita las direcciones de su web anterior (el dominio y «www»), solo las copiadas: el sitio queda para la nueva. */
export async function quitarWebAnterior(cf: CloudflareClient, zonaId: string, dominio: string): Promise<CfRegistro[]> {
  const viejas = (await cf.listRecords(zonaId)).filter(
    (x) => x.comment === COMENTARIO_CLIENTE && ['A', 'AAAA', 'CNAME'].includes(x.type) && (x.name === dominio || x.name === `www.${dominio}`),
  );
  if (viejas.length > 0) await cf.batch(zonaId, { deletes: viejas.map((x) => ({ id: x.id })) });
  return viejas;
}
