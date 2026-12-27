/**
 * ¿De qué proxy se acepta `X-Forwarded-For`?
 *
 * Antes se confiaba en cualquier dirección privada (`uniquelocal`). Pero los
 * servicios de los clientes con dominio comparten la red `skyway-edge` con el
 * panel: un contenedor de cliente podía llamar a `http://skyway:4000` con la
 * cabecera rotando y saltarse el límite de intentos de login (que cuenta por
 * IP) y falsear la IP del registro de actividad.
 *
 * Ahora, si el operador no fija `TRUST_PROXY`, solo cuentan como proxy el
 * loopback (túnel SSH, el propio servidor) y las IP del contenedor de Traefik
 * en todas sus redes, que se leen de Docker y se refrescan cada minuto.
 *
 * Fiabilidad: si la detección fallara, todas las visitas llegarían con la IP de
 * Traefik y el límite de login sería uno solo para todos. Para que eso no pase
 * en silencio: un error pasajero de Docker conserva las IP conocidas; una
 * petición con `X-Forwarded-For` desde una dirección privada no reconocida
 * fuerza una relectura (Traefik recreado con otra IP) antes de seguir, y si
 * sigue sin reconocerse queda un aviso en el registro y una alerta del panel.
 */
import { dockerQuery } from './docker/client';

/** Contenedor de Traefik del docker-compose de Skyway (el mismo que usa `tls.ts`). */
const TRAEFIK_CONTAINER = process.env.SKYWAY_TRAEFIK_CONTAINER || 'skyway-traefik';
/** Relectura periódica: Traefik solo cambia de IP al recrearse. */
const REFRESCO_MS = 60_000;
/** Relectura forzada por una petición no reconocida, como mucho una cada tanto. */
const RELECTURA_MINIMA_MS = 15_000;
/** Un aviso por dirección no reconocida y hora en el registro. */
const AVISO_CADA_MS = 60 * 60_000;

/** Contenedor de la pasarela SFTP (`sftp.ts`). */
const SFTP_CONTAINER = 'skyway-sftp';

let ipsTraefik = new Set<string>();
let ipsSftp = new Set<string>();
let ultimaLectura = 0;
let enVuelo: Promise<void> | null = null;
let avisadoSinTraefik = false;
const avisados = new Map<string, number>();

type Registro = (msg: string) => void;
let registrar: Registro = () => undefined;

/** `::ffff:10.0.0.1` (IPv4 en un socket IPv6) es `10.0.0.1`. */
export function normalizarIp(address: string): string {
  const a = address.trim().toLowerCase();
  return a.startsWith('::ffff:') && a.includes('.') ? a.slice(7) : a;
}

function octetos(ip: string): number[] | null {
  const p = ip.split('.');
  if (p.length !== 4) return null;
  const n = p.map(Number);
  return n.every((x) => Number.isInteger(x) && x >= 0 && x <= 255) ? n : null;
}

export function esLoopback(address: string): boolean {
  const ip = normalizarIp(address);
  if (ip === '::1') return true;
  const o = octetos(ip);
  return o !== null && o[0] === 127;
}

/** Rangos privados y de enlace local (los que antes se aceptaban como proxy). */
export function esPrivada(address: string): boolean {
  const ip = normalizarIp(address);
  const o = octetos(ip);
  if (o) {
    return o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 169 && o[1] === 254);
  }
  return /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip);
}

/**
 * ¿La petición llega de la pasarela SFTP? Da a Internet, así que desde ella
 * solo se atiende `/dav` (`app.ts`).
 */
export function esPasarelaSftp(address: string): boolean {
  return ipsSftp.has(normalizarIp(address));
}

/** Fija las IP de la pasarela a mano: solo para las pruebas. */
export function establecerIpsSftp(ips: readonly string[]): void {
  ipsSftp = new Set(ips.map(normalizarIp));
}

/** Función `trustProxy` de Fastify por defecto: loopback y Traefik, salto a salto. */
export function confiarEnProxy(address: string, _hop: number): boolean {
  return esLoopback(address) || ipsTraefik.has(normalizarIp(address)) || ipsSftp.has(normalizarIp(address));
}

/** IP de Traefik conocidas (para las pruebas y el diagnóstico). */
export function ipsDeTraefik(): string[] {
  return [...ipsTraefik];
}

/** Fija las IP de Traefik a mano: solo para las pruebas. */
export function establecerIpsTraefik(ips: readonly string[]): void {
  ipsTraefik = new Set(ips.map(normalizarIp));
  ultimaLectura = Date.now();
}

/**
 * Las IP de la pasarela SFTP: dice la de quien conecta (sin ella, el tope de
 * intentos sería uno solo para todos) y solo puede llamar a `/dav`. Nunca lanza.
 */
async function refrescarIpsSftp(): Promise<void> {
  try {
    const c = await dockerQuery.getContainer(SFTP_CONTAINER).inspect();
    const ips = Object.values(c.NetworkSettings?.Networks ?? {}).map((r) => r?.IPAddress ?? '');
    ipsSftp = new Set(ips.filter(Boolean).map(normalizarIp));
  } catch (err) {
    // Como con Traefik: un fallo pasajero conserva lo que ya se sabía.
    if ((err as { statusCode?: unknown } | null)?.statusCode === 404) ipsSftp = new Set();
  }
}

/** Con `TRUST_PROXY` fijado no se vigila Traefik, pero la pasarela SFTP sí. */
export function vigilarPasarelaSftp(): void {
  void refrescarIpsSftp();
  setInterval(() => void refrescarIpsSftp(), REFRESCO_MS).unref();
}

/** Lee de Docker las IP de Traefik en todas sus redes. Nunca lanza. */
export function refrescarIpsTraefik(opts: { force?: boolean } = {}): Promise<void> {
  if (enVuelo) return enVuelo;
  if (!opts.force && Date.now() - ultimaLectura < RELECTURA_MINIMA_MS) return Promise.resolve();
  enVuelo = (async () => {
    await refrescarIpsSftp();
    try {
      const info = await dockerQuery.getContainer(TRAEFIK_CONTAINER).inspect();
      const redes = Object.values(info.NetworkSettings?.Networks ?? {});
      const ips = redes
        .flatMap((r) => [r?.IPAddress, r?.GlobalIPv6Address])
        .filter((ip): ip is string => typeof ip === 'string' && ip.length > 0);
      ipsTraefik = new Set(ips.map(normalizarIp));
      if (ips.length > 0) avisadoSinTraefik = false;
    } catch (err) {
      const status = (err as { statusCode?: unknown } | null)?.statusCode;
      // Solo «no existe» vacía la lista: un Docker que tarda o falla un momento
      // no debe dejar a todo el mundo con la IP de Traefik.
      if (status === 404) ipsTraefik = new Set();
    }
    if (ipsTraefik.size === 0 && !avisadoSinTraefik) {
      avisadoSinTraefik = true;
      registrar(
        `No se encuentra el contenedor de Traefik «${TRAEFIK_CONTAINER}»: solo se acepta X-Forwarded-For desde loopback. ` +
          'Si el panel está detrás de otro proxy, fija TRUST_PROXY o SKYWAY_TRAEFIK_CONTAINER.',
      );
    }
    ultimaLectura = Date.now();
  })().finally(() => {
    enVuelo = null;
  });
  return enVuelo;
}

/** Arranca la relectura periódica (solo en el modo por defecto, sin `TRUST_PROXY`). */
export function iniciarVigilanciaProxy(log: Registro): void {
  registrar = log;
  void refrescarIpsTraefik({ force: true });
  setInterval(() => void refrescarIpsTraefik({ force: true }), REFRESCO_MS).unref();
}

/**
 * Petición con `X-Forwarded-For` desde una dirección privada que no es Traefik:
 * o un contenedor intentando falsear su IP, o Traefik con una IP que aún no se
 * conoce. Se relee Traefik (para el segundo caso) y, si sigue sin reconocerse,
 * se avisa. Devuelve la dirección si queda sin reconocer.
 */
export async function revisarProxyNoReconocido(
  remoteAddress: string | undefined,
  conXff: boolean,
  alerta: (direccion: string) => void,
): Promise<string | null> {
  if (!conXff || !remoteAddress) return null;
  if (confiarEnProxy(remoteAddress, 0) || !esPrivada(remoteAddress)) return null;
  await refrescarIpsTraefik();
  if (confiarEnProxy(remoteAddress, 0)) return null;
  const ip = normalizarIp(remoteAddress);
  const antes = avisados.get(ip);
  if (antes === undefined || Date.now() - antes > AVISO_CADA_MS) {
    avisados.set(ip, Date.now());
    while (avisados.size > 1000) {
      const primera = avisados.keys().next().value;
      if (primera === undefined) break;
      avisados.delete(primera);
    }
    registrar(`Petición con X-Forwarded-For desde ${ip}, que no es Traefik: se ignora la cabecera y cuenta la IP ${ip}.`);
    alerta(ip);
  }
  return ip;
}
