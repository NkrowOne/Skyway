/**
 * Aislamiento de red entre proyectos: qué servicios siguen en la red
 * compartida y cómo se pasan a la red de borde de su proyecto.
 *
 * La red de borde de un contenedor va en una etiqueta
 * (`traefik.docker.network`) y las etiquetas no se cambian en marcha: pasar un
 * servicio de una red a otra es volver a crear sus copias. Sacar una copia de
 * `skyway-edge` en caliente la dejaría sin tráfico (se probó con Traefik real:
 * sigue buscando su dirección en la red de la etiqueta). Por eso:
 *
 *  - Actualizar Skyway no toca ningún contenedor: lo ya desplegado sigue en la
 *    red compartida, respondiendo igual.
 *  - Cada despliegue deja el servicio en la red de su proyecto.
 *  - «Aislar ahora» vuelve a desplegar los que faltan con la imagen que tienen
 *    en marcha, sin compilar y de uno en uno, con la estrategia de cada
 *    servicio: «sin corte» sin perder una petición (la copia anterior, en la
 *    red compartida, y la nueva, en la del proyecto, atienden a la vez hasta
 *    el relevo) y «una sola copia» con el corte de cualquier despliegue suyo.
 *  - Con el aislamiento desactivado, la misma acción los devuelve a la red
 *    compartida: es la vuelta atrás.
 */
import { fireAlert } from './alerts';
import { activeDeploymentIdsForServices, getProject, getService, lastSuccessfulImage, listProjects } from './db';
import { awaitDeployment, triggerDeploy } from './deploy/deployer';
import { dockerAvailable, dockerQuery } from './docker/client';
import { imageExists } from './docker/containers';
import { EDGE_NETWORK, projectNetworkName } from './docker/networks';
import {
  aislamientoActivo,
  ALERTA_SIN_AISLAR,
  cerrarAlertaSinAislar,
  conciliarYAnotar,
  EstadoTraefik,
  estadoDeTraefik,
  MotivoPlataforma,
  motivoDePlataforma,
  redDeBordeDeseada,
} from './redesborde';
import { ProjectRow, ServiceRow } from './types';
import { esWebSubida } from './webestatica';

/** Disparador de los despliegues que solo cambian la red de borde del servicio. */
export const TRIGGER_RED = 'red-de-borde';

export interface ServicioPublicado {
  serviceId: string;
  service: string;
  projectId: string;
  project: string;
  /** Por dónde llega hoy Traefik a sus copias: la red de su proyecto, la compartida o, a mitad de un relevo, las dos. */
  red: 'propia' | 'compartida' | 'mixta';
  /** Tiene copias que cambiarían de red al volver a desplegarlo. */
  pendiente: boolean;
  /** Alguna de sus copias está en marcha. Uno detenido no se toca: cambiará de red al desplegarlo. */
  enMarcha: boolean;
  /** Es de un proyecto de plataforma: se queda en la red compartida. */
  plataforma: boolean;
}

export interface ProyectoDePlataforma {
  projectId: string;
  project: string;
  motivo: MotivoPlataforma;
}

export interface ResultadoMigracion {
  serviceId: string;
  service: string;
  project: string;
  estado: 'ok' | 'fallo' | 'omitido';
  detalle: string | null;
  deploymentId: string | null;
}

export interface EstadoMigracion {
  enCurso: boolean;
  total: number;
  hechos: number;
  /** Servicio que se está desplegando ahora. */
  actual: string | null;
  resultados: ResultadoMigracion[];
  iniciada: number | null;
  terminada: number | null;
}

export interface EstadoAislamiento {
  docker: boolean;
  /** Cada proyecto, por su red de borde. Con false, todo va a la red compartida. */
  activo: boolean;
  traefik: EstadoTraefik | null;
  servicios: ServicioPublicado[];
  /** Proyectos que se quedan en la red de plataforma, y por qué. */
  plataforma: ProyectoDePlataforma[];
  /** Servicios en marcha que «Aplicar» cambiaría de red. */
  pendientes: number;
  /** Servicios detenidos que cambiarán de red cuando se desplieguen. */
  detenidos: number;
  avisos: string[];
  migracion: EstadoMigracion;
}

let migracion: EstadoMigracion = { enCurso: false, total: 0, hechos: 0, actual: null, resultados: [], iniciada: null, terminada: null };

interface CopiaListada {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Labels?: Record<string, string>;
  NetworkSettings?: { Networks?: Record<string, unknown> | null } | null;
}

interface Acumulado {
  service: ServiceRow;
  project: ProjectRow;
  propias: number;
  compartidas: number;
  pendiente: boolean;
  enMarcha: boolean;
  plataforma: boolean;
  /** Imagen de una copia en marcha: lo que se vuelve a desplegar. */
  imagen: string | null;
}

/** ¿Cambiaría de red esta copia al volver a desplegar su servicio? */
export function copiaPendiente(c: { publicada: boolean; etiqueta: string | null; enCompartida: boolean }, deseada: string, plataforma: boolean): boolean {
  // Aislado: sobra cualquier copia que siga en la red compartida.
  if (deseada !== EDGE_NETWORK) return c.enCompartida;
  // Plataforma: le basta con estar en la compartida (el conciliador la conecta en caliente).
  if (plataforma) return !c.enCompartida;
  // Aislamiento desactivado: vuelve la que Traefik alcanza por la red del proyecto.
  return c.publicada && c.etiqueta !== EDGE_NETWORK;
}

async function leerServicios(): Promise<{ porServicio: Map<string, Acumulado>; avisos: string[] }> {
  const lista = (await dockerQuery.listContainers({ all: true, filters: { label: ['skyway.managed=true'] } as never })) as CopiaListada[];
  const porServicio = new Map<string, Acumulado>();
  const avisos = new Set<string>();
  // Por proyecto y no por copia: saber si es de plataforma lee sus variables.
  const deProyecto = new Map<string, { plataforma: boolean; deseada: string }>();
  for (const c of lista) {
    const serviceId = c.Labels?.['skyway.service'];
    if (!serviceId) continue;
    const publicada = c.Labels?.['traefik.enable'] === 'true';
    const enCompartida = !!c.NetworkSettings?.Networks?.[EDGE_NETWORK];
    if (!publicada && !enCompartida) continue;
    const service = getService(serviceId);
    const project = service ? getProject(service.project_id) : undefined;
    if (!service || !project) continue;
    // Su red privada ES la de plataforma (un proyecto creado como «edge» antes
    // de reservar el nombre): volver a desplegar no lo saca de ella.
    if (projectNetworkName(project) === EDGE_NETWORK) {
      avisos.add(
        `El proyecto «${project.name}» tiene el identificador «${project.slug}» y su red privada es «${EDGE_NETWORK}», la de plataforma: ` +
          'todos sus servicios están en ella. Crea el proyecto de nuevo con otro nombre y elimina este.',
      );
      continue;
    }
    const etiqueta = c.Labels?.['traefik.docker.network'] ?? null;
    let red = deProyecto.get(project.id);
    if (!red) {
      red = { plataforma: motivoDePlataforma(project) !== null, deseada: redDeBordeDeseada(project) };
      deProyecto.set(project.id, red);
    }
    const { plataforma, deseada } = red;
    const acc = porServicio.get(serviceId) ?? { service, project, propias: 0, compartidas: 0, pendiente: false, enMarcha: false, plataforma, imagen: null };
    if (publicada && etiqueta && etiqueta !== EDGE_NETWORK) acc.propias += 1;
    else acc.compartidas += 1;
    if (copiaPendiente({ publicada, etiqueta, enCompartida }, deseada, plataforma)) acc.pendiente = true;
    if (c.State === 'running') {
      acc.enMarcha = true;
      if (!acc.imagen && c.Image) acc.imagen = c.Image;
    }
    porServicio.set(serviceId, acc);
  }
  return { porServicio, avisos: [...avisos] };
}

function publicar(acc: Acumulado): ServicioPublicado {
  return {
    serviceId: acc.service.id,
    service: acc.service.name,
    projectId: acc.project.id,
    project: acc.project.name,
    red: acc.propias > 0 && acc.compartidas > 0 ? 'mixta' : acc.propias > 0 ? 'propia' : 'compartida',
    pendiente: acc.pendiente,
    enMarcha: acc.enMarcha,
    plataforma: acc.plataforma,
  };
}

/** Proyectos que se quedan en la red de plataforma, por nombre. */
export function proyectosDePlataforma(): ProyectoDePlataforma[] {
  const out: ProyectoDePlataforma[] = [];
  for (const p of listProjects()) {
    const motivo = motivoDePlataforma(p);
    if (motivo) out.push({ projectId: p.id, project: p.name, motivo });
  }
  return out.sort((a, b) => a.project.localeCompare(b.project, 'es'));
}

/** Estado del aislamiento para Ajustes. Sin Docker, lo que se sabe sin él. */
export async function estadoAislamiento(): Promise<EstadoAislamiento> {
  const activo = aislamientoActivo();
  const plataforma = proyectosDePlataforma();
  const base: EstadoAislamiento = { docker: false, activo, traefik: null, servicios: [], plataforma, pendientes: 0, detenidos: 0, avisos: [], migracion };
  if (!(await dockerAvailable())) return base;
  const [{ porServicio, avisos }, traefik] = await Promise.all([leerServicios(), estadoDeTraefik()]);
  const servicios = [...porServicio.values()]
    .map(publicar)
    .sort((a, b) => a.project.localeCompare(b.project, 'es') || a.service.localeCompare(b.service, 'es'));
  if (traefik.encontrado && traefik.sinConectar.length > 0) {
    avisos.push(`Traefik no está conectado a ${traefik.sinConectar.length} redes de borde (${traefik.sinConectar.join(', ')}): se conectará automáticamente en la siguiente revisión.`);
  }
  return {
    docker: true,
    activo,
    traefik,
    servicios,
    plataforma,
    pendientes: servicios.filter((s) => s.pendiente && s.enMarcha).length,
    detenidos: servicios.filter((s) => s.pendiente && !s.enMarcha).length,
    avisos,
    migracion,
  };
}

/**
 * Abre o cierra la alerta de servicios sin aislar según lo que haya ahora. Una
 * sola alerta: actualizar a esta versión deja en la red compartida todo lo que
 * ya estaba desplegado, y el administrador tiene que saber que falta un paso.
 */
export async function revisarAislamiento(): Promise<void> {
  if (migracion.enCurso) return;
  let estado: EstadoAislamiento;
  try {
    estado = await estadoAislamiento();
  } catch {
    return;
  }
  if (!estado.docker) return;
  if (!estado.activo || estado.pendientes === 0) {
    cerrarAlertaSinAislar();
    return;
  }
  const n = estado.pendientes;
  fireAlert({
    severity: 'warning',
    type: 'red_borde_sin_aislar',
    title: n === 1 ? 'Un servicio sigue en la red compartida' : `${n} servicios siguen en la red compartida`,
    message:
      `${n === 1 ? 'Un servicio con dominio sigue' : `${n} servicios con dominio siguen`} en la red compartida «${EDGE_NETWORK}»: sus contenedores ` +
      'alcanzan por la red interna los de otros proyectos y el panel, sin pasar por Traefik.',
    explanation:
      'Cada servicio pasa a la red de borde de su proyecto en su siguiente despliegue. Para hacerlo inmediatamente, en Ajustes → Aislamiento de red, ' +
      '«Aislar ahora» vuelve a desplegar cada uno con la imagen que tiene en marcha, sin compilar y de uno en uno.',
    dedupeKey: ALERTA_SIN_AISLAR,
  });
}

/**
 * Imagen con la que se vuelve a desplegar un servicio de repositorio o una web
 * subida sin compilar nada: la de su copia en marcha o, si esa etiqueta ya no
 * está, la de su último despliegue correcto. Null si no queda ninguna: no se
 * vuelve a construir (saldría el código de la cabeza de la rama, que nadie ha
 * pedido) y el servicio cambia de red en su próximo despliegue.
 */
async function imagenParaVolverADesplegar(service: ServiceRow, enMarcha: string | null): Promise<string | null> {
  for (const tag of [enMarcha, lastSuccessfulImage(service.id)]) {
    if (!tag || tag.startsWith('sha256:')) continue;
    try {
      if (await imageExists(tag)) return tag;
    } catch {
      /* se prueba la siguiente */
    }
  }
  return null;
}

export class MigracionEnCurso extends Error {
  constructor() {
    super('Ya hay un cambio de red en curso. Espera a que termine.');
  }
}

/**
 * Pasa a la red que les toca los servicios pendientes que están en marcha
 * (todos, o solo los indicados). Devuelve enseguida cuántos se van a tratar;
 * el trabajo sigue en segundo plano, de uno en uno, y su avance se lee en
 * `estadoAislamiento().migracion`. Idempotente: sin pendientes no hace nada.
 */
export async function aplicarAislamiento(opts: { serviceIds?: string[] } = {}): Promise<{ total: number }> {
  if (migracion.enCurso) throw new MigracionEnCurso();
  const { porServicio } = await leerServicios();
  const filtro = opts.serviceIds ? new Set(opts.serviceIds) : null;
  const cola = [...porServicio.values()].filter((a) => a.pendiente && a.enMarcha && (!filtro || filtro.has(a.service.id)));
  if (cola.length === 0) return { total: 0 };

  migracion = { enCurso: true, total: cola.length, hechos: 0, actual: null, resultados: [], iniciada: Date.now(), terminada: null };
  const estaVez = migracion;
  void (async () => {
    for (const acc of cola) {
      estaVez.actual = `${acc.project.name} / ${acc.service.name}`;
      estaVez.resultados.push(await pasarServicio(acc));
      estaVez.hechos += 1;
    }
  })()
    .catch(() => undefined)
    .finally(async () => {
      estaVez.enCurso = false;
      estaVez.actual = null;
      estaVez.terminada = Date.now();
      // Las redes que hayan quedado sin uso y la alerta, al día.
      await conciliarYAnotar('cambio de red de los servicios').catch(() => undefined);
      await revisarAislamiento().catch(() => undefined);
    });
  return { total: cola.length };
}

async function pasarServicio(acc: Acumulado): Promise<ResultadoMigracion> {
  const base = { serviceId: acc.service.id, service: acc.service.name, project: acc.project.name };
  const omitido = (detalle: string): ResultadoMigracion => ({ ...base, estado: 'omitido', detalle, deploymentId: null });
  try {
    // Entre la lista y su turno pudo borrarse o cambiar.
    const service = getService(acc.service.id);
    if (!service) return omitido('El servicio ya no existe.');
    if (activeDeploymentIdsForServices([service.id]).length > 0) {
      return omitido('Tiene un despliegue en curso, que lo conectará a la red que le corresponde.');
    }
    let imagen: string | null = null;
    if (service.type === 'git' || esWebSubida(service)) {
      imagen = await imagenParaVolverADesplegar(service, acc.imagen);
      if (!imagen) return omitido('La imagen que tiene en marcha ya no está en el servidor: cambiará de red en su próximo despliegue.');
    }
    const dep = triggerDeploy(service.id, TRIGGER_RED, imagen ? { imageTag: imagen } : {});
    const fin = await awaitDeployment(dep.id);
    if (fin?.status === 'success') return { ...base, estado: 'ok', detalle: null, deploymentId: dep.id };
    return {
      ...base,
      estado: 'fallo',
      detalle: fin?.error || (fin ? `El despliegue ha terminado como «${fin.status}».` : 'El despliegue ya no existe.'),
      deploymentId: dep.id,
    };
  } catch (err) {
    return { ...base, estado: 'fallo', detalle: err instanceof Error ? err.message : String(err), deploymentId: null };
  }
}

/** Solo para las pruebas: olvida la última migración. */
export function reiniciarMigracion(): void {
  migracion = { enCurso: false, total: 0, hechos: 0, actual: null, resultados: [], iniciada: null, terminada: null };
}
