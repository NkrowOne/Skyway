/**
 * Punto único de envío de correo de Skyway. TODO lo que sale hacia un cliente
 * (correos de marca, la factura con su PDF, la prueba de Ajustes) pasa por
 * `deliverMail`, que elige el transporte, deja en `mail_log` una fila por
 * mensaje y nunca lanza.
 *
 * Transportes:
 * - `smtp`: el servidor de Contabilidad de siempre (`mailer.ts`).
 * - `mailway`: `POST /v1/send` de Mailway con una clave de envío `mw_…` cuyo
 *   buzón remitente fija Mailway (no se puede enviar como otro). La clave se
 *   guarda cifrada (AES-256-GCM, con una clave en un fichero aparte de la base:
 *   una copia de la base sin ese fichero no la revela) y jamás se devuelve ni
 *   se registra; de ella solo se enseña el prefijo.
 *
 * Si Mailway falla por red o 5xx y hay SMTP configurado y permitido
 * (`mail.fallbackSmtp`), el mismo mensaje se reintenta por SMTP. Los errores
 * 4xx no se reintentan: la causa está en la petición o en la clave y repetirla
 * por otro camino ocultaría el problema.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { copiaDeCorreo } from './copiacorreo';
import { getSmtpSettings } from './company';
import { config } from './config';
import { getSetting, getWorkspace, negocioAll, negocioGet, negocioRun, setSetting } from './db';
import { enEspera } from './espera';
import { MailAttachment, MailError, MailMessage, sendMail } from './mailer';
import { cachedInfo, getInfo, internalPanelUrl, mailwayConfigured, publicBaseConflict, readMailwayConfig } from './mailway';
import { recortarTexto } from './util';

// ---------------------------------------------------------------------------
// Ajustes
// ---------------------------------------------------------------------------

export type MailTransport = 'smtp' | 'mailway';

/** Claves de Ajustes del correo a clientes. La clave de envío (`keyEnc`) es un secreto. */
export const MAIL_SETTING = {
  transport: 'mail.transport',
  fallbackSmtp: 'mail.fallbackSmtp',
  keyEnc: 'mail.mailway.keyEnc',
  keyPrefix: 'mail.mailway.keyPrefix',
  keyId: 'mail.mailway.keyId',
  clientId: 'mail.mailway.clientId',
  clientName: 'mail.mailway.clientName',
  senderEmail: 'mail.mailway.senderEmail',
  senderMailboxId: 'mail.mailway.senderMailboxId',
} as const;

export function getMailTransport(): MailTransport {
  return getSetting(MAIL_SETTING.transport) === 'mailway' ? 'mailway' : 'smtp';
}

/** Por defecto, cierto: sin ajuste guardado se reintenta por SMTP. */
export function getFallbackSmtp(): boolean {
  return getSetting(MAIL_SETTING.fallbackSmtp) !== '0';
}

export function saveMailSettings(patch: { transport?: MailTransport; fallbackSmtp?: boolean }): void {
  if (patch.transport !== undefined) setSetting(MAIL_SETTING.transport, patch.transport);
  if (patch.fallbackSmtp !== undefined) setSetting(MAIL_SETTING.fallbackSmtp, patch.fallbackSmtp ? '1' : '0');
}

// ---------------------------------------------------------------------------
// Clave de envío de Mailway, cifrada
// ---------------------------------------------------------------------------

const KEY_FILE = 'mail-secrets.key';

function claveDeCifrado(crear: boolean): Buffer | null {
  const file = path.join(config.dataDir, KEY_FILE);
  try {
    const hex = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  } catch {
    /* todavía no existe */
  }
  if (!crear) return null;
  const nueva = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, nueva.toString('hex'), { mode: 0o600, flag: 'wx' });
    return nueva;
  } catch {
    // Otra llamada la ha creado entretanto: manda la que quedó en disco.
    const hex = fs.readFileSync(file, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
  }
}

function cifrar(texto: string): string | null {
  const clave = claveDeCifrado(true);
  if (!clave) return null;
  const iv = crypto.randomBytes(12);
  const cifrador = crypto.createCipheriv('aes-256-gcm', clave, iv);
  const ct = Buffer.concat([cifrador.update(texto, 'utf8'), cifrador.final()]);
  return `v1.${Buffer.concat([iv, cifrador.getAuthTag(), ct]).toString('base64url')}`;
}

function descifrar(enc: string | null): string | null {
  if (!enc || !enc.startsWith('v1.')) return null;
  const clave = claveDeCifrado(false);
  if (!clave) return null;
  try {
    const raw = Buffer.from(enc.slice(3), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', clave, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function claveDeEnvio(): string | null {
  return descifrar(getSetting(MAIL_SETTING.keyEnc));
}

export interface MailwaySenderInfo {
  connected: boolean;
  clientId: string | null;
  clientName: string | null;
  senderEmail: string | null;
  keyPrefix: string | null;
  keyId: string | null;
}

export function getMailwaySender(): MailwaySenderInfo {
  const connected = !!getSetting(MAIL_SETTING.keyEnc);
  return {
    connected,
    clientId: getSetting(MAIL_SETTING.clientId),
    clientName: getSetting(MAIL_SETTING.clientName),
    senderEmail: getSetting(MAIL_SETTING.senderEmail),
    keyPrefix: getSetting(MAIL_SETTING.keyPrefix),
    keyId: getSetting(MAIL_SETTING.keyId),
  };
}

/** Guarda la clave recién creada (cifrada) y los datos para mostrarla. Devuelve false si no se pudo cifrar. */
export function saveMailwaySender(input: {
  key: string;
  keyId: string;
  keyPrefix: string;
  clientId: string;
  clientName: string;
  senderEmail: string;
  senderMailboxId: string;
}): boolean {
  const enc = cifrar(input.key);
  if (!enc) return false;
  setSetting(MAIL_SETTING.keyEnc, enc);
  setSetting(MAIL_SETTING.keyId, input.keyId);
  setSetting(MAIL_SETTING.keyPrefix, input.keyPrefix);
  setSetting(MAIL_SETTING.clientId, input.clientId);
  setSetting(MAIL_SETTING.clientName, input.clientName);
  setSetting(MAIL_SETTING.senderEmail, input.senderEmail);
  setSetting(MAIL_SETTING.senderMailboxId, input.senderMailboxId);
  return true;
}

export function clearMailwaySender(): void {
  for (const k of [
    MAIL_SETTING.keyEnc,
    MAIL_SETTING.keyId,
    MAIL_SETTING.keyPrefix,
    MAIL_SETTING.clientId,
    MAIL_SETTING.clientName,
    MAIL_SETTING.senderEmail,
    MAIL_SETTING.senderMailboxId,
  ]) {
    setSetting(k, null);
  }
}

// ---------------------------------------------------------------------------
// Disponibilidad
// ---------------------------------------------------------------------------

export function smtpConfigured(): boolean {
  return !!getSmtpSettings();
}

/** ¿Se puede enviar por Mailway ahora mismo? (clave guardada y legible, y Mailway conectado a Skyway.) */
export function mailwayReady(): boolean {
  return !!claveDeEnvio() && mailwayConfigured() && basesMailway().length > 0;
}

/** ¿Hay un transporte listo? Con Mailway elegido, vale también el SMTP de respaldo si está permitido. */
export function mailReady(): boolean {
  if (getMailTransport() === 'mailway') {
    if (mailwayReady()) return true;
    return getFallbackSmtp() && smtpConfigured();
  }
  return smtpConfigured();
}

// ---------------------------------------------------------------------------
// Registro (mail_log)
// ---------------------------------------------------------------------------

/** Quita de cualquier texto lo que parezca una clave de envío: el registro y las respuestas nunca la llevan. */
function sinSecretos(texto: string): string {
  return texto.replace(/\bmw[a-z]?_[A-Za-z0-9_-]{6,}/g, 'mw_***');
}

function registrar(fila: {
  workspaceId: string | null;
  kind: string;
  to: string;
  subject: string;
  transport: MailTransport;
  status: 'sent' | 'failed';
  error: string | null;
  messageId: string | null;
  operacionHash?: string;
  texto: string;
}): void {
  try {
    negocioRun(
      `INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status, error, message_id, operacion_hash, cuerpo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `ml_${crypto.randomBytes(8).toString('hex')}`,
      Date.now(),
      fila.workspaceId,
      fila.kind.slice(0, 60) || 'otro',
      fila.to.slice(0, 300),
      fila.subject.replace(/[\r\n]+/g, ' ').slice(0, 300),
      fila.transport,
      fila.status,
      fila.error ? sinSecretos(fila.error).slice(0, 500) : null,
      fila.messageId ? fila.messageId.slice(0, 300) : null,
      fila.operacionHash ?? null,
      // Sin copia el certificado de supresión (lo de esa persona se acaba de borrar) ni los avisos a la
      // administración: llevan datos de quien escribe, sin cuenta con la que suprimirlos, y ya llegan a su buzón.
      fila.texto && fila.kind !== 'legal_supresion' && fila.kind !== 'admin_notice' ? copiaDeCorreo(fila.texto) : null,
    );
  } catch {
    /* el registro nunca debe romper el envío */
  }
}

/** Prueba positiva de aceptación del transporte para esta operación (no entrega al buzón). */
const operacionHash = (clave: string): string => crypto.createHash('sha256').update(clave).digest('hex');
export function confirmacionEnvioAutomatico(clave: string): number | null {
  return negocioGet<{ ts: number }>("SELECT ts FROM mail_log WHERE operacion_hash = ? AND status = 'sent' ORDER BY ts DESC LIMIT 1", operacionHash(clave))?.ts ?? null;
}

/** Identificador en `mail_log` de ese envío, para saber después si ha vuelto. */
export function envioAutomatico(clave: string): string | null {
  return negocioGet<{ id: string }>("SELECT id FROM mail_log WHERE operacion_hash = ? AND status = 'sent' ORDER BY ts DESC LIMIT 1", operacionHash(clave))?.id ?? null;
}

/** Identificador en `mail_log` del último envío de un tipo a una cuenta: para saber después si ese correo ha vuelto. */
export function ultimoEnvio(workspaceId: string, kind: string): string | null {
  return (
    negocioGet<{ id: string }>("SELECT id FROM mail_log WHERE workspace_id = ? AND kind = ? AND status = 'sent' ORDER BY rowid DESC LIMIT 1", workspaceId, kind)?.id ??
    null
  );
}

const MOTIVOS_DE_ENTREGA: readonly (readonly [RegExp, string])[] = [
  [/\b5\.1\.1\b|mailbox (?:does not exist|not found)|(?:user|recipient) unknown|unknown (?:user|recipient)|no such (?:user|recipient|mailbox)/i, 'La dirección de destino no existe.'],
  [/\b[45]\.2\.2\b|mailbox (?:is )?full|over quota/i, 'El buzón de destino está lleno.'],
];

/**
 * El motivo de un envío fallido como lo lee una persona: el servidor de correo contesta en inglés y con
 * códigos. Lo que no se reconoce queda igual, sin el código de red. El original sigue en `mail_log`.
 * Detrás de dos puntos, el motivo reconocido va en minúscula.
 */
export function motivoDeEnvio(error: string, trasDosPuntos = false): string {
  const conocido = MOTIVOS_DE_ENTREGA.find(([patron]) => patron.test(error));
  if (!conocido) return error.replace(/\s*\((?:UND_ERR_[A-Z_]+|E[A-Z_]{4,})\)/, '');
  return trasDosPuntos ? conocido[1].charAt(0).toLowerCase() + conocido[1].slice(1) : conocido[1];
}

export interface MailLogItem {
  id: string;
  ts: number;
  workspaceId: string | null;
  workspaceName: string | null;
  kind: string;
  to: string;
  subject: string;
  transport: string;
  status: string;
  /** Como lo lee una persona (`motivoDeEnvio`). */
  error: string | null;
  /** La respuesta del servidor de correo, tal cual. */
  errorOriginal: string | null;
  /** Hay copia del texto (`GET /api/mail/log/:id`). */
  hasText: boolean;
}

export function listMailLog(filter: { id?: string; workspaceId?: string; status?: 'sent' | 'failed'; limit?: number }): MailLogItem[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.id) {
    where.push('m.id = ?');
    params.push(filter.id);
  }
  if (filter.workspaceId) {
    where.push('m.workspace_id = ?');
    params.push(filter.workspaceId);
  }
  if (filter.status) {
    where.push('m.status = ?');
    params.push(filter.status);
  }
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 100) || 100, 1), 500);
  const filas = negocioAll<{
    id: string;
    ts: number;
    workspace_id: string | null;
    workspace_name: string | null;
    kind: string;
    to_addr: string;
    subject: string;
    transport: string;
    status: string;
    error: string | null;
    con_texto: number;
  }>(
    `SELECT m.id, m.ts, m.workspace_id, w.name AS workspace_name, m.kind, m.to_addr, m.subject, m.transport, m.status, m.error, m.cuerpo IS NOT NULL AS con_texto
       FROM mail_log m LEFT JOIN workspaces w ON w.id = m.workspace_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY m.ts DESC, m.rowid DESC LIMIT ?`,
    ...params,
    limit,
  );
  return filas.map((f) => ({
    id: f.id,
    ts: f.ts,
    workspaceId: f.workspace_id,
    workspaceName: f.workspace_name,
    kind: f.kind,
    to: f.to_addr,
    subject: f.subject,
    transport: f.transport,
    status: f.status,
    error: f.error && motivoDeEnvio(f.error),
    errorOriginal: f.error,
    hasText: f.con_texto === 1,
  }));
}

/** Un envío con la copia de su texto; `text` es null si ya se ha borrado o es anterior a guardarlo. */
export function mailLogDetail(id: string): (MailLogItem & { text: string | null }) | null {
  const [item] = listMailLog({ id, limit: 1 });
  if (!item) return null;
  return { ...item, text: negocioGet<{ cuerpo: string | null }>('SELECT cuerpo FROM mail_log WHERE id = ?', id)?.cuerpo ?? null };
}

export interface FilaEnvio {
  ts: number;
  workspace_id: string | null;
  kind: string;
  transport: string;
  status: string;
  devuelto_at: number | null;
}

/** Los envíos desde una fecha, sin leer a quién ni con qué asunto: es lo que ven los agentes (`agentesvistas.ts`). */
export function enviosDesde(desde: number, estado: 'sent' | 'failed' | null, limite: number): FilaEnvio[] {
  return negocioAll<FilaEnvio>(
    `SELECT ts, workspace_id, kind, transport, status, devuelto_at FROM mail_log
      WHERE ts >= ? AND status = COALESCE(?, status) ORDER BY ts DESC, rowid DESC LIMIT ?`,
    desde,
    estado,
    limite,
  );
}

// El plazo del registro (12 meses, y el asunto vaciado a los 30 días) vive en
// la tabla común de conservación: `plazos.ts`.

// ---------------------------------------------------------------------------
// Envío por Mailway
// ---------------------------------------------------------------------------

/** Límites de la API de envío de Mailway (docs/API.md de Mailway §1.2 y §1.3). */
const MAX_ADJUNTOS = 8;
const MAX_BYTES_ADJUNTOS = 10 * 1024 * 1024;
const TIPOS_ADJUNTO = new Set([
  'application/pdf',
  'text/calendar',
  'text/plain',
  'text/csv',
  'application/json',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
const TIMEOUT_MAILWAY_MS = 20_000;
/** Espera antes del segundo intento contra Mailway (ajustable en pruebas). */
let esperaReintentoMs = 800;
export function ajustarEsperaReintentoMailway(ms: number): void {
  esperaReintentoMs = ms;
}

const NO_CONECTO = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);

/**
 * Direcciones del panel de Mailway a las que se puede enviar la clave: la
 * interna del servicio (si la hay) y la pública, salvo que su dominio lo sirva
 * otro servicio de Skyway (la clave iría a parar a él).
 */
function basesMailway(): string[] {
  const cfg = readMailwayConfig();
  const out: string[] = [];
  const interna = internalPanelUrl(cfg.serviceId);
  if (interna) out.push(interna);
  if (cfg.baseUrl && !publicBaseConflict(cfg)) out.push(cfg.baseUrl);
  return out;
}

type ResultadoMailway =
  | { ok: true; messageId: string | null }
  | {
      ok: false;
      error: string;
      /** Red o 5xx: se repite contra Mailway y, si sigue igual, el mismo mensaje se puede probar por SMTP. */
      reintentable: boolean;
      /**
       * Mailway ha respondido que NO lo ha enviado (`status: 'failed'`: su motor de correo lo rechazó o
       * no estaba). Repetirlo enseguida contra Mailway daría el mismo resultado, pero por SMTP no hay
       * riesgo de duplicarlo.
       */
      respaldo?: boolean;
      /** Puede haber salido: la petición llegó, pero no hay una respuesta que lo confirme. */
      incierto?: boolean;
    };

const EMAIL_SIMPLE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/** Direcciones de una cabecera `Nombre <a@b.c>, d@e.f` (Mailway solo admite direcciones sueltas). */
function direcciones(lista: string): string[] {
  return lista
    .split(',')
    .map((d) => {
      const m = d.match(/<([^<>]+)>\s*$/);
      return (m ? m[1] : d).trim();
    })
    .filter((d) => d.length > 0);
}

/** Clave de idempotencia para Mailway: 1–200 caracteres ASCII imprimibles. */
function claveIdempotencia(propia: string | undefined): string {
  if (propia && /^[\x21-\x7e]{1,200}$/.test(propia)) return propia;
  if (propia) return crypto.createHash('sha256').update(propia).digest('hex');
  return crypto.randomUUID();
}

function adjuntosAptos(adjuntos: MailAttachment[] | undefined): boolean {
  if (!adjuntos || adjuntos.length === 0) return true;
  if (adjuntos.length > MAX_ADJUNTOS) return false;
  let total = 0;
  for (const a of adjuntos) {
    if (!TIPOS_ADJUNTO.has(a.contentType.split(';')[0].trim().toLowerCase())) return false;
    total += a.content.length;
  }
  return total <= MAX_BYTES_ADJUNTOS;
}

async function unIntentoMailway(
  base: string,
  clave: string,
  cuerpo: string,
  idempotencia: string,
): Promise<ResultadoMailway> {
  const res = await fetch(`${base}/v1/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${clave}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Idempotency-Key': idempotencia,
    },
    body: cuerpo,
    signal: AbortSignal.timeout(TIMEOUT_MAILWAY_MS),
    // Seguir una redirección llevaría la clave a otra dirección.
    redirect: 'manual',
  });
  const texto = await res.text().catch(() => '');
  let json: { id?: unknown; status?: unknown; messageId?: unknown; error?: unknown; code?: unknown } = {};
  try {
    const parsed: unknown = texto ? JSON.parse(texto) : {};
    if (parsed && typeof parsed === 'object') json = parsed as typeof json;
  } catch {
    /* cuerpo que no es JSON */
  }
  const mensaje = typeof json.error === 'string' && json.error.trim() ? json.error.trim() : null;
  if (res.status >= 300 && res.status < 400) {
    return { ok: false, reintentable: false, error: 'La dirección de Mailway redirige a otra: corrígela en Ajustes → Correo (Mailway).' };
  }
  if (res.status === 401) {
    return {
      ok: false,
      reintentable: false,
      error: `Mailway ha rechazado la clave de envío (401)${mensaje ? `: ${mensaje}` : ''}. Desconecta y vuelve a conectar Mailway en Ajustes → Correo (Mailway).`,
    };
  }
  if (res.status >= 500) {
    return { ok: false, reintentable: true, incierto: true, error: `Mailway ha respondido con un error del servidor (${res.status})${mensaje ? `: ${mensaje}` : ''}.` };
  }
  if (!res.ok) {
    // Un conflicto de idempotencia puede ser un intento anterior en curso o
    // confirmado con un cuerpo distinto; no es una prueba de que no salió.
    return { ok: false, reintentable: false, incierto: res.status === 409, error: `Mailway ha rechazado el envío (${res.status})${mensaje ? `: ${mensaje}` : ''}.` };
  }
  if (json.status === 'sent') {
    return { ok: true, messageId: typeof json.messageId === 'string' ? json.messageId : typeof json.id === 'string' ? json.id : null };
  }
  if (json.status === 'failed' && json.code === 'delivery_unknown') {
    // Se cortó a mitad: quizá salió. Repetirlo por SMTP podría duplicarlo.
    return { ok: false, reintentable: false, incierto: true, error: mensaje ?? 'Mailway no ha confirmado que el mensaje haya salido.' };
  }
  if (json.status === 'failed') {
    return { ok: false, reintentable: false, respaldo: true, error: mensaje ?? 'Mailway no ha podido entregar el mensaje.' };
  }
  return { ok: false, reintentable: false, incierto: true, error: 'La respuesta de Mailway no es válida: comprueba la dirección configurada.' };
}

/** ¿El Mailway conectado admite imágenes en línea? Ante la duda, no. */
async function admiteEnLinea(): Promise<boolean> {
  const info = cachedInfo() ?? (mailwayConfigured() ? await getInfo().catch(() => null) : null);
  return info?.features?.inlineImages === true;
}

async function enviarPorMailway(msg: MailMessage, meta: MailMeta, marca: { fromName: string; replyTo: string }): Promise<ResultadoMailway> {
  const clave = claveDeEnvio();
  if (!clave) return { ok: false, reintentable: true, error: 'Mailway no está conectado para enviar: falta la clave de envío.' };
  const bases = basesMailway();
  if (bases.length === 0) return { ok: false, reintentable: true, error: 'No se ha configurado la dirección del panel de Mailway.' };

  const para = direcciones(msg.to);
  if (para.length === 0 || para.length > 50 || !para.every((d) => EMAIL_SIMPLE.test(d))) {
    return { ok: false, reintentable: false, error: 'La dirección de destino no es válida.' };
  }
  // Un Mailway anterior a la 1.13 no sabe de imágenes en línea: el logotipo
  // llegaría como adjunto suelto y el HTML con una imagen rota. Entonces se
  // manda la versión sin imágenes (la marca en texto) y sin esos adjuntos.
  const conEnLinea = (msg.attachments ?? []).some((a) => a.contentId) && (await admiteEnLinea());
  const adjuntos = (msg.attachments ?? []).filter((a) => conEnLinea || !a.contentId);
  const htmlElegido = conEnLinea || !msg.htmlSinImagenes ? msg.html : msg.htmlSinImagenes;
  const html = htmlElegido && htmlElegido.trim() ? htmlElegido : undefined;
  const text = msg.text && msg.text.trim() ? msg.text : undefined;
  if (!html && !text) return { ok: false, reintentable: false, error: 'El mensaje no tiene contenido.' };
  const respuestas = direcciones(msg.replyTo ?? marca.replyTo).filter((d) => EMAIL_SIMPLE.test(d));

  const cuerpo = JSON.stringify({
    to: para,
    subject: msg.subject,
    ...(html ? { html } : {}),
    ...(text ? { text } : {}),
    ...(marca.fromName ? { fromName: recortarTexto(marca.fromName, 80) } : {}),
    ...(respuestas[0] ? { replyTo: respuestas[0] } : {}),
    ...(msg.headers ? { headers: msg.headers } : {}),
    ...(adjuntos.length > 0
      ? {
          attachments: adjuntos.map((a) => ({
            filename: a.filename,
            contentType: a.contentType,
            content: a.content.toString('base64'),
            ...(a.contentId ? { contentId: a.contentId } : {}),
          })),
        }
      : {}),
  });
  // Un reintento del MISMO envío reutiliza la clave: Mailway no lo duplica.
  const idempotencia = claveIdempotencia(meta.idempotencyKey);

  let ultimo: ResultadoMailway = { ok: false, reintentable: true, error: 'No se ha podido conectar con Mailway.' };
  for (let intento = 0; intento < 2; intento++) {
    if (intento > 0) await new Promise((r) => setTimeout(r, esperaReintentoMs));
    ultimo = await intentarEnBases(bases, clave, cuerpo, idempotencia);
    if (ultimo.ok || !ultimo.reintentable) return ultimo;
  }
  return ultimo;
}

/**
 * Envía por la API de Mailway con otra clave que la general: el remitente lo
 * fija la clave. Es para contestar desde el buzón al que escribieron, en su
 * mismo hilo. En `mail_log` queda `referencia`, nunca la dirección ni el asunto.
 */
export async function enviarConClaveDeBuzon(
  clave: string,
  mensaje: {
    to: string;
    subject: string;
    text: string;
    html: string;
    htmlSinImagenes: string;
    imagenes: readonly { cid: string; filename: string; content: Buffer }[];
    fromName: string;
    replyTo: string;
    headers: Record<string, string>;
  },
  meta: { kind: string; idempotencyKey: string; referencia: string },
): Promise<{ ok: true } | { ok: false; error: string; incierto: boolean }> {
  const bases = basesMailway();
  const { htmlSinImagenes, imagenes, ...resto } = mensaje;
  // Un Mailway sin imágenes en línea las entregaría como adjuntos sueltos: va la marca en texto.
  const cuerpo =
    imagenes.length > 0 && (await admiteEnLinea())
      ? { ...resto, attachments: imagenes.map((i) => ({ filename: i.filename, contentType: 'image/png', content: i.content.toString('base64'), contentId: i.cid })) }
      : { ...resto, html: htmlSinImagenes };
  const r: ResultadoMailway = enEspera()
    ? { ok: false, reintentable: false, error: EN_ESPERA }
    : bases.length === 0
      ? { ok: false, reintentable: false, error: 'No se ha configurado la dirección del panel de Mailway.' }
      : await intentarEnBases(bases, clave, JSON.stringify(cuerpo), claveIdempotencia(meta.idempotencyKey));
  registrar({
    workspaceId: null,
    kind: meta.kind,
    to: meta.referencia,
    subject: '',
    transport: 'mailway',
    status: r.ok ? 'sent' : 'failed',
    error: r.ok ? null : r.error,
    messageId: r.ok ? r.messageId : null,
    texto: '',
  });
  return r.ok ? { ok: true } : { ok: false, error: sinSecretos(r.error), incierto: r.incierto === true };
}

async function intentarEnBases(bases: string[], clave: string, cuerpo: string, idempotencia: string): Promise<ResultadoMailway> {
  for (let i = 0; i < bases.length; i++) {
    try {
      return await unIntentoMailway(bases[i], clave, cuerpo, idempotencia);
    } catch (err: unknown) {
      const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
      const codigo = typeof e?.cause?.code === 'string' ? e.cause.code : typeof e?.code === 'string' ? e.code : null;
      // La petición no llegó a salir: se prueba la siguiente dirección sin riesgo de duplicar.
      if (codigo && NO_CONECTO.has(codigo) && i < bases.length - 1) continue;
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        return { ok: false, reintentable: true, incierto: true, error: `Mailway no ha respondido en ${TIMEOUT_MAILWAY_MS / 1000} s.` };
      }
      return { ok: false, reintentable: true, incierto: !codigo || !NO_CONECTO.has(codigo), error: `No se ha podido conectar con Mailway${codigo ? ` (${codigo})` : ''}.` };
    }
  }
  return { ok: false, reintentable: true, error: 'No se ha podido conectar con Mailway.' };
}

// ---------------------------------------------------------------------------
// Punto único de envío
// ---------------------------------------------------------------------------

export interface MailMeta {
  /** Para qué es el correo: `quote`, `welcome`, `portal_access`, `invoice`, `admin_notice`, `test`… */
  kind: string;
  workspaceId?: string | null;
  /**
   * Clave propia y determinista del mensaje (p. ej. `invoice:<id>:v2`). Con ella,
   * repetir el envío no duplica el correo en Mailway durante 24 h. Sin ella,
   * se genera una aleatoria por envío.
   */
  idempotencyKey?: string;
  /** Sale por Mailway o no sale: el SMTP de respaldo cambiaría el remitente. */
  sinRespaldo?: boolean;
  /** Solo para avisos periódicos durables: registrar inicio antes del transporte. */
  antesDeEnviar?: () => void;
}

export type DeliverResult = { ok: true; transport: MailTransport; messageId?: string } | { ok: false; error: string; incierto?: boolean };

/** Con dos servidores en marcha, el cliente recibiría cada correo dos veces: el que está en espera no envía ninguno. */
const EN_ESPERA = 'Este servidor está en espera y no envía correos.';

/** Nombre y respuesta de la marca. Importado de forma diferida: `brandmail.ts` importa este módulo. */
async function marcaDelCorreo(): Promise<{ fromName: string; replyTo: string }> {
  try {
    const m = await import('./brandmail');
    return { fromName: m.brandName(), replyTo: m.supportEmail() };
  } catch {
    return { fromName: 'Nubimio', replyTo: '' };
  }
}

async function enviarPorSmtp(msg: MailMessage, fromName: string): Promise<{ ok: true } | { ok: false; error: string; incierto?: boolean }> {
  const smtp = getSmtpSettings();
  if (!smtp) return { ok: false, error: 'Falta configurar el correo saliente.' };
  // Si el remitente ya trae nombre («Facturación <facturas@…>») se respeta.
  const conNombre = /<[^<>]+>\s*$/.test(smtp.from);
  try {
    await sendMail({ ...smtp, fromName: smtp.fromName || (conNombre ? '' : fromName) }, msg);
    return { ok: true };
  } catch (err) {
    const error = err instanceof MailError ? err.message : err instanceof Error ? err.message : 'error desconocido';
    return { ok: false, error: error.slice(0, 300), incierto: err instanceof MailError ? err.entregaIncierta : true };
  }
}

/**
 * Envía un correo y deja constancia en `mail_log` (una fila por mensaje, con el
 * resultado final). Nunca lanza.
 */
export async function deliverMail(msg: MailMessage, meta: MailMeta): Promise<DeliverResult> {
  const workspaceId = meta.workspaceId ?? null;
  const kind = meta.kind || 'otro';
  const asunto = typeof msg.subject === 'string' ? msg.subject : '';
  const destino = typeof msg.to === 'string' ? msg.to : '';
  let inicioRegistrado = false;
  const comenzar = () => {
    if (inicioRegistrado || !meta.antesDeEnviar) return;
    meta.antesDeEnviar();
    inicioRegistrado = true;
  };
  const final = (r: DeliverResult, transport: MailTransport, messageId: string | null = null, nota: string | null = null): DeliverResult => {
    registrar({
      workspaceId,
      kind,
      to: destino,
      subject: asunto,
      transport,
      status: r.ok ? 'sent' : 'failed',
      error: r.ok ? nota : r.error,
      messageId,
      texto: typeof msg.text === 'string' ? msg.text : '',
      operacionHash: meta.antesDeEnviar && meta.idempotencyKey ? operacionHash(meta.idempotencyKey) : undefined,
    });
    return r.ok ? r : { ok: false, error: sinSecretos(r.error), ...(meta.antesDeEnviar && r.incierto !== undefined ? { incierto: r.incierto } : {}) };
  };

  try {
    const transporte = getMailTransport();
    if (enEspera()) return final({ ok: false, error: EN_ESPERA }, transporte);
    const permiteRespaldo = !meta.sinRespaldo && getFallbackSmtp() && smtpConfigured();
    const marca = await marcaDelCorreo();

    if (transporte === 'mailway') {
      let intento: ResultadoMailway;
      if (!adjuntosAptos(msg.attachments)) {
        intento = { ok: false, reintentable: true, error: 'Los adjuntos superan el límite de la API de envío de Mailway (5 ficheros, 10 MB, tipos admitidos).' };
      } else {
        comenzar();
        intento = await enviarPorMailway(msg, meta, marca);
      }
      if (intento.ok) return final({ ok: true, transport: 'mailway', ...(intento.messageId ? { messageId: intento.messageId } : {}) }, 'mailway', intento.messageId);
      // Un aviso periódico no se puede perder: ante un error de Mailway que admite reintento (5xx, sin
      // respuesta) hace lo mismo que cualquier correo. Solo lo que no se puede repetir queda sin confirmar.
      const sinConfirmar = intento.incierto === true && !intento.reintentable;
      if ((intento.reintentable || intento.respaldo) && permiteRespaldo) {
        comenzar();
        const smtp = await enviarPorSmtp(msg, marca.fromName);
        if (smtp.ok) return final({ ok: true, transport: 'smtp' }, 'smtp', null, `Mailway falló (${intento.error.slice(0, 200)}); enviado por SMTP.`);
        return final({ ok: false, error: `${intento.error} Respaldo por SMTP: ${smtp.error}`, incierto: smtp.incierto }, 'smtp');
      }
      return final({ ok: false, error: intento.error, incierto: sinConfirmar }, 'mailway');
    }

    if (meta.sinRespaldo) return final({ ok: false, error: 'El envío por Mailway no está activo.' }, 'smtp');
    if (!smtpConfigured()) return final({ ok: false, error: 'Falta configurar el correo saliente.' }, 'smtp');
    comenzar();
    const smtp = await enviarPorSmtp(msg, marca.fromName);
    return smtp.ok ? final({ ok: true, transport: 'smtp' }, 'smtp') : final({ ok: false, error: smtp.error, incierto: smtp.incierto }, 'smtp');
  } catch (err) {
    const error = err instanceof Error ? err.message : 'error desconocido';
    return final({ ok: false, error: error.slice(0, 300), incierto: inicioRegistrado }, getMailTransport());
  }
}

/** Nombre de la cuenta para mostrarlo junto al registro (o null). */
export function nombreDeCuenta(workspaceId: string | null): string | null {
  return workspaceId ? (getWorkspace(workspaceId)?.name ?? null) : null;
}
