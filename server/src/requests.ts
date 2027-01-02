/**
 * Solicitudes: de presupuesto desde la web pública y de cambio o soporte desde
 * el Área de clientes. Llegan de gente anónima a través del portal, así que
 * todo se acota aquí (tamaños, `meta`, idempotencia por `externalId`) y el aviso
 * al administrador por correo se agrupa: como mucho uno cada dos minutos. La
 * alerta del panel sale siempre, una por solicitud. El correo que no sale se
 * repite (`avisoseguro.ts`): lo que falta por avisar está en `aviso_at`.
 */
import crypto from 'node:crypto';
import { intencionCorreo } from './correopresupuestointencion';
import { pedirAcuse } from './acusesolicitud';
import { alCambiarEstado, alEliminar, type CambiosSolicitud } from './gestiontienda';
import { pedirCierre } from './cierresolicitud';
import { avisarSeguro, avisoResuelto, tocaAvisar } from './avisoseguro';
import { notifyAdmin, portalPublicUrl } from './brandmail';
import { skywayPublicUrl } from './sso';
import { ALFABETO_CODIGO_CLIENTE, getWorkspace, negocioAll, negocioGet, negocioRun, transaction } from './db';
import { QuoteError } from './quotes';
import { asuntoConPrioridad, MARCA_PRIORITARIO, tieneSoportePrioritario } from './soporteprioritario';
import type { ExtensionDominio } from './provision';
import { esNoRenovacionDominio, huellaGestion, identidadGestion, leerGestion, prepararRegistroGestion } from './gestioncontrato';
import { intencionDominioPrevia, leerIntencionDominio } from './intenciondominio';
import { esMetaCambioWeb, huellaCambioWeb, leerCambioWeb, prepararCambioWeb } from './cambiowebportal';
import { borrarImagenesDeSolicitud } from './imagenessolicitud';
import { id as newId, safeParse } from './util';

export type RequestKind = 'quote' | 'change' | 'support' | 'other';
export type RequestStatus = 'new' | 'in_progress' | 'done' | 'archived';
export type RequestSource = 'web_form' | 'portal' | 'admin';

/** Por dónde ha llegado: la lista es una sola para todos los canales. */
export type CanalSolicitud = 'web' | 'area' | 'nubi' | 'whatsapp' | 'panel';

export interface RequestRow {
  id: string;
  /** «SOL-7K4Q», o el código de sus fotografías si lo tiene: el cliente solo ve uno. Null en las antiguas. */
  numero: string | null;
  canal: CanalSolicitud;
  kind: RequestKind;
  status: RequestStatus;
  source: RequestSource;
  workspaceId: string | null;
  workspaceName: string | null;
  userEmail: string | null;
  name: string;
  company: string;
  email: string;
  phone: string;
  subject: string;
  message: string;
  meta: Record<string, string | string[]>;
  quoteId: string | null;
  presupuestoCorreoAuto?: { estado:string; motivo:string|null };
  /** «CAMBIO-7K4Q»: el código del asunto de los correos de esta solicitud. */
  referencia: string | null;
  notes: string;
  /** La última vez que se contestó por correo desde el panel. */
  respondidaAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface RequestDbRow {
  id: string;
  numero: string | null;
  external_id: string | null;
  kind: RequestKind;
  status: RequestStatus;
  source: RequestSource;
  workspace_id: string | null;
  user_email: string | null;
  name: string;
  company: string;
  email: string;
  phone: string;
  subject: string;
  message: string;
  meta: string;
  quote_id: string | null;
  auto_quote_estado: string | null;
  auto_quote_motivo: string | null;
  notes: string;
  created_at: number;
  updated_at: number;
  aviso_at: number | null;
  respondida_at: number | null;
  referencia: string | null;
}

const KINDS: readonly RequestKind[] = ['quote', 'change', 'support', 'other'];
const SOURCES: readonly RequestSource[] = ['web_form', 'portal', 'admin'];
const STATUSES: readonly RequestStatus[] = ['new', 'in_progress', 'done', 'archived'];
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

/** Límites de lo que puede guardar una solicitud. */
export const REQUEST_LIMITS = {
  externalId: { min: 8, max: 80 },
  name: 120,
  company: 160,
  email: 200,
  phone: 40,
  subject: 200,
  message: 5000,
  notes: 5000,
  metaKeys: 30,
  metaKey: 60,
  metaValue: 500,
  metaList: 20,
} as const;

// eslint-disable-next-line no-control-regex
const CONTROL_LINEA = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_TEXTO = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const linea = (v: unknown): string => (typeof v === 'string' ? v.replace(CONTROL_LINEA, ' ').replace(/\s+/g, ' ').trim() : '');
const texto = (v: unknown): string => (typeof v === 'string' ? v.replace(CONTROL_TEXTO, '').replace(/\r\n?/g, '\n').trim() : '');

/**
 * Acota `meta`: 30 claves como mucho, valores de texto de hasta 500 caracteres
 * y listas de hasta 20 textos. Lo que no cumple se rechaza (no se recorta en
 * silencio: el portal tiene que saber que ha mandado algo que no cabe).
 */
export function sanitizeMeta(meta: unknown, errors: Record<string, string>): Record<string, string | string[]> {
  if (meta === undefined || meta === null) return {};
  if (typeof meta !== 'object' || Array.isArray(meta)) {
    errors.meta = 'El campo meta debe ser un objeto.';
    return {};
  }
  const entradas = Object.entries(meta as Record<string, unknown>);
  if (entradas.length > REQUEST_LIMITS.metaKeys) {
    errors.meta = `Como máximo ${REQUEST_LIMITS.metaKeys} campos adicionales.`;
    return {};
  }
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of entradas) {
    const key = linea(k);
    if (!key || key.length > REQUEST_LIMITS.metaKey || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      errors.meta = `El nombre de campo «${key.slice(0, 40)}» no es válido.`;
      return {};
    }
    if (typeof v === 'string') {
      if (v.length > REQUEST_LIMITS.metaValue) {
        errors.meta = `El campo «${key}» supera ${REQUEST_LIMITS.metaValue} caracteres.`;
        return {};
      }
      out[key] = texto(v);
    } else if (Array.isArray(v)) {
      if (v.length > REQUEST_LIMITS.metaList || v.some((x) => typeof x !== 'string' || x.length > REQUEST_LIMITS.metaValue)) {
        errors.meta = `El campo «${key}» debe ser una lista de hasta ${REQUEST_LIMITS.metaList} textos de ${REQUEST_LIMITS.metaValue} caracteres como máximo.`;
        return {};
      }
      out[key] = (v as string[]).map(linea);
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[key] = String(v);
    } else {
      errors.meta = `El campo «${key}» debe ser un texto o una lista de textos.`;
      return {};
    }
  }
  return out;
}

/** El asistente del Área y WhatsApp se anotan en `meta.canal`; el portal solo admite el primero (`routes/portal.ts`). */
function canalDe(source: RequestSource, meta: Record<string, string | string[]>): CanalSolicitud {
  if (source !== 'portal') return source === 'admin' ? 'panel' : 'web';
  return meta.canal === 'WhatsApp' ? 'whatsapp' : meta.canal === CANAL_NUBI ? 'nubi' : 'area';
}
export const CANAL_NUBI = 'Nubi';

function view(r: RequestDbRow): RequestRow {
  const meta = safeParse<Record<string, string | string[]>>(r.meta, {});
  return {
    id: r.id,
    numero: r.numero,
    canal: canalDe(r.source, meta),
    kind: r.kind,
    status: r.status,
    source: r.source,
    workspaceId: r.workspace_id,
    workspaceName: r.workspace_id ? getWorkspace(r.workspace_id)?.name ?? null : null,
    userEmail: r.user_email,
    name: r.name,
    company: r.company,
    email: r.email,
    phone: r.phone,
    subject: r.subject,
    message: r.message,
    meta,
    quoteId: r.quote_id,
    ...(r.auto_quote_estado ? { presupuestoCorreoAuto:{estado:r.auto_quote_estado,motivo:r.auto_quote_motivo} } : {}),
    referencia: r.referencia,
    notes: r.notes,
    respondidaAt: r.respondida_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function getRequest(requestId: string): RequestRow | null {
  const r = negocioGet<RequestDbRow>('SELECT * FROM requests WHERE id = ?', requestId);
  return r ? view(r) : null;
}

/** Un código que no lleva ninguna otra. No es correlativo: diría cuántas solicitudes hay. */
function codigoLibre(prefijo: 'CAMBIO' | 'SOL'): string {
  for (;;) {
    const codigo = `${prefijo}-${Array.from({ length: 4 }, () => ALFABETO_CODIGO_CLIENTE[crypto.randomInt(ALFABETO_CODIGO_CLIENTE.length)]).join('')}`;
    if (!negocioGet('SELECT 1 AS n FROM requests WHERE referencia = ? OR numero = ?', codigo, codigo)) return codigo;
  }
}

/** El código de las fotografías de un cambio. No es un secreto: el correo que lo lleva solo cuenta si lo envía el cliente. */
export const referenciaNueva = (): string => codigoLibre('CAMBIO');

/** Solo un código nuestro, nunca otro texto: es lo que ven los agentes. */
export const esReferencia = (t: string | null): t is string => /^CAMBIO-[A-Z\d]{4}$/.test(t ?? '');

const RE_REFERENCIA = /(?<![A-Z\d])CAMBIO[\s-]*([A-Z\d]{4})(?![A-Z\d])/gi;

const CORREOS_POR_SOLICITUD = 5;
const PLAZO_CORREOS_MS = 30 * 86_400_000;

/**
 * La solicitud de un correo, por el código de su asunto. El código solo ordena: se
 * puede adivinar o reenviar, y lo que llega así acaba en una página web. Por eso
 * cuenta solo si lo envía el cliente que la hizo, con el dominio comprobado
 * (DMARC), a una solicitud abierta y reciente. Si algo no cuadra, el correo sigue
 * en la bandeja normal y no se dice por qué (condiciones de Ciberseguridad, 23-12-2026).
 */
export function solicitudDelCorreo(c: { asunto: string; de: string; dominioComprobado: boolean; recibidaAt: number }): string | null {
  if (!c.dominioComprobado) return null;
  const codigos = new Set([...c.asunto.matchAll(RE_REFERENCIA)].map((m) => `CAMBIO-${m[1].toUpperCase()}`));
  const suyas = [...codigos].flatMap((x) => negocioGet<RequestDbRow>('SELECT * FROM requests WHERE referencia = ?', x) ?? []);
  // Con dos códigos no se sabe de cuál es. «Cambio hora» no es un código: no hay ninguna solicitud con él.
  if (suyas.length !== 1) return null;
  const r = suyas[0];
  // Las nuevas solicitudes contextuales requieren revisión humana, no la automatización del correo.
  if (esMetaCambioWeb(safeParse<unknown>(r.meta, {}))) return null;
  if (r.kind !== 'change' || (r.status !== 'new' && r.status !== 'in_progress') || c.recibidaAt - r.created_at > PLAZO_CORREOS_MS) return null;
  const de = c.de.trim().toLowerCase();
  const deLaCuenta = r.workspace_id ? getWorkspace(r.workspace_id)?.billing_email : null;
  if (![r.email, r.user_email, deLaCuenta].some((x) => x?.trim().toLowerCase() === de)) return null;
  const { n } = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM captacion_respuestas WHERE solicitud_id = ?', r.id)!;
  return n < CORREOS_POR_SOLICITUD ? r.id : null;
}

/** Cuántos correos han llegado de cada solicitud: ni el remitente ni nada de lo que dicen. */
export function correosPorSolicitud(): Map<string, number> {
  return new Map(
    negocioAll<{ id: string; n: number }>('SELECT solicitud_id AS id, COUNT(*) AS n FROM captacion_respuestas WHERE solicitud_id IS NOT NULL GROUP BY solicitud_id').map((r) => [r.id, r.n]),
  );
}

export function listRequests(filter: { status?: string; kind?: string } = {}): RequestRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    where.push('status = ?');
    params.push(filter.status);
  }
  if (filter.kind) {
    where.push('kind = ?');
    params.push(filter.kind);
  }
  return negocioAll<RequestDbRow>(`SELECT * FROM requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 500`, ...params).map(view);
}

export function countNewRequests(): number {
  return negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE status = 'new'")!.n;
}

/**
 * Solicitud ya registrada con ese `externalId` en la MISMA cuenta (o, sin cuenta,
 * del formulario público). El identificador es único en toda la tabla, pero la
 * idempotencia se resuelve por (identificador, cuenta): si lo tiene otra cuenta
 * (o el formulario), `409 conflict` sin ningún dato suyo; antes se devolvía la
 * solicitud ajena y, en una ampliación, su presupuesto.
 */
function previaDe(externalId: string, workspaceId: string | null): string | null {
  const previa = negocioGet<{ id: string; workspace_id: string | null }>('SELECT id, workspace_id FROM requests WHERE external_id = ?', externalId);
  if (!previa) return null;
  if ((previa.workspace_id ?? null) !== workspaceId) {
    throw new QuoteError(409, 'conflict', 'Ese identificador ya se ha usado en otra solicitud. Genera uno nuevo.');
  }
  return previa.id;
}

/** El dominio que el formulario de la web dice que hay que comprar (`meta.dominio`), o null. */
export function dominioSolicitado(meta: unknown): ExtensionDominio | null {
  const d = meta && typeof meta === 'object' ? (meta as Record<string, unknown>).dominio : undefined;
  return d === 'No, quiere un .es' ? 'es' : d === 'No, quiere un .com' ? 'com' : null;
}

/** Un teléfono al que se puede llamar: de 8 a 15 cifras, con espacios, guiones, paréntesis o prefijo. */
const esTelefonoContacto = (phone: string): boolean => /^\+?[\d\s().-]+$/.test(phone) && /^\d{8,15}$/.test(phone.replace(/\D/g, ''));

/**
 * Crea una solicitud. Idempotente por `externalId`: la segunda vez devuelve la
 * misma con `created: false` y no avisa a nadie (solo dentro de la misma cuenta:
 * si el identificador es de otra, `409 conflict`). Lanza `QuoteError` 400
 * (`validation`, con `errors` por campo) si algo no cabe.
 */
export function createRequest(input: {
  externalId?: string;
  kind: RequestRow['kind'];
  source: RequestRow['source'];
  name: string;
  company?: string;
  email: string;
  phone?: string;
  subject?: string;
  message: string;
  meta?: Record<string, string | string[]>;
  workspaceId?: string | null;
  userEmail?: string | null;
  /** Solo desde la ruta del portal, tras comprobar propietario. */
  gestionOwnerId?: string;
  gestionCorreoComprobado?: boolean;
  /** Solo interno, reservado para la futura ruta de confirmación separada.
   * NO procede del cuerpo de /api/portal/requests. El cliente no puede activarlo. */
  gestionDominioVista?: string;
  /** El código para el asunto del correo (`referenciaNueva`). Se añade al asunto de la solicitud. */
  referencia?: string;
  /** Los cambios de su tienda, ya comprobados con su cuota (`gestiontienda.ts`). */
  tienda?: CambiosSolicitud | null;
}): { id: string; created: boolean; numero: string | null } {
  const errors: Record<string, string> = {};
  const L = REQUEST_LIMITS;
  const externalId = input.externalId === undefined ? null : linea(input.externalId);
  if (externalId !== null && (externalId.length < L.externalId.min || externalId.length > L.externalId.max || !/^[A-Za-z0-9._:-]+$/.test(externalId))) {
    errors.externalId = `El identificador externo debe tener entre ${L.externalId.min} y ${L.externalId.max} caracteres (letras, números, «.», «_», «:» o «-»).`;
  }
  if (!KINDS.includes(input.kind)) errors.kind = 'El tipo de solicitud no es válido.';
  if (!SOURCES.includes(input.source)) errors.source = 'El origen no es válido.';
  let name = linea(input.name);
  let company = linea(input.company);
  let email = linea(input.email).toLowerCase();
  let phone = linea(input.phone);
  let subject = linea(input.subject);
  const message = texto(input.message);
  if (!name || name.length > L.name) errors.name = `Indica un nombre de hasta ${L.name} caracteres.`;
  if (company.length > L.company) errors.company = `La empresa admite hasta ${L.company} caracteres.`;
  // Quien solicita una llamada en la web (/contacto) deja solo su teléfono: es el único caso sin correo.
  const soloTelefono = email === '' && input.kind === 'other' && input.source === 'web_form' && !input.workspaceId && esTelefonoContacto(phone);
  if (!soloTelefono && (!EMAIL_RE.test(email) || email.length > L.email)) errors.email = 'Indica un correo electrónico válido.';
  if (phone.length > L.phone) errors.phone = `El teléfono admite hasta ${L.phone} caracteres.`;
  if (subject.length > L.subject) errors.subject = `El asunto admite hasta ${L.subject} caracteres.`;
  if (!message || message.length > L.message) errors.message = `Escribe un mensaje de hasta ${L.message} caracteres.`;
  let meta = sanitizeMeta(input.meta, errors);
  const gestion = leerGestion(input.meta, externalId, input.kind);
  if (!gestion) leerGestion(meta, externalId, input.kind); // también tras normalizar nombres de meta
  const cambioWeb = leerCambioWeb(input.meta, externalId, input.kind);
  if (!cambioWeb) leerCambioWeb(meta, externalId, input.kind);
  const workspaceId = input.workspaceId ?? null;
  if (workspaceId && !getWorkspace(workspaceId)) errors.workspaceId = 'La cuenta no existe.';
  let userEmail = input.userEmail ? linea(input.userEmail).toLowerCase().slice(0, L.email) : null;
  if (Object.keys(errors).length > 0) throw new QuoteError(400, 'validation', 'Revisa los datos de la solicitud.', errors);

  if (gestion || cambioWeb) {
    if (input.source !== 'portal') throw new QuoteError(403, 'forbidden', 'No tienes acceso a esta cuenta.');
    identidadGestion(workspaceId, input.gestionOwnerId);
  }
  const dominioIndividual = !!gestion && esNoRenovacionDominio(gestion);
  if (dominioIndividual && (!/^[a-f0-9]{64}$/.test(input.gestionDominioVista ?? '') || !!input.referencia || !!input.tienda)) {
    throw new QuoteError(409,'gestion_no_disponible','Esta gestión requiere una revisión individual del dominio.');
  }
  const comprobarPrevia = (id: string): string => {
    if (gestion) {
      const previa = getRequest(id);
      const huella = huellaGestion(gestion, workspaceId!, input.gestionOwnerId!, message, input.gestionDominioVista);
      if (previa?.meta.gestionInternaVersion !== (dominioIndividual?'2':'1') || previa.meta.gestionInternaHuella !== huella) {
        throw new QuoteError(409, 'conflict', 'Ese identificador ya se ha usado en otra solicitud. Comprueba el historial.');
      }
    }
    if (cambioWeb) {
      const previa = getRequest(id);
      const huella = huellaCambioWeb(cambioWeb,workspaceId!,input.gestionOwnerId!,message);
      if (previa?.meta.cambioWebInternaVersion !== '1' || previa.meta.cambioWebInternaHuella !== huella) {
        throw new QuoteError(409,'conflict','Ese identificador ya se ha usado en otra solicitud. Comprueba el historial.');
      }
    }
    return id;
  };
  if (externalId) {
    const previa = previaDe(externalId, workspaceId);
    if (previa) return { id: comprobarPrevia(previa), created: false, numero: numeroDe(previa) };
  }
  if (gestion) {
    const preparada = prepararRegistroGestion(gestion, workspaceId!, input.gestionOwnerId!, message, input.gestionCorreoComprobado, input.gestionDominioVista);
    ({ name, company, phone, subject, email, meta } = preparada);
    userEmail = preparada.email;
  }
  if (cambioWeb) {
    const preparada = prepararCambioWeb(cambioWeb,workspaceId!,input.gestionOwnerId!,message);
    ({name,company,phone,subject,email,meta}=preparada);
    userEmail=preparada.email;
  }
  const auto=input.kind==='quote'&&input.source==='web_form'&&workspaceId===null&&userEmail===null?intencionCorreo(input.meta):{estado:'no_aplica' as const};
  // Un presupuesto no es soporte: no se marca aunque la cuenta tenga la cuota.
  subject = asuntoConPrioridad(subject, input.kind !== 'quote' && tieneSoportePrioritario(workspaceId));
  const id = newId('req');
  // Este circuito no genera una referencia consumible por el ejecutor del correo.
  const referencia = cambioWeb ? null : input.referencia ?? null;
  const numero = referencia ?? codigoLibre('SOL');
  const t = Date.now();
  try {
    const guardar = () => {
      if (dominioIndividual) {
        // La confirmación, el control de duplicado de periodo y el alta se
        // comprueban en la misma transacción; no se avisa antes de registrarla.
        prepararRegistroGestion(gestion!, workspaceId!, input.gestionOwnerId!, message, input.gestionCorreoComprobado, input.gestionDominioVista);
        const i = leerIntencionDominio(meta);
        if (!i) throw new QuoteError(409,'gestion_no_disponible','Esta gestión requiere una revisión individual del dominio.');
        if (intencionDominioPrevia(workspaceId!,i.cuotaId,i.anualidad)) throw new QuoteError(409,'conflict','Ya existe una solicitud de no renovación para este dominio y periodo. Comprueba el historial.');
      }
      negocioRun(
        `INSERT INTO requests (id, external_id, kind, status, source, workspace_id, user_email, name, company, email, phone, subject, message, meta, quote_id, notes, created_at, updated_at, referencia, auto_quote_estado, auto_quote_motivo, numero, tienda_cambios, tienda_incluidos, tienda_extra, tienda_extra_cents)
         VALUES (?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        externalId,
        input.kind,
        input.source,
        workspaceId,
        userEmail,
        name,
        company,
        email,
        phone,
        referencia ? `${subject} (${referencia})` : subject,
        message,
        JSON.stringify(meta),
        t,
        t,
        referencia,
        auto.estado==='no_aplica'?null:auto.estado,
        auto.estado==='revision'?auto.motivo:null,
        numero,
        input.tienda?.cambios ?? null,
        input.tienda?.incluidosMes ?? null,
        input.tienda?.extra ?? 0,
        input.tienda?.extraCents ?? 0,
      );
    };
    if (dominioIndividual) transaction(guardar); else guardar();
  } catch (err) {
    // Dos entregas simultáneas del mismo `externalId`: gana la primera.
    const previa = externalId ? previaDe(externalId, workspaceId) : null;
    if (previa) return { id: comprobarPrevia(previa), created: false, numero: numeroDe(previa) };
    throw err;
  }
  avisarSolicitudNueva(id);
  if (input.source === 'web_form' && email) pedirAcuse(id);
  return { id, created: true, numero };
}

const numeroDe = (requestId: string): string | null => negocioGet<{ numero: string | null }>('SELECT numero FROM requests WHERE id = ?', requestId)?.numero ?? null;

export function updateRequest(requestId: string, patch: { status?: RequestStatus; notes?: string }): RequestRow | null {
  const actual = negocioGet<RequestDbRow>('SELECT * FROM requests WHERE id = ?', requestId);
  if (!actual) return null;
  const fields: Record<string, unknown> = {};
  if (patch.status !== undefined) {
    if (!STATUSES.includes(patch.status)) throw new QuoteError(400, 'validation', 'El estado no es válido.', { status: 'El estado no es válido.' });
    fields.status = patch.status;
  }
  if (patch.notes !== undefined) fields.notes = texto(patch.notes).slice(0, REQUEST_LIMITS.notes);
  const keys = Object.keys(fields);
  if (keys.length > 0) {
    // Quien la cambia ya la ha visto: un correo atrasado no le diría nada.
    if (actual.aviso_at === null) fields.aviso_at = Date.now();
    fields.updated_at = Date.now();
    const all = Object.keys(fields);
    negocioRun(`UPDATE requests SET ${all.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...all.map((k) => fields[k]), requestId);
    if (patch.status !== undefined && patch.status !== actual.status) {
      pedirCierre(requestId);
      alCambiarEstado(requestId);
    }
  }
  return getRequest(requestId);
}

/** Ya se le ha contestado: deja de ser nueva y no hay que avisar de ella. */
export function marcarRespondida(requestId: string, ahora = Date.now()): void {
  negocioRun(
    "UPDATE requests SET respondida_at = ?, status = CASE WHEN status = 'new' THEN 'in_progress' ELSE status END, aviso_at = COALESCE(aviso_at, ?), updated_at = ? WHERE id = ?",
    ahora, ahora, ahora, requestId,
  );
}

export function deleteRequest(requestId: string): boolean {
  const actual = getRequest(requestId);
  if (actual?.source === 'portal' && leerIntencionDominio(actual.meta)) throw new QuoteError(409,'gestion_no_disponible','Conserva la solicitud de no renovación hasta completar su conciliación.');
  const borradas = transaction(() => {
    alEliminar(requestId);
    return negocioRun('DELETE FROM requests WHERE id = ?', requestId);
  });
  if (borradas > 0) {
    negocioRun('UPDATE quotes SET request_id = NULL WHERE request_id = ?', requestId);
    negocioRun('UPDATE captacion_respuestas SET solicitud_id = NULL WHERE solicitud_id = ?', requestId);
    negocioRun('DELETE FROM cambio_imagenes WHERE solicitud_id = ?', requestId);
    borrarImagenesDeSolicitud(requestId);
  }
  return borradas > 0;
}

export function linkRequestQuote(requestId: string, quoteId: string): void {
  negocioRun(
    "UPDATE requests SET quote_id = ?, status = CASE WHEN status = 'new' THEN 'in_progress' ELSE status END, updated_at = ? WHERE id = ?",
    quoteId,
    Date.now(),
    requestId,
  );
}

export function portalRequestSummaries(workspaceId: string): { id: string; numero: string | null; kind: string; subject: string; status: string; createdAt: number }[] {
  return negocioAll<{ id: string; numero: string | null; kind: string; subject: string; status: string; created_at: number }>(
    'SELECT id, numero, kind, subject, status, created_at FROM requests WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 20',
    workspaceId,
  ).map((r) => ({ id: r.id, numero: r.numero, kind: r.kind, subject: r.subject, status: r.status, createdAt: r.created_at }));
}

// ---------------------------------------------------------------------------
// Aviso al administrador (agrupado)
// ---------------------------------------------------------------------------

const KIND_LABEL: Record<RequestKind, string> = { quote: 'presupuesto', change: 'cambio', support: 'soporte', other: 'otra consulta' };

/** Intervalo mínimo entre dos correos de «solicitudes nuevas». */
export const REQUEST_MAIL_INTERVAL_MS = 2 * 60_000;
/** Solicitudes por correo: con más, el resto sale en el siguiente. */
const POR_CORREO = 100;
let ultimoCorreo = 0;
let enviando = false;
let temporizador: NodeJS.Timeout | null = null;

function avisarSolicitudNueva(requestId: string): void {
  const r = getRequest(requestId);
  if (!r) return;
  // La alerta del panel, siempre (sin correo: ese va agrupado).
  const titulo = tituloDeAviso(r);
  void notifyAdmin({
    subject: '',
    heading: titulo,
    paragraphs: [],
    alertTitle: `${titulo}: ${r.company || r.name}`,
    alertMessage: `${r.subject ? `${r.subject} · ` : ''}${r.message.slice(0, 300)}`,
    workspaceId: r.workspaceId,
    type: 'request_new',
    dedupeKey: `request:${r.id}`,
    skipEmail: true,
  });
  programarResumen();
}

const esPrioritaria = (r: RequestRow): boolean => r.subject.startsWith(MARCA_PRIORITARIO);
const tituloDeAviso = (r: RequestRow): string => `${esPrioritaria(r) ? MARCA_PRIORITARIO : ''}Solicitud nueva de ${KIND_LABEL[r.kind]}`;

function programarResumen(): void {
  if (temporizador) return;
  temporizador = setTimeout(() => {
    temporizador = null;
    void enviarResumen();
  }, Math.max(0, ultimoCorreo + REQUEST_MAIL_INTERVAL_MS - Date.now()));
  temporizador.unref();
}

/** Olvida lo que solo está en memoria, como al arrancar de nuevo. */
export function reiniciarAvisosParaPruebas(): void {
  if (temporizador) clearTimeout(temporizador);
  temporizador = null;
  ultimoCorreo = 0;
}

/** Lo que un correo caído o un reinicio dejaron sin avisar. La llama el planificador; nunca lanza. */
export async function solicitudesTick(ahora = Date.now()): Promise<void> {
  if (!temporizador && tocaAvisar('solicitudes', ahora)) await enviarResumen(ahora);
}

async function enviarResumen(ahora = Date.now()): Promise<void> {
  // La que entre mientras se envía sigue sin marcar: sale al terminar.
  if (enviando) return;
  enviando = true;
  try {
    const filas = negocioAll<RequestDbRow>('SELECT * FROM requests WHERE aviso_at IS NULL ORDER BY created_at ASC, rowid ASC LIMIT ?', POR_CORREO).map(view);
    if (filas.length === 0) return avisoResuelto('solicitudes');
    ultimoCorreo = Date.now();
    if (!(await enviarCorreo(filas, ahora))) return;
    negocioRun(`UPDATE requests SET aviso_at = ? WHERE id IN (${filas.map(() => '?').join(',')})`, Date.now(), ...filas.map((r) => r.id));
    if (negocioGet('SELECT 1 AS n FROM requests WHERE aviso_at IS NULL LIMIT 1')) programarResumen();
  } catch (err) {
    console.warn(`[solicitudes] no se ha podido preparar el aviso: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    enviando = false;
  }
}

function enviarCorreo(filas: RequestRow[], ahora: number): Promise<boolean> {
  const una = filas.length === 1 ? filas[0] : null;
  const web = portalPublicUrl();
  const skyway = skywayPublicUrl();
  // Se contesta en el panel de Nubimio: desde ahí la respuesta lleva la plantilla.
  const url = web ? `${web}/panel/solicitudes${una ? `/${una.id}` : ''}` : skyway ? `${skyway}/requests${una ? `?id=${una.id}` : ''}` : '';
  const correo = {
    workspaceId: una?.workspaceId ?? null,
    label: 'Solicitud',
    preheader: una
      ? `${una.company || una.name} ha enviado una solicitud. Puedes responder desde el panel de Nubimio.`
      : `Han llegado ${filas.length} solicitudes nuevas.`,
    action: url ? { label: una ? 'Abrir la solicitud' : 'Ver las solicitudes', url } : undefined,
    subject: una ? `${tituloDeAviso(una)}: ${una.company || una.name}` : `${filas.some(esPrioritaria) ? MARCA_PRIORITARIO : ''}${filas.length} solicitudes nuevas`,
    heading: una ? tituloDeAviso(una) : `${filas.length} solicitudes nuevas`,
    paragraphs: una
      ? [una.message]
      : [
          'Han llegado estas solicitudes:',
          ...filas.slice(0, 10).map((r) => `· ${r.company || r.name} (${KIND_LABEL[r.kind]})${r.subject ? `: ${r.subject}` : ''}`),
          ...(filas.length > 10 ? [`Y ${filas.length - 10} más. Consúltalas en el panel, en «Solicitudes».`] : []),
        ],
    details: una
      ? [
          { label: 'Nombre', value: una.name },
          ...(una.company ? [{ label: 'Empresa', value: una.company }] : []),
          ...(una.email ? [{ label: 'Correo electrónico', value: una.email }] : []),
          ...(una.phone ? [{ label: 'Teléfono', value: una.phone }] : []),
          ...(una.subject ? [{ label: 'Asunto', value: una.subject }] : []),
          ...Object.entries(una.meta)
            // Los servicios de una ampliación ya van en el texto, con su nombre y su cantidad.
            .filter(([k]) => k !== 'items' && !k.startsWith('gestionInterna') && !k.startsWith('cambioWebInterna'))
            .slice(0, 15)
            .map(([k, v]) => ({ label: k, value: Array.isArray(v) ? v.join(', ') : v })),
        ]
      : undefined,
    footnote: una?.email ? 'Responde desde el panel, con el botón «Responder por correo». Así, el mensaje lleva la plantilla de Nubimio.' : undefined,
    replyTo: una?.email || undefined,
  };
  return avisarSeguro({
    familia: 'solicitudes',
    ids: filas.map((r) => r.id),
    correo,
    sinCorreo: {
      titulo: una ? 'Hay una solicitud nueva' : `Hay ${filas.length} solicitudes nuevas`,
      mensaje: `${una ? 'Está pendiente' : 'Están pendientes'} de respuesta en «Solicitudes».`,
    },
    accionFallo: 'request_email_failed',
    ahora,
  });
}

// ---------------------------------------------------------------------------
// Productos pedidos (`meta.items`)
// ---------------------------------------------------------------------------

export interface RequestItem {
  productId: string;
  name: string;
  qty: number;
}

/**
 * `meta` solo guarda textos o listas de textos (ver `sanitizeMeta`), así que los
 * productos pedidos viajan como una lista de JSON, uno por producto
 * (`{"productId","name","qty"}`). Se admite también un único texto con la lista
 * entera. Lo que no se entiende se ignora.
 */
export function requestItems(meta: Record<string, string | string[]>): RequestItem[] {
  const raw = meta.items;
  let lista: unknown[] = [];
  if (Array.isArray(raw)) lista = raw.map((x) => safeParse<unknown>(x, null));
  else if (typeof raw === 'string') {
    const v = safeParse<unknown>(raw, null);
    lista = Array.isArray(v) ? v : [];
  }
  const out: RequestItem[] = [];
  for (const x of lista.slice(0, REQUEST_LIMITS.metaList)) {
    if (!x || typeof x !== 'object') continue;
    const o = x as Record<string, unknown>;
    const productId = typeof o.productId === 'string' ? o.productId.trim().slice(0, 60) : '';
    const qty = typeof o.qty === 'number' ? o.qty : Number(o.qty);
    if (!productId || !Number.isFinite(qty) || qty <= 0 || qty > 1_000_000) continue;
    out.push({ productId, name: typeof o.name === 'string' ? o.name.slice(0, 160) : '', qty: Math.round(qty * 1000) / 1000 });
  }
  return out;
}

/** Codifica los productos pedidos para `meta.items` (lo inverso de `requestItems`). */
export function encodeRequestItems(items: RequestItem[]): string[] {
  return items.map((i) => JSON.stringify({ productId: i.productId, name: i.name.slice(0, 120), qty: i.qty }));
}

/** Solo para pruebas: reinicia el agrupado de correos. */
export function _resetRequestMailThrottle(): void {
  ultimoCorreo = 0;
  if (temporizador) clearTimeout(temporizador);
  temporizador = null;
}

