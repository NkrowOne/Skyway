/**
 * Llevar un proyecto a otro Skyway: lo que hay en la base de datos.
 *
 * `exportarProyecto` reúne el proyecto con sus servicios, sus variables, su
 * versión en marcha y lo que necesita para seguir desplegando; `importarProyecto`
 * lo guarda en el panel de destino. Los volúmenes, las imágenes y el contenido
 * de las webs los lleva la copia externa (`scripts/copias/mudanza.sh`), que es
 * quien une las dos mitades. Guía: `docs/MUDANZA.md`.
 *
 * - Conserva los identificadores y los slugs: los volúmenes, los contenedores,
 *   las imágenes y la copia externa se nombran con ellos.
 * - El resultado lleva secretos en claro, porque cada servidor cifra con sus
 *   propias claves: va de un proceso al otro por una tubería y nunca a un fichero.
 * - Importar dos veces el mismo proyecto lo pone al día, no lo duplica: así se
 *   prepara con antelación y así vuelve al servidor del que salió.
 * - El proyecto llega marcado como «en otro servidor» (`enotroservidor.ts`): nada
 *   suyo arranca hasta `abrirProyecto`.
 *
 * No viaja lo que es del negocio o de este servidor: la cuenta del cliente, la
 * facturación, las claves de IA, el vínculo con Mailway, las métricas, las
 * visitas y el historial.
 */
import { z } from 'zod';
import { AJUSTES_SECRETOS, AjusteSecreto, guardarSecreto, leerSecreto } from './ajustessecretos';
import { auditSystem } from './audit';
import { getPortalSettings } from './brandmail';
import { config } from './config';
import {
  nombreDockerOcupado,
  activeDeploymentIdsForServices,
  createProject,
  createService,
  findServiceIdByDomain,
  getDeployment,
  getEnv,
  getOpenDomainMigration,
  getProject,
  getProjectAiKey,
  getProjectVars,
  getService,
  getSetting,
  getWorkspace,
  insertDomainRedirects,
  lastSuccessfulDeployment,
  listDomainRedirects,
  listGithubConnectors,
  listGithubInstallationsForProject,
  listProjects,
  listServices,
  listSubscriptions,
  listWorkspaceUsers,
  negocioAll,
  negocioGet,
  negocioRun,
  projectSlugExists,
  setEnv,
  setProjectStatusNotice,
  setProjectStatusPage,
  setProjectVars,
  setServiceStopped,
  setSetting,
  transaction,
  updateService,
  workspaceHasInvoices,
} from './db';
import type { Pieza } from './dnsservidor';
import { domainClaimError } from './domainguard';
import { enOtroServidor, marcarEnOtroServidor, quitarEnOtroServidor } from './enotroservidor';
import { AJUSTES_GITHUB_APP } from './github/app';
import { esCuentaDeCliente, finDeContrato } from './legal';
import { mailwayProject, publicBaseConflict, readMailwayConfig } from './mailway';
import { applyProjectAiEnv } from './projectai';
import { skywayPublicUrl } from './sso';
import type { GitConfig, ImageConfig, ProjectRow, ServiceConfig, ServiceRow, WorkspaceRow } from './types';
import { now } from './util';
import { mideVisitas } from './visitasregla';

/** Un motivo por el que el proyecto no se puede exportar, importar o abrir. */
export class ErrorTraslado extends Error {}

/* ------------------------------- Formato ------------------------------- */

const textoONulo = z.string().nullable();
const variables = z.record(z.string(), z.string());

const despliegueSchema = z.object({
  id: z.string().regex(/^dep_[a-z0-9]+$/),
  commit_sha: textoONulo,
  commit_msg: textoONulo,
  image_tag: z.string(),
  build_key: textoONulo,
  repo_config: textoONulo,
  build_vars: textoONulo,
  created_at: z.number(),
  finished_at: z.number().nullable(),
});

const servicioSchema = z.object({
  id: z.string().regex(/^svc_[a-z0-9]+$/),
  nombre: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9-]+$/),
  tipo: z.enum(['git', 'database', 'image']),
  config: z.record(z.string(), z.unknown()),
  creado: z.number(),
  /** Detenido por una persona: en el destino tampoco se arranca. */
  detenido: z.boolean(),
  variables,
  /** Versión en marcha de un servicio de repositorio. */
  despliegue: despliegueSchema.nullable(),
  /** Credenciales con las que se sube el contenido de una web estática (la contraseña, solo su hash). */
  acceso: z.object({ username: z.string(), secret_hash: z.string(), created_at: z.number(), created_by: textoONulo }).nullable(),
});

const paqueteSchema = z.object({
  formato: z.literal(1, { error: () => ({ message: 'El proyecto viene de una versión de Skyway que este servidor no reconoce. Actualiza Skyway aquí y repite la orden.' }) }),
  producto: z.literal('skyway-proyecto'),
  version: z.string(),
  proyecto: z.object({
    id: z.string().regex(/^prj_[a-z0-9]+$/),
    nombre: z.string().min(1),
    slug: z.string().regex(/^[a-z0-9-]+$/),
    creado: z.number(),
    estadoPublico: z.object({ activo: z.boolean(), token: textoONulo, aviso: textoONulo }),
  }),
  variables,
  servicios: z.array(servicioSchema),
  conectores: z.array(
    z.object({ id: z.string(), name: z.string(), token: z.string(), gh_login: z.string(), token_type: z.string(), created_by: z.string(), created_at: z.number() }),
  ),
  /** Instalaciones de la GitHub App que ve el proyecto: sin ninguna credencial, solo su número. */
  instalaciones: z.array(
    z.object({
      id: z.string(), installation_id: z.number(), account_login: z.string(), account_type: z.string(), repo_selection: z.string(),
      propia: z.boolean(), created_by: z.string(), created_at: z.number(),
    }),
  ),
  redirecciones: z.array(z.object({ host: z.string(), to_host: z.string(), permanent_from: z.number() })),
  /** Ajustes del servidor que el proyecto necesita para desplegar y avisar. */
  ajustes: z.record(z.string(), z.string()),
  /** Lo que no puede funcionar igual en otro servidor. */
  avisos: z.array(z.string()),
});
export type PaqueteProyecto = z.infer<typeof paqueteSchema>;

/**
 * Ajustes del servidor que viajan con el proyecto, y solo si el destino no los
 * tiene: con ellos sigue desplegando y avisando sin escribirlos otra vez. Lista
 * cerrada: nunca los del negocio (cobros, banco, registradores, IA, correo).
 *
 * Van por grupos completos y la primera clave dice si el destino ya tiene el
 * suyo: mezclar el identificador de una GitHub App con la clave de otra, o el bot
 * de un servidor con el chat del otro, no serviría a ninguno.
 */
const GRUPOS_DE_AJUSTES: { nombre: string; claves: string[] }[] = [
  // Sin él, Skyway publica las webs solo por HTTP.
  { nombre: 'correo de los certificados HTTPS', claves: ['letsencryptEmail'] },
  { nombre: 'token de GitHub', claves: ['githubToken'] },
  { nombre: 'GitHub App', claves: AJUSTES_GITHUB_APP },
  { nombre: 'token de Cloudflare', claves: ['cloudflare.token'] },
  { nombre: 'avisos por webhook', claves: ['alertWebhookUrl'] },
  { nombre: 'avisos por Discord', claves: ['alertDiscordUrl'] },
  { nombre: 'avisos por Telegram', claves: ['alertTelegramToken', 'alertTelegramChat'] },
];

const esSecreto = (clave: string): clave is AjusteSecreto => (AJUSTES_SECRETOS as readonly string[]).includes(clave);

function ajustesParaTrasladar(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const clave of GRUPOS_DE_AJUSTES.flatMap((g) => g.claves)) {
    const valor = esSecreto(clave) ? leerSecreto(clave) : getSetting(clave);
    if (valor) out[clave] = valor;
  }
  return out;
}

/** Guarda los grupos que faltan aquí y devuelve sus nombres. */
function completarAjustes(recibidos: Record<string, string>): string[] {
  const traidos: string[] = [];
  for (const { nombre, claves } of GRUPOS_DE_AJUSTES) {
    if (!recibidos[claves[0]] || getSetting(claves[0])) continue;
    for (const clave of claves) {
      const valor = recibidos[clave] ?? null;
      if (esSecreto(clave)) guardarSecreto(clave, valor);
      else setSetting(clave, valor);
    }
    traidos.push(nombre);
  }
  return traidos;
}

/* ------------------------------- Exportar ------------------------------ */

/** El proyecto de una pieza: el que se nombra o, con `correo`, el del panel de Mailway. */
export function proyectoDePieza(pieza: Pieza): ProjectRow {
  const correo = mailwayProject();
  if (pieza === 'correo') {
    if (!correo) throw new ErrorTraslado('En este servidor no hay ningún proyecto con el panel de Mailway.');
    return correo;
  }
  if (!pieza.startsWith('proyecto:')) throw new ErrorTraslado('Indica un solo proyecto («proyecto:<slug>») o «correo».');
  const slug = pieza.slice('proyecto:'.length);
  const proyecto = listProjects().find((p) => p.slug === slug);
  if (!proyecto) throw new ErrorTraslado(`No existe ningún proyecto «${slug}» en este servidor.`);
  if (correo?.id === proyecto.id) throw new ErrorTraslado('Es el proyecto del correo: se traslada con la pieza «correo», con sus buzones y sus claves.');
  return proyecto;
}

/** Con el correo en otro servidor, este Skyway solo lo encuentra por su URL pública. */
export function comprobarCorreoTrasladable(): void {
  const cfg = readMailwayConfig();
  if (!cfg.baseUrl || publicBaseConflict(cfg)) {
    throw new ErrorTraslado('Falta la URL pública del panel de Mailway en Ajustes → Correo (Mailway): con el correo en otro servidor, este Skyway solo lo encuentra por ella.');
  }
}

function exportarServicio(s: ServiceRow, marcaDeOrigen: ReadonlySet<string>): z.infer<typeof servicioSchema> {
  const env = getEnv(s.id);
  // La IA del proyecto se resuelve al desplegar con una clave que se queda en el
  // servidor de origen: viaja como variables propias, que siguen valiendo.
  if (s.type !== 'database') applyProjectAiEnv(env, s.project_id);
  const ultimo = s.type === 'git' ? lastSuccessfulDeployment(s.id) : undefined;
  const d = ultimo && getDeployment(ultimo.id);
  const acceso = negocioGet<{ username: string; secret_hash: string; created_at: number; created_by: string | null }>(
    'SELECT username, secret_hash, created_at, created_by FROM site_access WHERE service_id = ?',
    s.id,
  );
  return {
    id: s.id,
    nombre: s.name,
    slug: s.slug,
    tipo: s.type,
    config: s.config as unknown as Record<string, unknown>,
    creado: s.created_at,
    detenido: s.stopped_at != null && !marcaDeOrigen.has(s.id),
    variables: env,
    despliegue: d?.image_tag
      ? {
          id: d.id,
          commit_sha: d.commit_sha,
          commit_msg: d.commit_msg,
          image_tag: d.image_tag,
          build_key: d.build_key,
          repo_config: d.repo_config,
          build_vars: d.build_vars ?? null,
          created_at: d.created_at,
          finished_at: d.finished_at,
        }
      : null,
    acceso: acceso ?? null,
  };
}

/** Lo que une el proyecto con otros de este servidor o con el negocio y no funciona igual desde otro. */
export function avisosDeTraslado(project: ProjectRow): string[] {
  const avisos: string[] = [];
  const compartidos = negocioAll<{ servicio: string; propio: number; otro: string }>(
    `SELECT s.name AS servicio, s.project_id = ? AS propio, p.name AS otro
       FROM service_shares c JOIN services s ON s.id = c.service_id
       JOIN projects p ON p.id = CASE WHEN s.project_id = ? THEN c.project_id ELSE s.project_id END
      WHERE s.project_id = ? OR c.project_id = ?`,
    project.id, project.id, project.id, project.id,
  );
  for (const c of compartidos) {
    avisos.push(
      c.propio
        ? `«${c.servicio}» está compartido con el proyecto «${c.otro}», que dejará de llegar a él por la red interna.`
        : `Utiliza «${c.servicio}», del proyecto «${c.otro}», por la red interna de este servidor: en otro no lo encontrará.`,
    );
  }
  const conResenas = negocioAll<{ name: string }>('SELECT s.name FROM resenas_google r JOIN services s ON s.id = r.service_id WHERE s.project_id = ?', project.id);
  for (const { name } of conResenas) {
    avisos.push(`«${name}» muestra las reseñas de Google, que dependen de este panel: en el otro servidor dejarán de verse hasta que se elija allí la ficha del negocio.`);
  }
  // Los agentes trabajan con la clave del Skyway principal, que solo llega a lo que tiene él.
  const servicios = listServices(project.id);
  const { publicUrl } = getPortalSettings();
  const web = publicUrl ? findServiceIdByDomain(new URL(publicUrl).hostname) : undefined;
  if (servicios.some((s) => s.id === web)) {
    avisos.push('Es la web de Nubimio: los agentes no podrán publicar en ella los vídeos de redes. Es mejor dejarla en este servidor.');
  }
  if (servicios.some((s) => s.slug.startsWith('maqueta-'))) {
    avisos.push('Contiene las webs de muestra: los agentes no podrán publicarlas ni actualizarlas. Es mejor dejarlas en este servidor.');
  }
  const conVisitas = servicios.filter(mideVisitas).map((s) => `«${s.name}»`);
  if (conVisitas.length) {
    avisos.push(`Las visitas de ${new Intl.ListFormat('es').format(conVisitas)} se contarán en el otro servidor y dejarán de verse en el panel de Nubimio.`);
  }
  return avisos;
}

/** La cuenta que agrupa lo nuestro: sin plan, personas, contrato, suscripciones ni facturas. Con cualquiera de ellos, puede ser de un cliente. */
const esCuentaInterna = (ws: WorkspaceRow): boolean =>
  !ws.plan_id && !listWorkspaceUsers(ws.id).length && !esCuentaDeCliente(ws.id) && !finDeContrato(ws.id) && !listSubscriptions(ws.id).length && !workspaceHasInvoices(ws.id);

/**
 * Lo que impide trasladar un proyecto suelto.
 *
 * La baja, el impago y la supresión de los datos de un cliente solo actúan en
 * este servidor: su web seguiría en marcha en el otro. Hasta que ese control
 * llegue allí, lo de un cliente solo se mueve con el servidor entero.
 *
 * Un cambio de dominio reparte su estado entre este panel, Traefik y Mailway: no
 * se puede llevar a medias.
 */
export function comprobarProyectoTrasladable(project: ProjectRow): void {
  const cuenta = project.workspace_id ? getWorkspace(project.workspace_id) : undefined;
  if (cuenta && !esCuentaInterna(cuenta)) {
    throw new ErrorTraslado(
      `Está en la cuenta «${cuenta.name}». Lo de un cliente solo se traslada con el servidor entero: su baja, sus pagos y la eliminación de sus datos se gestionan aquí y no llegan a otro servidor.`,
    );
  }
  const cambio = getOpenDomainMigration(project.id);
  if (!cambio) return;
  throw new ErrorTraslado(`Tiene un cambio de dominio sin terminar (${cambio.from_domain} → ${cambio.to_domain}): termínalo o cancélalo antes de trasladar el proyecto.`);
}

export function exportarProyecto(project: ProjectRow): PaqueteProyecto {
  comprobarProyectoTrasladable(project);
  if (getProjectAiKey(project.id) && !skywayPublicUrl()) {
    throw new ErrorTraslado('El proyecto utiliza la IA de Nubimio y no se conoce la dirección pública del panel: indícala en Área de clientes → Conexión con la web pública.');
  }
  const enMarcha = new Set(enOtroServidor(project.id)?.enMarcha ?? []);
  return {
    formato: 1,
    producto: 'skyway-proyecto',
    version: config.version,
    proyecto: {
      id: project.id,
      nombre: project.name,
      slug: project.slug,
      creado: project.created_at,
      estadoPublico: { activo: project.status_enabled === 1, token: project.status_token, aviso: project.status_notice },
    },
    variables: getProjectVars(project.id),
    servicios: listServices(project.id).map((s) => exportarServicio(s, enMarcha)),
    conectores: listGithubConnectors(project.id).map(({ id, name, token, gh_login, token_type, created_by, created_at }) => ({
      id, name, token, gh_login, token_type, created_by, created_at,
    })),
    redirecciones: listDomainRedirects()
      .filter((r) => r.project_id === project.id)
      .map(({ host, to_host, permanent_from }) => ({ host, to_host, permanent_from })),
    instalaciones: listGithubInstallationsForProject(project.id).map(
      ({ id, installation_id, account_login, account_type, repo_selection, project_id, created_by, created_at }) => ({
        id, installation_id, account_login, account_type, repo_selection, propia: project_id !== null, created_by, created_at,
      }),
    ),
    ajustes: ajustesParaTrasladar(),
    avisos: avisosDeTraslado(project),
  };
}

/* ------------------------------- Importar ------------------------------ */

export interface ServicioImportado {
  id: string;
  nombre: string;
  slug: string;
  tipo: ServiceRow['type'];
  detenido: boolean;
  /** Web estática subida a Skyway: su contenido está en la carpeta de datos, no en un volumen. */
  estatica: boolean;
  /** Despliegue e imagen con los que vuelve un servicio de repositorio. */
  despliegue: { id: string; imagen: string } | null;
}

export interface ProyectoImportado {
  proyecto: { id: string; nombre: string; slug: string };
  nuevo: boolean;
  servicios: ServicioImportado[];
  /** Nombres de los ajustes que faltaban aquí y se han traído. */
  ajustes: string[];
  avisos: string[];
}

/** Puerto del servidor que ya publica otro servicio de aquí: dos no pueden abrir el mismo. */
function puertoOcupado(puerto: unknown, serviceId: string): string | null {
  if (typeof puerto !== 'number') return null;
  const otro = negocioAll<{ id: string; name: string; config: string }>('SELECT id, name, config FROM services').find(
    (s) => s.id !== serviceId && (JSON.parse(s.config) as { hostPort?: number | null }).hostPort === puerto,
  );
  return otro?.name ?? null;
}

/** La configuración tal como vale aquí. */
function configDeAqui(s: PaqueteProyecto['servicios'][number]): ServiceConfig {
  const cfg = { ...s.config } as Record<string, unknown>;
  // Una conexión de GitHub que este servidor no tiene: se clona con la que vea el repositorio.
  if (cfg.githubInstallationId && !negocioGet('SELECT 1 FROM github_installations WHERE id = ?', cfg.githubInstallationId)) {
    cfg.githubInstallationId = null;
  }
  // `createService` activa las visitas de toda web nueva: esta ya decidió.
  if (s.tipo !== 'database' && cfg.visitas === undefined) cfg.visitas = false;
  return cfg as unknown as ServiceConfig;
}

function comprobarServicio(projectId: string, s: PaqueteProyecto['servicios'][number]): void {
  const actual = getService(s.id);
  if (actual && actual.project_id !== projectId) throw new ErrorTraslado(`El servicio «${s.nombre}» ya existe aquí en otro proyecto.`);
  if (!actual && nombreDockerOcupado(projectId, s.slug)) {
    throw new ErrorTraslado(`«${s.nombre}» tendría aquí el mismo nombre en Docker que otro servicio: cambia el nombre de uno de los dos.`);
  }
  const dominios = (s.config as { domains?: unknown }).domains;
  const conflicto = domainClaimError(Array.isArray(dominios) ? dominios.filter((d): d is string => typeof d === 'string') : [], {
    projectId,
    serviceId: s.id,
    isAdmin: true,
  });
  if (conflicto) throw new ErrorTraslado(conflicto);
  const ocupado = puertoOcupado((s.config as { hostPort?: unknown }).hostPort, s.id);
  if (ocupado) throw new ErrorTraslado(`El puerto ${(s.config as { hostPort: number }).hostPort} de «${s.nombre}» ya lo utiliza aquí «${ocupado}». Cámbialo en uno de los dos.`);
}

function importarServicio(projectId: string, s: PaqueteProyecto['servicios'][number]): ServicioImportado {
  const cfg = configDeAqui(s);
  if (getService(s.id)) {
    updateService(s.id, s.nombre, cfg);
    negocioRun('UPDATE services SET slug = ?, type = ? WHERE id = ?', s.slug, s.tipo, s.id);
  } else {
    createService(projectId, s.nombre, s.slug, s.tipo, cfg, { id: s.id, created_at: s.creado });
  }
  setEnv(s.id, s.variables);
  // Llega parado; al abrir el proyecto se despliega lo que no estuviera detenido.
  setServiceStopped(s.id, true);
  const d = s.despliegue;
  if (d) {
    negocioRun(
      `INSERT OR IGNORE INTO deployments
         (id, service_id, status, trigger, commit_sha, commit_msg, image_tag, build_key, repo_config, build_vars, force_build, created_at, finished_at)
       VALUES (?, ?, 'success', 'traslado', ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      d.id, s.id, d.commit_sha, d.commit_msg, d.image_tag, d.build_key, d.repo_config, d.build_vars, d.created_at, d.finished_at,
    );
  }
  if (s.acceso) {
    if (negocioGet('SELECT 1 FROM site_access WHERE username = ? AND service_id <> ?', s.acceso.username, s.id)) {
      throw new ErrorTraslado(`El usuario de subida de «${s.nombre}» ya lo utiliza otra web de este servidor.`);
    }
    negocioRun(
      `INSERT INTO site_access (service_id, username, secret_hash, created_at, created_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(service_id) DO UPDATE SET username = excluded.username, secret_hash = excluded.secret_hash`,
      s.id, s.acceso.username, s.acceso.secret_hash, s.acceso.created_at, s.acceso.created_by,
    );
  }
  return {
    id: s.id,
    nombre: s.nombre,
    slug: s.slug,
    tipo: s.tipo,
    detenido: s.detenido,
    estatica: s.tipo === 'image' && !!(cfg as ImageConfig).staticSite,
    despliegue: d ? { id: d.id, imagen: d.image_tag } : null,
  };
}

export function importarProyecto(entrada: unknown): ProyectoImportado {
  const p = paqueteSchema.parse(entrada);
  const { id, nombre, slug } = p.proyecto;
  return transaction(() => {
    const actual = getProject(id);
    const marca = enOtroServidor(id);
    if (actual && !marca) {
      throw new ErrorTraslado(`El proyecto «${actual.name}» está en marcha en este servidor: no se sustituye por el que llega.`);
    }
    if (!actual && projectSlugExists(slug)) {
      throw new ErrorTraslado(`Este servidor ya tiene otro proyecto con el identificador «${slug}»: cámbiale el nombre a uno de los dos.`);
    }
    // La marca, lo primero: nada de lo que se guarda después puede arrancar.
    marcarEnOtroServidor(id, marca ?? { servidor: null, desde: now(), enMarcha: [] });
    if (!actual) createProject(nombre, slug, null, null, { id, created_at: p.proyecto.creado });
    else negocioRun('UPDATE projects SET name = ? WHERE id = ?', nombre, id);
    setProjectStatusPage(id, p.proyecto.estadoPublico.activo, p.proyecto.estadoPublico.token);
    setProjectStatusNotice(id, p.proyecto.estadoPublico.aviso);
    setProjectVars(id, p.variables);

    // Las credenciales de GitHub, antes que los servicios que las nombran.
    const ajustes = completarAjustes(p.ajustes);
    if (p.ajustes.githubAppId && getSetting('githubAppId') === p.ajustes.githubAppId) {
      for (const i of p.instalaciones) {
        negocioRun(
          `INSERT OR IGNORE INTO github_installations
             (id, installation_id, account_login, account_type, repo_selection, project_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          i.id, i.installation_id, i.account_login, i.account_type, i.repo_selection, i.propia ? id : null, i.created_by, i.created_at,
        );
      }
    }
    for (const c of p.conectores) {
      negocioRun(
        `INSERT INTO github_connectors (id, project_id, name, token, gh_login, token_type, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, token = excluded.token, gh_login = excluded.gh_login, token_type = excluded.token_type`,
        c.id, id, c.name, c.token, c.gh_login, c.token_type, c.created_by, c.created_at,
      );
    }
    for (const s of p.servicios) comprobarServicio(id, s);
    const servicios = p.servicios.map((s) => importarServicio(id, s));
    negocioRun('DELETE FROM domain_redirects WHERE project_id = ?', id);
    const ajenas = insertDomainRedirects(p.redirecciones.map((r) => ({ ...r, project_id: id, migration_id: null })));

    const llegan = new Set(p.servicios.map((s) => s.id));
    const avisos = [...p.avisos, ...ajenas.map((host) => `La redirección de ${host} no se ha creado: aquí es de otro proyecto.`)];
    for (const s of listServices(id)) {
      if (!llegan.has(s.id)) avisos.push(`«${s.name}» sigue en este servidor, detenido: ya no existe en el de origen.`);
    }
    for (const s of p.servicios) {
      if (s.tipo === 'git' && !s.despliegue) avisos.push(`«${s.nombre}» no tiene ninguna versión guardada: se compilará desde su repositorio (${(s.config as unknown as GitConfig).repoUrl}).`);
    }
    auditSystem('project_moved_in', `${nombre} · ${servicios.length} servicio(s)${ajustes.length > 0 ? ` · ajustes: ${ajustes.join(', ')}` : ''}`, { type: 'project', id });
    return { proyecto: { id, nombre, slug }, nuevo: !actual, servicios, ajustes, avisos };
  });
}

/* --------------------------- Cerrar y abrir ---------------------------- */

export interface ServicioDelProyecto {
  id: string;
  nombre: string;
  tipo: ServiceRow['type'];
  /** Tenía un despliegue sin terminar, que se corta con la parada. */
  desplegando?: true;
}

const deServicio = (s: ServiceRow): ServicioDelProyecto => ({ id: s.id, nombre: s.name, tipo: s.type });

/**
 * Cierra el proyecto en este servidor porque pasa a atenderlo otro. Devuelve los
 * servicios que hay que detener, también los que solo tienen un despliegue sin
 * terminar. Repetirlo no pierde cuáles estaban en marcha.
 */
export function cerrarProyecto(project: ProjectRow, servidor: string | null): ServicioDelProyecto[] {
  const previa = enOtroServidor(project.id);
  const servicios = listServices(project.id);
  const activos = servicios.filter((s) => !s.stopped_at || previa?.enMarcha.includes(s.id));
  marcarEnOtroServidor(project.id, { servidor, desde: previa?.desde ?? now(), enMarcha: activos.map((s) => s.id) });
  if (!previa) auditSystem('project_moved_out', `${project.name}${servidor ? ` → ${servidor}` : ''}`, { type: 'project', id: project.id });
  // Con la marca ya puesta: uno que llegue ahora nace anulado.
  return servicios.flatMap((s) => {
    const desplegando = activeDeploymentIdsForServices([s.id]).length > 0;
    return desplegando || activos.includes(s) ? [{ ...deServicio(s), ...(desplegando && { desplegando }) }] : [];
  });
}

/** Los servicios con un despliegue sin terminar: con uno en marcha no se puede cerrar el servidor entero. */
export const desplieguesEnCurso = (): string[] =>
  listProjects().flatMap((p) =>
    listServices(p.id)
      .filter((s) => activeDeploymentIdsForServices([s.id]).length > 0)
      .map((s) => `«${s.name}» (${p.name})`),
  );

/** El proyecto pasa a atenderse aquí. Devuelve los servicios que estaban en marcha cuando se cerró. */
export function abrirProyecto(project: ProjectRow): ServicioDelProyecto[] {
  const marca = enOtroServidor(project.id);
  quitarEnOtroServidor(project.id);
  if (marca) auditSystem('project_reopened', project.name, { type: 'project', id: project.id });
  return listServices(project.id).filter((s) => marca?.enMarcha.includes(s.id)).map(deServicio);
}
