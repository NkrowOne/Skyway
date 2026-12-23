/**
 * La parte de Skyway de la analítica completa: qué webs miden, por dónde llega
 * lo que envían y qué se borra (docs/ANALITICA.md). Lo recibe otro proceso
 * (`medidor.ts`), que solo comparte con este una carpeta.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fireAlert } from '../alerts';
import { getProject, listProjects, listServicesForProjects, resolveAlertsByDedupe } from '../db';
import type { ConfigTraefikMezclada } from '../redirecciones';
import { tlsEnabled } from '../tls';
import type { ServiceRow } from '../types';
import { HOST_RE } from '../visitasdatos';
import { guardaPruebaCookies, mideRecorridos, rutasMedidas } from '../visitasregla';
import { Almacen, FICHEROS, abrirAlmacen, borrarWeb, websGuardadas } from './almacen';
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
/** El medidor anota su estado cada minuto. */
const SIN_NOTICIAS_MS = 10 * 60_000;
const ZONAS_CADA_MS = 32 * 86_400_000;
const REINTENTO_ZONAS_MS = 86_400_000;

function publicarWebs(webs: WebMedida[]): void {
  const texto = JSON.stringify({ webs });
  if (leerCompartido(en('webs'), TOPES.bytesWebs) !== texto) escribirCompartido(en('webs'), texto);
}

function vigilarMedidor(hayWebs: boolean, ahora: number): void {
  let estado: { at: number; lleno: boolean } | null = null;
  try {
    // Sin fichero, null: todavía no ha arrancado.
    const e = JSON.parse(leerCompartido(en('estado'), TOPES.bytesEstado) ?? 'null') as { at?: unknown; lleno?: unknown } | null;
    if (typeof e?.at === 'number') estado = { at: e.at, lleno: e.lleno === true };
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
      message: 'No se guardan visitas nuevas hasta que caduquen las antiguas. Las webs funcionan con normalidad.',
      explanation: 'Revisa qué web recibe tantas visitas y si son reales.',
      dedupeKey: ALERTA_LLENO,
    });
  } else resolveAlertsByDedupe(ALERTA_LLENO);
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
 * Publica las webs que miden y borra lo de las que ya no existen: así, eliminar
 * una web, un proyecto o suprimir una cuenta elimina también sus recorridos y
 * permisos, por cualquier camino.
 */
export async function medicionTick(ahora = Date.now()): Promise<void> {
  const a = almacen();
  if (!a || enMarcha) return;
  enMarcha = true;
  try {
    const servicios = todosLosServicios();
    const webs = websActivas(servicios);
    publicarWebs(webs);
    const existen = new Set(servicios.map((s) => s.id));
    for (const web of websGuardadas(a)) if (!existen.has(web)) await borrarWeb(a, web);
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
