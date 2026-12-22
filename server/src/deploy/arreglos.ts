import { bumpConfigRev, getEnv, getService, patchEnv, updateService } from '../db';
import { getGithubRepo, parseGithubSlug } from '../github/client';
import { resolveGitToken } from '../github/resolve';
import { ArregloPropuesto, Diagnosis, GitConfig, ImageConfig, ProjectRow, ServiceRow, VolumeMount } from '../types';
import { randomPassword } from '../util';

/**
 * Arreglos que Skyway sabe aplicar a un despliegue fallido.
 *
 * Solo entran cambios de configuración acotados y reversibles: una variable
 * que falta, un volumen, el puerto interno, la versión de Node, la rama. Nada
 * que borre datos, cambie la versión de una base con datos o toque el código.
 * Cada arreglo se recalcula al aplicarlo con el estado de ese momento (lo que
 * manda el cliente es solo el id), así que aplicar dos veces el mismo, o uno
 * que ya resolvió otra persona, no hace nada.
 */

interface Arreglo {
  propuesta: ArregloPropuesto;
  aplicar: () => void;
}

/** Contexto que necesitan las reglas: el servicio tal y como está AHORA. */
interface Contexto {
  project: ProjectRow;
  service: ServiceRow;
  diag: Diagnosis;
  logs: string;
  env: Record<string, string>;
}

/** Nombre libre para un volumen nuevo del servicio (el mismo esquema que el panel). */
export function nombreVolumenLibre(projectSlug: string, serviceSlug: string, usados: Set<string>): string {
  let n = 0;
  let nombre: string;
  do {
    nombre = `skyway-${projectSlug}-${serviceSlug}-data${n === 0 ? '' : n + 1}`;
    n += 1;
  } while (usados.has(nombre));
  return nombre;
}

/** Los servicios a los que se les puede tocar variables y volúmenes (una web subida no). */
function esConfigurable(service: ServiceRow): service is ServiceRow & { config: GitConfig | ImageConfig } {
  if (service.type === 'git') return true;
  return service.type === 'image' && !(service.config as ImageConfig).staticSite;
}

/** Escribe la config releyendo la fila, para no pisar un ajuste guardado entre medias. */
function actualizarConfig(serviceId: string, cambiar: (cfg: GitConfig | ImageConfig) => GitConfig | ImageConfig): void {
  const fresco = getService(serviceId);
  if (!fresco) return;
  updateService(fresco.id, fresco.name, cambiar(fresco.config as GitConfig | ImageConfig));
}

/** Añade solo las variables que falten: un valor existente nunca se pisa. */
function anadirVariables(serviceId: string, vars: Record<string, string>): void {
  const actuales = getEnv(serviceId);
  const faltan = Object.fromEntries(Object.entries(vars).filter(([k]) => !(k in actuales)));
  if (Object.keys(faltan).length > 0) patchEnv(serviceId, faltan, []);
}

// ---------- reglas ----------

/** Credenciales de una imagen de base de datos que no arranca sin contraseña. */
function credenciales(ctx: Contexto): Arreglo[] {
  const { service, env, diag } = ctx;
  if (!esConfigurable(service)) return [];
  if (diag.id === 'postgres-sin-password') {
    if (env.POSTGRES_PASSWORD || env.POSTGRES_HOST_AUTH_METHOD) return [];
    const usuario = env.POSTGRES_USER || 'postgres';
    const base = env.POSTGRES_DB || usuario;
    const cambios = ['Añadir la variable POSTGRES_PASSWORD con una contraseña generada de 24 caracteres.'];
    if (!env.DATABASE_URL) {
      cambios.push(`Añadir DATABASE_URL (postgresql://${usuario}:•••@${service.slug}:5432/${base}) para conectar otros servicios.`);
    }
    return [
      {
        propuesta: { id: 'credenciales-postgres', titulo: 'Generar la contraseña de PostgreSQL', cambios },
        aplicar: () => {
          const password = randomPassword();
          const enc = encodeURIComponent;
          anadirVariables(service.id, {
            POSTGRES_PASSWORD: password,
            DATABASE_URL: `postgresql://${enc(usuario)}:${enc(password)}@${service.slug}:5432/${enc(base)}`,
          });
        },
      },
    ];
  }
  const motores: Record<string, string> = {
    'mysql-sin-password': 'MYSQL_ROOT_PASSWORD',
    'mariadb-sin-password': 'MARIADB_ROOT_PASSWORD',
  };
  const variable = motores[diag.id];
  if (!variable || env[variable]) return [];
  const motor = diag.id === 'mysql-sin-password' ? 'MySQL' : 'MariaDB';
  return [
    {
      propuesta: {
        id: `credenciales-${diag.id.split('-')[0]}`,
        titulo: `Generar la contraseña de root de ${motor}`,
        cambios: [`Añadir la variable ${variable} con una contraseña generada de 24 caracteres.`],
      },
      aplicar: () => anadirVariables(service.id, { [variable]: randomPassword() }),
    },
  ];
}

/**
 * Volúmenes que la imagen declara y el servicio no tiene: el despliegue ya lo
 * avisa, y sin ellos los datos se pierden en cada despliegue.
 */
function volumenes(ctx: Contexto): Arreglo[] {
  const { service, project, logs } = ctx;
  if (!esConfigurable(service)) return [];
  const montados = new Set((service.config.volumes ?? []).map((v) => v.containerPath.replace(/\/+$/, '')));
  const rutas = new Set<string>();
  for (const m of logs.matchAll(/La imagen guarda datos en (\/\S+) \(VOLUME\)/g)) {
    const ruta = m[1].replace(/\/+$/, '');
    if (!montados.has(ruta)) rutas.add(ruta);
  }
  return [...rutas].map((ruta) => ({
    propuesta: {
      id: `volumen:${ruta}`,
      titulo: `Añadir el volumen persistente ${ruta}`,
      cambios: [`Montar un volumen en ${ruta}: los datos que la aplicación guarde ahí se conservan entre despliegues.`],
    },
    aplicar: () =>
      actualizarConfig(service.id, (cfg) => {
        const actuales: VolumeMount[] = cfg.volumes ?? [];
        if (actuales.some((v) => v.containerPath.replace(/\/+$/, '') === ruta)) return cfg;
        const nombre = nombreVolumenLibre(project.slug, service.slug, new Set(actuales.map((v) => v.name)));
        return { ...cfg, volumes: [...actuales, { name: nombre, containerPath: ruta }] };
      }),
  }));
}

/** Puerto interno distinto del único que declara la imagen, cuando la app no responde. */
function puerto(ctx: Contexto): Arreglo[] {
  const { service, logs, diag } = ctx;
  if (!esConfigurable(service)) return [];
  if (!['healthcheck-failed', 'container-died'].includes(diag.id) && !diag.id.startsWith('app-')) return [];
  const m = /declara EXPOSE ([\d, ]+) y el puerto interno del servicio es (\d+)/.exec(logs);
  if (!m) return [];
  const expuestos = m[1].split(',').map((p) => Number(p.trim())).filter((p) => Number.isInteger(p) && p > 0);
  const actual = service.config.port ?? null;
  // Con varios EXPOSE no se sabe cuál es el de la aplicación: eso lo decide quien la conoce.
  if (expuestos.length !== 1 || actual !== Number(m[2]) || expuestos[0] === actual) return [];
  const nuevo = expuestos[0];
  return [
    {
      propuesta: {
        id: `puerto:${nuevo}`,
        titulo: `Cambiar el puerto interno a ${nuevo}`,
        cambios: [`Puerto interno: de ${actual} a ${nuevo}, el que declara la imagen (EXPOSE).`],
      },
      aplicar: () => actualizarConfig(service.id, (cfg) => ({ ...cfg, port: nuevo, portAuto: undefined }) as GitConfig | ImageConfig),
    },
  ];
}

/**
 * Versión de Node que piden las dependencias (avisos EBADENGINE). Con «>=» o
 * «>» se toma la mayor entre la pedida y la 22 (LTS); con «^20» o «20.x», la
 * pedida tal cual, porque una mayor la incumpliría.
 */
export function versionNodePedida(logs: string): number {
  let elegida = 0;
  for (const m of logs.matchAll(/required:\s*\{\s*node:\s*'([^']+)'/g)) {
    const rango = m[1].trim();
    const mayor = Number(/(\d+)/.exec(rango)?.[1] ?? 0);
    if (!mayor) continue;
    const version = /^\s*>/.test(rango) ? Math.max(mayor, 22) : mayor;
    elegida = Math.max(elegida, version);
  }
  return elegida || 22;
}

function versionNode(ctx: Contexto): Arreglo[] {
  const { service, env, logs, diag } = ctx;
  if (diag.id !== 'build-node-version' || service.type !== 'git') return [];
  // Con Dockerfile la versión la fija su FROM: la variable de Nixpacks no haría nada.
  if (env.NIXPACKS_NODE_VERSION || logs.includes('Construyendo con Dockerfile')) return [];
  const version = String(versionNodePedida(logs));
  return [
    {
      propuesta: {
        id: `node:${version}`,
        titulo: `Construir con Node ${version}`,
        cambios: [`Añadir la variable NIXPACKS_NODE_VERSION=${version} (Nixpacks la usa al construir).`],
      },
      aplicar: () => anadirVariables(service.id, { NIXPACKS_NODE_VERSION: version }),
    },
  ];
}

/** Rama que no existe: se propone la rama por defecto del repositorio, si GitHub la dice. */
async function rama(ctx: Contexto): Promise<Arreglo[]> {
  const { service, project, diag } = ctx;
  if (diag.id !== 'branch-not-found' || service.type !== 'git') return [];
  const cfg = service.config as GitConfig;
  const slug = parseGithubSlug(cfg.repoUrl);
  if (!slug) return [];
  let porDefecto: string | null = null;
  try {
    const token = await resolveGitToken(project, cfg);
    porDefecto = (await getGithubRepo(token, slug.owner, slug.repo))?.defaultBranch ?? null;
  } catch {
    // Sin respuesta de GitHub no se adivina: el diagnóstico ya explica qué revisar.
    return [];
  }
  if (!porDefecto || porDefecto === cfg.branch) return [];
  const nueva = porDefecto;
  return [
    {
      propuesta: {
        id: `rama:${nueva}`,
        titulo: `Desplegar la rama ${nueva}`,
        cambios: [`Rama: de ${cfg.branch} a ${nueva}, la rama principal del repositorio en GitHub.`],
      },
      aplicar: () => actualizarConfig(service.id, (c) => ({ ...(c as GitConfig), branch: nueva })),
    },
  ];
}

async function construir(project: ProjectRow, service: ServiceRow, diag: Diagnosis, logs: string): Promise<Arreglo[]> {
  const ctx: Contexto = { project, service, diag, logs, env: getEnv(service.id) };
  return [...credenciales(ctx), ...volumenes(ctx), ...puerto(ctx), ...versionNode(ctx), ...(await rama(ctx))];
}

/** Arreglos que se pueden aplicar ahora mismo a este fallo. */
export async function proponerArreglos(
  project: ProjectRow,
  service: ServiceRow,
  diag: Diagnosis,
  logs: string,
): Promise<ArregloPropuesto[]> {
  return (await construir(project, service, diag, logs)).map((a) => a.propuesta);
}

/**
 * Aplica los arreglos pedidos que sigan siendo necesarios. Devuelve los que se
 * aplicaron y los ids que ya no procedían (resueltos por otra vía o
 * desconocidos). Sube la revisión de configuración, como cualquier cambio de
 * ajustes o variables, para que el panel avise de que falta desplegar.
 */
export async function aplicarArreglos(
  project: ProjectRow,
  service: ServiceRow,
  diag: Diagnosis,
  logs: string,
  ids: readonly string[],
): Promise<{ aplicados: ArregloPropuesto[]; noDisponibles: string[] }> {
  const disponibles = await construir(project, service, diag, logs);
  const aplicados: ArregloPropuesto[] = [];
  const noDisponibles: string[] = [];
  for (const id of new Set(ids)) {
    const arreglo = disponibles.find((a) => a.propuesta.id === id);
    if (!arreglo) {
      noDisponibles.push(id);
      continue;
    }
    arreglo.aplicar();
    aplicados.push(arreglo.propuesta);
  }
  if (aplicados.length > 0) bumpConfigRev([service.id]);
  return { aplicados, noDisponibles };
}
