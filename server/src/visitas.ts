/**
 * Visitas de las webs alojadas, para el Área de clientes y el panel de Nubimio
 * (docs/VISITAS.md).
 *
 * Se cuentan en el servidor: Traefik escribe una línea por petición, solo de
 * los servicios que miden (`traefikLabels`), en un volumen en memoria. Cada
 * minuto se aparta ese fichero, se suma y se borra. Las webs no llevan ningún
 * script ni cookie, así que vale para cualquiera, sin tocarla.
 *
 * Qué es cada cifra:
 * - Página vista: una navegación (GET con respuesta 200 o 304) que hace una
 *   persona con su navegador. La marca es `Sec-Fetch-Dest: document`, que envían
 *   todos los navegadores actuales y casi ningún robot.
 * - Visita: una página vista a la que no se llega desde la misma web. No se
 *   identifica a nadie, así que quien vuelve por la tarde cuenta otra vez. No
 *   hay «visitantes únicos»: haría falta la IP o una huella del navegador.
 *
 * Privacidad: la IP no llega ni al registro de Traefik. Solo se guardan
 * totales por día, con la ruta sin parámetros y sin nada que parezca un secreto
 * (`rutaPublica`), y de la procedencia, solo el dominio.
 *
 * Nada de esto está en el camino de las webs: si contar falla, siguen igual.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { getProject, getService, getSetting, getWorkspace, listProjects, listServicesForProjects, negocioAll, negocioGet, negocioRun, setSetting, transaction } from './db';
import { execInContainer } from './docker/containers';
import { dominioPrincipal } from './dominioprincipal';
import { TRAEFIK_CONTAINER } from './redesborde';
import { ProjectRow, ServiceRow } from './types';
import { mideVisitas } from './visitasregla';
import { MOVIL_RE, ROBOT_RE, diaDe, origenDe, rutaPublica, sinWww } from './visitasdatos';

const CADA_MS = 60_000;
const CLAVE_CONTADO = 'visitas:contado';

/** Volumen en memoria que comparten Traefik y Skyway (docker-compose.yml). */
const CARPETA = process.env.SKYWAY_VISITAS_DIR || '/registro-visitas';
/** Donde escribe Traefik (`--accesslog.filepath`). */
const REGISTRO = 'accesos.log';
const APARTADO_RE = /^contando-\d+\.log$/;

/** Rutas y procedencias distintas por web y día. Cualquiera puede inventar direcciones: el resto va a «otras». */
export const MAX_PAGINAS_DIA = 200;
export const MAX_ORIGENES_DIA = 60;
/** Clave de «otras» en `visitas_detalle`. */
const OTRAS = '';
/** Lo que se devuelve de cada lista. */
const TOP = 10;
export const MAX_DIAS_CONSULTA = 366;

// ---------- de una línea de Traefik a una página vista ----------

export interface PaginaVista {
  host: string;
  dia: string;
  ruta: string;
  /** null: se llega desde la misma web (página vista, pero no visita). */
  origen: string | null;
  movil: boolean;
}

/** La página vista de una línea del registro de accesos, o null si no lo es. */
export function paginaVista(linea: string): PaginaVista | null {
  // Las demás líneas de Traefik (avisos, errores) no llevan este campo.
  if (!linea.startsWith('{') || !linea.includes('"RequestHost"')) return null;
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(linea) as Record<string, unknown>;
  } catch {
    return null;
  }
  const texto = (campo: string): string => (typeof d[campo] === 'string' ? (d[campo] as string) : '');
  if (d.RequestMethod !== 'GET' || (d.DownstreamStatus !== 200 && d.DownstreamStatus !== 304)) return null;
  if (texto('request_Sec-Fetch-Dest') !== 'document') return null;
  // Lo que el navegador carga por adelantado no lo ha visto nadie.
  if (/prefetch|prerender/i.test(texto('request_Sec-Purpose'))) return null;
  const navegador = texto('request_User-Agent');
  if (!navegador || ROBOT_RE.test(navegador)) return null;
  const ms = Date.parse(texto('StartUTC'));
  const host = texto('RequestHost').toLowerCase();
  if (!Number.isFinite(ms) || !host) return null;

  const referer = texto('request_Referer');
  let interna = texto('request_Sec-Fetch-Site') === 'same-origin';
  if (!interna) {
    try {
      interna = sinWww(new URL(referer).hostname.toLowerCase()) === sinWww(host);
    } catch {
      /* sin Referer */
    }
  }
  return {
    host,
    dia: diaDe(ms),
    ruta: rutaPublica(texto('RequestPath')),
    origen: interna ? null : origenDe(referer),
    movil: MOVIL_RE.test(navegador),
  };
}

// ---------- sumar y guardar ----------

function serviciosQueMiden(): Map<string, string> {
  const porHost = new Map<string, string>();
  for (const lista of listServicesForProjects(listProjects().map((p) => p.id)).values()) {
    for (const s of lista) {
      if (!mideVisitas(s)) continue;
      for (const d of (s.config as { domains?: string[] }).domains ?? []) porHost.set(d.trim().toLowerCase(), s.id);
    }
  }
  return porHost;
}

function sumar<K>(mapa: Map<K, number>, clave: K): void {
  mapa.set(clave, (mapa.get(clave) ?? 0) + 1);
}

interface Suma {
  serviceId: string;
  dia: string;
  visitas: number;
  paginas: number;
  movil: number;
  detalle: { pagina: Map<string, number>; origen: Map<string, number> };
}

function guardarDetalle(s: Suma, tipo: 'pagina' | 'origen', tope: number): void {
  const guardar = (clave: string, n: number): void => {
    negocioRun(
      `INSERT INTO visitas_detalle (service_id, dia, tipo, clave, n) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (service_id, dia, tipo, clave) DO UPDATE SET n = n + excluded.n`,
      s.serviceId, s.dia, tipo, clave, n,
    );
  };
  const guardadas = new Set(
    negocioAll<{ clave: string }>('SELECT clave FROM visitas_detalle WHERE service_id = ? AND dia = ? AND tipo = ?', s.serviceId, s.dia, tipo).map((f) => f.clave),
  );
  guardadas.delete(OTRAS);
  // Lo que pasa del tope se suma aquí y se escribe una vez: miles de rutas
  // inventadas no pueden ser miles de escrituras con el panel parado.
  let otras = 0;
  for (const [clave, n] of s.detalle[tipo]) {
    if (clave !== OTRAS && (guardadas.has(clave) || guardadas.size < tope)) {
      guardadas.add(clave);
      guardar(clave, n);
    } else otras += n;
  }
  if (otras > 0) guardar(OTRAS, otras);
}

/**
 * Cuenta un fichero apartado. Los totales y el nombre del fichero se guardan en
 * la misma transacción: si Skyway se para antes de borrarlo, no se cuenta dos
 * veces. Devuelve las páginas vistas contadas.
 */
export async function contarFichero(fichero: string): Promise<number> {
  const nombre = path.basename(fichero);
  if (getSetting(CLAVE_CONTADO) === nombre) return 0;
  const porHost = serviciosQueMiden();
  const sumas = new Map<string, Suma>();
  let contadas = 0;
  // Línea a línea: tras una avalancha de visitas puede ocupar decenas de MB.
  for await (const linea of readline.createInterface({ input: fs.createReadStream(fichero), crlfDelay: Infinity })) {
    const p = paginaVista(linea);
    const serviceId = p && porHost.get(p.host);
    if (!p || !serviceId) continue;
    contadas += 1;
    const clave = `${serviceId}|${p.dia}`;
    let s = sumas.get(clave);
    if (!s) sumas.set(clave, (s = { serviceId, dia: p.dia, visitas: 0, paginas: 0, movil: 0, detalle: { pagina: new Map(), origen: new Map() } }));
    s.paginas += 1;
    sumar(s.detalle.pagina, p.ruta);
    if (p.origen === null) continue;
    s.visitas += 1;
    if (p.movil) s.movil += 1;
    sumar(s.detalle.origen, p.origen);
  }
  transaction(() => {
    for (const s of sumas.values()) {
      // Un servicio que se ha borrado mientras se leía el fichero.
      if (!getService(s.serviceId)) continue;
      negocioRun(
        `INSERT INTO visitas_dia (service_id, dia, visitas, paginas, movil) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (service_id, dia) DO UPDATE SET visitas = visitas + excluded.visitas,
           paginas = paginas + excluded.paginas, movil = movil + excluded.movil`,
        s.serviceId, s.dia, s.visitas, s.paginas, s.movil,
      );
      guardarDetalle(s, 'pagina', MAX_PAGINAS_DIA);
      guardarDetalle(s, 'origen', MAX_ORIGENES_DIA);
    }
    setSetting(CLAVE_CONTADO, nombre);
  });
  return contadas;
}

/**
 * ¿Escribe Traefik el registro? Lo crea al arrancar, así que si falta es que no
 * se ha recreado con la configuración nueva, y los ceros no significan nada.
 */
export function registroDeVisitasActivo(): boolean {
  return fs.existsSync(path.join(CARPETA, REGISTRO));
}

/**
 * La señal se envía desde dentro del contenedor, nunca con `kill` de la API de
 * Docker: Docker apunta como parada manual cualquier señal que envía él, y un
 * contenedor con esa marca no vuelve a arrancar si falla ni al reiniciar el
 * servidor. El 23-12-2026 todas las webs quedaron sin entrada por eso.
 */
export async function abrirDeNuevo(): Promise<void> {
  const { exitCode, output } = await execInContainer(TRAEFIK_CONTAINER, 'kill -USR1 1', { timeoutMs: 10_000 });
  if (exitCode !== 0) throw new Error(`la señal a Traefik ha fallado: ${output.trim().slice(0, 200) || 'sin respuesta'}`);
}

/**
 * Aparta lo escrito hasta ahora, lo cuenta y lo borra. Con SIGUSR1, Traefik
 * cierra el fichero y abre otro; hasta que el nuevo existe, sigue escribiendo en
 * el apartado, que no se lee todavía.
 */
export async function leerVisitas(carpeta = CARPETA, reabrir: () => Promise<unknown> = abrirDeNuevo): Promise<number> {
  const registro = path.join(carpeta, REGISTRO);
  if (!fs.existsSync(carpeta)) return 0;
  const apartados = (): string[] => fs.readdirSync(carpeta).filter((f) => APARTADO_RE.test(f)).sort();
  // Uno que quedó de una vuelta cortada se termina antes de apartar otro.
  if (apartados().length === 0) {
    if (!fs.existsSync(registro) || fs.statSync(registro).size === 0) return 0;
    fs.renameSync(registro, path.join(carpeta, `contando-${Date.now()}.log`));
  }
  if (!fs.existsSync(registro)) {
    await reabrir();
    for (let i = 0; i < 50 && !fs.existsSync(registro); i++) await new Promise((r) => setTimeout(r, 100));
    if (!fs.existsSync(registro)) throw new Error('Traefik no ha abierto un registro nuevo');
  }
  let contadas = 0;
  for (const f of apartados()) {
    contadas += await contarFichero(path.join(carpeta, f));
    fs.rmSync(path.join(carpeta, f));
  }
  return contadas;
}

let leyendo = false;

/** Cada minuto, en segundo plano. Un fallo se registra una vez, no cada minuto, y se reintenta. */
export function iniciarVisitas(avisar: (msg: string) => void): void {
  let fallando = false;
  const vuelta = async (): Promise<void> => {
    if (leyendo) return;
    leyendo = true;
    try {
      await leerVisitas();
      fallando = false;
    } catch (err: any) {
      if (!fallando) avisar(`Visitas de las webs: no se ha podido leer el registro de Traefik (${err?.message || err})`);
      fallando = true;
    } finally {
      leyendo = false;
    }
  };
  void vuelta();
  setInterval(() => void vuelta(), CADA_MS).unref();
}

// ---------- consultas ----------

export interface TotalVisitas {
  visits: number;
  pageviews: number;
}

export interface VisitasDeWeb {
  id: string;
  name: string;
  /** Dominio principal, o null si no tiene. */
  domain: string | null;
  /** Primer día con datos (`AAAA-MM-DD`), o null si todavía no hay ninguno. */
  since: string | null;
  total: TotalVisitas;
  /** El periodo anterior de la misma duración; null si no hay datos de todo él. */
  previous: TotalVisitas | null;
}

export interface DetalleVisitas extends VisitasDeWeb {
  /** Visitas desde un móvil o una tableta. */
  mobileVisits: number;
  /** Un elemento por día del periodo, también los días sin visitas. */
  days: ({ day: string } & TotalVisitas)[];
  /** `path: null` son «otras páginas». */
  pages: { path: string | null; pageviews: number }[];
  /** `source: null` son «otras»; `directo`, sin procedencia conocida. */
  sources: { source: string | null; visits: number }[];
}

/** Los `n` días naturales que acaban en `hasta`, del primero al último. */
function diasHasta(hasta: string, n: number): string[] {
  const fin = Date.parse(`${hasta}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(fin - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

function total(serviceId: string, desde: string, hasta: string): TotalVisitas & { movil: number } {
  return negocioGet<TotalVisitas & { movil: number }>(
    `SELECT COALESCE(SUM(visitas), 0) AS visits, COALESCE(SUM(paginas), 0) AS pageviews, COALESCE(SUM(movil), 0) AS movil
       FROM visitas_dia WHERE service_id = ? AND dia BETWEEN ? AND ?`,
    serviceId, desde, hasta,
  )!;
}

export function resumenDeWeb(service: ServiceRow, dias: number, ahora = Date.now()): VisitasDeWeb {
  const periodo = diasHasta(diaDe(ahora), dias * 2);
  const since = negocioGet<{ dia: string | null }>('SELECT MIN(dia) AS dia FROM visitas_dia WHERE service_id = ?', service.id)?.dia ?? null;
  const { visits, pageviews } = total(service.id, periodo[dias], periodo[dias * 2 - 1]);
  const antes = total(service.id, periodo[0], periodo[dias - 1]);
  return {
    id: service.id,
    name: service.name,
    domain: dominioPrincipal((service.config as { domains?: string[] }).domains, getSetting('rootDomain')),
    since,
    total: { visits, pageviews },
    previous: since !== null && since <= periodo[0] ? { visits: antes.visits, pageviews: antes.pageviews } : null,
  };
}

function masVistas(serviceId: string, tipo: 'pagina' | 'origen', desde: string, hasta: string): { clave: string; n: number }[] {
  return negocioAll<{ clave: string; n: number }>(
    `SELECT clave, SUM(n) AS n FROM visitas_detalle WHERE service_id = ? AND dia BETWEEN ? AND ? AND tipo = ?
      GROUP BY clave ORDER BY n DESC, clave LIMIT ${TOP}`,
    serviceId, desde, hasta, tipo,
  );
}

export function detalleDeWeb(service: ServiceRow, dias: number, ahora = Date.now()): DetalleVisitas {
  const periodo = diasHasta(diaDe(ahora), dias);
  const [desde, hasta] = [periodo[0], periodo[dias - 1]];
  const filas = new Map(
    negocioAll<{ dia: string; visitas: number; paginas: number }>(
      'SELECT dia, visitas, paginas FROM visitas_dia WHERE service_id = ? AND dia BETWEEN ? AND ?',
      service.id, desde, hasta,
    ).map((f) => [f.dia, f]),
  );
  return {
    ...resumenDeWeb(service, dias, ahora),
    mobileVisits: total(service.id, desde, hasta).movil,
    days: periodo.map((day) => ({ day, visits: filas.get(day)?.visitas ?? 0, pageviews: filas.get(day)?.paginas ?? 0 })),
    pages: masVistas(service.id, 'pagina', desde, hasta).map((f) => ({ path: f.clave || null, pageviews: f.n })),
    sources: masVistas(service.id, 'origen', desde, hasta).map((f) => ({ source: f.clave || null, visits: f.n })),
  };
}

/** Las webs que miden y tienen dominio, de unos proyectos. */
export function websQueMiden(projects: readonly ProjectRow[]): ServiceRow[] {
  return [...listServicesForProjects(projects.map((p) => p.id)).values()]
    .flat()
    .filter((s) => mideVisitas(s) && ((s.config as { domains?: string[] }).domains ?? []).length > 0);
}

interface Dueno {
  id: string;
  name: string;
}

/**
 * El proyecto y el cliente de una web, para las listas de la administración. El
 * cliente es la cuenta del proyecto: `projects.client` es un texto antiguo.
 */
export function duenoDeWeb(service: ServiceRow): { project: Dueno | null; client: Dueno | null } {
  const p = getProject(service.project_id);
  const ws = p?.workspace_id ? getWorkspace(p.workspace_id) : undefined;
  return { project: p ? { id: p.id, name: p.name } : null, client: ws ? { id: ws.id, name: ws.name } : null };
}
