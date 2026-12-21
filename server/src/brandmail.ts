/**
 * Correo de marca: los mensajes que Skyway envía en nombre de quien da el
 * servicio (presupuestos, bienvenida, enlaces del Área de clientes) y los
 * avisos al administrador. Una sola plantilla HTML sobria, con su versión en
 * texto, sin imágenes remotas (ningún píxel de seguimiento ni dependencia de un
 * servidor externo) y con TODO el contenido escapado: casi todo lo que se pinta
 * viene de datos que ha escrito el cliente en la web pública.
 *
 * Sale por `deliverMail` (`correo.ts`): SMTP de Contabilidad o Mailway. Sin
 * transporte nada se rompe: `sendBrandMail` devuelve `{ ok: false }` y quien
 * llama lo cuenta en su respuesta.
 */
import { fireAlert, fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { getBillingProfile } from './company';
import { getSetting, getWorkspace, setSetting } from './db';
import { lineaWhatsapp } from './whatsappavisos';
import { deliverMail, mailReady } from './correo';
import { safeParse } from './util';

export interface PortalSettings {
  /** URL pública de la web (sin barra final). Vacío = el Área de clientes no está conectada. */
  publicUrl: string;
  /** Nombre de la marca. Vacío = razón social del perfil fiscal. */
  brandName: string;
  /** Respuesta de los correos al cliente. Vacío = correo del perfil fiscal. */
  supportEmail: string;
  /** Enlaces de acceso por correo al Área de clientes. */
  loginEnabled: boolean;
  /** Saltos del Área de clientes a Skyway y Mailway. */
  ssoEnabled: boolean;
  /**
   * Qué puede gestionar el propio cliente (Área de clientes y, si es
   * propietario, el panel): claves de IA, buzones y alias, y su equipo.
   */
  selfService: PortalSelfService;
}

export interface PortalSelfService {
  ai: boolean;
  mail: boolean;
  team: boolean;
}

/** Cambio parcial de los ajustes; el autoservicio también se cambia por partes. */
export type PortalSettingsPatch = Partial<Omit<PortalSettings, 'selfService'>> & { selfService?: Partial<PortalSelfService> };

const PORTAL_SETTING = 'portal';

const DEFAULT_PORTAL: PortalSettings = {
  publicUrl: '',
  brandName: '',
  supportEmail: '',
  loginEnabled: true,
  ssoEnabled: true,
  selfService: { ai: true, mail: true, team: true },
};

function leerAutoservicio(raw: unknown): PortalSelfService {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof PortalSelfService, unknown>>;
  const def = DEFAULT_PORTAL.selfService;
  return {
    ai: typeof v.ai === 'boolean' ? v.ai : def.ai,
    mail: typeof v.mail === 'boolean' ? v.mail : def.mail,
    team: typeof v.team === 'boolean' ? v.team : def.team,
  };
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

/** Sin caracteres de control ni saltos de línea (van a asuntos y cabeceras). */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function unaLinea(texto: string, max: number): string {
  return texto.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Normaliza la URL pública: solo http(s), sin usuario ni contraseña, sin query
 * ni fragmento y sin barra final. Devuelve '' si no es válida: un enlace mal
 * formado en un correo es peor que no enviarlo.
 */
export function normalizePublicUrl(raw: string): string {
  const v = (raw ?? '').trim();
  if (!v) return '';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (u.username || u.password) return '';
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${path}`;
}

export function getPortalSettings(): PortalSettings {
  const raw = safeParse<Partial<PortalSettings>>(getSetting(PORTAL_SETTING), {});
  return {
    publicUrl: typeof raw.publicUrl === 'string' ? normalizePublicUrl(raw.publicUrl) : '',
    brandName: typeof raw.brandName === 'string' ? unaLinea(raw.brandName, 80) : '',
    supportEmail: typeof raw.supportEmail === 'string' && EMAIL_RE.test(raw.supportEmail) ? raw.supportEmail : '',
    loginEnabled: typeof raw.loginEnabled === 'boolean' ? raw.loginEnabled : DEFAULT_PORTAL.loginEnabled,
    ssoEnabled: typeof raw.ssoEnabled === 'boolean' ? raw.ssoEnabled : DEFAULT_PORTAL.ssoEnabled,
    selfService: leerAutoservicio(raw.selfService),
  };
}

/** Guarda un cambio parcial. Los valores no válidos se descartan (quedan vacíos). */
export function savePortalSettings(patch: PortalSettingsPatch): PortalSettings {
  const next = { ...getPortalSettings() };
  if (patch.publicUrl !== undefined) next.publicUrl = normalizePublicUrl(String(patch.publicUrl));
  if (patch.brandName !== undefined) next.brandName = unaLinea(String(patch.brandName), 80);
  if (patch.supportEmail !== undefined) {
    const e = String(patch.supportEmail).trim();
    next.supportEmail = EMAIL_RE.test(e) && e.length <= 200 ? e : '';
  }
  if (patch.loginEnabled !== undefined) next.loginEnabled = !!patch.loginEnabled;
  if (patch.ssoEnabled !== undefined) next.ssoEnabled = !!patch.ssoEnabled;
  if (patch.selfService !== undefined) next.selfService = leerAutoservicio({ ...next.selfService, ...patch.selfService });
  setSetting(PORTAL_SETTING, JSON.stringify(next));
  return next;
}

/** URL pública sin barra final, o '' si el Área de clientes no está conectada. */
export function portalPublicUrl(): string {
  return getPortalSettings().publicUrl;
}

/** Nombre con el que firman los correos y las páginas del cliente. */
export function brandName(): string {
  return getPortalSettings().brandName || unaLinea(getBillingProfile().companyName, 80) || 'Nubimio';
}

/** Correo al que responde el cliente: el de soporte o, si no hay, el del perfil fiscal. */
export function supportEmail(): string {
  const s = getPortalSettings().supportEmail;
  if (s) return s;
  const e = getBillingProfile().email.trim();
  return EMAIL_RE.test(e) ? e : '';
}

/** ¿Hay un transporte de correo listo (SMTP o Mailway)? */
export function canSendMail(): boolean {
  return mailReady();
}

export interface BrandMail {
  to: string;
  subject: string;
  heading: string;
  paragraphs: string[];
  action?: { label: string; url: string };
  /**
   * Botones de elección (uno por opción, p. ej. cada dominio propuesto), debajo
   * de los detalles. Cada enlace abre una página que pide confirmar: un enlace de
   * correo nunca hace nada por sí solo (los antivirus los abren).
   */
  choices?: { label: string; url: string }[];
  /** Trato de usted en las frases fijas del correo (clientes del negocio). */
  formal?: boolean;
  details?: { label: string; value: string }[];
  footnote?: string;
  replyTo?: string;
  attachments?: { filename: string; content: Buffer; contentType: string }[];
  /** Para qué es el correo (`quote`, `welcome`, `portal_access`, `admin_notice`…): queda en `mail_log`. */
  kind?: string;
  /** Cuenta a la que afecta, para su línea de tiempo. */
  workspaceId?: string | null;
  /** Clave propia y determinista del mensaje: repetir el envío no lo duplica en Mailway. */
  idempotencyKey?: string;
}

function escapeHtml(texto: string): string {
  return texto
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Solo enlaces http(s): un `javascript:` o un `data:` nunca llega a un botón. */
function safeLink(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Párrafos con sus saltos de línea, escapados. */
function parrafoHtml(texto: string): string {
  return escapeHtml(texto.slice(0, 5000)).replace(/\r?\n/g, '<br>');
}

/** Monta las versiones HTML y de texto de un correo de marca. Pura: la usan las pruebas. */
export function renderBrandMail(
  msg: Pick<BrandMail, 'heading' | 'paragraphs' | 'action' | 'details' | 'footnote' | 'choices' | 'formal'>,
  brand = brandName(),
): { html: string; text: string } {
  const heading = unaLinea(msg.heading, 200);
  const marca = unaLinea(brand, 80);
  const enlace = msg.action ? safeLink(msg.action.url) : null;
  const etiqueta = msg.action ? unaLinea(msg.action.label, 80) : '';
  const detalles = (msg.details ?? []).slice(0, 30).map((d) => ({ label: unaLinea(d.label, 80), value: d.value.slice(0, 500) }));
  const parrafos = msg.paragraphs.slice(0, 30).filter((p) => p.trim().length > 0);
  const opciones = (msg.choices ?? [])
    .slice(0, 12)
    .map((c) => ({ label: unaLinea(c.label, 120), url: safeLink(c.url) }))
    .filter((c): c is { label: string; url: string } => !!c.url && c.label.length > 0);
  const copiaEsto = msg.formal ? 'Si el botón no funciona, copie esta dirección en el navegador:' : 'Si el botón no funciona, copia esta dirección en el navegador:';

  const FUENTE = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  const html = [
    '<!DOCTYPE html>',
    '<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(heading)}</title></head>`,
    `<body style="margin:0;padding:0;background:#f4f4f7;color:#131928;font-family:${FUENTE};">`,
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f4f7;padding:24px 12px;"><tr><td align="center">',
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #dcdfe6;border-radius:20px;">',
    // La barra cian es el motivo de la marca (el guion del logotipo); no lleva texto ni es la única señal.
    '<tr><td style="padding:22px 28px;border-bottom:1px solid #dcdfe6;"><table role="presentation" cellspacing="0" cellpadding="0"><tr>' +
      '<td style="width:14px;height:4px;background:#0bb5d8;font-size:0;line-height:0;">&nbsp;</td>' +
      `<td style="padding-left:10px;font-size:16px;font-weight:700;color:#131928;">${escapeHtml(marca)}</td></tr></table></td></tr>`,
    '<tr><td style="padding:24px 28px;">',
    `<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;font-weight:700;color:#131928;">${escapeHtml(heading)}</h1>`,
    ...parrafos.map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#131928;">${parrafoHtml(p)}</p>`),
    detalles.length > 0
      ? '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:8px 0 18px;border-collapse:collapse;font-size:14px;">' +
        detalles
          .map(
            (d) =>
              `<tr><td style="padding:6px 0;border-bottom:1px solid #dcdfe6;color:#4b5264;width:40%;vertical-align:top;">${escapeHtml(d.label)}</td>` +
              `<td style="padding:6px 0;border-bottom:1px solid #dcdfe6;color:#131928;vertical-align:top;">${parrafoHtml(d.value)}</td></tr>`,
          )
          .join('') +
        '</table>'
      : '',
    ...opciones.map(
      (c) =>
        `<p style="margin:0 0 10px;"><a href="${escapeHtml(c.url)}" style="display:inline-block;background:#ffffff;color:#131928;border:1px solid #131928;text-decoration:none;padding:10px 20px;border-radius:999px;font-size:15px;font-weight:600;">${escapeHtml(c.label)}</a></p>`,
    ),
    enlace
      ? `<p style="margin:20px 0;"><a href="${escapeHtml(enlace)}" style="display:inline-block;background:#131928;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:999px;font-size:15px;font-weight:600;">${escapeHtml(etiqueta)}</a></p>` +
        `<p style="margin:0 0 14px;font-size:13px;line-height:1.5;color:#4b5264;">${copiaEsto}<br><span style="word-break:break-all;">${escapeHtml(enlace)}</span></p>`
      : '',
    msg.footnote ? `<p style="margin:18px 0 0;font-size:13px;line-height:1.5;color:#4b5264;">${parrafoHtml(msg.footnote)}</p>` : '',
    '</td></tr>',
    `<tr><td style="padding:16px 28px;border-top:1px solid #dcdfe6;font-size:12px;color:#5f6676;">${escapeHtml(marca)}</td></tr>`,
    '</table></td></tr></table></body></html>',
  ].join('');

  const lineas: string[] = [heading, ''];
  for (const p of parrafos) lineas.push(p.slice(0, 5000), '');
  for (const d of detalles) lineas.push(`${d.label}: ${d.value}`);
  if (detalles.length > 0) lineas.push('');
  for (const c of opciones) lineas.push(`${c.label}: ${c.url}`);
  if (opciones.length > 0) lineas.push('');
  if (enlace) lineas.push(`${etiqueta}: ${enlace}`, '');
  if (msg.footnote) lineas.push(msg.footnote, '');
  lineas.push('--', marca);
  return { html, text: lineas.join('\n') };
}

/**
 * Los correos a un cliente llevan al pie «Hable con nosotros por WhatsApp…»
 * con su código, solo con WhatsApp activo y número público. Los avisos al
 * administrador, no.
 */
function conLineaWhatsapp(msg: BrandMail): BrandMail {
  if (!msg.workspaceId || msg.kind === 'admin_notice') return msg;
  const linea = lineaWhatsapp(getWorkspace(msg.workspaceId)?.client_code);
  if (!linea) return msg;
  return { ...msg, footnote: msg.footnote ? `${msg.footnote}\n\n${linea}` : linea };
}

/** Envía un correo de marca por el transporte elegido. Nunca lanza: devuelve el motivo si no se ha podido. */
export async function sendBrandMail(msg: BrandMail): Promise<{ ok: true; transport?: 'smtp' | 'mailway' } | { ok: false; error: string }> {
  try {
    const to = (msg.to ?? '').trim();
    if (!EMAIL_RE.test(to) || to.length > 200) return { ok: false, error: 'La dirección de destino no es válida.' };
    const replyTo = (msg.replyTo ?? supportEmail()).trim();
    const { html, text } = renderBrandMail(conLineaWhatsapp(msg));
    const r = await deliverMail(
      {
        to,
        subject: unaLinea(msg.subject, 200) || unaLinea(msg.heading, 200),
        text,
        html,
        replyTo: EMAIL_RE.test(replyTo) ? replyTo : undefined,
        attachments: msg.attachments,
      },
      { kind: msg.kind ?? 'brand', workspaceId: msg.workspaceId ?? null, idempotencyKey: msg.idempotencyKey },
    );
    return r.ok ? { ok: true, transport: r.transport } : { ok: false, error: r.error };
  } catch (err) {
    return { ok: false, error: (err instanceof Error ? err.message : 'error desconocido').slice(0, 300) };
  }
}

/** Correo donde avisar al administrador: el de los ajustes de presupuestos o el del perfil fiscal. */
export function adminNotifyEmail(): string {
  const ajuste = safeParse<{ notifyEmail?: unknown }>(getSetting('quotes'), {}).notifyEmail;
  if (typeof ajuste === 'string' && EMAIL_RE.test(ajuste.trim())) return ajuste.trim();
  const e = getBillingProfile().email.trim();
  return EMAIL_RE.test(e) ? e : '';
}

/**
 * Avisos para el administrador que se guardan como alertas de la cuenta
 * (presupuestos, solicitudes, transferencias, fallos de envío). No son para el
 * cliente y pueden llevar datos internos: ni el Área de clientes ni el panel
 * se los enseñan a quien no es administrador.
 */
export function esAvisoInterno(type: string): boolean {
  return type === 'negocio' || type === 'invoice_email_failed' || type === 'overdue_notice_failed' || /^(quote|request|portal)_/.test(type);
}

/**
 * Lo único que el Área de clientes enseña de las alertas: el estado de los
 * pagos de la propia cuenta. Es una lista cerrada porque el resto se escribe
 * para la administración (un despliegue fallido trae detalles de Docker; un
 * cobro descuadrado, lo que hizo Stripe): un tipo nuevo no llega al cliente
 * hasta que alguien lo añade aquí sabiendo que su texto es para él.
 */
const AVISOS_PARA_CLIENTE: ReadonlySet<string> = new Set(['ws_invoice_overdue', 'ws_ai_suspended', 'ws_reactivated', 'ws_cancelled']);

export function esAvisoParaCliente(type: string): boolean {
  return AVISOS_PARA_CLIENTE.has(type);
}

/**
 * Aviso al administrador: alerta en el panel siempre y, si hay SMTP y destino,
 * también por correo. Nunca lanza.
 */
export async function notifyAdmin(n: {
  subject: string;
  heading: string;
  paragraphs: string[];
  action?: { label: string; url: string };
  alertTitle?: string;
  alertMessage?: string;
  workspaceId?: string | null;
  /** Tipo de la alerta (por defecto `negocio`). */
  type?: string;
  /** Clave de deduplicación de la alerta (por defecto, ninguna: una alerta por aviso). */
  dedupeKey?: string;
  /** Solo la alerta, sin correo (p. ej. cuando el correo ya se ha agrupado aparte). */
  skipEmail?: boolean;
}): Promise<void> {
  try {
    const title = unaLinea(n.alertTitle ?? n.heading, 200);
    const message = (n.alertMessage ?? n.paragraphs.join(' ')).slice(0, 600);
    // Quiet: el correo de marca ya es el canal externo; sin él la misma
    // incidencia llegaría además por los canales de alertas de la plataforma.
    if (n.workspaceId) {
      fireWorkspaceAlert({
        severity: 'info',
        workspaceId: n.workspaceId,
        type: n.type ?? 'negocio',
        title,
        message,
        dedupeKey: n.dedupeKey ?? `negocio:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
        quiet: true,
      });
    } else {
      fireAlert({
        severity: 'info',
        type: n.type ?? 'negocio',
        title,
        message,
        dedupeKey: n.dedupeKey,
        quiet: true,
      });
    }
  } catch {
    /* la alerta nunca debe romper la acción que la produce */
  }
  if (n.skipEmail) return;
  const to = adminNotifyEmail();
  if (!to || !canSendMail()) return;
  const res = await sendBrandMail({
    to,
    subject: n.subject,
    heading: n.heading,
    paragraphs: n.paragraphs,
    action: n.action,
    kind: 'admin_notice',
    workspaceId: n.workspaceId ?? null,
  });
  if (!res.ok) auditSystem('brand_mail_failed', `aviso al administrador: ${res.error}`);
}
