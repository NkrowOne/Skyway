/**
 * Lo que necesitan de la base del panel las copias externas
 * (`scripts/copias/copias.sh`, la orden `skyway copias`), que corren en el host
 * y no dependen de que el panel funcione: qué hay que copiar y, tras restaurar
 * en otro servidor, llevar la IP del servidor anterior a la del nuevo. Las
 * ejecuta el orquestador de las copias como root en el host; quien puede
 * ejecutarlas ya administra la máquina.
 *
 *   docker exec skyway node server/dist/tools/copias.js inventario
 *     → stdout: {"formato":1,"producto":"skyway","version":"…","ajustes":{…},"proyectos":[…]}
 *   docker exec skyway node server/dist/tools/copias.js repuntar --ip-anterior <IPv4> --ip-nueva <IPv4>
 *       [--ipv6-anterior <IPv6>] [--ipv6-nueva <IPv6>|ninguna] [--nombres ninguno] [--aplicar si]
 *     → stdout: {"ok":true,"aplicado":false,"serverIp":{…},"cloudflare":{…},"aMano":[…],"cambio":null}
 *   docker run … node server/dist/tools/copias.js supresiones <ruta de un skyway.db>
 *     → stdout: [{…fila de la tabla supresiones…}, …]
 *   docker run … -e DATA_DIR=/data … node server/dist/tools/copias.js base <fichero de salida>
 *     → stdout: {"bytes":…}
 *   docker run … -e DATA_DIR=<carpeta restaurada> … node server/dist/tools/copias.js documento <DOC…>
 *     → stdout: {"referencia":"DOC…","ficheros":[{"clase":"original","bytes":…,"sha256":"…"}]}
 *   docker exec skyway node server/dist/tools/copias.js repositorio <svc_… | propietario/repositorio>
 *     → stdout: el paquete de git (binario). Código 3 si ese repositorio no se guarda.
 *
 * `inventario` solo lee la base: cada servicio con sus contenedores (réplicas
 * incluidas), sus volúmenes (`serviceVolumeNames`, la misma lista que mide el
 * disco y que borra el borrado del servicio: lo que se añada allí entra solo en
 * las copias), las órdenes de volcado de las bases con copia (las de
 * `backups.ts`, que corren DENTRO del contenedor con las credenciales de su
 * entorno) y la imagen que corre en cada servicio de repositorio (la de su
 * último despliegue correcto). No usa Docker: con el panel parado, el
 * orquestador la lanza con la imagen de Skyway y el volumen de datos, sin el
 * socket.
 *
 * `repuntar` cambia la IP del servidor de Ajustes si era la anterior y, con el
 * token de Ajustes → Cloudflare, el destino de todos los registros que llevaban
 * al servidor anterior (`dnsservidor.ts`: los A y, con `--ipv6-nueva`, los AAAA).
 * Sin `--aplicar si` solo simula y lista lo que cambiaría. Se puede repetir: lo
 * que ya apunta a la dirección nueva no se vuelve a tocar. `--nombres ninguno`
 * cambia solo Ajustes. Trasladar una pieza y deshacer un cambio es de
 * `tools/mudanza.ts`; `cambio` es la referencia con la que se deshace. Lo
 * aplicado queda en la auditoría con el actor «sistema».
 *
 * `supresiones` lee las filas de la tabla `supresiones` de OTRA base (la que
 * había antes de restaurar o la de la copia más reciente), en solo lectura y
 * sin abrir la del panel. Con ellas, la restauración deja
 * `supresiones-tras-restaurar.json` en la carpeta de datos, y el panel vuelve a
 * aplicar al arrancar las supresiones hechas después de la copia restaurada
 * (RGPD 2, criterio de Legal). Una base sin la tabla da `[]`.
 *
 * `base` deja en otro fichero una copia coherente de la base del panel, sin
 * pararlo: es la que sube la copia de cada hora (`scripts/copias/horaria.sh`).
 *
 * `documento` lee un documento guardado (`documentos.ts`) de una carpeta de datos
 * restaurada en un sitio temporal: lo descifra con la clave de la copia y
 * comprueba su huella. Solo da tamaños y huellas, nunca el título ni el
 * contenido. Lo usa el ensayo de restauración (`scripts/copias/ensayo.sh`).
 *
 * `repositorio` descarga entero el repositorio con el que se despliega un
 * servicio, o uno de los que ha añadido la administración, y lo saca como paquete
 * de git (`copiasrepositorios.ts`). Es la única orden que sale a internet además
 * de `repuntar`. Código 3 y el motivo en stderr si no se guarda a propósito.
 *
 * La salida nunca lleva secretos: ni variables, ni tokens, ni la configuración
 * de los servicios (secretos de webhook, argumentos de compilación). Código 1 y
 * el motivo en stderr si algo falla; los avisos van a stderr con el prefijo
 * «Aviso:» y no cambian el código.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { auditSystem } from '../audit';
import { plantillaCopia } from '../backups';
import { cloudflareConfigurado } from '../cloudflareconfig';
import { config } from '../config';
import {
  empaquetarAdicional,
  empaquetarServicio,
  repositorioDe,
  RepositorioNoCopiado,
  repositoriosAdicionales,
} from '../copiasrepositorios';
import {
  getSetting,
  initDb,
  lastSuccessfulDeployment,
  listProjects,
  listServicesForProjects,
  setSetting,
} from '../db';
import { aplicarPlan, planDns, PlanDns } from '../dnsservidor';
import { configuredReplicas, replicaName, serviceVolumeNames } from '../docker/containers';
import { comprobarDocumento } from '../documentos';
import { mismaIpv6 } from '../domains';
import { DatabaseConfig, GitConfig, ImageConfig, ProjectRow, ServiceRow, ServiceType } from '../types';
import { ENTRADA_SALIDA_PROCESO, EntradaSalida, ErrorHerramienta, leerOpciones, mensajeDeError } from './argumentos';
import { direccionesDe, direccionesShape, falloDe, ipsDistintas, OPCIONES_DIRECCIONES } from './direcciones';

const USO = [
  'Uso:',
  '  copias inventario',
  '  copias repuntar --ip-anterior <IPv4> --ip-nueva <IPv4> [--ipv6-nueva <IPv6>|ninguna] [--nombres ninguno] [--aplicar si]',
  '  copias supresiones <ruta de skyway.db>',
  '  copias documento <referencia>',
  '  copias base <fichero de salida>',
  '  copias repositorio <svc_… | propietario/repositorio>',
].join('\n');

/* ------------------------------- Inventario ------------------------------- */

export interface ServicioInventario {
  id: string;
  nombre: string;
  slug: string;
  tipo: ServiceType;
  /** Plantilla y versión de una base de datos; null en los demás tipos. */
  plantilla: string | null;
  versionPlantilla: string | null;
  /** Detenido adrede por una persona (`stopped_at`). */
  detenido: boolean;
  /** Nombres canónicos de sus contenedores, réplicas incluidas. */
  contenedores: string[];
  volumenes: string[];
  /** Órdenes de copia de una base con copia, que corren dentro de su contenedor. */
  volcado: { orden: string; restaurar: string; extension: string } | null;
  /** Servicio de repositorio: su último despliegue correcto con imagen (el que corre). */
  despliegue: { id: string; imagen: string; commit: string | null } | null;
  /** Servicio de repositorio: puerto y ruta de comprobación con los que lo arranca Skyway (ensayo de restauración). */
  puerto: number | null;
  salud: string | null;
  /** Servicio de imagen: la imagen configurada (informativo). */
  imagen: string | null;
  /** Servicio de repositorio: `propietario/repositorio` en GitHub; null en los demás. */
  repositorio: string | null;
}

export interface ProyectoInventario {
  id: string;
  nombre: string;
  slug: string;
  cliente: string | null;
  servicios: ServicioInventario[];
}

export interface InventarioCopias {
  formato: 1;
  producto: 'skyway';
  version: string;
  ajustes: { serverIp: string | null; serverIpv6: string | null; rootDomain: string | null; cloudflare: boolean };
  proyectos: ProyectoInventario[];
  /** Repositorios que no despliega ningún servicio, añadidos en Ajustes → Copias externas. */
  repositorios: string[];
}

function ajuste(clave: string): string | null {
  return getSetting(clave)?.trim() || null;
}

/** Ruta de comprobación que declara el repositorio (railway.json): manda sobre la del servicio, como al desplegar. */
function rutaDeSalud(repoConfig: string | null): string | null {
  try {
    const ruta = (JSON.parse(repoConfig ?? 'null') as { healthcheckPath?: unknown } | null)?.healthcheckPath;
    return typeof ruta === 'string' && ruta ? ruta : null;
  } catch {
    return null;
  }
}

function servicioInventario(project: ProjectRow, service: ServiceRow): ServicioInventario {
  const base = service.type === 'database' ? (service.config as DatabaseConfig) : null;
  const git = service.type === 'git' ? (service.config as GitConfig) : null;
  const copia = plantillaCopia(service);
  const ultimo = service.type === 'git' ? lastSuccessfulDeployment(service.id) : undefined;
  return {
    id: service.id,
    nombre: service.name,
    slug: service.slug,
    tipo: service.type,
    plantilla: base?.template ?? null,
    versionPlantilla: base?.version ?? null,
    detenido: service.stopped_at != null,
    contenedores: Array.from({ length: configuredReplicas(service) }, (_, i) => replicaName(project, service, i + 1)),
    volumenes: serviceVolumeNames(project, service),
    volcado: copia ? { orden: copia.dump, restaurar: copia.restore, extension: copia.ext } : null,
    despliegue: ultimo?.image_tag ? { id: ultimo.id, imagen: ultimo.image_tag, commit: ultimo.commit_sha } : null,
    puerto: git?.port ?? null,
    salud: rutaDeSalud(ultimo?.repo_config ?? null) ?? git?.healthcheckPath ?? null,
    imagen: service.type === 'image' ? (service.config as ImageConfig).image || null : null,
    repositorio: git ? repositorioDe(git) : null,
  };
}

/**
 * Proyectos y servicios tal como los necesitan las copias, sin un solo valor
 * secreto: de cada servicio solo se lee lo que nombra lo que hay que copiar.
 */
export function inventarioCopias(): InventarioCopias {
  const proyectos = listProjects();
  const servicios = listServicesForProjects(proyectos.map((p) => p.id));
  return {
    formato: 1,
    producto: 'skyway',
    version: config.version,
    ajustes: {
      serverIp: ajuste('serverIp'),
      serverIpv6: ajuste('serverIpv6'),
      rootDomain: ajuste('rootDomain'),
      cloudflare: cloudflareConfigurado(),
    },
    proyectos: proyectos.map((p) => ({
      id: p.id,
      nombre: p.name,
      slug: p.slug,
      cliente: p.client ?? null,
      servicios: (servicios.get(p.id) ?? []).map((s) => servicioInventario(p, s)),
    })),
    repositorios: repositoriosAdicionales(),
  };
}

function inventario(argv: readonly string[], io: EntradaSalida): number {
  leerOpciones(argv, []);
  io.out(JSON.stringify(inventarioCopias()));
  return 0;
}

/* -------------------------------- Repuntar -------------------------------- */

const repuntarSchema = z
  .object({
    ...direccionesShape,
    nombres: z
      .literal('ninguno', { errorMap: () => ({ message: 'La opción --nombres solo admite «ninguno», que cambia la IP de Ajustes sin tocar el DNS.' }) })
      .optional(),
    aplicar: z
      .literal('si', { errorMap: () => ({ message: 'La opción --aplicar solo admite «si». Sin ella, la orden solo simula los cambios.' }) })
      .optional(),
  })
  .refine(...ipsDistintas);

/** Un ajuste con la dirección del servidor: solo cambia si era la anterior. Otra distinta la ha puesto alguien a propósito. */
function cambiarAjuste(clave: 'serverIp' | 'serverIpv6', nueva: string | null, esLaAnterior: (v: string) => boolean, aplicar: boolean) {
  const antes = ajuste(clave);
  const cambia = antes !== null && esLaAnterior(antes);
  if (cambia && aplicar) setSetting(clave, nueva);
  return { antes, despues: cambia ? nueva : antes, cambia };
}

async function repuntar(argv: readonly string[], io: EntradaSalida): Promise<number> {
  const opts = repuntarSchema.parse(leerOpciones(argv, [...OPCIONES_DIRECCIONES, 'nombres', 'aplicar']));
  const d = direccionesDe(opts, ajuste('serverIpv6'));
  const aplicar = opts.aplicar === 'si';
  const sinDns = opts.nombres === 'ninguno';
  const avisos: string[] = [];

  // Vacía, la IP se detecta sola y en el servidor nuevo ya saldrá la nueva.
  const serverIp = cambiarAjuste('serverIp', d.ipNueva, (v) => v === d.ipAnterior, aplicar);
  if (serverIp.antes && !serverIp.cambia && serverIp.antes !== d.ipNueva) {
    avisos.push(`La IP del servidor de Ajustes (${serverIp.antes}) no es la anterior: se mantiene.`);
  }
  const serverIpv6 =
    d.ipv6Nueva === null
      ? null
      : cambiarAjuste('serverIpv6', d.ipv6Nueva === 'ninguna' ? null : d.ipv6Nueva, (v) => !!d.ipv6Anterior && mismaIpv6(v, d.ipv6Anterior), aplicar);

  const plan: PlanDns = sinDns ? { configurado: cloudflareConfigurado(), error: null, cambios: [], aMano: [], avisos: [] } : await planDns('todo', d);
  const cambio = aplicar ? await aplicarPlan('todo', d, plan) : null;
  avisos.push(...plan.avisos);
  if (!plan.configurado && !sinDns) {
    avisos.push(
      'No hay ningún token de Cloudflare configurado (Ajustes → Cloudflare): los registros DNS que apuntan a la IP anterior se cambian en su proveedor.',
    );
  } else if (plan.aMano.length > 0) {
    avisos.push(`Se cambian en su proveedor de DNS, porque su zona no está en la cuenta de Cloudflare conectada: ${plan.aMano.map((x) => x.nombre).join(', ')}.`);
  }
  const fallidos = plan.cambios.filter((r) => r.estado === 'error');
  const ok = !plan.error && fallidos.length === 0;

  const cambiaAjustes = serverIp.cambia || !!serverIpv6?.cambia;
  if (aplicar && (cambiaAjustes || plan.cambios.length > 0)) {
    const partes = [`${d.ipAnterior} → ${d.ipNueva}`, cambiaAjustes ? 'IP del servidor de Ajustes cambiada' : 'IP del servidor de Ajustes sin cambios'];
    if (plan.cambios.length > 0) {
      const cambiados = plan.cambios.length - fallidos.length;
      partes.push(`${cambiados} registro(s) cambiado(s) en Cloudflare${fallidos.length > 0 ? `, ${fallidos.length} con error` : ''}`);
    }
    auditSystem('server_ip_repointed', `${partes.join(' · ')}, desde la terminal del servidor`.slice(0, 500), { type: 'system', id: 'server_ip' });
  }

  io.out(
    JSON.stringify({
      ok,
      aplicado: aplicar,
      serverIp,
      ...(serverIpv6 ? { serverIpv6 } : {}),
      cloudflare: {
        configurado: plan.configurado,
        error: plan.error,
        registros: plan.cambios.map((c) => ({
          zona: c.zona,
          nombre: c.nombre,
          tipo: c.tipo,
          accion: c.accion,
          proxied: c.proxied,
          estado: c.estado,
          ...(c.error ? { error: c.error } : {}),
        })),
      },
      aMano: plan.aMano,
      cambio,
    }),
  );
  for (const aviso of avisos) io.err(`Aviso: ${aviso}`);
  if (plan.error) io.err(`Cloudflare: ${plan.error}`);
  for (const c of fallidos) io.err(`Cloudflare: ${falloDe(c)}`);
  return ok ? 0 : 1;
}

/* ------------------------------- Supresiones ------------------------------ */

function supresiones(argv: readonly string[], io: EntradaSalida): number {
  if (argv.length !== 1 || !argv[0]) throw new ErrorHerramienta(USO);
  const ruta = argv[0];
  if (!fs.existsSync(ruta)) {
    io.out('[]');
    return 0;
  }
  // Solo lectura y sin las migraciones de initDb: es otra base (la de antes de
  // restaurar o la de una copia) y no se cambia.
  const db = new Database(ruta, { readonly: true, fileMustExist: true });
  try {
    const hay = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'supresiones'").get();
    io.out(JSON.stringify(hay ? db.prepare('SELECT * FROM supresiones ORDER BY created_at').all() : []));
  } finally {
    db.close();
  }
  return 0;
}

/* ---------------------------------- Base ---------------------------------- */

/**
 * Con la API de copia de SQLite y no con `VACUUM INTO`: conserva el sitio de
 * cada página, así que la copia de la hora siguiente comparte con esta casi
 * todos los bloques y sube mucho menos.
 */
async function base(argv: readonly string[], io: EntradaSalida): Promise<number> {
  const [salida] = argv;
  if (argv.length !== 1 || !salida || salida.startsWith('--')) throw new ErrorHerramienta(USO);
  if (fs.existsSync(salida)) throw new ErrorHerramienta('El fichero de salida ya existe.');
  const origen = new Database(path.join(config.dataDir, 'skyway.db'), { fileMustExist: true });
  try {
    origen.pragma('busy_timeout = 30000');
    // El resto de una sola vez: por partes, un cambio del panel la haría empezar de nuevo.
    await origen.backup(salida, { progress: () => 0x7fffffff });
  } finally {
    origen.close();
  }
  const copia = new Database(salida);
  try {
    // Un solo fichero, sin -wal al lado.
    copia.pragma('journal_mode = DELETE');
    if (copia.pragma('quick_check', { simple: true }) !== 'ok') throw new ErrorHerramienta('La copia de la base no pasa la comprobación.');
  } finally {
    copia.close();
  }
  io.out(JSON.stringify({ bytes: fs.statSync(salida).size }));
  return 0;
}

/* -------------------------------- Documento ------------------------------- */

/** La misma regla que `scripts/copias/ensayo.sh`. */
const RE_REFERENCIA = /^DOC[0-9]{8,12}$/;

async function documento(argv: readonly string[], io: EntradaSalida): Promise<number> {
  const [referencia] = argv;
  if (argv.length !== 1 || !RE_REFERENCIA.test(referencia)) throw new ErrorHerramienta(USO);
  io.out(JSON.stringify({ referencia, ficheros: await comprobarDocumento(referencia) }));
  return 0;
}

/* ------------------------------- Repositorio ------------------------------ */

/** Código de salida cuando el repositorio no se guarda a propósito: para la copia no es un fallo. */
const NO_SE_GUARDA = 3;

async function repositorio(argv: readonly string[], io: EntradaSalida): Promise<number> {
  const [cual] = argv;
  if (argv.length !== 1 || !cual || cual.startsWith('-')) throw new ErrorHerramienta(USO);
  try {
    await (/^svc_[0-9a-f]{16}$/.test(cual) ? empaquetarServicio(cual) : empaquetarAdicional(cual));
    return 0;
  } catch (err) {
    if (!(err instanceof RepositorioNoCopiado)) throw err;
    io.err(err.message);
    return NO_SE_GUARDA;
  }
}

/* --------------------------------- Entrada -------------------------------- */

/** Ejecuta la herramienta y devuelve el código de salida. La base de datos ya debe estar abierta. */
export async function ejecutarCopias(argv: readonly string[], io: EntradaSalida): Promise<number> {
  const [orden, ...resto] = argv;
  try {
    if (orden === 'inventario') return inventario(resto, io);
    if (orden === 'repuntar') return await repuntar(resto, io);
    if (orden === 'supresiones') return supresiones(resto, io);
    if (orden === 'documento') return await documento(resto, io);
    if (orden === 'base') return await base(resto, io);
    if (orden === 'repositorio') return await repositorio(resto, io);
    throw new ErrorHerramienta(USO);
  } catch (err) {
    io.err(mensajeDeError(err));
    return 1;
  }
}

if (require.main === module) {
  // `supresiones` lee otra base y `base` copia la del panel tal como está: sin migraciones.
  if (!['supresiones', 'base'].includes(process.argv[2])) initDb();
  void ejecutarCopias(process.argv.slice(2), ENTRADA_SALIDA_PROCESO).then((code) => process.exit(code));
}
