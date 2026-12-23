/**
 * La parte de Skyway de la analítica completa: qué webs miden, por dónde llega
 * lo que envían y qué se borra (docs/ANALITICA.md). Lo recibe otro proceso
 * (`medidor.ts`), que solo comparte con este una carpeta.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fireAlert } from '../alerts';
import { auditSystem } from '../audit';
import { getProject, getService, getSetting, getWorkspace, listProjects, listServicesForProjects, negocioGet, resolveAlertsByDedupe } from '../db';
import { dominioPrincipal } from '../dominioprincipal';
import type { ConfigTraefikMezclada } from '../redirecciones';
import { tlsEnabled } from '../tls';
import type { ServiceRow } from '../types';
import { HOST_RE } from '../visitasdatos';
import { guardaPruebaCookies, mideRecorridos, rutasMedidas } from '../visitasregla';
import {
  Almacen, FICHEROS, abrirAlmacen, anotarWeb, borrarPruebasDeCuenta, borrarVisitasDeWeb, cuentasConPruebas, recuentoDeCuenta, websConVisitas,
} from './almacen';
import { Consultor } from './consultor';
import { escribirCompartido, leerCompartido } from './fichero';
import type { WebMedida } from './recogida';
import { TOPES } from './topes';

/** Volumen que comparten Skyway y el medidor (docker-compose.yml). */
const CARPETA = process.env.MEDICION_DIR || '/medicion';
const MEDIDOR = process.env.MEDIDOR_URL || 'http://skyway-medidor:4010';
const en = (f: keyof typeof FICHEROS): string => path.join(CARPETA, FICHEROS[f]);

/** Sin el volumen (desarrollo, o un compose sin actualizar) no hay analítica completa. */
export const hayMedicion = (): boolean => fs.existsSync(CARPETA);

let abierto: Almacen | null = null;
export function almacen(): Almacen | null {
  if (!abierto && hayMedicion()) abierto = abrirAlmacen(CARPETA);
  return abierto;
}

/** Lo que enseña el panel se calcula en otro hilo. */
export const consultor = new Consultor(CARPETA);

const hostsDe = (s: ServiceRow): string[] =>
  [...new Set(((s.config as { domains?: string[] }).domains ?? []).map((d) => d.trim().toLowerCase()))].filter((d) => HOST_RE.test(d)).sort();

const todosLosServicios = (): ServiceRow[] => [...listServicesForProjects(listProjects().map((p) => p.id)).values()].flat();

export function websActivas(servicios = todosLosServicios()): WebMedida[] {
  return servicios
    .map((s) => ({ s, mide: mideRecorridos(s), prueba: guardaPruebaCookies(s) }))
    .filter(({ s, mide, prueba }) => (mide || prueba) && hostsDe(s).length > 0)
    .map(({ s, mide, prueba }) => ({
      id: s.id,
      cuenta: getProject(s.project_id)?.workspace_id ?? null,
      hosts: hostsDe(s),
      rutas: rutasMedidas(s),
      ...(prueba ? { prueba: true as const } : {}),
      ...(mide ? {} : { soloPrueba: true as const }),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

// ---------- Traefik ----------

/**
 * Por encima de los routers de las etiquetas y de los relevos
 * (`PRIORIDAD_RELEVO`): durante un despliegue la medición sigue llegando aquí.
 */
const PRIORIDAD = 1_100_000;
const NOMBRE = 'skyway-medidor';

/**
 * Las rutas exactas de cada web, cada una con su método, hacia el medidor. Van
 * por el proveedor HTTP que Traefik ya lee, así que activar una web no exige
 * desplegarla. Solo con HTTPS: la cookie es `Secure`.
 */
export function configuracionDeMedicion(webs = websActivas()): ConfigTraefikMezclada {
  if (webs.length === 0 || !tlsEnabled() || !hayMedicion()) return {};
  const routers: Record<string, unknown> = {};
  for (const w of webs) {
    const hosts = w.hosts.map((h) => `Host(\`${h}\`)`).join(' || ');
    const router = (metodo: string, ruta: string, middlewares: string[]) => ({
      rule: `(${hosts}) && Method(\`${metodo}\`) && Path(\`${ruta}\`)`,
      entryPoints: ['websecure'],
      priority: PRIORIDAD,
      service: NOMBRE,
      middlewares,
      tls: { certResolver: 'le' },
    });
    const base = `${NOMBRE}-${w.id.replace(/[^A-Za-z0-9]/g, '')}`;
    if (!w.soloPrueba) {
      routers[`${base}-programa`] = router('GET', '/.nubimio/medir.js', [`${NOMBRE}-ritmo`]);
      routers[`${base}-envio`] = router('POST', '/.nubimio/m', [`${NOMBRE}-ritmo`, `${NOMBRE}-tope`]);
    }
    if (w.prueba) routers[`${base}-prueba`] = router('POST', '/.nubimio/p', [`${NOMBRE}-ritmo`, `${NOMBRE}-tope-prueba`]);
  }
  return {
    http: {
      routers,
      services: { [NOMBRE]: { loadBalancer: { servers: [{ url: MEDIDOR }] } } },
      middlewares: {
        // Lo primero: una avalancha se corta antes de llegar al medidor, que tiene su propio tope por minuto.
        [`${NOMBRE}-ritmo`]: { rateLimit: { average: 20, burst: 100 } },
        [`${NOMBRE}-tope`]: { buffering: { maxRequestBodyBytes: TOPES.bytesEnvio } },
        [`${NOMBRE}-tope-prueba`]: { buffering: { maxRequestBodyBytes: TOPES.bytesPrueba } },
      },
    },
  };
}

// ---------- cada minuto ----------

const ALERTA_PARADO = 'system:medidor-parado';
const ALERTA_LLENO = 'system:medicion-llena';
const ALERTA_TOPE = 'system:pruebas-cookies-tope';
/** El medidor anota su estado cada minuto. */
const SIN_NOTICIAS_MS = 10 * 60_000;
const ZONAS_CADA_MS = 32 * 86_400_000;
const REINTENTO_ZONAS_MS = 86_400_000;

function publicarWebs(webs: WebMedida[]): void {
  const texto = JSON.stringify({ webs });
  if (leerCompartido(en('webs'), TOPES.bytesWebs) !== texto) escribirCompartido(en('webs'), texto);
}

function vigilarMedidor(hayWebs: boolean, ahora: number): void {
  let estado: { at: number; lleno: boolean; enTope: string[] } | null = null;
  try {
    // Sin fichero, null: todavía no ha arrancado.
    const e = JSON.parse(leerCompartido(en('estado'), TOPES.bytesEstado) ?? 'null') as { at?: unknown; lleno?: unknown; enTope?: unknown } | null;
    if (typeof e?.at === 'number') {
      const enTope = Array.isArray(e.enTope) ? e.enTope.filter((w): w is string => typeof w === 'string') : [];
      estado = { at: e.at, lleno: e.lleno === true, enTope };
    }
  } catch {
    /* no es un JSON: cuenta como sin noticias */
  }
  if (hayWebs && (!estado || ahora - estado.at > SIN_NOTICIAS_MS)) {
    fireAlert({
      severity: 'warning',
      type: 'medidor',
      title: 'La analítica de las webs no está recogiendo datos',
      message: 'El contenedor «skyway-medidor» no responde. Tampoco se guarda la prueba de los permisos de cookies. Las webs funcionan con normalidad.',
      explanation: 'Comprueba en el servidor que el contenedor «skyway-medidor» está en marcha.',
      dedupeKey: ALERTA_PARADO,
    });
  } else resolveAlertsByDedupe(ALERTA_PARADO);
  if (estado?.lleno) {
    fireAlert({
      severity: 'warning',
      type: 'medidor',
      title: 'La analítica de las webs ha alcanzado su tamaño máximo',
      message: 'No se guardan visitas nuevas ni la prueba de los permisos de cookies hasta que caduquen los datos antiguos. Las webs funcionan con normalidad.',
      explanation: 'Revisa qué web recibe tantas visitas y si son reales.',
      dedupeKey: ALERTA_LLENO,
    });
  } else resolveAlertsByDedupe(ALERTA_LLENO);
  // Solo los nombres que Skyway conoce: el estado lo escribe otro proceso.
  const enTope = (estado?.enTope ?? []).flatMap((id) => getService(id) ?? []).map(dominioDe);
  if (enTope.length > 0) {
    fireAlert({
      severity: 'warning',
      type: 'medidor',
      title: 'Hay permisos de cookies sin guardar por el máximo de su web',
      message: `Ha ocurrido en las últimas 24 horas en: ${enTope.join(', ')}. La web funciona con normalidad y el navegador repite el envío de su permiso en la página siguiente.`,
      explanation: 'Revisa si los permisos son reales y si el texto del aviso cambia de una visita a otra.',
      dedupeKey: ALERTA_TOPE,
    });
  } else resolveAlertsByDedupe(ALERTA_TOPE);
}

const dominioDe = (s: ServiceRow): string => dominioPrincipal((s.config as { domains?: string[] }).domains, getSetting('rootDomain')) ?? hostsDe(s)[0] ?? s.name;

/**
 * Hasta cuándo son de un cliente que se ha ido las pruebas de su cuenta: se
 * guardan por encargo suyo y no queda copia. Con facturas, la cuenta suprimida
 * sigue existiendo sin datos y puede volver a contratar: lo posterior se conserva.
 */
function finDeCuenta(cuenta: string): number | null {
  if (!getWorkspace(cuenta)) return Number.MAX_SAFE_INTEGER;
  return negocioGet<{ at: number | null }>("SELECT MAX(hecha_at) AS at FROM supresiones WHERE workspace_id = ? AND estado = 'hecha'", cuenta)?.at ?? null;
}

const MAX_VERSIONES = 20;
async function borrarPruebasDeCuentasTerminadas(a: Almacen): Promise<void> {
  for (const cuenta of cuentasConPruebas(a)) {
    const hasta = finDeCuenta(cuenta);
    if (hasta === null) continue;
    const webs = recuentoDeCuenta(a, cuenta, hasta);
    if (webs.length === 0) continue;
    // Antes de borrar: es lo único que queda para poder decir que se pedía el permiso.
    for (const w of webs) {
      const dia = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const versiones = w.versiones.split(',');
      auditSystem(
        'pruebas_cookies_borradas',
        `${w.dominios.split(',').join(', ')}: ${w.permisos} permisos, ${w.retirados} retirados, del ${dia(w.desde)} al ${dia(w.hasta)}. ` +
          `Versiones (${versiones.length}): ${versiones.slice(0, MAX_VERSIONES).join(', ')}`,
        { type: 'workspace', id: cuenta },
      );
    }
    await borrarPruebasDeCuenta(a, cuenta, hasta);
  }
}

let zonasPedidas = 0;
/** Países y provincias, una vez al mes y en otro proceso: son 8 millones de líneas. */
function renovarZonas(ahora: number): void {
  const edad = ahora - (fs.lstatSync(en('zonas'), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  if (edad < ZONAS_CADA_MS || ahora - zonasPedidas < REINTENTO_ZONAS_MS) return;
  zonasPedidas = ahora;
  spawn(process.execPath, [path.join(__dirname, '../tools/zonas.js'), en('zonas')], { stdio: 'ignore', env: { PATH: process.env.PATH ?? '' } })
    .on('error', () => undefined)
    .unref();
}

let enMarcha = false;
/**
 * Publica las webs que miden y borra las visitas de las que ya no existen: así,
 * eliminar una web, un proyecto o una cuenta elimina también sus recorridos, por
 * cualquier camino. Las pruebas de los permisos siguen a la cuenta, no a la web.
 */
export async function medicionTick(ahora = Date.now()): Promise<void> {
  const a = almacen();
  if (!a || enMarcha) return;
  enMarcha = true;
  try {
    const servicios = todosLosServicios();
    const webs = websActivas(servicios);
    publicarWebs(webs);
    const porId = new Map(servicios.map((s) => [s.id, s]));
    for (const w of webs) anotarWeb(a, w.id, dominioDe(porId.get(w.id)!), w.cuenta);
    for (const web of websConVisitas(a)) if (!porId.has(web)) await borrarVisitasDeWeb(a, web);
    await borrarPruebasDeCuentasTerminadas(a);
    vigilarMedidor(webs.length > 0, ahora);
    if (webs.some((w) => !w.soloPrueba)) renovarZonas(ahora);
  } finally {
    enMarcha = false;
  }
}

/** Cada minuto, en segundo plano. Un fallo se registra una vez, no cada minuto. */
export function iniciarMedicion(avisar: (msg: string) => void): void {
  let fallando = false;
  const vuelta = (): void => {
    medicionTick().then(
      () => (fallando = false),
      (err: Error) => {
        if (!fallando) avisar(`Analítica de las webs: ${err.message}`);
        fallando = true;
      },
    );
  };
  vuelta();
  setInterval(vuelta, 60_000).unref();
}
