/**
 * La tienda online que se monta con el alta (`altaweb.ts`, `tipo = 'tienda'`): base de
 * datos, tienda en el dominio del cliente, su correo y el enlace para crear la contraseña.
 *
 * - Todas las tiendas salen de la misma plantilla (`tienda/`, en skyway-tools). Lo propio
 *   de cada una va en sus variables; el resto lo elige el cliente en el asistente.
 * - El proyecto, los dos servicios y la ampliación de la cuenta se crean en una transacción:
 *   o está todo o no hay nada. Lo de fuera (Docker, Mailway) se mira en cada pasada y solo
 *   se hace lo que falta, así que un corte en cualquier punto se retoma.
 * - `web_at` es «la tienda está montada»: hasta entonces no se dan los registros DNS que
 *   llevan el dominio a ella.
 * - El correo de acceso lo envía la tienda cuando se lo pedimos, con todo comprobado. El
 *   enlace no sale de ella: ni se devuelve, ni se guarda, ni se registra aquí.
 */
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { AltaRow, FalloPaso, REINTENTO_DEL_PANEL, actualizarAlta, buzonesCreados, cobroRetirado, correoCliente, getAlta, recortarNombre, registrarEventoAlta } from './altaweb';
import { auditSystem } from './audit';
import { asegurarClienteCorreo } from './buzonescontratados';
import {
  createProject,
  createService,
  getEnv,
  getMailwayLink,
  getProject,
  getService,
  getWorkspace,
  insertMailwayLink,
  listDeployments,
  listServices,
  negocioGet,
  projectSlugExists,
  setEnv,
  transaction,
  uniqueServiceSlug,
  updateWorkspace,
  writeManagedEnv,
} from './db';
import { nombreVolumenLibre } from './deploy/arreglos';
import { triggerDeploy } from './deploy/deployer';
import { containerName, execInContainer } from './docker/containers';
import { domainClaimError, dominiosConPareja } from './domainguard';
import { checkDomain } from './domains';
import { getInfo, listClientMailboxes } from './mailway';
import { connectServiceMail, ownedSummary, withMailCredentialLock } from './mailconnect';
import { workspaceClientName } from './mailwaycuentas';
import { effectiveQuota, workspaceAllocation, workspacePlan } from './quota';
import { partirDomicilio } from './registrador';
import { webResponde } from './sondaweb';
import { getTemplate } from './templates';
import { DatabaseConfig, GitConfig, ServiceRow, WorkspaceRow } from './types';
import { randomToken, slugify } from './util';

/** De dónde sale la plantilla. Las variables son para probar con una copia. */
const REPO = () => process.env.SKYWAY_TIENDA_REPO || 'https://github.com/NkrowOne/skyway-tools';
const RAMA = () => process.env.SKYWAY_TIENDA_RAMA || 'main';
const CARPETA = 'tienda';
const RUTA_SALUD = '/salud.php';
const FOTOS = '/srv/tienda/wp-content/uploads';

/** De dónde y cómo se construye la tienda. */
const ORIGEN = ['branch', 'rootDir', 'dockerfilePath', 'builder', 'staticSite', 'startCmd', 'buildCmd', 'buildArgs', 'connectorId', 'githubInstallationId'] as const;

/** ¿Es una tienda nuestra y cambia lo que se clona o cómo se construye? Con otro repositorio se retiran las credenciales. */
export function cambiaPlantilla(antes: GitConfig, despues: GitConfig): boolean {
  if (!antes.origenAdmin || antes.repoUrl !== REPO() || despues.repoUrl !== antes.repoUrl) return false;
  return ORIGEN.some((k) => JSON.stringify(antes[k] ?? null) !== JSON.stringify(despues[k] ?? null));
}

/** Límites de cada servicio: con menos de 512 MB, MySQL se queda a medias al arrancar. */
/**
 * La tienda es un tope, no una reserva: con 0,5, quince visitantes a la vez esperaban hasta 8 s por página (y en
 * producción, más); con 2, menos de 1,5 s. Su base de datos no lo nota.
 */
const CPU_TIENDA = 2;
const CPU_DATOS = 0.5;
const MEMORIA_MB = 512;
/** Lo que tiene que quedar libre en el servidor antes de añadir una tienda. */
const MEMORIA_LIBRE_MB = 1536;
/** Despliegues seguidos con fallo antes de que lo mire una persona. */
const FALLOS_SEGUIDOS = 3;
/** Traefik no repite solo un certificado que no pudo obtener: se le da este margen. */
const ESPERA_CERTIFICADO_MS = 10 * 60_000;

/** La base de datos de la tienda, que está en su mismo proyecto. */
const baseDe = (proyectoId: string): ServiceRow | undefined => listServices(proyectoId).find((s) => s.type === 'database' && (s.config as DatabaseConfig).template === 'mysql');

const marcada = (altaId: string, tipo: string): boolean => !!negocioGet('SELECT 1 FROM altas_web_eventos WHERE alta_id = ? AND tipo = ? LIMIT 1', altaId, tipo);

/**
 * ¿La tienda se montó, ya no existe y nadie del equipo ha pedido otra? El cliente puede
 * eliminar sus servicios: montarla otra vez sin más le daría una nueva cada vez que lo haga.
 */
const desaparecida = (altaId: string): boolean =>
  marcada(altaId, 'tienda') &&
  !negocioGet(
    `SELECT 1 FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'reintento_manual' AND mensaje = ?
      AND rowid > (SELECT MAX(rowid) FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'tienda') LIMIT 1`,
    altaId,
    REINTENTO_DEL_PANEL,
    altaId,
  );

/** WordPress quita de un correo lo que no admite, y el enlace de acceso llegaría a otra persona. */
const CORREO_TIENDA = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** Monta lo que falte. La tienda está entera cuando la fila vuelve con `web_at`. */
export async function asegurarTienda(a: AltaRow): Promise<AltaRow> {
  if (a.web_at && a.servicio_id && getService(a.servicio_id)) return a;
  const ws = getWorkspace(a.workspace_id);
  if (!ws) throw new FalloPaso('La cuenta ya no existe.', false);
  if (ws.status !== 'active') throw new FalloPaso('La cuenta está suspendida: la tienda no se monta hasta que vuelva a estar activa.', true);
  // El primer buzón es el remitente de los pedidos.
  const remitente = buzonesCreados(a)[0];
  if (!remitente || !a.dominio) return a;

  let tienda = a.servicio_id ? getService(a.servicio_id) : undefined;
  if (!tienda) {
    if (cobroRetirado(a)) throw new FalloPaso('La factura de la tienda no está cobrada: la tienda no se monta hasta que lo esté.', true);
    if (desaparecida(a.id)) throw new FalloPaso('La tienda se montó y ya no existe. Si se ha eliminado por error, pulsa «Reintentar» para montar otra vacía.', false);
    tienda = crearTienda(a, ws, remitente.email);
    a = getAlta(a.id)!;
  }
  const base = baseDe(tienda.project_id);
  if (!base) throw new FalloPaso('La tienda no tiene su base de datos. Revisa el proyecto antes de continuar.', false);
  // La tienda se crea al arrancar por primera vez: la base de datos y el correo, antes.
  if (!desplegado(base, 'La base de datos')) return a;
  await conectarCorreo(tienda, ws, remitente.id, correoCliente(a) ?? undefined);
  if (!desplegado(tienda, 'La tienda')) return a;
  return transaction(() => {
    registrarEventoAlta(a.id, 'web', `Tienda montada para ${a.dominio}.`);
    return actualizarAlta(a.id, { web_at: Date.now() });
  });
}

/** Si está en marcha. Si no se ha desplegado o ha fallado, lo pide; mientras se despliega, no hace nada. */
function desplegado(servicio: ServiceRow, nombre: string): boolean {
  const ultimos = listDeployments(servicio.id, 20);
  const estado = ultimos[0]?.status;
  if (estado === 'success') return true;
  if (estado && estado !== 'failed' && estado !== 'canceled') return false;
  triggerDeploy(servicio.id, estado ? 'manual' : 'initial');
  if (estado !== 'failed') return false;
  const primero = ultimos.findIndex((d) => d.status !== 'failed');
  const fallos = primero === -1 ? ultimos.length : primero;
  const motivo = ultimos[0].error ? `: ${ultimos[0].error.slice(0, 300).replace(/\.+$/, '')}` : '';
  throw new FalloPaso(`${nombre} no se ha podido desplegar${motivo}.`, fallos % FALLOS_SEGUIDOS !== 0);
}

/** Todo lo que vive en Skyway, de una vez. */
function crearTienda(a: AltaRow, ws: WorkspaceRow, correo: string): ServiceRow {
  const libre = Math.round(os.freemem() / 1_048_576);
  if (libre < MEMORIA_LIBRE_MB) throw new FalloPaso(`El servidor tiene ${libre} MB de memoria libre y una tienda nueva necesita ${MEMORIA_LIBRE_MB} MB.`, true);
  const dueno = correoCliente(a);
  if (!dueno) throw new FalloPaso('No hay un correo del cliente para darle acceso a su tienda.', false);
  if (!CORREO_TIENDA.test(dueno)) throw new FalloPaso('El correo del cliente tiene caracteres que su tienda no admite. Cámbialo por otro en su cuenta y pulsa «Reintentar».', false);
  if (a.proyecto_id && baseDe(a.proyecto_id)) throw new FalloPaso('El proyecto conserva la base de datos de la tienda anterior. Elimínala o recupera la tienda antes de continuar.', false);
  const dominio = a.dominio!;
  try {
    return transaction(() => {
      // Una vez por alta: si se vuelve a montar, el sitio ya se le dio con la primera.
      if (!marcada(a.id, 'tienda')) ampliarCuenta(a.id, ws, a.proyecto_id === null || !getProject(a.proyecto_id));
      let proyecto = a.proyecto_id ? getProject(a.proyecto_id) : undefined;
      if (!proyecto) {
        const raiz = slugify(`tienda-${a.negocio}`).slice(0, 40) || 'tienda';
        // Los volúmenes se llaman como el proyecto y pueden seguir ahí cuando se elimina: con el mismo nombre, una
        // tienda nueva heredaría la base de datos y las fotos de otra, quizá de otro cliente.
        let slug: string;
        do slug = `${raiz}-${randomBytes(3).toString('hex')}`;
        while (projectSlugExists(slug));
        proyecto = createProject(recortarNombre(`Tienda de ${a.negocio}`, 80), slug, ws.name, ws.id);
      }
      // La misma regla que para un cliente: nunca un nombre de Mailway ni uno reservado por el operador.
      const claim = { projectId: proyecto.id, serviceId: null, isAdmin: false };
      const conflicto = domainClaimError([dominio], claim);
      if (conflicto) throw new Error(conflicto);
      const { domains, sinPareja } = dominiosConPareja([dominio], { claim });

      const plantilla = getTemplate('mysql')!;
      // El nombre lo lee el cliente en su Área, entre sus servicios.
      const slugBase = uniqueServiceSlug(proyecto.id, plantilla.label);
      const base = createService(proyecto.id, 'Datos de la tienda', slugBase, 'database', { template: plantilla.key, version: plantilla.defaultVersion, cpus: CPU_DATOS, memoryMb: MEMORIA_MB } as DatabaseConfig);
      setEnv(base.id, plantilla.makeEnv(slugBase));

      const slug = uniqueServiceSlug(proyecto.id, 'Tienda');
      const cfg: GitConfig = {
        repoUrl: REPO(),
        branch: RAMA(),
        rootDir: CARPETA,
        // La plantilla es de Nubimio: se clona con las credenciales del servidor.
        origenAdmin: true,
        port: 80,
        domains,
        dominiosSinPareja: sinPareja.length > 0 ? sinPareja : undefined,
        // Un cambio en la plantilla no reinicia a la vez las tiendas de todos los clientes.
        autoDeploy: false,
        webhookSecret: randomToken(16),
        healthcheckPath: RUTA_SALUD,
        cpus: CPU_TIENDA,
        memoryMb: MEMORIA_MB,
        volumes: [{ name: nombreVolumenLibre(proyecto.slug, slug, new Set()), containerPath: FOTOS }],
      };
      const tienda = createService(proyecto.id, 'Tienda', slug, 'git', cfg);
      const deLaBase = (v: string) => `\${{${base.name}.${v}}}`;
      writeManagedEnv(tienda.id, {
        WORDPRESS_DB_HOST: { value: deLaBase('MYSQL_HOST'), origin: 'mysql.host' },
        WORDPRESS_DB_USER: { value: deLaBase('MYSQL_USER'), origin: 'mysql.user' },
        WORDPRESS_DB_PASSWORD: { value: deLaBase('MYSQL_PASSWORD'), origin: 'mysql.password' },
        WORDPRESS_DB_NAME: { value: deLaBase('MYSQL_DATABASE'), origin: 'mysql.database' },
        SESSION_SECRET: { value: randomBytes(32).toString('hex'), origin: 'generate' },
        ADMIN_PASSWORD: { value: randomBytes(16).toString('hex'), origin: 'generate' },
        OWNER_EMAIL: { value: dueno, origin: 'alta' },
        TIENDA_DATOS: { value: datosTienda(a, ws, correo), origin: 'alta' },
        TIENDA_ACCESO: { value: 'skyway', origin: 'alta' },
      });
      actualizarAlta(a.id, { proyecto_id: proyecto.id, servicio_id: tienda.id, web_at: null, dns_web_at: null });
      registrarEventoAlta(a.id, 'tienda', `Montando la tienda en el proyecto «${proyecto.name}».`);
      return tienda;
    });
  } catch (err) {
    if (err instanceof FalloPaso) throw err;
    // El tope de la cuenta o el dominio: no se arregla esperando.
    throw new FalloPaso((err as Error).message || 'No se ha podido crear la tienda.', false);
  }
}

/**
 * Los datos que ya ha dado el cliente, para no volver a pedírselos: los comprueba en el
 * asistente antes de abrir la tienda. Sin «$»: en una variable, `${{…}}` es una referencia
 * a otro servicio, y el nombre lo escribe él.
 */
export function datosTienda(a: Pick<AltaRow, 'negocio'>, ws: WorkspaceRow, correo: string): string {
  const domicilio = (ws.billing_address ?? '').trim();
  return JSON.stringify({
    nombre: recortarNombre(a.negocio, 80),
    codigoPostal: partirDomicilio(domicilio)?.codigoPostal ?? '',
    contacto: { correo, telefono: (ws.contact_phone ?? '').trim() },
    legal: { titular: ws.name.trim(), nif: (ws.billing_tax_id ?? '').trim(), domicilio },
  }).replace(/\$/g, '\\u0024');
}

/** La tienda va incluida en lo que paga: si no cabe en la cuota de su cuenta, se amplía lo justo. */
function ampliarCuenta(altaId: string, ws: WorkspaceRow, conProyecto: boolean): void {
  const cuota = effectiveQuota(ws, workspacePlan(ws));
  const usado = workspaceAllocation(ws.id);
  const hace = {
    cpu_cores: [cuota.cpuCores, Math.round((usado.cpuCores + CPU_TIENDA + CPU_DATOS) * 100) / 100],
    memory_mb: [cuota.memoryMb, usado.memoryMb + MEMORIA_MB * 2],
    max_projects: [cuota.maxProjects, usado.projects + (conProyecto ? 1 : 0)],
    max_services: [cuota.maxServices, usado.services + 2],
  };
  const cambios = Object.fromEntries(Object.entries(hace).filter(([, [hay, falta]]) => falta > hay).map(([campo, [, falta]]) => [campo, falta]));
  if (Object.keys(cambios).length === 0) return;
  updateWorkspace(ws.id, cambios);
  const detalle = Object.entries(cambios).map(([campo, valor]) => `${campo} ${hace[campo as keyof typeof hace][0]} → ${valor}`).join(', ');
  registrarEventoAlta(altaId, 'cuota', `Ampliada la cuenta para que quepa la tienda: ${detalle}.`);
  auditSystem('alta_tienda_cuota', detalle, { type: 'workspace', id: ws.id });
}

/** Los avisos de pedidos salen por Mailway desde el buzón del cliente. */
async function conectarCorreo(tienda: ServiceRow, ws: WorkspaceRow, buzonId: string, contacto?: string): Promise<void> {
  if (getEnv(tienda.id).MAILWAY_API_KEY) return;
  const proyecto = getProject(tienda.project_id)!;
  const { client } = await asegurarClienteCorreo(ws.id, { name: workspaceClientName(ws), contactEmail: contacto });
  const link = getMailwayLink(proyecto.id) ?? insertMailwayLink({ project_id: proyecto.id, client_id: client.id, client_name: client.name, created_by: null });
  const [info, buzones] = await Promise.all([getInfo(), listClientMailboxes(client.id)]);
  const mailbox = buzones.find((b) => b.id === buzonId);
  if (!mailbox) throw new FalloPaso('El buzón desde el que se envían los avisos de la tienda ya no existe.', false);
  await withMailCredentialLock(tienda.id, async () => connectServiceMail({ project: proyecto, link, summary: await ownedSummary(proyecto, link), service: getService(tienda.id)!, mailbox, mode: 'api', info }));
}

/** ¿Se abre en su dominio? Con el DNS ya correcto, si no hay certificado se vuelve a pedir una vez. */
export async function tiendaResponde(a: AltaRow): Promise<boolean> {
  if (await webResponde(a.dominio!, RUTA_SALUD)) return true;
  // Con dominio propio se montó antes de que el dominio apuntara aquí: el primer certificado no pudo salir.
  const margen = a.modo === 'propio' ? 0 : ESPERA_CERTIFICADO_MS;
  const tienda = a.servicio_id ? getService(a.servicio_id) : undefined;
  if (!tienda || Date.now() - (a.publicando_at ?? a.updated_at) < margen || marcada(a.id, 'certificado')) return false;
  // El certificado es uno para todos sus nombres: hasta que el último apunte aquí, no puede salir.
  const nombres = await Promise.all(((tienda.config as GitConfig).domains ?? []).map((d) => checkDomain(d, { sinCache: true })));
  if (nombres.some((n) => n.status !== 'ok')) return false;
  registrarEventoAlta(a.id, 'certificado', `${a.dominio} ya apunta a este servidor: se vuelve a desplegar la tienda para obtener su certificado.`);
  triggerDeploy(tienda.id, 'manual');
  return false;
}

/** La orden es fija y el enlace se queda en la tienda. Repetida, no envía otro correo. */
const ORDEN_ACCESO = 'runuser -u www-data -- env HOME=/tmp wp --path=/srv/tienda eval-file /srv/montar/acceso.php';

/** Pide a la tienda que envíe al cliente el enlace para crear su contraseña. Una vez. */
export async function enviarAcceso(a: AltaRow): Promise<void> {
  if (marcada(a.id, 'tienda_acceso')) return;
  const tienda = getService(a.servicio_id!);
  const proyecto = tienda && getProject(tienda.project_id);
  if (!tienda || !proyecto) throw new FalloPaso('La tienda ya no existe.', false);
  let codigo: number | null = null;
  try {
    codigo = (await execInContainer(containerName(proyecto, tienda), ORDEN_ACCESO, { timeoutMs: 60_000, maxOutput: 2_000 })).exitCode;
  } catch {
    /* sin Docker o con la tienda reiniciándose: se repite */
  }
  // Sin la salida: no debería llevar el enlace, pero no se comprueba en cada versión de la plantilla.
  if (codigo !== 0) throw new FalloPaso('La tienda no ha podido enviar al cliente su correo de acceso.', true);
  registrarEventoAlta(a.id, 'tienda_acceso', 'Enviado al cliente el enlace para crear la contraseña de su tienda.');
}
