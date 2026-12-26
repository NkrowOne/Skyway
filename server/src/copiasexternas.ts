import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { fireAlert } from './alerts';
import { config } from './config';
import { getSetting, resolveAlertsByDedupe, setSetting } from './db';
import { evaluarCoberturaCopias, RESTAURACION_ATRASADA_MS } from './copiascobertura';
import {
  campo,
  dejarPeticion,
  fecha,
  leerJson,
  Lectura,
  listarPeticiones,
  listaValida,
  numero,
  PeticionDejada,
  texto,
  textos,
} from './peticioneshost';

/**
 * Copias externas: la copia cifrada en S3 de Skyway, sus proyectos y Mailway
 * que hace el servidor con `skyway copias` (`scripts/copias/copias.sh`).
 *
 * El panel no ejecuta nada en el host. El host (root) escribe su estado en
 * `<DATA_DIR>/copias/` con escritura atómica y el panel solo lo LEE
 * (`estado.json`, `ejecuciones.json`, `kit.json` y `kits/*.zip`). Lo único que
 * ESCRIBE son peticiones en `copias/peticiones/`, que atiende una unidad de
 * systemd del host con su propia lista blanca; además retira el kit cuando el
 * administrador lo elimina. Así, quien controle el panel no gana con ello una
 * forma de ejecutar órdenes como root en el servidor.
 *
 * Los ficheros del host se leen con tolerancia: uno ausente, roto o de otra
 * versión devuelve null, y un campo con un tipo inesperado queda en null sin
 * invalidar el resto. Una página de Ajustes caída por un fichero a medio
 * escribir dejaría al administrador sin saber si tiene copias.
 */

/** Identificador de ejecución: la hora UTC de la copia (`AAAAMMDD-HHMMSS`). */
export const RE_EJECUCION = /^[0-9]{8}-[0-9]{6}$/;
/**
 * Nombre del zip del kit. Sin puntos ni barras fuera de `.zip`: el nombre
 * llega de un fichero y acaba en una ruta del disco y en Content-Disposition.
 */
export const RE_FICHERO_KIT = /^kit-[0-9]{8}-[0-9]{6}-[a-z0-9_-]{1,80}\.zip$/;
export const RE_PROYECTO = /^prj_[0-9a-f]{16}$/;
/** Dirección de un buzón propio, en minúsculas (la misma regla que `scripts/copias/ensayo.sh`). */
export const RE_BUZON = /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9][a-z0-9.-]{1,189}$/;
/** Servicio con imagen propia: una web o una aplicación. */
export const RE_WEB = /^svc_[0-9a-f]{16}$/;
/** Referencia de un documento guardado (la misma regla que `scripts/copias/ensayo.sh`). */
export const RE_DOCUMENTO = /^DOC[0-9]{8,12}$/;
/** Slug de proyecto: va dentro de las órdenes de restaurar que el panel ofrece copiar. */
const RE_SLUG = /^[a-z0-9-]{1,32}$/;

/** Una operación del host que lleva más de esto en marcha se da por interrumpida. */
export const OPERACION_INTERRUMPIDA_MS = 12 * 3600_000;
/** Margen sobre el día: la copia diaria puede retrasarse un poco sin que haga falta avisar. */
export const COPIA_ATRASADA_MS = 26 * 3600_000;
/** La de cada hora se omite si hay otra operación en marcha: una o dos sin hacer no son un problema. */
const HORARIA_ATRASADA_MS = 3 * 3600_000;

/** Topes de tamaño: un fichero desmesurado no es del host y no se carga en memoria. */
const MAX_ESTADO = 1024 * 1024;
const MAX_EJECUCIONES = 16 * 1024 * 1024;
const MAX_KIT = 256 * 1024;
const MAX_PETICION = 64 * 1024;
/** Peticiones que se leen para mostrarlas: el panel solo deja una pendiente a la vez. */
const MAX_PETICIONES_LISTADAS = 20;

export function carpetaCopias(): string {
  return path.join(config.dataDir, 'copias');
}

function carpetaPeticiones(): string {
  return path.join(carpetaCopias(), 'peticiones');
}

function carpetaKits(): string {
  return path.join(carpetaCopias(), 'kits');
}

// ---------- esquemas tolerantes ----------

const ultimaSchema = z.object({
  id: campo(z.string().regex(RE_EJECUCION)),
  inicio: campo(fecha),
  fin: campo(fecha),
  resultado: campo(texto(40)),
  motivo: campo(texto(40)),
  alcance: campo(texto(80)),
  detalle: campo(texto(2000)),
  avisos: campo(textos(50, 500)),
  elementos: campo(numero),
  bytesNuevos: campo(numero),
  duracionS: campo(numero),
});

const horariaSchema = z.object({
  id: campo(z.string().regex(RE_EJECUCION)),
  fin: campo(fecha),
  resultado: campo(texto(40)),
  detalle: campo(texto(2000)),
});

/** `copias/estado.json`. `formato` es lo único obligatorio: distingue el fichero del host de un JSON cualquiera. */
const estadoSchema = z.object({
  formato: z.number().int().positive(),
  configuradas: campo(z.boolean()),
  destino: campo(
    z.object({
      // En Google Drive, endpoint y bucket vienen en null y el prefijo es la carpeta.
      proveedor: campo(z.enum(['backblaze', 'otro', 'drive'])),
      endpoint: campo(texto(300)),
      region: campo(texto(40)),
      bucket: campo(texto(200)),
      prefijo: campo(texto(200)),
    }),
  ),
  retencion: campo(
    z.object({
      diarias: campo(z.number().int().nonnegative()),
      semanales: campo(z.number().int().nonnegative()),
      mensuales: campo(z.number().int().nonnegative()),
    }),
  ),
  /** Hay un vigilante externo configurado (su URL es secreta y no sale del host). */
  avisoExterno: campo(z.boolean()),
  /** Tras la copia diaria, Mailway borra los buzones eliminados también de los ficheros del motor. */
  borradoCorreo: campo(z.boolean()),
  /** El host ya guarda la contraseña de las copias: cambiarla dejaría ilegibles las existentes. */
  contrasenaGuardada: campo(z.boolean()),
  /**
   * Las que abren las copias además de la del servidor (`segunda-contrasena.sh`). Ausente con unas
   * herramientas anteriores, y con «otras» en null hasta que el host lee el repositorio.
   */
  segundaContrasena: campo(z.object({ otras: campo(numero), etiqueta: campo(texto(60)), desde: campo(fecha) })),
  programacion: campo(
    z.object({
      activa: campo(z.boolean()),
      horaria: campo(z.boolean()),
      hora: campo(z.string().regex(/^[0-9]{2}:[0-9]{2}$/)),
      proxima: campo(fecha),
    }),
  ),
  ultima: campo(ultimaSchema),
  ultimaCorrecta: campo(
    z.object({
      id: campo(z.string().regex(RE_EJECUCION)),
      fin: campo(fecha),
    }),
  ),
  // Las copias de cada hora, de Skyway y del correo, van aparte: no pueden ocultar un fallo de la diaria.
  ultimaHoraria: campo(horariaSchema),
  ultimaHorariaCorreo: campo(horariaSchema),
  // Las programadas se omiten a propósito: el servidor está en espera u otro atiende su panel (`espera.sh`).
  sinCopias: campo(z.object({ desde: campo(fecha), motivo: campo(texto(300)) })),
  // Sin `pid`: es un detalle del host que el panel no necesita.
  enCurso: campo(
    z.object({
      accion: campo(texto(40)),
      inicio: campo(fecha),
      paso: campo(texto(300)),
    }),
  ),
  ultimaComprobacion: campo(
    z.object({
      fecha: campo(fecha),
      resultado: campo(texto(40)),
      detalle: campo(texto(2000)),
    }),
  ),
  // La restauración de prueba mensual de la copia programada (y la de «comprobar»).
  ultimaPruebaRestauracion: campo(
    z.object({
      fecha: campo(fecha),
      ejecucion: campo(z.string().regex(RE_EJECUCION)),
      resultado: campo(texto(40)),
      detalle: campo(texto(2000)),
    }),
  ),
  // El último ensayo pedido: cargar las bases de un proyecto y abrir un buzón desde la copia, aislados.
  ultimoEnsayo: campo(
    z.object({
      fecha: campo(fecha),
      ejecucion: campo(z.string().regex(RE_EJECUCION)),
      resultado: campo(texto(40)),
      detalle: campo(texto(2000)),
    }),
  ),
  // Paquetes anuales de facturas subidos con bloqueo COMPLIANCE (o pendientes, con el motivo).
  facturasAnuales: campo(
    z.object({
      subidos: listaValida(z.number().int(), 100),
      pendientes: listaValida(z.number().int(), 100),
      fallidos: listaValida(z.number().int(), 100),
      detalle: campo(texto(400)),
      fecha: campo(fecha),
    }),
  ),
  ultimaPeticion: campo(
    z.object({
      id: campo(texto(40)),
      accion: campo(texto(40)),
      resultado: campo(texto(40)),
      detalle: campo(texto(2000)),
      fecha: campo(fecha),
    }),
  ),
  actualizado: campo(fecha),
});

const proyectoEjecucionSchema = z.object({
  id: z.string().regex(RE_PROYECTO),
  nombre: campo(texto(200)),
  // Un slug con otro formato no llega a la orden de restaurar que se copia en una terminal de root.
  slug: campo(z.string().regex(RE_SLUG)),
});

const ejecucionSchema = z.object({
  id: z.string().regex(RE_EJECUCION),
  fecha: campo(fecha),
  motivo: campo(texto(40)),
  alcance: campo(texto(80)),
  resultado: campo(texto(40)),
  elementos: campo(numero),
  tamano: campo(numero),
  versiones: campo(
    z.object({
      skyway: campo(texto(40)),
      mailway: campo(texto(40)),
    }),
  ),
  proyectos: listaValida(proyectoEjecucionSchema, 500),
  correo: campo(z.boolean()),
});

const ejecucionesSchema = z.object({
  formato: z.number().int().positive(),
  actualizado: campo(fecha),
  ejecuciones: listaValida(ejecucionSchema, 5000),
});

const kitSchema = z.object({
  formato: z.number().int().positive(),
  estado: z.enum(['preparando', 'listo', 'fallido']),
  // Un nombre con otro formato (una ruta, `..`) se descarta aquí: nunca llega a una ruta del disco.
  fichero: campo(z.string().regex(RE_FICHERO_KIT)),
  tamano: campo(numero),
  ejecucion: campo(z.string().regex(RE_EJECUCION)),
  alcance: campo(texto(80)),
  creado: campo(fecha),
  caduca: campo(fecha),
  detalle: campo(texto(2000)),
});

const peticionLeidaSchema = z.object({
  accion: campo(texto(40)),
  proveedor: campo(texto(40)),
  alcance: campo(texto(40)),
  proyecto: campo(z.string().regex(RE_PROYECTO)),
  ejecucion: campo(z.string().regex(RE_EJECUCION)),
  solicitadoPor: campo(texto(200)),
  fecha: campo(fecha),
});

export type EstadoCopias = z.output<typeof estadoSchema>;
export type EjecucionCopias = z.output<typeof ejecucionSchema>;
export type KitCopias = z.output<typeof kitSchema>;

export interface PeticionPendiente {
  id: string;
  accion: string | null;
  /** Solo en las de configurar: el destino elegido (nunca sus claves). */
  proveedor: string | null;
  alcance: string | null;
  proyecto: string | null;
  ejecucion: string | null;
  solicitadoPor: string | null;
  fecha: string | null;
}

// ---------- lectura ----------

export function leerEstadoCopias(): Lectura<EstadoCopias> {
  return leerJson(path.join(carpetaCopias(), 'estado.json'), MAX_ESTADO, estadoSchema);
}

/** Ejecuciones de la más reciente a la más antigua; null si el fichero falta o no se puede leer. */
export function leerEjecucionesCopias(): EjecucionCopias[] | null {
  return leerJson(path.join(carpetaCopias(), 'ejecuciones.json'), MAX_EJECUCIONES, ejecucionesSchema).valor?.ejecuciones ?? null;
}

export function leerKitCopias(): Lectura<KitCopias> {
  return leerJson(path.join(carpetaCopias(), 'kit.json'), MAX_KIT, kitSchema);
}

/** Las copias están instaladas si el host ha escrito su estado y no dice que estén sin configurar. */
export function copiasInstaladas(estado: EstadoCopias | null): estado is EstadoCopias {
  return !!estado && estado.configuradas !== false;
}

/** Instante de una fecha del host, o null si no se puede interpretar. */
function instante(valor: string | null | undefined): number | null {
  if (!valor) return null;
  const ms = Date.parse(valor);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Hay una operación del host en marcha (copia, comprobación, kit…). Si lleva
 * más de 12 h se da por interrumpida: un proceso que murió sin limpiar
 * `enCurso` no puede bloquear el panel para siempre. Sin fecha de inicio vale
 * la de la última escritura de `estado.json`.
 */
export function operacionEnCurso(lectura: Lectura<EstadoCopias>, ahora = Date.now()): boolean {
  const enCurso = lectura.valor?.enCurso;
  if (!enCurso) return false;
  const inicio = instante(enCurso.inicio) ?? lectura.modificado;
  return inicio !== null && ahora - inicio < OPERACION_INTERRUMPIDA_MS;
}

/** El kit se está preparando, con el mismo plazo que cualquier otra operación del host. */
export function kitEnPreparacion(lectura: Lectura<KitCopias>, ahora = Date.now()): boolean {
  const kit = lectura.valor;
  if (kit?.estado !== 'preparando') return false;
  const creado = instante(kit.creado) ?? lectura.modificado;
  return creado !== null && ahora - creado < OPERACION_INTERRUMPIDA_MS;
}

/**
 * Ruta del zip del kit, validada: solo el nombre que trae `kit.json` con su
 * formato, dentro de `copias/kits/`, y solo si es un fichero normal (no un
 * enlace simbólico hacia otra parte del disco).
 */
export function rutaZipKit(kit: KitCopias | null): { ruta: string; fichero: string } | null {
  const fichero = kit?.fichero;
  if (!fichero || !RE_FICHERO_KIT.test(fichero) || fichero.includes('..') || path.basename(fichero) !== fichero) return null;
  const dir = carpetaKits();
  const ruta = path.join(dir, fichero);
  if (path.dirname(ruta) !== dir) return null;
  try {
    return fs.lstatSync(ruta).isFile() ? { ruta, fichero } : null;
  } catch {
    return null;
  }
}

/**
 * Abre el zip del kit para enviarlo. Se abre antes de responder (y sin seguir
 * enlaces): si el host lo borra al caducar mientras se descarga, la descarga
 * en curso termina igual con el fichero ya abierto.
 */
export function abrirZipKit(kit: KitCopias | null): { fd: number; fichero: string; tamano: number } | null {
  const zip = rutaZipKit(kit);
  if (!zip) return null;
  let fd: number;
  try {
    fd = fs.openSync(zip.ruta, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (st.isFile()) return { fd, fichero: zip.fichero, tamano: st.size };
  } catch {
    /* se cierra abajo */
  }
  fs.closeSync(fd);
  return null;
}

const nombresPeticiones = () => listarPeticiones(carpetaCopias());

export function contarPeticionesPendientes(): number {
  return nombresPeticiones().length;
}

/** Peticiones pendientes de atender. Una ilegible cuenta igual: sigue en la carpeta hasta que el host la retire. */
export function peticionesPendientes(): PeticionPendiente[] {
  return nombresPeticiones()
    .slice(0, MAX_PETICIONES_LISTADAS)
    .map((nombre) => {
      const id = nombre.slice(0, -'.json'.length);
      const leida = leerJson(path.join(carpetaPeticiones(), nombre), MAX_PETICION, peticionLeidaSchema).valor;
      return {
        id,
        accion: leida?.accion ?? null,
        proveedor: leida?.proveedor ?? null,
        alcance: leida?.alcance ?? null,
        proyecto: leida?.proyecto ?? null,
        ejecucion: leida?.ejecucion ?? null,
        solicitadoPor: leida?.solicitadoPor ?? null,
        // El nombre lleva el instante en que se dejó: vale de fecha si el contenido no la trae.
        fecha: leida?.fecha ?? new Date(Number(id.slice(0, 13))).toISOString(),
      };
    });
}

export interface SituacionCopias {
  /** Hay un `estado.json` válido del host y no dice que las copias estén sin configurar. */
  instalada: boolean;
  /** `estado.json` existe pero no se puede leer: no es lo mismo que no tener copias. */
  estadoIlegible: boolean;
  estado: EstadoCopias | null;
  ejecuciones: EjecucionCopias[] | null;
  kit: KitCopias | null;
  /** El zip del kit está listo y se puede descargar. */
  kitDisponible: boolean;
  kitPreparando: boolean;
  /** El kit dice «preparando» desde hace más de 12 h: se da por interrumpido. */
  kitInterrumpido: boolean;
  peticionesPendientes: number;
  peticiones: PeticionPendiente[];
  enCurso: boolean;
  /** `enCurso` sigue escrito pero lleva más de 12 h. */
  enCursoInterrumpido: boolean;
  /** No se admite otra petición: hay una pendiente, una operación en marcha o un kit en preparación. */
  ocupada: boolean;
  /**
   * El host ha publicado una clave pública válida (`copias/clave-publica.pem`):
   * el panel puede enviarle la configuración y las claves cifradas.
   */
  receptor: boolean;
  /**
   * Huella (SHA-256 de la clave pública en DER, en grupos de 4) de la clave con
   * la que se cifrarán las claves. Se compara con la que da el host
   * (`skyway copias huella`): si no coinciden, alguien la ha cambiado.
   */
  huellaClave: string | null;
}

export function situacionCopias(ahora = Date.now()): SituacionCopias {
  const lectura = leerEstadoCopias();
  const estado = lectura.valor;
  const lecturaKit = leerKitCopias();
  const kit = lecturaKit.valor;
  const enCurso = operacionEnCurso(lectura, ahora);
  const kitPreparando = kitEnPreparacion(lecturaKit, ahora);
  const pendientes = contarPeticionesPendientes();
  const clave = leerClavePublicaCopias();
  return {
    instalada: copiasInstaladas(estado),
    estadoIlegible: lectura.ilegible,
    estado,
    ejecuciones: leerEjecucionesCopias(),
    kit,
    kitDisponible: kit?.estado === 'listo' && rutaZipKit(kit) !== null,
    kitPreparando,
    kitInterrumpido: kit?.estado === 'preparando' && !kitPreparando,
    peticionesPendientes: pendientes,
    peticiones: peticionesPendientes(),
    enCurso,
    enCursoInterrumpido: !!estado?.enCurso && !enCurso,
    // La de cada hora dura segundos y el host la espera: no impide pedir nada.
    ocupada: pendientes > 0 || (enCurso && estado?.enCurso?.accion !== 'horaria') || kitPreparando,
    receptor: clave !== null,
    huellaClave: clave ? huellaClavePublica(clave) : null,
  };
}

// ---------- configuración cifrada para el host ----------

/** La clave pública es un PEM de unos 800 bytes: uno mayor no es del host. */
const MAX_CLAVE_PUBLICA = 16 * 1024;
/** Por debajo de esto, la clave no protege lo bastante las claves de almacenamiento que viajan por el disco. */
export const BITS_MINIMOS_CLAVE = 3072;
/** Tamaño máximo de cada bloque en claro: el host descifra cada uno y concatena los bytes. */
const BLOQUE_MAXIMO = 400;
/** Relleno de OAEP con SHA-256: 2 × 32 + 2 bytes que no quedan para el mensaje. */
const RELLENO_OAEP_SHA256 = 66;

/**
 * Clave pública con la que el host recibe la configuración
 * (`copias/clave-publica.pem`, RSA de 3072 bits o más). Se lee sin seguir
 * enlaces simbólicos y con un tope de tamaño: si alguien la sustituyera por
 * un enlace a otra clave, las claves de almacenamiento irían cifradas para
 * quien tuviera su privada. Ausente, rota o débil → null, y el panel no envía
 * nada.
 */
export function leerClavePublicaCopias(): crypto.KeyObject | null {
  const ruta = path.join(carpetaCopias(), 'clave-publica.pem');
  let fd: number;
  try {
    fd = fs.openSync(ruta, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_CLAVE_PUBLICA) return null;
    const pem = Buffer.alloc(st.size);
    const leidos = fs.readSync(fd, pem, 0, st.size, 0);
    const clave = crypto.createPublicKey({ key: pem.subarray(0, leidos), format: 'pem' });
    if (clave.asymmetricKeyType !== 'rsa') return null;
    const bits = clave.asymmetricKeyDetails?.modulusLength ?? 0;
    return bits >= BITS_MINIMOS_CLAVE ? clave : null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** La misma huella que imprime el host: SHA-256 del DER, en mayúsculas y en grupos de 4. */
export function huellaClavePublica(clave: crypto.KeyObject): string {
  const hex = crypto.createHash('sha256').update(clave.export({ type: 'spki', format: 'der' })).digest('hex').toUpperCase();
  return hex.match(/.{4}/g)!.join(' ');
}

/**
 * Cifra un secreto para el host con RSA-OAEP (SHA-256). El texto se trocea en
 * bloques de 400 bytes como mucho (menos si la clave no admite tanto) y cada
 * bloque cifrado va en base64; el host los descifra y concatena los bytes. Un
 * carácter de varios bytes puede quedar partido entre dos bloques: no importa,
 * porque se une antes de interpretarlo.
 */
export function cifrarParaHost(clave: crypto.KeyObject, valor: string): string[] {
  const bits = clave.asymmetricKeyDetails?.modulusLength ?? 0;
  const tamano = Math.min(BLOQUE_MAXIMO, Math.floor(bits / 8) - RELLENO_OAEP_SHA256);
  if (tamano <= 0) throw new Error('La clave pública de las copias no admite bloques cifrados');
  const datos = Buffer.from(valor, 'utf8');
  const bloques: string[] = [];
  for (let i = 0; i < datos.length || bloques.length === 0; i += tamano) {
    const cifrado = crypto.publicEncrypt(
      { key: clave, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      datos.subarray(i, i + tamano),
    );
    bloques.push(cifrado.toString('base64'));
  }
  return bloques;
}

// ---------- peticiones ----------

export type AlcanceKit = 'todo' | 'skyway' | 'correo' | 'proyecto';

export type ProveedorCopias = 'backblaze' | 'otro' | 'drive';

export interface RetencionCopias {
  diarias: number;
  semanales: number;
  mensuales: number;
}

/** Secretos cifrados para el host: cada valor es la lista de bloques en base64 (`cifrarParaHost`). */
export type CifradoCopias = Partial<
  Record<'claveId' | 'claveSecreta' | 'driveToken' | 'driveClienteId' | 'driveClienteSecreto' | 'contrasena' | 'avisoUrl', string[]>
>;

export type PeticionCopias =
  | { accion: 'copia' }
  | { accion: 'comprobar' }
  | { accion: 'ensayo'; proyecto?: string; buzon?: string; web?: string; documento?: string; ejecucion?: string }
  | { accion: 'kit'; alcance: AlcanceKit; proyecto?: string; ejecucion?: string }
  | {
      accion: 'configurar';
      proveedor: ProveedorCopias;
      endpoint?: string;
      region?: string;
      bucket?: string;
      /** En Google Drive, la carpeta. */
      prefijo?: string;
      hora?: string;
      retencion?: RetencionCopias;
      cifrado: CifradoCopias;
    }
  | { accion: 'segunda-contrasena'; operacion: 'anadir' | 'cambiar'; etiqueta: string; cifrado: Pick<CifradoCopias, 'contrasena'> }
  | { accion: 'segunda-contrasena'; operacion: 'quitar' }
  | { accion: 'ajustes'; hora?: string; retencion?: RetencionCopias; quitarAviso?: true; borradoCorreo?: boolean; cifrado: Pick<CifradoCopias, 'avisoUrl'> };

/** Lo que se escribe en `peticiones/<id>.json` (formato del host). */
export type PeticionEscrita = PeticionDejada<PeticionCopias>;

/** Deja una petición para el host en `copias/peticiones/` (ver `dejarPeticion`). */
export function escribirPeticion(
  peticion: PeticionCopias,
  solicitadoPor: string,
  ahora = new Date(),
): { id: string; contenido: PeticionEscrita } {
  return dejarPeticion(carpetaCopias(), peticion, solicitadoPor, ahora);
}

/**
 * Elimina el kit (zip y `kit.json`). El zip solo si su nombre es válido: con
 * uno manipulado se retira `kit.json` y nada más.
 */
export function eliminarKit(kit: KitCopias | null): { fichero: string | null } {
  const zip = rutaZipKit(kit);
  if (zip) fs.rmSync(zip.ruta, { force: true });
  fs.rmSync(path.join(carpetaCopias(), 'kit.json'), { force: true });
  return { fichero: zip?.fichero ?? null };
}

/** `kit.json` existe (válido o no): algo que el administrador puede retirar. */
export function hayFicheroKit(): boolean {
  try {
    fs.lstatSync(path.join(carpetaCopias(), 'kit.json'));
    return true;
  } catch {
    return false;
  }
}

// ---------- avisos ----------

export const ALERTA_COPIAS_ATRASADAS = 'copias_externas_atrasadas';
export const ALERTA_COPIAS_FALLIDAS = 'copias_externas_fallidas';
export const ALERTA_COPIAS_CONTRASENA = 'copias_externas_contrasena';
export const ALERTA_COPIAS_COBERTURA = 'copias_externas_cobertura';

const DEDUPE_ATRASO = 'system:copias-externas:atrasadas';
const dedupeFallo = (id: string) => `system:copias-externas:fallida:${id}`;

/**
 * Marcas en los ajustes. La deduplicación de las alertas solo mira las
 * abiertas: sin estas marcas, una alerta que el administrador resuelve a mano
 * volvería a crearse diez minutos después mientras no cambie nada.
 */
const MARCA_FALLO = 'copiasExternas.avisoFallo';
const MARCA_ATRASO = 'copiasExternas.avisoAtraso';
/** Primera vez que el panel vio activa la copia diaria: sin ninguna copia correcta, es la única referencia. */
const MARCA_ACTIVA_DESDE = 'copiasExternas.activaDesde';

const MOTIVO_TEXTO: Record<string, string> = {
  programada: 'programada',
  manual: 'manual',
  panel: 'desde el panel',
  'antes-de-actualizar': 'antes de actualizar',
  horaria: 'de cada hora',
  mudanza: 'para una mudanza',
};

function fechaUtc(ms: number): string {
  const d = new Date(ms);
  const dos = (n: number) => String(n).padStart(2, '0');
  return `${dos(d.getUTCDate())}/${dos(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} a las ${dos(d.getUTCHours())}:${dos(d.getUTCMinutes())} UTC`;
}

/** Aviso de la última copia fallida: uno por ejecución, y el de una nueva sustituye al anterior. */
function avisarFallo(estado: EstadoCopias): void {
  const ultima = estado.ultima;
  const avisada = getSetting(MARCA_FALLO);
  if (!ultima?.id) return;
  if (ultima.resultado !== 'fallida') {
    // La última ya no es la fallida: su alerta deja de tener sentido.
    if (avisada) {
      resolveAlertsByDedupe(dedupeFallo(avisada));
      setSetting(MARCA_FALLO, null);
    }
    return;
  }
  if (avisada === ultima.id) return;
  if (avisada) resolveAlertsByDedupe(dedupeFallo(avisada));
  const motivo = ultima.motivo ? (MOTIVO_TEXTO[ultima.motivo] ?? ultima.motivo) : null;
  fireAlert({
    severity: 'warning',
    type: ALERTA_COPIAS_FALLIDAS,
    title: 'Copia externa fallida',
    message:
      `La copia externa ${ultima.id}${motivo ? ` (${motivo})` : ''} ha fallado` +
      (ultima.detalle ? `: ${ultima.detalle.slice(0, 300)}` : '.'),
    explanation:
      `Las copias anteriores siguen disponibles. Consulta el detalle en el servidor con «sudo skyway copias ver ${ultima.id}» ` +
      'y vuelve a intentarlo desde Ajustes → Copias externas con «Hacer copia ahora».',
    dedupeKey: dedupeFallo(ultima.id),
  });
  setSetting(MARCA_FALLO, ultima.id);
}

const TEXTO_CONTRASENA = { anadir: 'añadir', cambiar: 'cambiar', quitar: 'quitar' } as const;

/**
 * Quién abre las copias cambia: se avisa siempre, y al pedirlo, sin esperar al
 * host. Con una sesión robada, alguien podría añadir la suya sin que se notara.
 */
export function avisarSegundaContrasena(operacion: keyof typeof TEXTO_CONTRASENA, email: string, etiqueta: string | null): void {
  fireAlert({
    severity: 'warning',
    type: ALERTA_COPIAS_CONTRASENA,
    title: `Copias externas: petición para ${TEXTO_CONTRASENA[operacion]} la segunda contraseña`,
    message: `${email} ha solicitado ${TEXTO_CONTRASENA[operacion]} la segunda contraseña de las copias externas${etiqueta ? ` («${etiqueta}»)` : ''}.`,
    explanation:
      'Si no has sido tú, cambia tu contraseña de Skyway, que cierra las demás sesiones, y revisa la segunda contraseña en ' +
      'Ajustes → Copias externas. Quien la tenga y llegue a las copias puede leerlas.',
  });
}

interface Atraso {
  /** Está programada: sin programar no hay atraso posible. */
  programada: boolean;
  /** Fin de la última que cuenta, y lo que la identifica. */
  fin: number | null;
  id: string | null;
  limiteMs: number;
  marca: string;
  marcaDesde: string;
  tipo: string;
  dedupe: string;
  titulo: string;
  mensaje: (fin: number | null) => string;
  explicacion: string;
}

/** Un aviso por cada última copia que se queda vieja; se retira con una nueva o al desactivarla. */
function avisarAtraso(a: Atraso, lectura: Lectura<EstadoCopias>, ahora: number): void {
  if (!a.programada) {
    // Al volver a activarla se empieza a contar de nuevo.
    setSetting(a.marcaDesde, null);
    setSetting(a.marca, null);
    resolveAlertsByDedupe(a.dedupe);
    return;
  }
  let activaDesde = Number(getSetting(a.marcaDesde));
  if (!Number.isFinite(activaDesde) || activaDesde <= 0) {
    activaDesde = ahora;
    setSetting(a.marcaDesde, String(ahora));
  }
  if (ahora - (a.fin ?? activaDesde) <= a.limiteMs) {
    setSetting(a.marca, null);
    resolveAlertsByDedupe(a.dedupe);
    return;
  }
  // Una primera copia grande puede tardar horas: se avisa cuando termine (o falle) si sigue haciendo falta.
  if (operacionEnCurso(lectura, ahora)) return;
  const episodio = a.id ?? (a.fin === null ? 'ninguna' : String(a.fin));
  if (getSetting(a.marca) === episodio) return;
  fireAlert({
    severity: 'warning',
    type: a.tipo,
    title: a.titulo,
    message: a.mensaje(a.fin),
    explanation: a.explicacion,
    dedupeKey: a.dedupe,
  });
  setSetting(a.marca, episodio);
}

function atrasoDiaria(estado: EstadoCopias | null): Atraso {
  return {
    programada: copiasInstaladas(estado) && estado.programacion?.activa === true,
    fin: instante(estado?.ultimaCorrecta?.fin),
    id: estado?.ultimaCorrecta?.id ?? null,
    limiteMs: COPIA_ATRASADA_MS,
    marca: MARCA_ATRASO,
    marcaDesde: MARCA_ACTIVA_DESDE,
    tipo: ALERTA_COPIAS_ATRASADAS,
    dedupe: DEDUPE_ATRASO,
    titulo: 'Copias externas atrasadas',
    mensaje: (fin) =>
      fin !== null
        ? `La última copia externa correcta terminó el ${fechaUtc(fin)}, hace más de 26 horas.`
        : 'No consta ninguna copia externa correcta desde que se activó la copia diaria, hace más de 26 horas.',
    explicacion:
      'Comprueba el estado en el servidor con «sudo skyway copias estado». Causas habituales: el servidor estaba apagado ' +
      'a la hora programada, el almacenamiento S3 no responde o sus credenciales ya no son válidas. Puedes lanzar una copia ' +
      'desde Ajustes → Copias externas.',
  };
}

/**
 * La de cada hora, cuando deja de ejecutarse. Cuenta también una fallida: de
 * los fallos avisa el servidor (`horaria.sh`) y serían dos avisos de lo mismo.
 */
function atrasoHoraria(estado: EstadoCopias | null): Atraso {
  return {
    programada: copiasInstaladas(estado) && estado.programacion?.horaria === true,
    fin: instante(estado?.ultimaHoraria?.fin),
    id: estado?.ultimaHoraria?.id ?? null,
    limiteMs: HORARIA_ATRASADA_MS,
    marca: 'copiasExternas.avisoAtrasoHoraria',
    marcaDesde: 'copiasExternas.horariaDesde',
    tipo: ALERTA_COPIAS_ATRASADAS,
    dedupe: 'system:copias-externas:horaria-atrasada',
    titulo: 'Copia de Skyway de cada hora detenida',
    mensaje: (fin) =>
      fin !== null
        ? `La copia de Skyway de cada hora no se ejecuta desde el ${fechaUtc(fin)}, hace más de 3 horas.`
        : 'La copia de Skyway de cada hora está activada, pero no se ha ejecutado en más de 3 horas.',
    explicacion:
      'La copia diaria no depende de ella. Comprueba el temporizador en el servidor con ' +
      '«systemctl status skyway-copias-horaria.timer» y haz una copia con «sudo skyway copias horaria».',
  };
}


const MARCA_CORREO_OBSERVADO = 'copiasExternas.correoHorariaObservada';
const MARCA_RELOJ_COBERTURA = 'copiasExternas.relojCobertura';
const MARCA_PRUEBA_FALLIDA = 'copiasExternas.pruebaRestauracionFallida';

/** Las marcas de cada recorrido son independientes de la copia correcta diaria. */
function avisarCobertura(lectura: Lectura<EstadoCopias>, ahora: number): void {
  const estado = lectura.valor;
  // Sin fichero no sabemos si la instalación se retiró: no borrar evidencia ni avisos de cobertura.
  if (!estado) return;
  const anterior = Number(getSetting(MARCA_CORREO_OBSERVADO));
  const previo = Number.isFinite(anterior) && anterior > 0 ? anterior : null;
  const cobertura = evaluarCoberturaCopias(estado, previo, ahora);
  if (estado?.configuradas === false) setSetting(MARCA_CORREO_OBSERVADO, null);
  else if (cobertura.observadoCorreo !== null && cobertura.observadoCorreo !== previo) {
    setSetting(MARCA_CORREO_OBSERVADO, String(cobertura.observadoCorreo));
  }
  avisarAtraso({
    ...cobertura.correo,
    limiteMs: HORARIA_ATRASADA_MS,
    marca: 'copiasExternas.avisoAtrasoCorreoHoraria',
    marcaDesde: 'copiasExternas.correoHorariaDesde',
    tipo: ALERTA_COPIAS_COBERTURA,
    dedupe: 'system:copias-externas:correo-horaria-atrasada',
    titulo: 'No consta una copia horaria reciente del correo',
    mensaje: (fin) => fin !== null
      ? `La última marca registrada del correo es del ${fechaUtc(fin)}, hace más de 3 horas. La copia de Skyway no acredita la del correo.`
      : 'Se observaba una copia horaria del correo, pero ya no hay evidencia reciente verificable de ella.',
    explicacion: 'Comprueba si Mailway sigue a cargo de este servidor y si su recorrido de copias se ejecuta. Si se trasladó o se retiró deliberadamente, revisa la configuración. No presupone pérdida de datos.',
  }, lectura, ahora);
  // Una fecha incoherente no sustituye la señal de atraso: el aviso de reloj explica la incertidumbre.
  if (!cobertura.restauracion.fechaInvalida) avisarAtraso({
    ...cobertura.restauracion,
    limiteMs: RESTAURACION_ATRASADA_MS,
    marca: 'copiasExternas.avisoAtrasoRestauracion',
    marcaDesde: 'copiasExternas.restauracionDesde',
    tipo: ALERTA_COPIAS_COBERTURA,
    dedupe: 'system:copias-externas:prueba-restauracion-atrasada',
    titulo: 'Prueba de restauración mensual sin evidencia reciente',
    mensaje: (fin) => fin !== null
      ? `La última prueba registrada fue el ${fechaUtc(fin)}, hace más de 35 días. Una copia diaria correcta no demuestra que pueda restaurarse.`
      : 'No consta una prueba de restauración verificable desde que se observó la copia diaria activa, hace más de 35 días.',
    explicacion: 'Comprueba la restauración de prueba del host y sus resultados. No se realizará ninguna restauración desde este aviso.',
  }, lectura, ahora);
  const dedupeReloj = 'system:copias-externas:reloj-cobertura';
  if (cobertura.relojInvalido) {
    if (!getSetting(MARCA_RELOJ_COBERTURA)) {
      fireAlert({ severity: 'warning', type: ALERTA_COPIAS_COBERTURA, dedupeKey: dedupeReloj,
        title: 'Reloj o marcas de cobertura de copias no verificables',
        message: 'Hay una fecha de pausa, de copia horaria del correo o de prueba de restauración incoherente. No se cuenta como evidencia reciente.',
        explanation: 'Revisa la sincronización de reloj y el estado que escribe el host.' });
      setSetting(MARCA_RELOJ_COBERTURA, '1');
    }
  } else {
    setSetting(MARCA_RELOJ_COBERTURA, null);
    resolveAlertsByDedupe(dedupeReloj);
  }
  // El host ya avisa del fallo de la prueba; mantener además la señal en el panel
  // sin duplicar envío por los canales externos.
  const dedupePrueba = 'system:copias-externas:prueba-restauracion-fallida';
  const anteriorFallo = getSetting(MARCA_PRUEBA_FALLIDA);
  if (cobertura.restauracion.fallida) {
    const episodio = String(cobertura.restauracion.fin);
    if (anteriorFallo !== episodio) {
      resolveAlertsByDedupe(dedupePrueba);
      fireAlert({ severity: 'warning', type: ALERTA_COPIAS_COBERTURA, dedupeKey: dedupePrueba, quiet: true,
        title: 'Última prueba de restauración fallida',
        message: 'La última prueba de restauración registrada no terminó correctamente. Aunque la copia diaria esté al día, no consta recuperación comprobada.',
        explanation: 'Revisa el resultado de la prueba del host y repítela en un entorno aislado con autorización.' });
      setSetting(MARCA_PRUEBA_FALLIDA, episodio);
    }
  } else if (!cobertura.restauracion.programada || (cobertura.restauracion.fin !== null && estado?.ultimaPruebaRestauracion?.resultado === 'correcta')) {
    setSetting(MARCA_PRUEBA_FALLIDA, null);
    resolveAlertsByDedupe(dedupePrueba);
  }
}

/**
 * Comprobación periódica (planificador): avisa en el panel, y por los canales
 * configurados, si la última copia externa ha fallado o si las copias se
 * atrasan. Sin copias instaladas no hace nada más que retirar el aviso de
 * atraso. Solo lee ficheros del host: no depende de Docker.
 */
export function comprobarCopiasExternas(ahora: Date = new Date()): 'success' | 'skipped' | 'failed' {
  const lectura = leerEstadoCopias();
  // Un estado que no se puede leer no dice nada: retirar los avisos o volver a
  // contar desde cero por él duplicaría la alerta en cuanto se pudiera leer.
  // Ajustes ya muestra que el estado no se puede leer.
  if (lectura.ilegible) return 'failed';
  if (copiasInstaladas(lectura.valor)) avisarFallo(lectura.valor);
  for (const atraso of [atrasoDiaria(lectura.valor), atrasoHoraria(lectura.valor)]) avisarAtraso(atraso, lectura, ahora.getTime());
  avisarCobertura(lectura, ahora.getTime());
  return copiasInstaladas(lectura.valor) ? 'success' : 'skipped';
}
