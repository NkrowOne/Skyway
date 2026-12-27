/**
 * Los archivos de una web estática en manos de su cliente (Área de clientes y
 * SFTP) y del equipo de Nubimio.
 *
 * - El cliente acepta antes un aviso de riesgo, y queda quién, cuándo y qué texto.
 * - Antes de cambiar nada se guarda una copia de la web entera. Cambios seguidos
 *   (subir una carpeta por FileZilla son cientos) comparten la misma copia.
 * - En las webs montadas por Nubimio, el aviso legal y lo de las cookies no los
 *   toca el cliente: se publican en su nombre y Legal responde de su texto. Vale
 *   por todas las vías: ni un ZIP ni una copia anterior los cambian.
 * - Todo lo que escribe el cliente, venga de donde venga, pasa por las mismas
 *   comprobaciones (`motivoSinCambios`, `exigirNoProtegida`, la copia previa).
 * - El equipo entra con una clave propia, que caduca y no pisa la del cliente.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { Client } from 'ssh2';
import { hashApiToken } from './auth';
import { RUTA_AVISO, RUTA_COOKIES } from './avisoweb';
import { portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { RUTA_PROGRAMA_COOKIES } from './cookiesweb';
import { config } from './config';
import { TEXTOS_CORTE, corteDeCuenta } from './cortado';
import { getProject, listWorkspaceUsers, negocioAll, negocioGet, negocioRun } from './db';
import { isWorkspaceActive, workspaceOfProject } from './quota';
import { bytesSitio } from './sitioacceso';
import { ErrorSitio, borrarRuta, carpetaContenido, conTurno, escribirArchivo, exportarZip, importarZip, infoRuta, leerArchivo, listarCarpeta, reservaDisco, resumenSitio, sitiosEnDisco } from './sitios';
import { ImageConfig, ServiceRow } from './types';
import { randomAlnum } from './util';

// El texto es de Legal (27-12-2026). Cambiarlo obliga a subir la versión y a aceptarlo de nuevo.
export const AVISO_VERSION = '1';
export const AVISO_TEXTO =
  'Modificar los archivos de tu web puede hacer que deje de funcionar o que se pierdan datos. Usa esta opción solo si tienes conocimientos avanzados. Nubimio guarda copias recientes, pero no garantiza recuperar lo que cambies o elimines. Los cambios que hagas son responsabilidad tuya y repararlos puede tener coste.';
export const AVISO_CASILLA = 'He leído el aviso y acepto el riesgo';

export const DIAS_ACCESO_EQUIPO = 30;
/** Las últimas copias se guardan todas; de las anteriores, una por día. */
const COPIAS_RECIENTES = 6;
const DIAS_CON_COPIA = 6;
/** Tope de lo que ocupan las copias de una web. La más nueva se guarda siempre. */
export const MAX_BYTES_COPIAS = 1024 * 1024 * 1024;
/** Los cambios dentro de este margen comparten la copia hecha antes del primero. */
const MARGEN_COPIA_MS = 10 * 60_000;

// ---------- cuándo puede cambiar algo el cliente ----------

/** El dominio que se registra (`www.nubimio.com` → `nubimio.com`). */
function dominioDeMarca(): string {
  try {
    return new URL(portalPublicUrl()).hostname.toLowerCase().split('.').slice(-2).join('.');
  } catch {
    return '';
  }
}

/**
 * ¿La web se ve en una dirección de Nubimio? Ahí el cliente no sube nada: lo
 * que publicara saldría con el nombre de Nubimio (una web falsa, por ejemplo).
 */
export function enDireccionDeMarca(service: ServiceRow): boolean {
  const marca = dominioDeMarca();
  if (!marca) return false;
  return ((service.config as ImageConfig).domains ?? []).some((d) => {
    const nombre = d.trim().toLowerCase();
    return nombre === marca || nombre.endsWith(`.${marca}`);
  });
}

export const TEXTO_DIRECCION_DE_MARCA = 'Los archivos de esta web no se pueden cambiar mientras use una dirección de Nubimio. Solicita el cambio desde «Ayuda».';

/** Por qué el cliente no puede cambiar ahora los archivos de esta web, o null. */
export function motivoSinCambios(service: ServiceRow): { status: number; code: string; message: string } | null {
  const workspace = workspaceOfProject(service.project_id);
  if (workspace) {
    if (!isWorkspaceActive(workspace)) return { status: 403, code: 'account_suspended', message: 'La cuenta está suspendida: la web no admite cambios.' };
    const corte = corteDeCuenta(workspace.id);
    if (corte) return { status: 403, code: TEXTOS_CORTE[corte].code, message: TEXTOS_CORTE[corte].error };
  }
  if (enDireccionDeMarca(service)) return { status: 403, code: 'brand_address', message: TEXTO_DIRECCION_DE_MARCA };
  return null;
}

// ---------- aviso de riesgo ----------

export function avisoAceptado(workspaceId: string, serviceId: string): boolean {
  return !!negocioGet('SELECT 1 FROM site_access_aceptaciones WHERE workspace_id = ? AND service_id = ? AND version = ?', workspaceId, serviceId, AVISO_VERSION);
}

export function aceptarAviso(a: { workspaceId: string; serviceId: string; userId: string; email: string; ip: string | null }): void {
  negocioRun(
    'INSERT INTO site_access_aceptaciones (workspace_id, service_id, user_id, email, version, texto, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    a.workspaceId, a.serviceId, a.userId, a.email, AVISO_VERSION, `${AVISO_TEXTO} [${AVISO_CASILLA}]`, a.ip, Date.now(),
  );
}

// ---------- archivos protegidos ----------

const PROTEGIDOS = [RUTA_AVISO, RUTA_COOKIES, RUTA_PROGRAMA_COOKIES];

/** Las webs que montó el alta: las que llevan los textos legales de Nubimio. */
function esWebMontada(serviceId: string): boolean {
  return !!negocioGet('SELECT 1 FROM altas_web WHERE servicio_id = ?', serviceId);
}

/** ¿Cambiar, mover o eliminar esta ruta tocaría un archivo protegido? (también su carpeta). */
export function rutaProtegida(serviceId: string, rel: string): boolean {
  if (!esWebMontada(serviceId)) return false;
  const r = rel.toLowerCase();
  return PROTEGIDOS.some((p) => p.toLowerCase() === r || p.toLowerCase().startsWith(`${r}/`));
}

export function exigirNoProtegida(serviceId: string, rel: string): void {
  if (rutaProtegida(serviceId, rel)) {
    throw new ErrorSitio('Este archivo contiene los textos legales de la web y no se puede modificar. Solicita el cambio desde «Ayuda».', 403);
  }
}

/**
 * Lo que escribe un cliente, por la vía que sea: se comprueba que puede y qué
 * toca, se guarda la copia y queda anotado.
 */
export async function escribirComoCliente<T>(
  service: ServiceRow,
  rutas: string[],
  hacer: () => Promise<T>,
  { forzarCopia = false } = {},
): Promise<T> {
  const motivo = motivoSinCambios(service);
  if (motivo) throw new ErrorSitio(motivo.message, motivo.status);
  for (const ruta of rutas) exigirNoProtegida(service.id, ruta);
  await copiaAntesDeCambiar(service.id, forzarCopia);
  try {
    return await hacer();
  } finally {
    anotarCambioDelCliente(service.id);
  }
}

/** Los archivos protegidos que tiene la web. */
export async function protegidosDe(serviceId: string): Promise<string[]> {
  if (!esWebMontada(serviceId)) return [];
  const raiz = await listarCarpeta(serviceId, '');
  return raiz.filter((e) => rutaProtegida(serviceId, e.name)).map((e) => e.name);
}

/**
 * Para lo que sustituye muchos archivos a la vez (un ZIP, una copia anterior):
 * los textos legales quedan como estaban antes, se haya hecho lo que se haya hecho.
 */
export async function conservandoProtegidos<T>(serviceId: string, hacer: () => Promise<T>): Promise<T> {
  if (!esWebMontada(serviceId)) return hacer();
  // Con el turno: dos tandas a la vez no pueden guardar como «los de ahora» los textos que trae la otra.
  return conTurno(serviceId, () => guardandoProtegidos(serviceId, hacer));
}

async function guardandoProtegidos<T>(serviceId: string, hacer: () => Promise<T>): Promise<T> {
  const guardados: [string, Buffer | null][] = [];
  for (const p of PROTEGIDOS) {
    const info = await infoRuta(serviceId, p);
    guardados.push([p, info?.type === 'file' ? await leerArchivo(serviceId, p, Number.MAX_SAFE_INTEGER) : null]);
  }
  try {
    return await hacer();
  } finally {
    for (const [p, contenido] of guardados) {
      // También lo que haya llegado con otras mayúsculas o como carpeta.
      for (const e of await listarCarpeta(serviceId, '')) {
        if (e.name.toLowerCase() === p.toLowerCase()) await borrarRuta(serviceId, e.name);
      }
      if (contenido) await escribirArchivo(serviceId, p, contenido, { bytesSitio: Number.MAX_SAFE_INTEGER, sinReserva: true });
    }
  }
}

// ---------- copias antes de cambiar ----------

function carpetaCopias(serviceId: string): string {
  if (!/^svc_[0-9a-f]{16}$/.test(serviceId)) throw new ErrorSitio('Servicio no válido');
  return path.join(config.dataDir, 'sites', serviceId, 'copias');
}

export interface CopiaWeb {
  id: string;
  fecha: number;
  bytes: number;
}

export function listarCopias(serviceId: string): CopiaWeb[] {
  let nombres: string[];
  try {
    nombres = fs.readdirSync(carpetaCopias(serviceId));
  } catch {
    return [];
  }
  return nombres
    .filter((n) => /^\d{13}\.zip$/.test(n))
    .map((n) => ({ id: n.slice(0, 13), fecha: Number(n.slice(0, 13)), bytes: fs.statSync(path.join(carpetaCopias(serviceId), n)).size }))
    .sort((a, b) => b.fecha - a.fecha);
}

const enCurso = new Map<string, Promise<void>>();

/** Las copias que sobran: se quedan las últimas y una por cada uno de los días anteriores, sin pasar del tope. */
export function copiasSobrantes(copias: CopiaWeb[], maxBytes = MAX_BYTES_COPIAS): CopiaWeb[] {
  const orden = [...copias].sort((a, b) => b.fecha - a.fecha);
  const dia = (c: CopiaWeb) => Math.floor(c.fecha / 86_400_000);
  const quedan = orden.slice(0, COPIAS_RECIENTES);
  const dias = new Set(quedan.map(dia));
  let otros = 0;
  for (const c of orden.slice(COPIAS_RECIENTES)) {
    if (otros >= DIAS_CON_COPIA || dias.has(dia(c))) continue;
    dias.add(dia(c));
    quedan.push(c);
    otros += 1;
  }
  let total = 0;
  const elegidas = new Set<string>();
  for (const c of quedan) {
    total += c.bytes;
    if (elegidas.size === 0 || total <= maxBytes) elegidas.add(c.id);
  }
  return orden.filter((c) => !elegidas.has(c.id));
}

/** Antes de copiar: que quepa la web entera y quede sitio para lo demás del servidor. */
async function exigirEspacio(serviceId: string): Promise<void> {
  const { bytes } = await resumenSitio(serviceId);
  const disco = await fs.promises.statfs(config.dataDir);
  if (disco.bavail * disco.bsize < bytes + reservaDisco()) {
    throw new ErrorSitio('Ahora mismo no se puede guardar la copia de la web, y sin ella no se cambia nada. Avísanos desde «Ayuda».', 503);
  }
}

async function copiar(serviceId: string, ahora: number): Promise<void> {
  await exigirEspacio(serviceId);
  const dir = carpetaCopias(serviceId);
  await fs.promises.mkdir(dir, { recursive: true });
  const parcial = path.join(dir, `${ahora}.parcial`);
  const salida = fs.createWriteStream(parcial);
  const cerrado = new Promise<void>((ok, mal) => {
    salida.on('close', () => ok());
    salida.on('error', mal);
  });
  try {
    await exportarZip(serviceId, salida);
    salida.end();
    await cerrado;
    await fs.promises.rename(parcial, path.join(dir, `${ahora}.zip`));
  } catch (err) {
    salida.destroy();
    await fs.promises.rm(parcial, { force: true });
    throw err;
  }
  for (const vieja of copiasSobrantes(listarCopias(serviceId))) await fs.promises.rm(path.join(dir, `${vieja.id}.zip`), { force: true });
}

/** Guarda la web como está, si no hay una copia reciente. Sin copia no se cambia nada. */
export function copiaAntesDeCambiar(serviceId: string, forzar = false): Promise<void> {
  const previa = enCurso.get(serviceId);
  if (previa) return previa;
  const ahora = Date.now();
  const ultima = listarCopias(serviceId)[0];
  if (!forzar && ultima && ahora - ultima.fecha < MARGEN_COPIA_MS) return Promise.resolve();
  const tarea = copiar(serviceId, ahora).finally(() => enCurso.delete(serviceId));
  enCurso.set(serviceId, tarea);
  return tarea;
}

export async function restaurarCopia(service: ServiceRow, id: string): Promise<void> {
  if (!/^\d{13}$/.test(id) || !listarCopias(service.id).some((c) => c.id === id)) throw new ErrorSitio('La copia no existe.', 404);
  const zip = path.join(carpetaCopias(service.id), `${id}.zip`);
  // Se aparta antes: la copia del estado actual podría podar justo la que se quiere recuperar.
  const apartada = `${zip}.restaurando`;
  await fs.promises.copyFile(zip, apartada);
  try {
    await copiaAntesDeCambiar(service.id, true);
    // Una copia antigua puede llevar textos legales anteriores: se quedan los de ahora.
    await conservandoProtegidos(service.id, () => importarZip(service.id, apartada, { reemplazar: true, quitarRaiz: false, bytesSitio: bytesSitio(service) }));
  } finally {
    await fs.promises.rm(apartada, { force: true });
  }
}

/** Lo que dejó a medias un proceso cortado mientras copiaba o restauraba. Se llama al arrancar. */
export function limpiarCopiasDeWebsAMedias(): void {
  for (const id of sitiosEnDisco()) {
    const dir = path.join(path.dirname(carpetaContenido(id)), 'copias');
    let nombres: string[] = [];
    try {
      nombres = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of nombres) {
      if (n.endsWith('.parcial') || n.endsWith('.restaurando')) fs.rmSync(path.join(dir, n), { force: true });
    }
  }
}

// ---------- cambios del cliente (para que Nubimio no los pise sin saberlo) ----------

export function anotarCambioDelCliente(serviceId: string): void {
  negocioRun('INSERT INTO site_cambios_cliente (service_id, at) VALUES (?, ?) ON CONFLICT(service_id) DO UPDATE SET at = excluded.at', serviceId, Date.now());
}

export function cambioDelCliente(serviceId: string): number | null {
  return negocioGet<{ at: number }>('SELECT at FROM site_cambios_cliente WHERE service_id = ?', serviceId)?.at ?? null;
}

// ---------- acceso del equipo ----------

export interface AccesoEquipoRow {
  service_id: string;
  username: string;
  secret_hash: string;
  created_at: number;
  created_by: string | null;
  last_used_at: number | null;
  expires_at: number;
}

export function accesoEquipo(serviceId: string): AccesoEquipoRow | undefined {
  return negocioGet<AccesoEquipoRow>('SELECT * FROM site_access_equipo WHERE service_id = ?', serviceId);
}

export function accesoEquipoPorUsuario(username: string): AccesoEquipoRow | undefined {
  return negocioGet<AccesoEquipoRow>('SELECT * FROM site_access_equipo WHERE username = ? AND expires_at > ?', username, Date.now());
}

export function tocarAccesoEquipo(serviceId: string): void {
  negocioRun('UPDATE site_access_equipo SET last_used_at = ? WHERE service_id = ?', Date.now(), serviceId);
}

export function emitirAccesoEquipo(service: ServiceRow, actor: string | null): { username: string; password: string; expiresAt: number } {
  const username = accesoEquipo(service.id)?.username ?? `${service.slug}-equipo-${randomAlnum(6).toLowerCase()}`;
  const password = randomAlnum(28);
  const expiresAt = Date.now() + DIAS_ACCESO_EQUIPO * 86_400_000;
  negocioRun(
    `INSERT INTO site_access_equipo (service_id, username, secret_hash, created_at, created_by, last_used_at, expires_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(service_id) DO UPDATE SET secret_hash = excluded.secret_hash, created_at = excluded.created_at,
       created_by = excluded.created_by, last_used_at = NULL, expires_at = excluded.expires_at`,
    service.id, username, hashApiToken(password), Date.now(), actor, expiresAt,
  );
  return { username, password, expiresAt };
}

export function retirarAccesoEquipo(serviceId: string): boolean {
  return negocioRun('DELETE FROM site_access_equipo WHERE service_id = ?', serviceId) > 0;
}

/** Todos los accesos por programa que hay abiertos, para tenerlos a la vista. */
export function accesosAbiertos() {
  const filas = negocioAll<{ service_id: string; tipo: 'cliente' | 'equipo'; username: string; created_at: number; created_by: string | null; last_used_at: number | null; expires_at: number | null; servicio: string; project_id: string }>(
    `SELECT a.service_id, a.tipo, a.username, a.created_at, a.created_by, a.last_used_at, a.expires_at, s.name AS servicio, s.project_id
       FROM (SELECT service_id, 'cliente' AS tipo, username, created_at, created_by, last_used_at, NULL AS expires_at FROM site_access
             UNION ALL
             SELECT service_id, 'equipo', username, created_at, created_by, last_used_at, expires_at FROM site_access_equipo WHERE expires_at > ?) a
       JOIN services s ON s.id = a.service_id
      ORDER BY COALESCE(a.last_used_at, a.created_at) DESC`,
    Date.now(),
  );
  return filas.map((f) => {
    const proyecto = getProject(f.project_id);
    return {
      serviceId: f.service_id,
      tipo: f.tipo,
      usuario: f.username,
      web: f.servicio,
      proyecto: proyecto?.name ?? '',
      workspaceId: proyecto?.workspace_id ?? null,
      creado: f.created_at,
      creadoPor: f.created_by,
      usado: f.last_used_at,
      caduca: f.expires_at,
      cambioDelCliente: cambioDelCliente(f.service_id),
    };
  });
}

/** Dónde conecta un programa SFTP. El puerto es el que publica `docker-compose.yml`. */
export function datosSftp(panelUrl: string): { servidor: string; puerto: number } {
  let servidor = '';
  try {
    servidor = new URL(panelUrl).hostname;
  } catch {
    /* sin dirección pública del panel */
  }
  return { servidor, puerto: Number(process.env.SFTP_PORT) || 2222 };
}

/** Dónde escucha la pasarela SFTP dentro del servidor. */
function pasarelaInterna(): { host: string; port: number } {
  const [host, puerto] = (process.env.SKYWAY_SFTP_INTERNO || 'skyway-sftp:2222').split(':');
  return { host, port: Number(puerto) || 2222 };
}

let huellaVista: { valor: string; at: number } | null = null;

/**
 * La huella de la clave del servidor SFTP, para compararla con la que enseña el
 * programa la primera vez que conecta. Se lee de la propia pasarela; null si no responde.
 */
export function huellaSftp(): Promise<string | null> {
  if (huellaVista && Date.now() - huellaVista.at < 5 * 60_000) return Promise.resolve(huellaVista.valor);
  return new Promise((resolver) => {
    const c = new Client();
    let valor: string | null = null;
    const fin = () => {
      if (valor) huellaVista = { valor, at: Date.now() };
      resolver(valor);
    };
    c.on('error', () => undefined);
    c.on('close', fin);
    try {
      c.connect({
        ...pasarelaInterna(),
        username: 'huella',
        readyTimeout: 3000,
        // Solo se quiere la clave: se rechaza y la conexión termina ahí.
        hostVerifier: (clave: Buffer) => {
          valor = `SHA256:${createHash('sha256').update(clave).digest('base64').replace(/=+$/, '')}`;
          return false;
        },
      });
    } catch {
      resolver(null);
    }
  });
}

/**
 * Aviso a los propietarios de la cuenta cuando se crea o se cambia la
 * contraseña de SFTP de una web: quien no lo haya pedido se entera.
 */
export function avisarContrasenaWeb(service: ServiceRow, autor: string, cambiada: boolean): void {
  const workspace = workspaceOfProject(service.project_id);
  if (!workspace) return;
  for (const u of listWorkspaceUsers(workspace.id).filter((x) => x.role === 'owner')) {
    void sendBrandMail({
      to: u.email,
      kind: 'site_access',
      workspaceId: workspace.id,
      subject: cambiada ? `Contraseña de SFTP cambiada: ${service.name}` : `Contraseña de SFTP creada: ${service.name}`,
      heading: cambiada ? 'Se ha cambiado la contraseña de SFTP' : 'Se ha creado una contraseña de SFTP',
      paragraphs: [
        saludoCorreo(null),
        'Con ella se pueden ver y cambiar los archivos de tu web desde un programa como FileZilla.',
        'Si no la ha pedido nadie de tu equipo, revoca el acceso desde «Archivos de tu web» y avísanos respondiendo a este correo.',
      ],
      details: [
        { label: 'Web', value: service.name },
        { label: 'Solicitada por', value: autor },
      ],
    }).catch(() => undefined);
  }
}
