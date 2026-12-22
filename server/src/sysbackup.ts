import fs from 'fs';
import path from 'path';
import { config } from './config';
import { copiarBase } from './hilobase';

/**
 * Backups del propio panel (skyway.db): usuarios, proyectos, servicios,
 * variables, dominios y auditoría. Los backups por servicio cubren las bases
 * de datos de los proyectos; esto cubre el cerebro de Skyway.
 *
 * El snapshot se hace con VACUUM INTO (copia consistente y compactada aunque
 * la BD esté en uso) sobre un fichero temporal que se renombra al final: nunca
 * queda un backup a medias con nombre definitivo. Se ejecuta en otro hilo
 * (`hilobase.ts`) para que el panel siga respondiendo mientras tanto.
 *
 * Restaurar es deliberadamente manual (parar Skyway y reemplazar
 * /data/skyway.db): un endpoint que sustituyera la BD en caliente podría
 * dejar el proceso con estado inconsistente en memoria.
 */

export const SYSTEM_BACKUP_RETENTION = 7;
/** Días anteriores de los que se conserva además la última copia. */
export const SYSTEM_BACKUP_DAYS = 7;

const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function systemBackupDir(): string {
  return path.join(config.dataDir, 'backups', 'skyway');
}

export interface SystemBackupEntry {
  file: string;
  size: number;
  createdAt: number;
}

export function listSystemBackups(): SystemBackupEntry[] {
  const dir = systemBackupDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => SAFE_FILE.test(f) && f.endsWith('.db'))
    .map((file) => {
      const st = fs.statSync(path.join(dir, file));
      return { file, size: st.size, createdAt: st.mtimeMs };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function resolveSystemBackupFile(file: string): string | null {
  if (!SAFE_FILE.test(file) || !file.endsWith('.db')) return null;
  const full = path.join(systemBackupDir(), file);
  return fs.existsSync(full) ? full : null;
}

export function deleteSystemBackup(file: string): boolean {
  const full = resolveSystemBackupFile(file);
  if (!full) return false;
  fs.rmSync(full);
  return true;
}

let enCurso: Promise<SystemBackupEntry> | null = null;

/**
 * Crea una copia ahora. Solo se hace una a la vez: quien la pide mientras otra
 * está en marcha recibe el resultado de esa.
 */
export function createSystemBackup(): Promise<SystemBackupEntry> {
  if (enCurso) return enCurso;
  const dir = systemBackupDir();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = `skyway-${stamp}.db`;
  const full = path.join(dir, file);
  const tmp = `${full}.tmp`;
  fs.rmSync(tmp, { force: true });

  const { resultado, terminado } = copiarBase(tmp);
  const copia = resultado.then(() => {
    const st = fs.statSync(tmp);
    if (st.size < 4096) throw new Error('la copia generada tiene un tamaño anormalmente reducido');
    fs.renameSync(tmp, full);
    return { file, size: st.size, createdAt: st.mtimeMs };
  });
  enCurso = copia;
  copia.then(
    () => {
      enCurso = null;
    },
    async () => {
      // Cortar el hilo no interrumpe a SQLite a media escritura: el resto se
      // borra, y se admite otra copia, cuando el hilo ha terminado de verdad.
      await terminado;
      enCurso = null;
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* lo retira el siguiente arranque */
      }
    }
  );
  return copia;
}

/** Al arrancar no hay ninguna copia en marcha: todo `.tmp` es de una que se cortó. */
export function limpiarCopiasAMedias(): number {
  const dir = systemBackupDir();
  if (!fs.existsSync(dir)) return 0;
  const restos = fs.readdirSync(dir).filter((f) => SAFE_FILE.test(f) && f.endsWith('.db.tmp'));
  for (const f of restos) fs.rmSync(path.join(dir, f), { force: true });
  return restos.length;
}

/** El día del calendario del servidor, el mismo con el que decide el planificador. */
function diaDe(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/**
 * Aplica la retención: conserva las `keep` más recientes y, además, la última
 * de cada uno de los `days` días anteriores. Cada actualización deja su propia
 * copia: contando solo las más recientes, un día con varias actualizaciones
 * se llevaba por delante las de toda la semana y no quedaba a dónde volver.
 */
export function pruneSystemBackups(keep = SYSTEM_BACKUP_RETENTION, days = SYSTEM_BACKUP_DAYS, now = new Date()): void {
  const pendientes = new Set<string>();
  // Por fecha y no restando 24 h: el día del cambio de hora no dura 24.
  for (let i = 1; i <= days; i++) {
    pendientes.add(diaDe(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12).getTime()));
  }
  // La lista viene de la más nueva a la más antigua: la primera de cada día es la última de ese día.
  listSystemBackups().forEach((copia, i) => {
    const ultimaDeSuDia = pendientes.delete(diaDe(copia.createdAt));
    if (i >= keep && !ultimaDeSuDia) deleteSystemBackup(copia.file);
  });
}
