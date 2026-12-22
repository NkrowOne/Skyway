/**
 * Vigilancia de las webs: que la portada de cada dominio responda.
 *
 * `vigiladominios.ts` mira el DNS y el certificado; con los dos bien, una web
 * puede seguir caída (la aplicación da un error 500, el contenedor no atiende,
 * Traefik ha perdido su ruta). Aquí se pide la portada a Traefik como la pide un
 * visitante, cada 10 minutos, y el resultado va a la misma tabla
 * (`domain_watch`). Que el servidor entero no responda no se puede ver desde
 * dentro: de eso se ocupa el vigía externo de Nubimio.
 *
 * Reglas:
 * - La petición va siempre al contenedor de Traefik, nunca a la dirección que
 *   diga el DNS del dominio: así un cliente no puede dirigirla a otra máquina de
 *   la red interna, y Cloudflare no la confunde con un robot.
 * - Un fallo suelto no avisa (dos seguidos, unos 10 minutos), ni avisa una web
 *   que nunca ha respondido bien: una API sin portada devuelve 404 siempre.
 * - Sin poder hablar con Traefik no se sabe nada: ni fallo ni arreglo.
 */
import http from 'node:http';
import https from 'node:https';
import { negocioAll, negocioRun } from './db';
import { tlsEnabled } from './tls';

const PLAZO_MS = 10_000;
const SIMULTANEAS = 6;
const MAX_SALTOS = 3;

export type EstadoWeb = 'ok' | 'mal' | 'desconocido';
export interface SondeoWeb {
  estado: EstadoWeb;
  detalle: string;
}

export interface OpcionesWebLocal {
  /** Dónde está Traefik; por defecto, su contenedor en la red `skyway-edge`. */
  destino?: string;
  puerto?: number;
  plazoMs?: number;
  tls?: boolean;
}

type Respuesta = { codigo: number; destino: string | null } | 'sin_traefik' | 'sin_respuesta';

/** Una petición. No lee el cuerpo: basta con la cabecera. */
function pedir(host: string, ruta: string, o: Required<OpcionesWebLocal>): Promise<Respuesta> {
  return new Promise((resolve) => {
    let conectado = false;
    let resuelto = false;
    const terminar = (r: Respuesta) => {
      if (resuelto) return;
      resuelto = true;
      clearTimeout(reloj);
      req.destroy();
      resolve(r);
    };
    const comun = {
      host: o.destino,
      port: o.puerto,
      path: ruta,
      method: 'GET',
      agent: false as const,
      headers: { host, 'user-agent': 'Nubimio-Vigilancia/1.0', accept: 'text/html,*/*;q=0.8' },
    };
    const req = o.tls
      ? // El certificado ya lo juzga `vigiladominios.ts`: aquí uno caducado no debe ocultar si la web responde.
        // El destino es nuestro Traefik y la petición no lleva ningún dato.
        https.request({ ...comun, servername: host, rejectUnauthorized: false })
      : http.request(comun);
    const reloj = setTimeout(() => terminar(conectado ? 'sin_respuesta' : 'sin_traefik'), o.plazoMs);
    req.once('socket', (s) => s.once(o.tls ? 'secureConnect' : 'connect', () => (conectado = true)));
    req.once('response', (res) => terminar({ codigo: res.statusCode ?? 0, destino: res.headers.location ?? null }));
    req.once('error', () => terminar(conectado ? 'sin_respuesta' : 'sin_traefik'));
    req.end();
  });
}

/** Pide la portada de un dominio a Traefik y sigue sus redirecciones dentro del mismo dominio. Nunca lanza. */
export async function sondearWebLocal(host: string, opts: OpcionesWebLocal = {}): Promise<SondeoWeb> {
  const conTls = opts.tls ?? tlsEnabled();
  const o: Required<OpcionesWebLocal> = {
    destino: opts.destino ?? (process.env.SKYWAY_TRAEFIK_CONTAINER || 'skyway-traefik'),
    puerto: opts.puerto ?? (conTls ? 443 : 80),
    plazoMs: opts.plazoMs ?? PLAZO_MS,
    tls: conTls,
  };
  let ruta = '/';
  for (let salto = 0; ; salto++) {
    const r = await pedir(host, ruta, o);
    if (r === 'sin_traefik') return { estado: 'desconocido', detalle: '' };
    if (r === 'sin_respuesta') return { estado: 'mal', detalle: `No ha respondido en ${Math.round(o.plazoMs / 1000)} segundos.` };
    if (r.codigo === 404 || r.codigo >= 500) return { estado: 'mal', detalle: `Ha respondido con un error ${r.codigo}.` };
    // Otro 4xx (acceso con contraseña, demasiadas peticiones) lo da una web que funciona.
    if (r.codigo < 300 || r.codigo >= 400 || !r.destino) return { estado: 'ok', detalle: '' };
    let url: URL;
    try {
      url = new URL(r.destino, `${o.tls ? 'https' : 'http'}://${host}${ruta}`);
    } catch {
      return { estado: 'mal', detalle: 'Redirige a una dirección no válida.' };
    }
    // A otro dominio no se le sigue: este ya ha hecho su trabajo, y el otro, si es nuestro, se mira aparte.
    if (url.hostname !== host) return { estado: 'ok', detalle: '' };
    if (salto >= MAX_SALTOS) return { estado: 'mal', detalle: 'Encadena demasiadas redirecciones.' };
    ruta = `${url.pathname}${url.search}`;
  }
}

// ---------------------------------------------------------------------------
// La pasada
// ---------------------------------------------------------------------------

let sonda: (host: string) => Promise<SondeoWeb> = (host) => sondearWebLocal(host);

export function fijarSondaWebParaPruebas(s: ((host: string) => Promise<SondeoWeb>) | null): void {
  sonda = s ?? ((host) => sondearWebLocal(host));
}

let enMarcha = false;

/**
 * Pide la portada de todos los dominios vigilados cuyo DNS no esté mal (de uno
 * que ya no apunta aquí avisa el DNS). La llama el planificador en cada pasada,
 * sin esperarla. Nunca lanza ni se solapa.
 */
export async function vigilarWebsTick(ahora = Date.now()): Promise<void> {
  if (enMarcha) return;
  enMarcha = true;
  try {
    const filas = negocioAll<{ host: string; service_id: string }>("SELECT host, service_id FROM domain_watch WHERE dns <> 'mal' ORDER BY host");
    let i = 0;
    const obrero = async (): Promise<void> => {
      while (i < filas.length) {
        const f = filas[i++];
        const r = await sonda(f.host).catch((): SondeoWeb => ({ estado: 'desconocido', detalle: '' }));
        if (r.estado === 'ok') {
          negocioRun("UPDATE domain_watch SET web = 'ok', web_detail = NULL, web_ok_at = ?, web_fails = 0 WHERE host = ? AND service_id = ?", ahora, f.host, f.service_id);
        } else if (r.estado === 'mal') {
          negocioRun(
            "UPDATE domain_watch SET web = 'mal', web_detail = ?, web_fails = web_fails + 1 WHERE host = ? AND service_id = ?",
            r.detalle.slice(0, 400),
            f.host,
            f.service_id,
          );
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SIMULTANEAS, filas.length) }, obrero));
  } catch {
    /* la vigilancia nunca tumba el planificador */
  } finally {
    enMarcha = false;
  }
}
