/**
 * Servidores: preparación para repartir carga. Hoy todo vive en el servidor
 * local («Este servidor», fila `srv_local`, `workspaces.server_id` nulo); los
 * remotos, por ahora, solo se registran y se vigilan, sin desplegar en ellos.
 *
 * - Un Skyway remoto se sondea con su token `sky_` en `GET /api/system`, la ruta
 *   de solo lectura que ya da versión y estado de la máquina.
 * - Un Mailway remoto, con su token `mwt_` en `GET /api/integrations/info`.
 * - El token se guarda cifrado con una clave en un fichero aparte de la base y
 *   no se devuelve nunca. Las redirecciones no se siguen: llevarían el token a
 *   otro sitio.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { config } from './config';
import { negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, transaction } from './db';
import { id as newId, now } from './util';

export const LOCAL_SERVER_ID = 'srv_local';
export type ServerKind = 'skyway' | 'mailway';
export type ServerStatus = 'ok' | 'down' | 'unknown';

export interface ServerRow {
  id: string;
  name: string;
  kind: ServerKind;
  base_url: string;
  token_enc: string | null;
  region: string | null;
  notes: string | null;
  is_local: number;
  status: ServerStatus;
  last_checked_at: number | null;
  last_ok_at: number | null;
  last_error: string | null;
  version: string | null;
  stats: string;
  created_at: number;
}

/** Forma pública: sin token (solo si lo hay). */
export interface ServerView {
  id: string;
  name: string;
  kind: ServerKind;
  baseUrl: string;
  region: string | null;
  notes: string | null;
  isLocal: boolean;
  hasToken: boolean;
  status: ServerStatus;
  lastCheckedAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  version: string | null;
  stats: Record<string, unknown>;
  accounts: number;
  createdAt: number;
}

export class ServerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// ---------- token cifrado ----------

const KEY_FILE = 'servers.key';

function claveTokens(): Buffer {
  const file = path.join(config.dataDir, KEY_FILE);
  try {
    const hex = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  } catch {
    /* todavía no existe */
  }
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, key.toString('hex'), { mode: 0o600, flag: 'wx' });
    return key;
  } catch {
    // Otra llamada la creó entretanto: se usa la que quedó en disco.
    return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  }
}

export function cifrarToken(token: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', claveTokens(), iv);
  const ct = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url')}`;
}

export function descifrarToken(enc: string | null): string | null {
  if (!enc || !enc.startsWith('v1.')) return null;
  try {
    const raw = Buffer.from(enc.slice(3), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', claveTokens(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// ---------- validación ----------

const TOKEN_RE: Record<ServerKind, RegExp> = {
  skyway: /^sky_[A-Za-z0-9_-]{8,200}$/,
  mailway: /^mwt_[A-Za-z0-9_-]{8,500}$/,
};

/** Valida una URL base: http(s), sin credenciales, consulta ni fragmento; sin barra final. */
export function parseBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ServerError(400, 'invalid_base_url', 'La dirección del servidor no es válida.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ServerError(400, 'invalid_base_url', 'La dirección del servidor debe empezar por https:// o http://.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ServerError(400, 'invalid_base_url', 'La dirección del servidor no puede incluir credenciales, parámetros ni fragmentos.');
  }
  return url.toString().replace(/\/+$/, '');
}

export function validarToken(kind: ServerKind, token: string): void {
  if (!TOKEN_RE[kind].test(token)) {
    throw new ServerError(
      400,
      'invalid_token',
      kind === 'skyway' ? 'El token no es válido: debe empezar por «sky_».' : 'El token no es válido: debe empezar por «mwt_».',
    );
  }
}

// ---------- acceso a datos ----------

export function getServer(serverId: string): ServerRow | undefined {
  return negocioGet<ServerRow>('SELECT * FROM servers WHERE id = ?', serverId);
}

export function countAccounts(server: ServerRow): number {
  const row = server.is_local
    ? negocioGet<{ c: number }>('SELECT COUNT(*) AS c FROM workspaces WHERE server_id IS NULL OR server_id = ?', server.id)
    : negocioGet<{ c: number }>('SELECT COUNT(*) AS c FROM workspaces WHERE server_id = ?', server.id);
  return row?.c ?? 0;
}

export function serverView(row: ServerRow): ServerView {
  let stats: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.stats || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stats = parsed as Record<string, unknown>;
  } catch {
    /* estadísticas ilegibles: se omiten */
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    baseUrl: row.base_url,
    region: row.region,
    notes: row.notes,
    isLocal: row.is_local === 1,
    hasToken: !!row.token_enc,
    status: row.status,
    lastCheckedAt: row.last_checked_at,
    lastOkAt: row.last_ok_at,
    lastError: row.last_error,
    version: row.version,
    stats,
    accounts: countAccounts(row),
    createdAt: row.created_at,
  };
}

export function listServers(): ServerView[] {
  return negocioAll<ServerRow>('SELECT * FROM servers ORDER BY is_local DESC, created_at ASC, id ASC').map(serverView);
}

export function createServer(input: {
  name: string;
  kind: ServerKind;
  baseUrl: string;
  token: string;
  region?: string | null;
  notes?: string | null;
}): ServerRow {
  const baseUrl = parseBaseUrl(input.baseUrl);
  validarToken(input.kind, input.token);
  if (negocioGet('SELECT 1 AS x FROM servers WHERE kind = ? AND base_url = ?', input.kind, baseUrl)) {
    throw new ServerError(409, 'server_exists', 'Ya hay un servidor registrado con esa dirección.');
  }
  const serverId = newId('srv');
  negocioRun(
    "INSERT INTO servers (id, name, kind, base_url, token_enc, region, notes, is_local, status, stats, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'unknown', '{}', ?)",
    serverId,
    input.name,
    input.kind,
    baseUrl,
    cifrarToken(input.token),
    input.region || null,
    input.notes || null,
    now(),
  );
  return getServer(serverId)!;
}

export function updateServer(
  serverId: string,
  patch: { name?: string; baseUrl?: string; token?: string; region?: string | null; notes?: string | null },
): ServerRow {
  const row = getServer(serverId);
  if (!row) throw new ServerError(404, 'server_not_found', 'El servidor no existe.');
  if (row.is_local && (patch.baseUrl !== undefined || patch.token !== undefined)) {
    throw new ServerError(400, 'server_local', 'El servidor local no tiene dirección ni token que cambiar.');
  }
  const sets: string[] = [];
  const params: unknown[] = [];
  let conexion = false;
  if (patch.name !== undefined) {
    sets.push('name = ?');
    params.push(patch.name);
  }
  if (patch.region !== undefined) {
    sets.push('region = ?');
    params.push(patch.region || null);
  }
  if (patch.notes !== undefined) {
    sets.push('notes = ?');
    params.push(patch.notes || null);
  }
  if (patch.baseUrl !== undefined) {
    const baseUrl = parseBaseUrl(patch.baseUrl);
    if (baseUrl !== row.base_url) {
      if (negocioGet('SELECT 1 AS x FROM servers WHERE kind = ? AND base_url = ? AND id != ?', row.kind, baseUrl, row.id)) {
        throw new ServerError(409, 'server_exists', 'Ya hay un servidor registrado con esa dirección.');
      }
      // El token guardado se envía en cada sondeo a `base_url`: llevar el
      // servidor a otro origen sin cambiar el token se lo entregaría a quien
      // controle la dirección nueva. Por eso, a otro origen, token nuevo.
      if (row.token_enc && patch.token === undefined && new URL(baseUrl).origin !== new URL(row.base_url).origin) {
        throw new ServerError(400, 'token_required', 'Para cambiar la dirección, introduce también el token del servidor en la dirección nueva.');
      }
      sets.push('base_url = ?');
      params.push(baseUrl);
      conexion = true;
    }
  }
  if (patch.token !== undefined) {
    validarToken(row.kind, patch.token);
    sets.push('token_enc = ?');
    params.push(cifrarToken(patch.token));
    conexion = true;
  }
  // Otra dirección u otro token: lo comprobado antes ya no vale.
  if (conexion) sets.push("status = 'unknown'", 'last_error = NULL');
  if (sets.length > 0) negocioRun(`UPDATE servers SET ${sets.join(', ')} WHERE id = ?`, ...params, serverId);
  return getServer(serverId)!;
}

export function deleteServer(serverId: string): void {
  const row = getServer(serverId);
  if (!row) throw new ServerError(404, 'server_not_found', 'El servidor no existe.');
  if (row.is_local) throw new ServerError(400, 'server_local', 'El servidor local no se puede eliminar.');
  transaction(() => {
    if (countAccounts(row) > 0) {
      throw new ServerError(409, 'server_in_use', 'El servidor tiene cuentas asignadas: muévelas a otro antes de eliminarlo.');
    }
    negocioRun('DELETE FROM servers WHERE id = ?', serverId);
  });
  resolveAlertsByDedupe(alertKey(serverId));
}

/** Asigna una cuenta a un servidor (null o el local = «Este servidor»). */
export function assignWorkspaceServer(workspaceId: string, serverId: string | null): string | null {
  let valor: string | null = null;
  if (serverId && serverId !== LOCAL_SERVER_ID) {
    if (!getServer(serverId)) throw new ServerError(404, 'server_not_found', 'El servidor no existe.');
    valor = serverId;
  } else if (serverId && !getServer(serverId)) {
    throw new ServerError(404, 'server_not_found', 'El servidor no existe.');
  }
  negocioRun('UPDATE workspaces SET server_id = ? WHERE id = ?', valor, workspaceId);
  return valor;
}

// ---------- comprobación ----------

const CHECK_TIMEOUT_MS = 8_000;
const CHECK_EVERY_MS = 5 * 60_000;
const alertKey = (serverId: string): string => `server:${serverId}:down`;

interface Sondeo {
  version: string | null;
  stats: Record<string, unknown>;
}

function mensajeDeError(err: unknown): string {
  if (err instanceof Error) {
    const causa = (err as Error & { cause?: { code?: string } }).cause?.code;
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'No ha respondido a tiempo.';
    return `No se ha podido conectar${causa ? ` (${causa})` : ''}.`;
  }
  return 'No se ha podido conectar.';
}

async function sondear(row: ServerRow): Promise<Sondeo> {
  const token = descifrarToken(row.token_enc);
  if (!token) throw new Error('No se puede leer el token guardado: vuelve a introducirlo.');
  const ruta = row.kind === 'skyway' ? '/api/system' : '/api/integrations/info';
  let res: Response;
  try {
    res = await fetch(`${row.base_url}${ruta}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(mensajeDeError(err));
  }
  if (res.status >= 300 && res.status < 400) throw new Error('El servidor redirige a otra dirección: revisa la URL.');
  if (res.status === 401 || res.status === 403) throw new Error('El servidor ha rechazado el token.');
  if (!res.ok) throw new Error(`El servidor ha respondido con el estado ${res.status}.`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error('La respuesta del servidor no es válida.');
  }
  if (!body || typeof body !== 'object') throw new Error('La respuesta del servidor no es válida.');
  const b = body as Record<string, unknown>;
  const version = typeof b.version === 'string' ? b.version.slice(0, 40) : null;
  if (!version) throw new Error('La respuesta del servidor no es la esperada: no indica su versión.');
  const stats: Record<string, unknown> = {};
  if (row.kind === 'skyway') {
    const host = (b.host && typeof b.host === 'object' ? b.host : {}) as Record<string, unknown>;
    if (typeof b.docker === 'boolean') stats.docker = b.docker;
    if (typeof host.cpus === 'number') stats.cpus = host.cpus;
    if (Array.isArray(host.load) && typeof host.load[0] === 'number') stats.load1 = host.load[0];
    if (typeof host.totalMem === 'number') stats.memTotalMb = Math.round(host.totalMem / 1048576);
    if (typeof host.freeMem === 'number') stats.memFreeMb = Math.round(host.freeMem / 1048576);
    const disk = (b.disk && typeof b.disk === 'object' ? b.disk : null) as Record<string, unknown> | null;
    if (disk && typeof disk.total === 'number' && typeof disk.free === 'number') {
      stats.diskTotalMb = Math.round(disk.total / 1048576);
      stats.diskFreeMb = Math.round(disk.free / 1048576);
    }
  } else if (typeof b.brandName === 'string') {
    stats.brandName = b.brandName.slice(0, 80);
  }
  return { version, stats };
}

/** El servidor local no se sondea por red: está vivo si esto responde. */
function estadoLocal(): Sondeo {
  const c = (sql: string) => negocioGet<{ c: number }>(sql)?.c ?? 0;
  return {
    version: config.version,
    stats: {
      cpus: os.cpus().length,
      load1: Math.round(os.loadavg()[0] * 100) / 100,
      memTotalMb: Math.round(os.totalmem() / 1048576),
      memFreeMb: Math.round(os.freemem() / 1048576),
      workspaces: c('SELECT COUNT(*) AS c FROM workspaces'),
      projects: c('SELECT COUNT(*) AS c FROM projects'),
    },
  };
}

/**
 * Comprueba un servidor y guarda el resultado. Al caer, alerta (una sola alerta
 * abierta por servidor); al volver, la resuelve. Nunca lanza.
 */
export async function checkServer(serverId: string): Promise<ServerRow | undefined> {
  const row = getServer(serverId);
  if (!row) return undefined;
  const t = now();
  let resultado: { ok: true; sondeo: Sondeo } | { ok: false; error: string };
  try {
    resultado = { ok: true, sondeo: row.is_local ? estadoLocal() : await sondear(row) };
  } catch (err) {
    resultado = { ok: false, error: (err instanceof Error ? err.message : 'No se ha podido comprobar.').slice(0, 300) };
  }
  // El servidor pudo borrarse mientras se esperaba la respuesta.
  if (!getServer(serverId)) return undefined;
  if (resultado.ok) {
    negocioRun(
      "UPDATE servers SET status = 'ok', last_checked_at = ?, last_ok_at = ?, last_error = NULL, version = ?, stats = ? WHERE id = ?",
      t,
      t,
      resultado.sondeo.version,
      JSON.stringify(resultado.sondeo.stats),
      serverId,
    );
    if (row.status === 'down') auditSystem('server_recovered', row.name);
    resolveAlertsByDedupe(alertKey(serverId));
  } else {
    negocioRun("UPDATE servers SET status = 'down', last_checked_at = ?, last_error = ? WHERE id = ?", t, resultado.error, serverId);
    if (row.status !== 'down') auditSystem('server_down', `${row.name}: ${resultado.error}`);
    fireAlert({
      severity: 'critical',
      type: 'server_down',
      title: `Servidor sin respuesta: ${row.name}`,
      message: `${row.kind === 'skyway' ? 'El Skyway' : 'El Mailway'} «${row.name}» no responde: ${resultado.error}`,
      explanation: 'Se vuelve a comprobar cada 5 minutos y la alerta se resolverá automáticamente cuando responda.',
      dedupeKey: alertKey(serverId),
    });
  }
  return getServer(serverId);
}

/** Comprueba todos los servidores en paralelo. */
export async function checkAllServers(): Promise<void> {
  const ids = negocioAll<{ id: string }>('SELECT id FROM servers').map((r) => r.id);
  await Promise.allSettled(ids.map((i) => checkServer(i)));
}

let timer: NodeJS.Timeout | null = null;
let primera: NodeJS.Timeout | null = null;
let enCurso = false;

async function ciclo(warn: (msg: string) => void): Promise<void> {
  if (enCurso) return;
  enCurso = true;
  try {
    await checkAllServers();
  } catch (err) {
    warn(`Comprobación de servidores: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    enCurso = false;
  }
}

/** Tarea periódica: primera comprobación a los 20 s del arranque y después cada 5 minutos. */
export function startServerWatch(log: { warn: (msg: string) => void }): void {
  if (timer) return;
  primera = setTimeout(() => void ciclo(log.warn), 20_000);
  primera.unref();
  timer = setInterval(() => void ciclo(log.warn), CHECK_EVERY_MS);
  timer.unref();
}

export function stopServerWatch(): void {
  if (timer) clearInterval(timer);
  if (primera) clearTimeout(primera);
  timer = null;
  primera = null;
}
