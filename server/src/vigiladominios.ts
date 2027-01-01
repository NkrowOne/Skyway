/**
 * Vigilancia de los dominios de los servicios en marcha.
 *
 * Cada cierto tiempo comprueba a dónde apunta el DNS de cada nombre y qué
 * certificado sirve Traefik para él, y guarda el resultado en `domain_watch`.
 * «Pendiente» (`pendientes.ts`) solo lee esa tabla y avisa de lo que se ha
 * estropeado sin que nadie lo toque: un dominio que deja de apuntar aquí (el
 * cliente cambia su DNS o lo deja caducar) o un certificado que no se renueva.
 *
 * Reglas:
 * - Nunca lanza y nunca se solapa: con una pasada en marcha, la siguiente no
 *   empieza. Trabaja por lotes, para no salir a la red de golpe.
 * - Un fallo suelto no avisa: hacen falta dos comprobaciones malas seguidas.
 * - Antes de dar un DNS por malo se pregunta sin caché (`dnsConfirmado`).
 * - «No se ha podido saber» (el DNS no responde, Traefik no está al alcance,
 *   el nombre pasa por el proxy de Cloudflare y su zona no es nuestra) no
 *   cuenta ni como fallo ni como arreglo: se conserva lo último que se supo.
 * - Solo los servicios en marcha de cuentas activas: de uno detenido o de una
 *   cuenta suspendida no se espera que su web responda.
 */
import { verificarEnCloudflare } from './cloudflaredns';
import { negocioAll, negocioRun } from './db';
import { checkDomain, DomainCheck } from './domains';
import { SondeoTls, sondearTlsLocal } from './redirecciones';
import { tlsEnabled } from './tls';

const HORA = 3_600_000;
const DIA = 86_400_000;

/** Cada cuánto se vuelve a mirar un dominio que está bien. */
const CADA_MS = 6 * HORA;
/** Uno con un fallo se confirma (o se da por arreglado) antes. */
const CADA_MAL_MS = 30 * 60_000;
/** Dominios por pasada, y cuántos a la vez. */
const LOTE = 12;
const SIMULTANEAS = 3;

/** Comprobaciones malas seguidas para que «Pendiente» lo cuente. */
export const FALLOS_PARA_AVISAR = 2;
/**
 * Un certificado se renueva solo con semanas de margen: si le quedan menos
 * días que estos, la renovación está fallando.
 */
export const DIAS_AVISO_CERTIFICADO = 14;
export const DIAS_URGENTE_CERTIFICADO = 3;

export type EstadoDnsVigilado = 'ok' | 'mal' | 'desconocido';
export type EstadoCertVigilado = 'ok' | 'por_caducar' | 'mal' | 'desconocido';

export interface FilaDominioVigilado {
  host: string;
  service_id: string;
  checked_at: number | null;
  dns: EstadoDnsVigilado;
  dns_detail: string | null;
  dns_ok_at: number | null;
  dns_fails: number;
  cert: EstadoCertVigilado;
  cert_detail: string | null;
  cert_expires_at: number | null;
  cert_ok_at: number | null;
  cert_fails: number;
}

// ---------------------------------------------------------------------------
// Sondas (las pruebas ponen las suyas: no pueden salir a la red)
// ---------------------------------------------------------------------------

export interface SondasDominio {
  dns: (host: string) => Promise<DomainCheck>;
  tls: (host: string) => Promise<SondeoTls>;
  tlsActivo: () => boolean;
}

/**
 * El DNS de un nombre. Si parece que no apunta aquí, se confirma con los servidores DNS del propio dominio: el
 * resolutor del servidor puede guardar hasta un día la delegación anterior, y el proveedor que el cliente ha dejado
 * sigue contestando con su zona. Así salió «ya no apunta a este servidor» de nbmio.es (27-12-2026), que sí apuntaba.
 */
export async function dnsConfirmado(host: string): Promise<DomainCheck> {
  // Con la API de Cloudflare, un nombre tras su proxy también se puede comprobar.
  const chk = await checkDomain(host, { verificar: verificarEnCloudflare });
  if (chk.sinCache || (chk.status !== 'wrong_ip' && chk.status !== 'no_record')) return chk;
  return checkDomain(host, { verificar: verificarEnCloudflare, sinCache: true });
}

const SONDAS_REALES: SondasDominio = {
  dns: dnsConfirmado,
  tls: (host) => sondearTlsLocal(host),
  tlsActivo: tlsEnabled,
};
let sondas: SondasDominio = SONDAS_REALES;

export function fijarSondasDominioParaPruebas(s: Partial<SondasDominio> | null): void {
  sondas = s ? { ...SONDAS_REALES, ...s } : SONDAS_REALES;
}

// ---------------------------------------------------------------------------
// Qué se vigila
// ---------------------------------------------------------------------------

/** Dominio → servicio que lo sirve, solo de los servicios de los que se espera respuesta. */
function dominiosEnMarcha(): Map<string, string> {
  const filas = negocioAll<{ id: string; config: string }>(
    `SELECT s.id, s.config
       FROM services s
       JOIN projects p ON p.id = s.project_id
       LEFT JOIN workspaces w ON w.id = p.workspace_id
      WHERE s.stopped_at IS NULL
        AND COALESCE(w.status, 'active') = 'active'
        AND EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s.id AND d.status = 'success')
      ORDER BY s.created_at ASC`,
  );
  const out = new Map<string, string>();
  for (const f of filas) {
    let dominios: unknown;
    try {
      dominios = (JSON.parse(f.config) as { domains?: unknown })?.domains;
    } catch {
      continue; // fila ilegible: ya la avisa parseService
    }
    if (!Array.isArray(dominios)) continue;
    for (const d of dominios) {
      if (typeof d !== 'string') continue;
      const host = d.trim().toLowerCase().replace(/\.$/, '');
      // Un comodín no se puede resolver ni pedir por SNI.
      if (!host || host.includes('*') || out.has(host)) continue;
      out.set(host, f.id);
    }
  }
  return out;
}

/** Deja la tabla con los dominios de ahora: quita los que ya no están y añade los nuevos, sin comprobar. */
function sincronizar(ahora: number): void {
  const actuales = dominiosEnMarcha();
  const guardados = negocioAll<{ host: string; service_id: string }>('SELECT host, service_id FROM domain_watch');
  for (const g of guardados) {
    const servicio = actuales.get(g.host);
    // De otro servicio es otro dominio a efectos de historial: se empieza de cero.
    if (servicio !== g.service_id) negocioRun('DELETE FROM domain_watch WHERE host = ?', g.host);
  }
  for (const [host, servicio] of actuales) {
    negocioRun('INSERT OR IGNORE INTO domain_watch (host, service_id, created_at) VALUES (?, ?, ?)', host, servicio, ahora);
  }
}

/** Los nombres de un dominio que acaba de cambiar de registrador se miran en la pasada siguiente, no a las seis horas. */
export function volverAMirarDominio(dominio: string): void {
  negocioRun("UPDATE domain_watch SET checked_at = NULL WHERE host = ? OR substr(host, -length(?) - 1) = '.' || ?", dominio, dominio, dominio);
}

// ---------------------------------------------------------------------------
// Qué significa cada respuesta
// ---------------------------------------------------------------------------

interface DnsVisto {
  estado: EstadoDnsVigilado;
  detalle: string;
  /** El visitante entra por el proxy de Cloudflare: el certificado que ve es el suyo. */
  proxy: boolean;
}

export function leerDns(chk: DomainCheck | null): DnsVisto {
  if (!chk) return { estado: 'desconocido', detalle: '', proxy: false };
  switch (chk.status) {
    case 'ok':
      return { estado: 'ok', detalle: chk.message, proxy: chk.viaCloudflare === true };
    case 'caa':
      // Apunta aquí; lo que falla es la emisión del certificado, y eso lo dirá el certificado.
      return { estado: 'ok', detalle: chk.message, proxy: false };
    case 'wrong_ip':
    case 'no_record':
    case 'cloudflare_flexible':
      return { estado: 'mal', detalle: chk.message, proxy: chk.status === 'cloudflare_flexible' };
    case 'cloudflare_proxy':
      return { estado: 'desconocido', detalle: chk.message, proxy: true };
    default:
      return { estado: 'desconocido', detalle: chk.message, proxy: false };
  }
}

interface CertVisto {
  estado: EstadoCertVigilado;
  detalle: string;
  caduca: number | null;
}

export function leerCertificado(t: SondeoTls | null, dns: DnsVisto, ahora: number): CertVisto {
  if (!t || t.estado === 'desconocido') return { estado: 'desconocido', detalle: '', caduca: null };
  if (t.estado === 'ok') {
    const pronto = t.caduca !== null && t.caduca - ahora <= DIAS_AVISO_CERTIFICADO * DIA;
    return { estado: pronto ? 'por_caducar' : 'ok', detalle: t.detalle, caduca: t.caduca };
  }
  // Tras el proxy de Cloudflare el visitante ve el certificado de Cloudflare:
  // que Traefik sirva el suyo por defecto no es, por sí solo, una avería.
  if (dns.proxy && t.motivo !== 'caducado') return { estado: 'desconocido', detalle: '', caduca: null };
  return { estado: 'mal', detalle: t.detalle, caduca: null };
}

// ---------------------------------------------------------------------------
// La pasada
// ---------------------------------------------------------------------------

async function comprobar(fila: FilaDominioVigilado, ahora: number): Promise<void> {
  const dns = leerDns(await sondas.dns(fila.host).catch(() => null));
  // Sin DNS no hay certificado que esperar: el aviso es el del DNS.
  const cert =
    dns.estado === 'mal' || !sondas.tlsActivo()
      ? ({ estado: 'desconocido', detalle: '', caduca: null } satisfies CertVisto)
      : leerCertificado(await sondas.tls(fila.host).catch(() => null), dns, ahora);

  const sets: string[] = ['checked_at = ?'];
  const valores: unknown[] = [ahora];
  if (dns.estado === 'ok') {
    sets.push("dns = 'ok'", 'dns_detail = NULL', 'dns_ok_at = ?', 'dns_fails = 0');
    valores.push(ahora);
  } else if (dns.estado === 'mal') {
    sets.push("dns = 'mal'", 'dns_detail = ?', 'dns_fails = dns_fails + 1');
    valores.push(dns.detalle.slice(0, 400));
  }
  if (cert.estado === 'ok' || cert.estado === 'por_caducar') {
    // «Por caducar» sigue siendo válido hoy: cuenta como la última vez que funcionó.
    sets.push('cert = ?', 'cert_detail = NULL', 'cert_expires_at = ?', 'cert_ok_at = ?', 'cert_fails = 0');
    valores.push(cert.estado, cert.caduca, ahora);
  } else if (cert.estado === 'mal') {
    sets.push("cert = 'mal'", 'cert_detail = ?', 'cert_fails = cert_fails + 1');
    valores.push(cert.detalle.slice(0, 400));
  }
  negocioRun(`UPDATE domain_watch SET ${sets.join(', ')} WHERE host = ? AND service_id = ?`, ...valores, fila.host, fila.service_id);
}

let enMarcha: Promise<number> | null = null;

/**
 * Comprueba los dominios a los que les toca. Devuelve cuántos ha mirado. La
 * llama el planificador en cada pasada, sin esperarla: una resolución lenta no
 * debe retrasar las copias ni la facturación.
 */
export function vigilarDominiosTick(ahora = Date.now()): Promise<number> {
  if (enMarcha) return enMarcha;
  enMarcha = (async () => {
    try {
      sincronizar(ahora);
      const toca = negocioAll<FilaDominioVigilado>(
        `SELECT host, service_id, checked_at, dns, dns_detail, dns_ok_at, dns_fails, cert, cert_detail, cert_expires_at, cert_ok_at, cert_fails
           FROM domain_watch
          WHERE checked_at IS NULL
             OR checked_at <= ?
             OR ((dns_fails > 0 OR cert_fails > 0) AND checked_at <= ?)
          ORDER BY checked_at IS NOT NULL, checked_at ASC
          LIMIT ?`,
        ahora - CADA_MS,
        ahora - CADA_MAL_MS,
        LOTE,
      );
      let i = 0;
      const obrero = async (): Promise<void> => {
        while (i < toca.length) {
          const fila = toca[i++];
          try {
            await comprobar(fila, ahora);
          } catch {
            /* un dominio que no se puede comprobar no para a los demás */
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(SIMULTANEAS, toca.length) }, obrero));
      return toca.length;
    } catch {
      return 0; // la vigilancia nunca tumba el planificador
    } finally {
      enMarcha = null;
    }
  })();
  return enMarcha;
}
