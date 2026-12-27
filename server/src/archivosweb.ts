/**
 * Los archivos de una web estática en manos de su cliente (Área de clientes y
 * SFTP) y del equipo de Nubimio.
 *
 * - El cliente acepta antes un aviso de riesgo, y queda quién, cuándo y qué texto.
 * - Antes de cambiar nada se guarda una copia de la web entera. Cambios seguidos
 *   (subir una carpeta por FileZilla son cientos) comparten la misma copia.
 * - En las webs montadas por Nubimio, el aviso legal y lo de las cookies no los
 *   toca el cliente: se publican en su nombre y Legal responde de su texto.
 * - El equipo entra con una clave propia, que caduca y no pisa la del cliente.
 */
import fs from 'fs';
import path from 'path';
import { hashApiToken } from './auth';
import { RUTA_AVISO, RUTA_COOKIES } from './avisoweb';
import { RUTA_PROGRAMA_COOKIES } from './cookiesweb';
import { config } from './config';
import { getProject, negocioAll, negocioGet, negocioRun } from './db';
import { bytesSitio } from './sitioacceso';
import { ErrorSitio, exportarZip, importarZip } from './sitios';
import { ServiceRow } from './types';
import { randomAlnum } from './util';

// El texto es de Legal (27-12-2026). Cambiarlo obliga a subir la versión y a aceptarlo de nuevo.
export const AVISO_VERSION = '1';
export const AVISO_TEXTO =
  'Modificar los archivos de tu web puede hacer que deje de funcionar o que se pierdan datos. Usa esta opción solo si tienes conocimientos avanzados. Nubimio guarda copias recientes, pero no garantiza recuperar lo que cambies o elimines. Los cambios que hagas son responsabilidad tuya y repararlos puede tener coste.';
export const AVISO_CASILLA = 'He leído el aviso y acepto el riesgo';

export const DIAS_ACCESO_EQUIPO = 30;
const MAX_COPIAS = 10;
/** Los cambios dentro de este margen comparten la copia hecha antes del primero. */
const MARGEN_COPIA_MS = 10 * 60_000;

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

async function copiar(serviceId: string, ahora: number): Promise<void> {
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
  for (const vieja of listarCopias(serviceId).slice(MAX_COPIAS)) await fs.promises.rm(path.join(dir, `${vieja.id}.zip`), { force: true });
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
    await importarZip(service.id, apartada, { reemplazar: true, bytesSitio: bytesSitio(service) });
  } finally {
    await fs.promises.rm(apartada, { force: true });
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
