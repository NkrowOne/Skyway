import { FastifyRequest } from 'fastify';
import { accesoEquipoPorUsuario, tocarAccesoEquipo } from './archivosweb';
import { claveIp } from './claveip';
import { hashApiToken } from './auth';
import {
  deleteSiteAccess,
  getProject,
  getService,
  getSiteAccess,
  getSiteAccessByUsername,
  latestDeployment,
  saveSiteAccess,
  SiteAccessRow,
  touchSiteAccess,
} from './db';
import { triggerDeploy } from './deploy/deployer';
import { markManualAction } from './monitor';
import { MAX_BYTES_SITIO } from './sitios';
import { DeploymentRow, ImageConfig, ProjectRow, ServiceRow } from './types';
import { randomAlnum, safeEqual } from './util';
import { esWebSubida } from './webestatica';

/**
 * Credenciales propias de una web estática y publicación de su contenido.
 *
 * Cada web puede tener un usuario y una contraseña que solo sirven para subir
 * SU contenido (WebDAV en `/dav/` o un ZIP a `/api/hosting/deploy`): es el
 * equivalente a la cuenta de FTP de un hosting, sin abrir puertos y por HTTPS.
 * No dan acceso al panel ni a nada más del proyecto. La contraseña la genera
 * Skyway (larga y aleatoria), se enseña una vez y se guarda solo su hash.
 */

/** Tamaño máximo de la web: la cuota de disco del servicio si la tiene; si no, el tope general. */
export function bytesSitio(service: ServiceRow): number {
  const mb = (service.config as ImageConfig).diskMb;
  return typeof mb === 'number' && mb > 0 ? mb * 1024 * 1024 : MAX_BYTES_SITIO;
}

/**
 * Crea las credenciales de la web o le pone una contraseña nueva (el usuario
 * se conserva: es lo que quien sube tiene guardado en su programa). Devuelve
 * la contraseña en claro, que no se puede volver a consultar.
 */
export function emitirAcceso(service: ServiceRow, actor: string | null): { username: string; password: string } {
  const previo = getSiteAccess(service.id);
  let username = previo?.username ?? '';
  while (!username) {
    // El slug del servicio para que se reconozca, y un sufijo para que sea
    // único en todo el servidor (dos proyectos pueden tener una web «web»).
    const candidato = `${service.slug}-${randomAlnum(5).toLowerCase()}`;
    if (!getSiteAccessByUsername(candidato)) username = candidato;
  }
  const password = randomAlnum(28);
  saveSiteAccess({ service_id: service.id, username, secret_hash: hashApiToken(password), created_by: actor });
  return { username, password };
}

export function retirarAcceso(serviceId: string): boolean {
  return deleteSiteAccess(serviceId);
}

export function accesoPublico(row: SiteAccessRow | undefined): { username: string; createdAt: number; lastUsedAt: number | null } | null {
  return row ? { username: row.username, createdAt: row.created_at, lastUsedAt: row.last_used_at } : null;
}

// ---------- autenticación básica ----------

const VENTANA_MS = 15 * 60_000;
const MAX_FALLOS = 20;
const MAX_IPS = 5000;

/**
 * Fallos de autenticación por IP, aparte de los del login del panel: un
 * programa de WebDAV con la contraseña vieja guardada reintenta solo, y no
 * debe dejar sin entrar al panel a toda la oficina que sale por esa IP.
 */
const fallos = new Map<string, { n: number; hasta: number }>();

function bloqueada(direccion: string): boolean {
  const ip = claveIp(direccion);
  const f = fallos.get(ip);
  if (!f) return false;
  if (f.hasta <= Date.now()) {
    fallos.delete(ip);
    return false;
  }
  return f.n >= MAX_FALLOS;
}

function anotarFallo(direccion: string): void {
  const ip = claveIp(direccion);
  const ahora = Date.now();
  const f = fallos.get(ip);
  if (f && f.hasta > ahora) f.n += 1;
  else fallos.set(ip, { n: 1, hasta: ahora + VENTANA_MS });
  while (fallos.size > MAX_IPS) {
    const masAntigua = fallos.keys().next().value;
    if (masAntigua === undefined) break;
    fallos.delete(masAntigua);
  }
}

/** Para las pruebas: olvida los fallos anotados. */
export function olvidarFallosDeAcceso(): void {
  fallos.clear();
}

function credencialesBasic(req: FastifyRequest): { user: string; pass: string } | null {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !/^basic /i.test(auth)) return null;
  const texto = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
  const corte = texto.indexOf(':');
  if (corte < 0) return null;
  return { user: texto.slice(0, corte), pass: texto.slice(corte + 1) };
}

export type ResultadoAcceso =
  | { ok: true; service: ServiceRow; project: ProjectRow; equipo: boolean }
  /**
   * `sin_credenciales`: la petición no trae ninguna (el cliente aún no ha
   * preguntado). `otro_sitio`: la lanza una página de otro sitio desde un navegador.
   */
  | { ok: false; motivo: 'sin_credenciales' | 'incorrectas' | 'bloqueada' | 'otro_sitio' };

/**
 * ¿La petición la lanza una página de OTRO sitio desde un navegador? Un
 * navegador recuerda el usuario y la contraseña de la autenticación básica y
 * los adjunta solo: una página ajena podría publicar o borrar la web de quien
 * la visita. Los programas de WebDAV, curl y los scripts no envían
 * `Sec-Fetch-Site` ni `Origin`, así que a ellos no les afecta.
 */
function desdeOtroSitio(req: FastifyRequest): boolean {
  const sitio = req.headers['sec-fetch-site'];
  if (sitio === 'cross-site' || sitio === 'same-site') return true;
  if (sitio === 'same-origin' || sitio === 'none') return false;
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin) return false;
  try {
    return new URL(origin).host.toLowerCase() !== String(req.host ?? '').toLowerCase();
  } catch {
    return true;
  }
}

/**
 * Resuelve la web a la que dan acceso las credenciales de la petición
 * (`Authorization: Basic`). El usuario identifica a la web; la contraseña se
 * compara por su hash y en tiempo constante.
 */
export function verificarAcceso(req: FastifyRequest): ResultadoAcceso {
  if (bloqueada(req.ip)) return { ok: false, motivo: 'bloqueada' };
  if (desdeOtroSitio(req)) return { ok: false, motivo: 'otro_sitio' };
  const cred = credencialesBasic(req);
  if (!cred) return { ok: false, motivo: 'sin_credenciales' };
  const cliente = getSiteAccessByUsername(cred.user);
  const equipo = cliente ? undefined : accesoEquipoPorUsuario(cred.user);
  const row = cliente ?? equipo;
  // Sin usuario se compara igualmente contra un hash que no casa: la respuesta
  // tarda lo mismo exista o no ese usuario.
  const esperado = row?.secret_hash ?? hashApiToken('usuario-inexistente');
  const coincide = safeEqual(hashApiToken(cred.pass), esperado);
  const service = row && coincide ? getService(row.service_id) : undefined;
  const project = service ? getProject(service.project_id) : undefined;
  if (!row || !coincide || !service || !project || !esWebSubida(service)) {
    anotarFallo(req.ip);
    return { ok: false, motivo: 'incorrectas' };
  }
  // Una escritura por minuto como mucho: un programa de WebDAV hace decenas de peticiones seguidas.
  if (!row.last_used_at || Date.now() - row.last_used_at > 60_000) {
    if (equipo) tocarAccesoEquipo(service.id);
    else touchSiteAccess(service.id);
  }
  return { ok: true, service, project, equipo: !!equipo };
}

// ---------- publicación ----------

/** Espera tras el último cambio hecho con credenciales antes de publicar. */
export const ESPERA_PUBLICACION_MS = 8000;

const temporizadores = new Map<string, NodeJS.Timeout>();

/**
 * Publica la web ahora: un despliegue normal, que construye la imagen con el
 * contenido que haya en ese momento. Si ya hay uno en cola (aún sin empezar),
 * ese llevará también estos cambios y no se crea otro.
 */
export function publicarWeb(serviceId: string, trigger: string): DeploymentRow | null {
  const pendiente = temporizadores.get(serviceId);
  if (pendiente) {
    clearTimeout(pendiente);
    temporizadores.delete(serviceId);
  }
  const service = getService(serviceId);
  if (!service || !esWebSubida(service)) return null;
  const ultimo = latestDeployment(serviceId);
  if (ultimo?.status === 'queued') return ultimo;
  markManualAction(serviceId);
  return triggerDeploy(serviceId, trigger);
}

/**
 * Publica cuando los cambios se calman. Quien sube por WebDAV no tiene un
 * botón «Publicar» y copia los archivos de uno en uno: se espera a que pase un
 * rato sin cambios para publicar una sola vez.
 */
export function programarPublicacion(serviceId: string, ms: number = ESPERA_PUBLICACION_MS): void {
  const previo = temporizadores.get(serviceId);
  if (previo) clearTimeout(previo);
  const t = setTimeout(() => {
    temporizadores.delete(serviceId);
    try {
      publicarWeb(serviceId, 'credenciales');
    } catch {
      /* el servicio se borró entre tanto */
    }
  }, ms);
  // No mantiene vivo el proceso: al apagar, lo pendiente se publica con el siguiente cambio o desde el panel.
  t.unref();
  temporizadores.set(serviceId, t);
}

/** ¿Hay una publicación programada para esta web? */
export function publicacionProgramada(serviceId: string): boolean {
  return temporizadores.has(serviceId);
}

/** Cancela las publicaciones programadas (apagado y pruebas). */
export function cancelarPublicaciones(): void {
  for (const t of temporizadores.values()) clearTimeout(t);
  temporizadores.clear();
}
