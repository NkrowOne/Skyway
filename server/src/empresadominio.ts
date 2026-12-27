/**
 * En qué empresa tiene un cliente el dominio que quiere traer (`trasladoentrada.ts`),
 * para enseñarle los pasos de esa empresa, y lo que el registro dice de él.
 *
 * Un .com tiene consulta pública (RDAP): da la empresa, la caducidad y el bloqueo. Un
 * .es no: Red.es solo contesta a direcciones IP autorizadas. Ahí la empresa se deduce de
 * sus servidores DNS y de su correo, y el cliente la confirma. Quien tiene el DNS en
 * Nubimio ya no la muestra: se mira la que tenía cuando se conectó (`altas_web`).
 */
import dns from 'dns';
import { z } from 'zod';
import { negocioAll } from './db';
import { DnsPropioError, leerServidores } from './dnspropio';
import { safeParse } from './util';

/** Las que tienen guía en la web de Nubimio (`guias-traslado.ts`): se añaden en los dos sitios. */
export const EMPRESAS_DOMINIO = [
  'ionos', 'arsys', 'piensasolutions', 'strato', 'acens', 'hostalia', 'movistar', 'godaddy', 'ovh', 'dinahosting', 'dondominio', 'cdmon', 'nominalia',
  'neodigit', 'hostinger', 'raiola', 'webempresa', 'siteground', 'lucushost', 'wix', 'squarespace', 'shopify', 'namecheap', 'cloudflare',
] as const;
export type EmpresaDominio = (typeof EMPRESAS_DOMINIO)[number];

/** Cómo se llama cada una en un correo al cliente, igual que en su guía de la web. */
export const NOMBRE_EMPRESA: Record<EmpresaDominio, string> = {
  ionos: 'IONOS', arsys: 'Arsys', piensasolutions: 'Piensa Solutions', strato: 'STRATO', acens: 'acens', hostalia: 'Hostalia', movistar: 'Movistar', godaddy: 'GoDaddy',
  ovh: 'OVHcloud', dinahosting: 'Dinahosting', dondominio: 'DonDominio', cdmon: 'cdmon', nominalia: 'Nominalia', neodigit: 'Neodigit', hostinger: 'Hostinger', raiola: 'Raiola Networks',
  webempresa: 'Webempresa', siteground: 'SiteGround', lucushost: 'LucusHost', wix: 'Wix', squarespace: 'Squarespace', shopify: 'Shopify', namecheap: 'Namecheap', cloudflare: 'Cloudflare',
};

/** No registran .es: si aparecen en el DNS o en el correo de uno, el dominio está contratado en otra. */
const SIN_ES = new Set<EmpresaDominio>(['wix', 'squarespace', 'cloudflare']);

/** Por el final del nombre de sus servidores DNS. Los de Arsys y Strato en `ui-dns` van antes que los de IONOS. */
const POR_SERVIDORES: [RegExp, EmpresaDominio[]][] = [
  [/^ns\d*-arsys\.ui-dns\.|\.(servidoresdns\.net|arsys\.(es|net))$/, ['arsys']],
  [/^ns\d*-strato\.ui-dns\.|\.(rzone\.de|strato-hosting\.\w+)$/, ['strato']],
  [/\.ui-dns\.(com|org|de|biz|es)$|\.1and1\.\w+$/, ['ionos']],
  [/\.piensasolutions\.com$/, ['piensasolutions']],
  [/\.acens\.net$/, ['acens']],
  [/\.hostalia\.com$/, ['hostalia']],
  [/\.servicio-online\.net$/, ['acens', 'hostalia']],
  [/\.interdomain\.(net|es)$/, ['movistar']],
  [/\.domaincontrol\.com$/, ['godaddy']],
  [/\.(ovh\.(net|ca)|anycast\.me)$/, ['ovh']],
  [/\.(dinahosting|gestiondecuenta)\.com$/, ['dinahosting']],
  [/\.dondominio\.com$/, ['dondominio']],
  [/\.(cdmon\.(com|net|org)|cdmondns-01\.(com|org))$/, ['cdmon']],
  [/\.nominalia\.com$/, ['nominalia']],
  [/\.(neodigit\.net|virtualns\.net|abierto365\.es)$/, ['neodigit']],
  [/\.(dns-parking|hostinger)\.com$/, ['hostinger']],
  [/\.(raiolanetworks|webcloud)\.es$/, ['raiola']],
  [/\.webempresa\.eu$/, ['webempresa']],
  [/\.siteground\.(net|biz|us)$/, ['siteground']],
  [/\.lucushost\.com$/, ['lucushost']],
  [/\.wixdns\.net$/, ['wix']],
  [/\.squarespacedns\.com$/, ['squarespace']],
  [/\.(registrar-servers|namecheaphosting)\.com$/, ['namecheap']],
  [/\.ns\.cloudflare\.com$/, ['cloudflare']],
];

/** Por los servidores que reciben su correo: muchas empresas los ponen al contratar el dominio. */
const POR_CORREO: [RegExp, EmpresaDominio[]][] = [
  [/(^|\.)(ionos\.\w+|1and1\.\w+|kundenserver\.de|perfora\.net)$/, ['ionos']],
  [/(^|\.)(arsys\.(es|net)|serviciodecorreo\.es)$/, ['arsys', 'piensasolutions']],
  [/(^|\.)rzone\.de$/, ['strato']],
  [/(^|\.)secureserver\.net$/, ['godaddy']],
  [/(^|\.)ovh\.net$/, ['ovh']],
  [/(^|\.)dinahosting\.com$/, ['dinahosting']],
  [/(^|\.)dondominio\.com$/, ['dondominio']],
  [/(^|\.)cdmon\.(com|net)$/, ['cdmon']],
  [/(^|\.)nominalia\.com$/, ['nominalia']],
  [/(^|\.)hostinger\.com$/, ['hostinger']],
  [/(^|\.)lucushost\.com$/, ['lucushost']],
];

/** Por su número de registrador (IANA), en los .com. Con varias marcas detrás, la separan sus servidores DNS o la elige el cliente. */
const POR_REGISTRADOR: Record<string, EmpresaDominio[]> = {
  83: ['ionos'], 379: ['arsys', 'piensasolutions'], 141: ['strato'], 140: ['acens', 'hostalia', 'movistar'], 146: ['godaddy'], 433: ['ovh'], 1262: ['dinahosting'],
  1383: ['dondominio'], 1403: ['cdmon'], 76: ['nominalia'], 1600: ['neodigit', 'raiola', 'lucushost'], 1636: ['hostinger'], 3951: ['webempresa'],
  69: ['siteground', 'shopify', 'squarespace'], 3817: ['wix'], 895: ['squarespace'], 3827: ['squarespace'], 1068: ['namecheap'], 1910: ['cloudflare'],
};

/** Un DNS que no depende de la empresa del dominio: al trasladarlo, sigue contestando. */
const DNS_INDEPENDIENTE = /\.(ns\.cloudflare\.com|awsdns-\d+\.\w+(\.\w+)?|azure-dns\.\w+|vercel-dns\.com)$/;

const DIA = 86_400_000;
/** Un .com no se traslada en los 60 días siguientes a su registro o a su último traslado. */
const REPOSO_COM_DIAS = 60;
/** Lo que tiene la empresa para anular la renovación que hace el registro al caducar un .com: trasladarlo antes la anula. */
const GRACIA_RENOVACION_DIAS = 45;

export interface DatosDominio {
  empresa: EmpresaDominio | null;
  /** Si el registrador reúne varias marcas, para que el cliente elija la suya. */
  opciones: EmpresaDominio[];
  /** La empresa la dice el registro. Si no, es una deducción y se le pregunta. */
  segura: boolean;
  caducaMs: number | null;
  /** Bloqueado contra traslados: lo desbloquea el cliente en su empresa. */
  bloqueado: boolean;
  /** Desde cuándo se puede trasladar, si todavía no. */
  desdeMs: number | null;
  /** El DNS no lo da la empresa del dominio: la web y el correo siguen igual tras el traslado. */
  dnsAparte: boolean;
  /** Solo de un .com, que es de lo que informa el registro. */
  com?: DatosCom;
}

export interface DatosCom {
  /** Tiene DNSSEC publicado: con él no se pueden cambiar sus servidores DNS ni trasladarlo. */
  dnssec: boolean;
  /** El último cambio en el registro: retirar DNSSEC es uno, y el registro no dice cuál ha sido. */
  cambiadoMs: number | null;
  /** Ha caducado y está en rescate o por eliminar, aunque el registro ya muestre otra fecha. */
  caducado: boolean;
  /** Lo impide el registro o su empresa actual (retenido, suspendido o ya en otro traslado): no lo resuelve desbloquearlo. */
  retenido: boolean;
  /** Se acaba de renovar al caducar: hasta esta fecha, trasladarlo perdería ese año. */
  renovadoHastaMs: number | null;
}

/** El registro dice que ese dominio no existe. */
export class SinRegistrarError extends Error {}

const limpio = (host: string): string => host.trim().toLowerCase().replace(/\.$/, '');

function deLista(tabla: [RegExp, EmpresaDominio[]][], hosts: string[], esEs: boolean): EmpresaDominio[] {
  for (const [re, ids] of tabla) {
    if (!hosts.some((h) => re.test(limpio(h)))) continue;
    const validas = ids.filter((id) => !(esEs && SIN_ES.has(id)));
    if (validas.length > 0) return validas;
  }
  return [];
}

export const empresaPorServidores = (ns: string[], esEs: boolean): EmpresaDominio[] => deLista(POR_SERVIDORES, ns, esEs);
export const empresaPorCorreo = (mx: string[], esEs: boolean): EmpresaDominio[] => deLista(POR_CORREO, mx, esEs);
const conDnsAparte = (ns: string[]): boolean => ns.length > 0 && ns.every((n) => DNS_INDEPENDIENTE.test(limpio(n)));

const eleccion = (ids: EmpresaDominio[], segura: boolean): Pick<DatosDominio, 'empresa' | 'opciones' | 'segura'> =>
  ids.length === 1 ? { empresa: ids[0], opciones: [], segura } : { empresa: null, opciones: ids, segura };

const rdapSchema = z.object({
  entities: z.array(z.object({ roles: z.array(z.string()).optional(), publicIds: z.array(z.object({ identifier: z.string() })).optional() })).max(50).optional(),
  events: z.array(z.object({ eventAction: z.string(), eventDate: z.string() })).max(50).optional(),
  status: z.array(z.string()).max(50).optional(),
  nameservers: z.array(z.object({ ldhName: z.string().optional() })).max(50).optional(),
  secureDNS: z.object({ delegationSigned: z.boolean().optional() }).optional(),
});

/** Estados del registro (RFC 8056). */
const RESCATE = ['redemption period', 'pending delete', 'pending restore'];
const RETENIDO = ['server transfer prohibited', 'pending transfer', 'client hold', 'server hold'];

/** El registro ya muestra la caducidad con el año sumado. */
function unAnioAntes(ms: number): number {
  const d = new Date(ms);
  return d.setUTCFullYear(d.getUTCFullYear() - 1);
}

/** Lo que dice el registro de un .com, ya leído. */
export function leerRdap(cuerpo: unknown, ahora = Date.now()): DatosDominio {
  const d = rdapSchema.parse(cuerpo);
  const evento = (accion: string): number | null => {
    const t = Date.parse(d.events?.find((e) => e.eventAction === accion)?.eventDate ?? '');
    return Number.isFinite(t) ? t : null;
  };
  const ns = (d.nameservers ?? []).flatMap((n) => (n.ldhName ? [limpio(n.ldhName)] : []));
  const numero = d.entities?.find((e) => e.roles?.includes('registrar'))?.publicIds?.[0]?.identifier ?? '';
  const marcas = Object.hasOwn(POR_REGISTRADOR, numero) ? POR_REGISTRADOR[numero] : [];
  const porDns = empresaPorServidores(ns, false).filter((id) => marcas.includes(id));
  const estados = (d.status ?? []).map((s) => s.toLowerCase());
  const caducaMs = evento('expiration');
  const desdeMs = Math.max(evento('registration') ?? 0, evento('transfer') ?? 0) + REPOSO_COM_DIAS * DIA;
  return {
    ...eleccion(porDns.length > 0 ? porDns : marcas, marcas.length > 0),
    caducaMs,
    bloqueado: estados.includes('client transfer prohibited'),
    desdeMs: desdeMs > ahora ? desdeMs : null,
    dnsAparte: conDnsAparte(ns),
    com: {
      dnssec: d.secureDNS?.delegationSigned === true,
      cambiadoMs: evento('last changed'),
      caducado: estados.some((e) => RESCATE.includes(e)),
      retenido: estados.some((e) => RETENIDO.includes(e)),
      renovadoHastaMs: estados.includes('auto renew period') && caducaMs !== null ? unAnioAntes(caducaMs) + GRACIA_RENOVACION_DIAS * DIA : null,
    },
  };
}

async function datosCom(dominio: string): Promise<DatosDominio> {
  let r: Response;
  try {
    r = await fetch(`https://rdap.verisign.com/com/v1/domain/${encodeURIComponent(dominio)}`, { headers: { Accept: 'application/rdap+json' }, redirect: 'error', signal: AbortSignal.timeout(8_000) });
  } catch {
    throw new DnsPropioError('El registro no contesta.');
  }
  if (r.status === 404) throw new SinRegistrarError(dominio);
  if (!r.ok) throw new DnsPropioError('El registro no contesta.');
  try {
    return leerRdap(await r.json());
  } catch {
    throw new DnsPropioError('No se ha entendido la respuesta del registro.');
  }
}

/** Lo que se sabía de su DNS y su correo antes de conectarlo a Nubimio, en un alta de esta misma cuenta. */
function empresaDelAlta(workspaceId: string, dominio: string): EmpresaDominio[] {
  const filas = negocioAll<{ estado_dns: string | null; servidores: string | null }>(
    'SELECT estado_dns, servidores FROM altas_web WHERE workspace_id = ? AND lower(dominio) = ? ORDER BY updated_at DESC LIMIT 5',
    workspaceId, dominio,
  );
  for (const f of filas) {
    const { origen } = safeParse<{ origen?: unknown }>(f.estado_dns, {});
    const conocida = EMPRESAS_DOMINIO.find((id) => id === origen);
    if (conocida) return [conocida];
    const { copiados } = safeParse<{ copiados?: { tipo: string; nombre: string; valor: string }[] }>(f.servidores, {});
    const mx = (copiados ?? []).filter((x) => x.tipo === 'MX' && x.nombre === dominio).map((x) => x.valor);
    const porCorreo = empresaPorCorreo(mx, true);
    if (porCorreo.length > 0) return porCorreo;
  }
  return [];
}

async function correoActual(dominio: string): Promise<string[]> {
  try {
    return (await new dns.promises.Resolver({ timeout: 3000, tries: 2 }).resolveMx(dominio)).map((m) => m.exchange);
  } catch {
    return [];
  }
}

async function datosEs(workspaceId: string, dominio: string): Promise<DatosDominio> {
  const ns = await leerServidores(dominio);
  if (ns === null) throw new DnsPropioError('El registro no contesta.');
  if (ns.length === 0) throw new SinRegistrarError(dominio);
  const pistas = [() => empresaPorServidores(ns, true), () => empresaDelAlta(workspaceId, dominio), async () => empresaPorCorreo(await correoActual(dominio), true)];
  let marcas: EmpresaDominio[] = [];
  for (const pista of pistas) if ((marcas = await pista()).length > 0) break;
  return { ...eleccion(marcas, false), caducaMs: null, bloqueado: false, desdeMs: null, dnsAparte: conDnsAparte(ns) };
}

/** Lanza `SinRegistrarError` si no existe y `DnsPropioError` si no se ha podido leer: nunca se da por sabido. */
export const datosDelDominio = (workspaceId: string, dominio: string): Promise<DatosDominio> =>
  dominio.endsWith('.com') ? datosCom(dominio) : datosEs(workspaceId, dominio);
