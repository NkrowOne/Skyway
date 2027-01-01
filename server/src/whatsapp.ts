/**
 * WhatsApp de Nubimio (contrato v1, 21-12-2026): lo que Skyway guarda y decide
 * para el bot de WhatsApp. El bot (repositorio de Nubimio, carpeta
 * `whatsapp/`) recibe el webhook de Meta, envía los mensajes y llama a Claude;
 * todo su estado vive aquí y le llega por la API de `routes/whatsapp.ts`.
 *
 * Reglas de seguridad (revisión de Ciberseguridad):
 * - La cuenta sale SIEMPRE del número verificado (`whatsapp_numbers`), nunca
 *   del cuerpo de una petición.
 * - Un número solo se verifica con una prueba: que sea el teléfono de la ficha
 *   o un código de 6 cifras enviado al correo de la cuenta. Las respuestas son
 *   iguales exista o no el código de cliente.
 * - Topes: 5 intentos por número y hora (luego 24 h de bloqueo y aviso), 3
 *   códigos por cuenta y día, un tope global por hora y otro diario de acciones.
 * - Las acciones se guardan aquí con un id aleatorio de un solo uso que caduca
 *   a los 10 min; el importe sale de la factura y todo lo que toca dinero o un
 *   buzón pide la confirmación con un botón. El bot nunca borra, da de baja,
 *   devuelve ni cambia datos fiscales.
 * - Antes de cada llamada a Mailway, la pertenencia (`cuentacorreo.ts`).
 * - Los secretos se comparan en tiempo constante y nunca se registran.
 * - Un número sin cuenta nunca ve un dato. Si contesta a una propuesta, le atiende
 *   una persona y el bot no le escribe (`whatsappnegocios.ts`).
 * - Meta no admite números de cuenta ni documentos de identidad: ni IBAN ni PDF
 *   por el chat, y los que escribe un cliente se retiran (`whatsappprivacidad.ts`).
 */
import crypto from 'crypto';
import { z } from 'zod';
import { AltaError, AltaRow, comoLaVeElCliente, elegirDominio, enlaceAlta, getAlta, indicarDominioPropio, listAltas, opcionesDe } from './altaweb';
import { pedirAmpliacion } from './ampliaciones';
import { auditSystem } from './audit';
import { fireAlert } from './alerts';
import { avisarTransferencia } from './avisotransferencia';
import { DECLARACION_CAMBIO, registrarDeclaracion } from './declaracioncambio';
import { portalPublicUrl, saludoCorreo, sendBrandMail, supportEmail } from './brandmail';
import { buzonesContratados, ofertaBuzonAdicional } from './buzonescontratados';
import { getBillingProfile } from './company';
import { cobrosRetiradosDe } from './cobroretirado';
import { CuentaCorreoError, crearAlias, crearBuzon, enviarConfiguracionBuzon, vistaCorreoCuenta } from './cuentacorreo';
import {
  CODIGO_CLIENTE_RE,
  getInvoice,
  getWorkspace,
  getProduct,
  getWorkspaceByClientCode,
  listWorkspaces,
  listInvoices,
  listSubscriptions,
  listWorkspaceProjects,
  negocioAll,
  negocioGet,
  negocioRun,
  resolveAlertsByDedupe,
  ultimaAlertaAt,
  transaction,
  vaciarBandejaWhatsapp,
} from './db';
import { documentosDeCliente } from './documentos';
import { fechaYHoraMadrid } from './fechamadrid';
import { contratoPorFirmar } from './legal';
import { alCobrarFactura } from './pagos';
import { QuoteError, QuoteStatus, getQuote, portalQuoteSummaries, quotePublicUrl } from './quotes';
import { createRequest, esReferencia, getRequest, portalRequestSummaries, referenciaNueva } from './requests';
import { pendienteDeFactura } from './saldofacturas';
import { enlaceStripeFactura, urlsDeVuelta, vueltaFacturasAreaClientes } from './routes/billing';
import { accountCurrency } from './routes/launch';
import { serviciosDeProyectos } from './routes/portal';
import { InvoiceRow, WorkspaceRow } from './types';
import { RETENCION_SIN_CUENTA_MS, TEXTO_HECHA, avisarAlTitular, prepararGestion, registrarGestion } from './whatsappgestiones';
import { DATO_RETIRADO, admiteBuzones, motivoReservado, nombraClave, retirarDatos, sinAccesos } from './whatsappprivacidad';
import { pideBaja } from './captacionrespuestas';
import { nombreDeNegocio, pideQueNoSeLeEscriba, quienAtiende, retiraElPermiso } from './whatsappnegocios';
import { historialDe, servicioOfrecido } from './whatsappservicios';
import { purgarPruebas } from './whatsappprueba';
import { cerrarTramo } from './whatsapptramos';
import { formaDeBotones, leerForma, textosDeForma, type Forma } from './whatsappforma';
import { esUsuario, olvidarNombreDeUsuario, olvidarUsuariosSinConversacion, sinTelefono } from './whatsappidentidad';
import { PLANTILLA_ADMINISTRACION, PLANTILLA_RESPUESTA, vigilarPlantillas } from './whatsappmeta';
import { patronesUtiles, plantillaDeTexto, plantillaUtil } from './whatsappplantillas';
import { id as newId, verifyPassword } from './util';
import {
  Boton,
  avisarAdminWhatsapp,
  encolarAvisoAdmin,
  encolarSalida,
  leerAjustesWhatsapp,
  normalizarTelefono,
  olvidarAviso,
  telefonoEnmascarado,
} from './whatsappavisos';
import { leerAjustesBandeja } from './whatsappbandejaajustes';
import { mensaje, type Dato } from './whatsappformato';

const MIN = 60_000;
const HORA = 60 * MIN;
const DIA = 24 * HORA;

export const MAX_NUMEROS_POR_CUENTA = 3;
export const INTENTOS_POR_HORA = 5;
export const BLOQUEO_INTENTOS_MS = DIA;
export const CODIGOS_POR_CUENTA_Y_DIA = 3;
export const CODIGOS_GLOBALES_POR_HORA = 30;
export const CODIGO_TTL_MS = 10 * MIN;
export const ACCION_TTL_MS = 10 * MIN;
export const PIN_FALLOS = 5;
export const PIN_BLOQUEO_MS = HORA;
export const PIN_VIGENCIA_MS = 12 * HORA;
/** Los mensajes se purgan a los 12 meses. */
export const RETENCION_MENSAJES_MS = 365 * DIA;

/** Error con el código estable del contrato (`{ error, code }`). */
export class WhatsappError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WhatsappError';
  }
}

const noEncontrado = () => new WhatsappError(404, 'no_encontrado', 'No se ha encontrado.');
const noVerificado = () => new WhatsappError(404, 'no_verificado', 'El número no está vinculado a ninguna cuenta.');

// ---------- utilidades ----------

function sha256(texto: string): string {
  return crypto.createHash('sha256').update(texto).digest('hex');
}

/** Igualdad de dos cadenas en tiempo constante (las compara por su hash, de longitud fija). */
export function igualesEnTiempoConstante(a: string, b: string): boolean {
  return crypto.timingSafeEqual(Buffer.from(sha256(a), 'hex'), Buffer.from(sha256(b), 'hex'));
}

export function euros(cents: number): string {
  return `${new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100)}\u00a0€`;
}

export function fechaLarga(ms: number): string {
  return new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', timeZone: 'Europe/Madrid' }).format(ms);
}

/** Correo con la parte local tapada: «ma···@empresa.es». */
export function correoEnmascarado(correo: string): string {
  const [local, dominio] = correo.split('@');
  if (!dominio) return '···';
  return `${local.slice(0, 2)}···@${dominio}`;
}

/** Código de cliente escrito a mano («nb 7k4q», «7K4Q») en su forma canónica, o null. */
export function normalizarCodigoCliente(texto: string): string | null {
  const limpio = texto.toUpperCase().replace(/[\s-]/g, '');
  const cuerpo = limpio.startsWith('NB') ? limpio.slice(2) : limpio;
  const codigo = `NB-${cuerpo}`;
  return CODIGO_CLIENTE_RE.test(codigo) ? codigo : null;
}

/** «número +34 ··· ·· 12 34» o, si no enseña su teléfono, «usuario ···1234». */
const numeroOUsuario = (waId: string): string => (esUsuario(waId) ? telefonoEnmascarado(waId) : `número ${telefonoEnmascarado(waId)}`);

// ---------- intentos y bloqueos ----------

export function registrarIntento(tipo: string, clave: string, ahora = Date.now()): void {
  negocioRun('INSERT INTO whatsapp_intentos (id, clave, tipo, created_at) VALUES (?, ?, ?, ?)', newId('wit'), clave, tipo, ahora);
}

export function contarIntentos(tipo: string, clave: string, desde: number): number {
  return negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM whatsapp_intentos WHERE tipo = ? AND clave = ? AND created_at >= ?', tipo, clave, desde)!.n;
}

function bloqueadoHasta(tipo: string, clave: string, ahora = Date.now()): number | null {
  const b = negocioGet<{ hasta: number }>('SELECT hasta FROM whatsapp_bloqueos WHERE tipo = ? AND clave = ?', tipo, clave);
  return b && b.hasta > ahora ? b.hasta : null;
}

function bloquear(tipo: string, clave: string, hasta: number, ahora = Date.now()): void {
  negocioRun(
    'INSERT INTO whatsapp_bloqueos (clave, tipo, hasta, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(tipo, clave) DO UPDATE SET hasta = excluded.hasta, created_at = excluded.created_at',
    clave,
    tipo,
    hasta,
    ahora,
  );
}

/**
 * Un intento más de verificación del número. Al quinto en una hora, el número
 * queda bloqueado 24 h y se avisa a Eduardo. Devuelve true si ya está bloqueado.
 */
function intentoDeVerificacion(waId: string, ahora = Date.now()): boolean {
  if (bloqueadoHasta('verificacion', waId, ahora)) return true;
  registrarIntento('verificacion', waId, ahora);
  if (contarIntentos('verificacion', waId, ahora - HORA) > INTENTOS_POR_HORA) {
    bloquear('verificacion', waId, ahora + BLOQUEO_INTENTOS_MS, ahora);
    auditSystem('whatsapp_numero_bloqueado', `${telefonoEnmascarado(waId)} · demasiados intentos de verificación`);
    avisarAdminWhatsapp({
      clave: `bloqueo:${waId}:${Math.floor(ahora / DIA)}`,
      urgente: true,
      texto: `🔒 *Número bloqueado durante 24 horas*\n\nHa realizado demasiados intentos de verificación: ${numeroOUsuario(waId)}.`,
    });
    return true;
  }
  return false;
}

// ---------- números vinculados ----------

export interface NumeroRow {
  id: string;
  workspace_id: string;
  wa_id: string;
  method: 'telefono' | 'correo';
  verified_at: number;
  created_at: number;
}

/** Cuenta del número verificado, o null. La única fuente de la cuenta en la API del bot. */
export function cuentaDeNumero(waId: string): WorkspaceRow | null {
  const n = negocioGet<NumeroRow>('SELECT * FROM whatsapp_numbers WHERE wa_id = ?', waId);
  const ws = n ? getWorkspace(n.workspace_id) : undefined;
  return n && ws && sigueVinculado(n, ws) ? ws : null;
}

const claveTelefono = (workspaceId: string, telefono: string): string => `${workspaceId}:${telefono}`;
/** Ese teléfono ha cambiado de manos: las cuentas que lo tienen en su ficha ya no se vinculan solo con él. */
export function anularTelefonoDeFicha(telefono: string, ahora: number): void {
  for (const ws of listWorkspaces()) {
    if (telefonosDeFicha(ws).includes(telefono)) bloquear('telefono_anterior', claveTelefono(ws.id, telefono), Number.MAX_SAFE_INTEGER, ahora);
  }
}

/**
 * Un número que se vinculó por ser el teléfono de la ficha deja de valer si ese
 * teléfono cambia: puede ser de otra persona. El vinculado con el código del correo sigue.
 */
const sigueVinculado = (n: NumeroRow, ws: WorkspaceRow): boolean => n.method !== 'telefono' || telefonosDeFicha(ws).includes(n.wa_id);

export function numerosDeCuenta(workspaceId: string): NumeroRow[] {
  const ws = getWorkspace(workspaceId);
  if (!ws) return [];
  return negocioAll<NumeroRow>('SELECT * FROM whatsapp_numbers WHERE workspace_id = ? ORDER BY created_at', workspaceId).filter((n) => sigueVinculado(n, ws));
}

/** Retira de verdad los números que ya no valen, con lo que esperaba salir hacia ellos. */
function retirarNumerosSinVigencia(): void {
  for (const n of negocioAll<NumeroRow>("SELECT * FROM whatsapp_numbers WHERE method = 'telefono'")) {
    const ws = getWorkspace(n.workspace_id);
    if (ws && !sigueVinculado(n, ws) && quitarNumero(ws.id, n.id)) {
      auditSystem('whatsapp_numero_sin_vigencia', `${ws.client_code ?? ws.id} · ha cambiado el teléfono de la cuenta`, { type: 'workspace', id: ws.id });
    }
  }
}

export function vistaNumero(n: NumeroRow) {
  return { id: n.id, numero: telefonoEnmascarado(n.wa_id), metodo: n.method, verificadoEl: n.verified_at };
}

/** Quita un número de la cuenta. Devuelve false si no es de esa cuenta. */
export function quitarNumero(workspaceId: string, numeroId: string): NumeroRow | null {
  const n = negocioGet<NumeroRow>('SELECT * FROM whatsapp_numbers WHERE id = ? AND workspace_id = ?', numeroId, workspaceId);
  if (!n) return null;
  transaction(() => {
    negocioRun('DELETE FROM whatsapp_numbers WHERE id = ?', n.id);
    const ahora = Date.now();
    const desde = cerrarTramo(n.wa_id, workspaceId, ahora);
    negocioRun('UPDATE whatsapp_conversations SET workspace_id = NULL, avisos_whatsapp = 0, historial_desde = ?, updated_at = ? WHERE wa_id = ?', desde, ahora, n.wa_id);
    vaciarBandejaWhatsapp({ waId: n.wa_id });
    cancelarSalidasNumero(n.wa_id, true);
  });
  return n;
}

/** Correo de la cuenta: el de facturación (el mismo al que van las facturas). */
function correoDeCuenta(ws: WorkspaceRow): string | null {
  const e = (ws.billing_email ?? '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/** Teléfonos de la ficha (normalizados) con los que un número se verifica solo. */
function telefonosDeFicha(ws: WorkspaceRow): string[] {
  return [ws.contact_phone].map((t) => normalizarTelefono(t)).filter((t): t is string => !!t);
}

/**
 * Vincula el número a la cuenta (con su prueba ya comprobada). Un número habla
 * por una sola cuenta: si estaba en otra, pasa a esta. Devuelve false si la
 * cuenta ya tiene el máximo de números.
 */
function vincular(ws: WorkspaceRow, waId: string, metodo: 'telefono' | 'correo', ahora = Date.now()): boolean {
  const actual = negocioGet<NumeroRow>('SELECT * FROM whatsapp_numbers WHERE wa_id = ?', waId);
  if (actual?.workspace_id === ws.id && sigueVinculado(actual, ws)) return true;
  if (numerosDeCuenta(ws.id).length >= MAX_NUMEROS_POR_CUENTA) return false;
  transaction(() => {
    if (actual) negocioRun('DELETE FROM whatsapp_numbers WHERE id = ?', actual.id);
    if (actual && actual.workspace_id !== ws.id) {
      cerrarTramo(waId, actual.workspace_id, ahora);
      vaciarBandejaWhatsapp({ waId });
    }
    negocioRun(
      'INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      newId('wan'),
      ws.id,
      waId,
      metodo,
      ahora,
      ahora,
    );
    negocioRun('UPDATE whatsapp_conversations SET workspace_id = ?, avisos_whatsapp = 0, persona_fija = NULL, negocio_slug = NULL, updated_at = ? WHERE wa_id = ?', ws.id, ahora, waId);
    // Lo anotado mientras no tenía cuenta es de quien se acaba de identificar.
    negocioRun('UPDATE whatsapp_notas SET workspace_id = ? WHERE workspace_id IS NULL AND conversation_id IN (SELECT id FROM whatsapp_conversations WHERE wa_id = ?)', ws.id, waId);
    // Una nueva vinculación necesita su propio consentimiento; las respuestas
    // pendientes de una cuenta anterior tampoco deben pasar a la nueva.
    cancelarSalidasNumero(waId, !!actual, ahora);
  });
  auditSystem('whatsapp_numero_vinculado', `${ws.client_code ?? ws.id} · ${telefonoEnmascarado(waId)} · ${metodo}`, { type: 'workspace', id: ws.id });
  const correo = correoDeCuenta(ws);
  if (correo) {
    void sendBrandMail({
      to: correo,
      subject: 'Número vinculado a tu cuenta para WhatsApp',
      heading: 'Número vinculado para WhatsApp',
      label: 'Seguridad',
      preheader: 'Aviso de seguridad: se ha vinculado un número a tu cuenta.',
      paragraphs: [
        saludoCorreo(ws.contact_name || ws.name),
        `Se ha vinculado el ${numeroOUsuario(waId)} a tu cuenta de Nubimio para atenderte por WhatsApp. Si no has sido tú, responde a este correo para desvincularlo.`,
      ],
      kind: 'whatsapp_vinculado',
      workspaceId: ws.id,
    });
  }
  return true;
}

// ---------- verificación ----------

export type ResultadoVerificar = 'vinculado' | 'pendiente' | 'bloqueado';

/**
 * El cliente escribe su código. Con el teléfono de la ficha, queda vinculado;
 * si no, se manda un código de 6 cifras al correo de la cuenta. Exista o no el
 * código de cliente, la respuesta es la misma (`pendiente`).
 */
export async function verificarNumero(waId: string, codigoCliente: string, ahora = Date.now()): Promise<ResultadoVerificar> {
  if (intentoDeVerificacion(waId, ahora)) return 'bloqueado';
  const codigo = normalizarCodigoCliente(codigoCliente);
  const ws = codigo ? getWorkspaceByClientCode(codigo) : undefined;
  if (!ws) return 'pendiente';
  // El teléfono de la ficha que ahora es de otra persona no dice quién escribe: el código va al correo.
  if (telefonosDeFicha(ws).some((t) => igualesEnTiempoConstante(t, waId)) && !bloqueadoHasta('telefono_anterior', claveTelefono(ws.id, waId), ahora)) {
    if (vincular(ws, waId, 'telefono', ahora)) return 'vinculado';
    auditSystem('whatsapp_tope_numeros', `${ws.client_code ?? ws.id} ya tiene ${MAX_NUMEROS_POR_CUENTA} números`, { type: 'workspace', id: ws.id });
    return 'pendiente';
  }
  const correo = correoDeCuenta(ws);
  if (!correo) return 'pendiente';
  // 3 códigos por cuenta y día, y un tope global por hora: nadie llena el correo de un cliente.
  const hoy = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM whatsapp_verifications WHERE workspace_id = ? AND created_at >= ?', ws.id, ahora - DIA)!.n;
  const global = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM whatsapp_verifications WHERE created_at >= ?', ahora - HORA)!.n;
  if (hoy >= CODIGOS_POR_CUENTA_Y_DIA || global >= CODIGOS_GLOBALES_POR_HORA) {
    auditSystem('whatsapp_codigo_tope', `${ws.client_code ?? ws.id} · ${hoy >= CODIGOS_POR_CUENTA_Y_DIA ? 'cuenta' : 'global'}`);
    return 'pendiente';
  }
  const seis = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const id = newId('wav');
  // Un código nuevo anula los anteriores del mismo número.
  negocioRun('UPDATE whatsapp_verifications SET used_at = ? WHERE wa_id = ? AND used_at IS NULL', ahora, waId);
  negocioRun(
    'INSERT INTO whatsapp_verifications (id, wa_id, workspace_id, code_hash, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    id,
    waId,
    ws.id,
    sha256(`${id}:${seis}`),
    ahora + CODIGO_TTL_MS,
    ahora,
  );
  await sendBrandMail({
    to: correo,
    subject: 'Código de verificación de WhatsApp',
    heading: 'Código de verificación de WhatsApp',
    label: 'Seguridad',
    preheader: 'El código caduca en 10 minutos.',
    paragraphs: [saludoCorreo(ws.contact_name || ws.name), `Tu código de verificación de WhatsApp es ${seis}. Caduca en 10 minutos y solo puede usarse una vez.`, 'Si no lo has solicitado tú, ignora este correo.'],
    kind: 'whatsapp_codigo',
    sinFirma: true,
    workspaceId: ws.id,
  });
  return 'pendiente';
}

export type ResultadoConfirmar = 'vinculado' | 'incorrecto' | 'bloqueado';

export function confirmarCodigo(waId: string, codigo: string, ahora = Date.now()): ResultadoConfirmar {
  if (bloqueadoHasta('verificacion', waId, ahora)) return 'bloqueado';
  const v = negocioGet<{ id: string; workspace_id: string; code_hash: string }>(
    'SELECT id, workspace_id, code_hash FROM whatsapp_verifications WHERE wa_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1',
    waId,
    ahora,
  );
  const limpio = codigo.replace(/\s/g, '');
  const bien = !!v && /^\d{6}$/.test(limpio) && crypto.timingSafeEqual(Buffer.from(sha256(`${v.id}:${limpio}`), 'hex'), Buffer.from(v.code_hash, 'hex'));
  if (!bien || !v) return intentoDeVerificacion(waId, ahora) ? 'bloqueado' : 'incorrecto';
  // Un solo uso: solo una petición gana la fila.
  if (negocioRun('UPDATE whatsapp_verifications SET used_at = ? WHERE id = ? AND used_at IS NULL', ahora, v.id) !== 1) return 'incorrecto';
  const ws = getWorkspace(v.workspace_id);
  if (!ws) return 'incorrecto';
  return vincular(ws, waId, 'correo', ahora) ? 'vinculado' : 'incorrecto';
}

// ---------- conversaciones ----------

export interface ConversacionRow {
  id: string;
  wa_id: string;
  workspace_id: string | null;
  nombre_perfil: string | null;
  estado: 'bot' | 'persona' | 'cerrada';
  motivo: string | null;
  avisos_whatsapp: number;
  last_inbound_at: number | null;
  last_message_at: number | null;
  derivada_at: number | null;
  /** Sin cuenta: 1, la lleva siempre una persona; 0, ha vuelto al bot; null, sin decidir. */
  persona_fija: number | null;
  /** El negocio de captación que escribe. */
  negocio_slug: string | null;
  /** Ha pedido que no se le escriba. Solo lo levanta que vuelva a aceptar los avisos. */
  baja_at: number | null;
  /** Una reclamación o una petición sobre sus datos, hasta que una persona la resuelve. */
  prioritaria_at: number | null;
  /** Volvió al asistente sin que nadie respondiera: la contesta él, pero sigue pendiente para una persona (Legal, 27-12-2026). */
  sin_atender: number | null;
  created_at: number;
  updated_at: number;
}

/** Las que esperan a una persona, también si mientras tanto las contesta el asistente. */
export const ESPERA_PERSONA = "(estado = 'persona' OR (estado = 'bot' AND sin_atender IS NOT NULL))";

export interface MensajeRow {
  id: string;
  conversation_id: string;
  wa_id: string;
  direccion: 'in' | 'out';
  autor: 'cliente' | 'bot' | 'persona' | 'sistema';
  tipo: string;
  texto: string;
  wamid: string | null;
  cita_wamid: string | null;
  /** Sus botones, su lista o sus tarjetas, en JSON (`whatsappforma.ts`). */
  forma: string | null;
  created_at: number;
}

function conversacionDe(waId: string): ConversacionRow | undefined {
  return negocioGet<ConversacionRow>('SELECT * FROM whatsapp_conversations WHERE wa_id = ?', waId);
}

export function getConversacion(id: string): ConversacionRow | undefined {
  return negocioGet<ConversacionRow>('SELECT * FROM whatsapp_conversations WHERE id = ?', id);
}

/** La conversación del número, creada si no existía; `nueva` también si estaba cerrada. */
function asegurarConversacion(waId: string, ahora: number, nombrePerfil?: string): { conv: ConversacionRow; nueva: boolean } {
  const ws = cuentaDeNumero(waId);
  const actual = conversacionDe(waId);
  if (!actual) {
    negocioRun(
      `INSERT OR IGNORE INTO whatsapp_conversations (id, wa_id, workspace_id, nombre_perfil, estado, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'bot', ?, ?)`,
      newId('wac'),
      waId,
      ws?.id ?? null,
      nombrePerfil?.slice(0, 120) ?? null,
      ahora,
      ahora,
    );
    return { conv: conversacionDe(waId)!, nueva: true };
  }
  if (actual.workspace_id !== (ws?.id ?? null) || (nombrePerfil && nombrePerfil !== actual.nombre_perfil)) {
    negocioRun(
      'UPDATE whatsapp_conversations SET workspace_id = ?, nombre_perfil = COALESCE(?, nombre_perfil), updated_at = ? WHERE id = ?',
      ws?.id ?? null,
      nombrePerfil?.slice(0, 120) ?? null,
      ahora,
      actual.id,
    );
  }
  return { conv: conversacionDe(waId)!, nueva: false };
}

function anotarMensaje(m: Omit<MensajeRow, 'id' | 'created_at' | 'forma'> & { forma?: Forma | null }, ahora: number): boolean {
  const n = negocioRun(
    `INSERT OR IGNORE INTO whatsapp_messages (id, conversation_id, wa_id, direccion, autor, tipo, texto, wamid, cita_wamid, forma, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId('wam'),
    m.conversation_id,
    m.wa_id,
    m.direccion,
    m.autor,
    m.tipo,
    m.texto.slice(0, 4096),
    m.wamid,
    m.cita_wamid,
    m.forma ? JSON.stringify(textosDeForma(m.forma, retirarDatos)) : null,
    ahora,
  );
  if (n === 1) {
    negocioRun(
      `UPDATE whatsapp_conversations SET last_message_at = ?, ${m.direccion === 'in' ? 'last_inbound_at = ?,' : ''} updated_at = ? WHERE id = ?`,
      ...(m.direccion === 'in' ? [ahora, ahora, ahora, m.conversation_id] : [ahora, ahora, m.conversation_id]),
    );
  }
  return n === 1;
}

export function identidadDe(waId: string, ahora = Date.now()) {
  const ajustes = leerAjustesWhatsapp();
  const ws = cuentaDeNumero(waId);
  const bloqueado = !!bloqueadoHasta('verificacion', waId, ahora);
  return {
    estado: (bloqueado ? 'bloqueado' : ws ? 'verificado' : 'sin_verificar') as 'verificado' | 'sin_verificar' | 'bloqueado',
    esAdmin: !!ajustes.adminNumber && igualesEnTiempoConstante(ajustes.adminNumber, waId),
    ...(ws && !bloqueado ? { cuenta: { codigo: ws.client_code ?? '', nombre: ws.name, contacto: ws.contact_name ?? null } } : {}),
  };
}

export interface Entrada {
  waId: string;
  wamid: string;
  nombrePerfil?: string;
  tipo: 'texto' | 'boton' | 'lista' | 'otro';
  texto?: string;
  botonId?: string;
  citaWamid?: string;
  /** Lo escrito y firmado por el número. Un permiso solo se retira con esto, nunca con lo que diga el bot. */
  textoFirmado?: string;
}

/** Lo que parece un PIN: «pin 123456», «pin123456» o solo cifras (4 a 12), con o sin espacios. */
const PARECE_PIN = /^\s*(?:pin[\s:]*)?[\d\s·•*]{4,}\s*$|\bpin(?!\p{L})/iu;
export const PIN_REDACTADO = 'pin ······';

/** El texto que se guarda de un mensaje del número de la administración: un PIN nunca, ni redactado por el bot ni sin redactar. */
export function textoSinPin(waId: string, texto: string): string {
  return esNumeroAdmin(waId) && PARECE_PIN.test(texto) ? PIN_REDACTADO : texto;
}

/** Sin mensajes de nadie durante este tiempo, la conversación derivada vuelve al asistente: antes, si nadie la ha atendido. */
const VUELTA_SIN_ATENDER_MS = 24 * HORA;
const VUELTA_ATENDIDA_MS = 48 * HORA;
/** Desde aquí, a quien sigue escribiendo sin respuesta se le dice que está pendiente. */
const PENDIENTE_MS = 30 * 60_000;
/** Freno de los avisos a la administración, por hora: nadie le llena el teléfono alternando «persona» y «menú». */
const AVISOS_DERIVADA_HORA = 2;
const AVISOS_MENSAJE_HORA = 20;
/** El mismo freno entre todos los números sin cuenta. */
const AVISOS_SIN_CUENTA_HORA = 40;

/** ¿Le ha contestado una persona desde ese momento? También cuenta lo que espera en la cola. */
function personaHaContestado(conversacionId: string, desde: number): boolean {
  return !!negocioGet(
    `SELECT 1 FROM whatsapp_messages WHERE conversation_id = ? AND autor = 'persona' AND created_at >= ?
     UNION ALL SELECT 1 FROM whatsapp_salida WHERE conversation_id = ? AND tipo = 'respuesta' AND estado <> 'fallido' AND created_at >= ? LIMIT 1`,
    conversacionId, desde, conversacionId, desde,
  );
}

/** ¿Derivada hace rato y sin que ninguna persona haya respondido? */
function sinContestar(conv: ConversacionRow, ahora: number): boolean {
  if (conv.estado !== 'persona' || !conv.derivada_at || ahora - conv.derivada_at < PENDIENTE_MS) return false;
  return !personaHaContestado(conv.id, conv.derivada_at);
}

/** El último mensaje de la conversación, contando una respuesta que todavía está en la cola. */
function ultimaActividad(conv: ConversacionRow): number {
  const enCola = negocioGet<{ at: number | null }>("SELECT MAX(created_at) AS at FROM whatsapp_salida WHERE conversation_id = ? AND tipo = 'respuesta' AND estado <> 'fallido'", conv.id)?.at;
  return Math.max(conv.last_message_at ?? conv.updated_at, enCola ?? 0);
}

function anotarSistema(conv: ConversacionRow, texto: string, ahora: number): void {
  anotarMensaje({ conversation_id: conv.id, wa_id: conv.wa_id, direccion: 'out', autor: 'sistema', tipo: 'derivacion', texto, wamid: null, cita_wamid: null }, ahora);
}

/** Una nota de Skyway en la conversación: la ve el equipo, no quien escribe. */
export function anotarAvisoDelSistema(conversacionId: string, texto: string, ahora: number): void {
  const conv = getConversacion(conversacionId);
  if (conv) anotarSistema(conv, texto, ahora);
}

/** El cliente vuelve al asistente desde el chat, con el botón o con «menú». */
export function volverAlAsistente(waId: string, ahora = Date.now()): void {
  const { conv } = asegurarConversacion(waId, ahora);
  if (conv.estado !== 'persona') return;
  alAsistente(conv, ahora);
  anotarSistema(conv, 'El cliente ha vuelto al asistente.', ahora);
}

/** Lo ha elegido quien escribe: también si es un negocio con propuesta. */
function alAsistente(conv: ConversacionRow, ahora: number): void {
  cerrarConversacion(conv.id, 'bot', ahora);
  negocioRun('UPDATE whatsapp_conversations SET persona_fija = 0 WHERE id = ?', conv.id);
}

/** «NB-7K4Q (Panadería Ruiz)», el negocio que se reconoce o el número tapado. */
export function quienEs(conv: ConversacionRow): string {
  const ws = cuentaDeNumero(conv.wa_id);
  if (ws) return `${ws.client_code ?? ''} (${ws.name})`;
  const negocio = nombreDeNegocio(conv.negocio_slug);
  return negocio ? `${negocio}, sin cuenta` : `${sinTelefono(conv.wa_id) ?? telefonoEnmascarado(conv.wa_id)}, sin verificar`;
}

const enNegrita = (t: string): string => `*${recortado(t.replace(/\*/g, '').trim(), 80)}*`;

/** Como `quienEs`, con el nombre delante y resaltado. */
export function quienEsResaltado(conv: ConversacionRow): string {
  const ws = cuentaDeNumero(conv.wa_id);
  if (ws) return `${enNegrita(ws.name)} (${ws.client_code ?? 'sin código'})`;
  const negocio = nombreDeNegocio(conv.negocio_slug);
  return `${enNegrita(negocio ?? sinTelefono(conv.wa_id) ?? telefonoEnmascarado(conv.wa_id))}, ${negocio ? 'sin cuenta' : 'sin verificar'}`;
}

/** «💬 *Panadería Ruiz* (NB-7K4Q)»: el título de un aviso dice quién escribe (Eduardo, 27-12-2026). */
export const tituloDe = (conv: ConversacionRow, emoji: string): string => `${emoji} ${quienEsResaltado(conv)}`;

/** Va en el pie, que WhatsApp enseña en letra pequeña. */
export const CITAR = 'Responde citando este mensaje.';

/** Deja de atenderla una persona (`finalizarDesdeWhatsapp`). */
export const botonFinalizar = (conv: ConversacionRow): Boton => ({ id: `cerrar:${conv.id}`, titulo: 'Finalizar chat' });

/** Lo que cabe del mensaje de un cliente en un aviso con botones, que admite 1.024 caracteres con su título y sus notas. */
const MAX_MENSAJE_EN_AVISO = 700;
/** Sin su negrita: lo que escribe el cliente no puede parecer una línea nuestra. «∗» se ve igual que el asterisco y no da formato. */
function mensajeEnAviso(original: string): string {
  const texto = original.replace(/\*/g, '∗');
  if (!texto) return SIN_TEXTO;
  return texto.length > MAX_MENSAJE_EN_AVISO ? `${recortado(texto, MAX_MENSAJE_EN_AVISO)}\n\n_El mensaje completo se encuentra en la bandeja de WhatsApp de Skyway._` : texto;
}

/**
 * Aviso a la administración sobre una conversación, con freno por hora. De noche
 * solo suena por un cliente; lo demás espera al final del horario de silencio.
 */
function avisarConversacion(conv: ConversacionRow, tipo: 'derivada' | 'mensaje', texto: string, ahora: number, conRespuesta = true, extra: { botones?: Boton[]; noAntesDe?: number } = {}): string | null {
  const cliente = !!cuentaDeNumero(conv.wa_id);
  const tope = tipo === 'derivada' ? AVISOS_DERIVADA_HORA : AVISOS_MENSAJE_HORA;
  const intento = `aviso_${tipo}`;
  const enviados = contarIntentos(intento, conv.id, ahora - HORA);
  if (enviados >= tope || (!cliente && contarIntentos('aviso_sin_cuenta', 'todos', ahora - HORA) >= AVISOS_SIN_CUENTA_HORA)) return null;
  registrarIntento(intento, conv.id, ahora);
  if (!cliente) registrarIntento('aviso_sin_cuenta', 'todos', ahora);
  const ultimo = tipo === 'mensaje' && enviados + 1 === tope ? '\n\n_Durante la próxima hora, sus mensajes solo se mostrarán en la bandeja de Skyway._' : '';
  return encolarAvisoAdmin({
    urgente: cliente,
    conversationId: conv.id,
    texto: `${texto}${ultimo}`,
    ...(conRespuesta ? { pie: CITAR, botones: [...(extra.botones ?? []), botonFinalizar(conv)] } : {}),
    noAntesDe: extra.noAntesDe,
  });
}

const VUELVE_AL_MENU = /^\s*men[uú]\s*$/i;
/** Un código de cliente o de verificación: lo comprueba el bot, aunque la conversación la lleve una persona. */
const TRAE_CODIGO = /\bnb[\s-]?[a-hj-np-z2-9]{4}\b|^\D*\d{3}\s?\d{3}\D*$/i;

const textoSinCuenta = (conv: ConversacionRow, motivo: string, texto: string): string => `${tituloDe(conv, '🔔')}\n\n*Motivo:* ${motivo}.\n\n*Mensaje:*\n${mensajeEnAviso(texto)}`;

/** Mensaje de un número sin cuenta. Devuelve si el bot tiene que callar. */
function atenderSinCuenta(conv: ConversacionRow, e: Entrada, texto: string, primeraVez: boolean, ahora: number): boolean {
  if (e.tipo === 'boton' || e.tipo === 'lista' || VUELVE_AL_MENU.test(texto)) return false;
  // «No me escribáis más. Expediente 123456» es una baja, no un código.
  if (TRAE_CODIGO.test(texto) && !pideQueNoSeLeEscriba(texto)) {
    if (conv.estado === 'persona' && conv.persona_fija === 1) alAsistente(conv, ahora);
    return false;
  }
  const r = quienAtiende(conv.wa_id, texto, { primeraVez, respondida: personaHaContestado(conv.id, 0), volvioAlBot: conv.persona_fija === 0 }, ahora);
  if (r.quien === 'bot') return false;
  if (r.negocio) negocioRun('UPDATE whatsapp_conversations SET negocio_slug = ? WHERE id = ?', r.negocio.slug, conv.id);
  if (r.nota) anotarSistema(conv, r.nota, ahora);
  if (r.quien === 'nadie') {
    // Quien iba a contestarle tiene que saberlo antes de escribirle.
    if (conv.estado === 'persona') {
      const actual = getConversacion(conv.id)!;
      avisarConversacion(actual, 'mensaje', `${tituloDe(actual, '🚫')}\n\nHa solicitado que no se le escriba:\n«${recortado(texto, 200)}»\n\n*No le respondas.*`, ahora, false);
    }
    negocioRun("UPDATE whatsapp_conversations SET estado = 'cerrada', persona_fija = 1, motivo = NULL, sin_atender = NULL, updated_at = ? WHERE id = ?", ahora, conv.id);
    return true;
  }
  if (conv.estado === 'persona') {
    // Ya la lleva una persona: el mensaje se le reenvía como los demás, salvo que tenga que registrar su baja.
    if (!r.faltaBaja) return false;
    anotarSistema(conv, r.motivo, ahora);
    avisarConversacion(getConversacion(conv.id)!, 'mensaje', textoSinCuenta(getConversacion(conv.id)!, r.motivo, texto), ahora);
    return true;
  }
  negocioRun("UPDATE whatsapp_conversations SET estado = 'persona', persona_fija = 1, motivo = ?, derivada_at = ?, updated_at = ? WHERE id = ?", r.motivo, ahora, ahora, conv.id);
  anotarSistema(conv, `Atendida por una persona: ${r.motivo}`, ahora);
  avisarConversacion(getConversacion(conv.id)!, 'derivada', textoSinCuenta(getConversacion(conv.id)!, r.motivo, texto), ahora);
  return true;
}

/**
 * Lo que pide el cliente y tiene que durar: que no se le escriba, y una reclamación
 * o una petición sobre sus datos, que tienen plazo legal. Se guarda al llegar: si se
 * dedujera de los últimos mensajes, dejaría de verse cuando llegaran otros.
 */
function anotarPeticion(conv: ConversacionRow, texto: string, ahora: number): void {
  const cuenta = conv.workspace_id ? getWorkspace(conv.workspace_id) : undefined;
  const reservado = motivoReservado(texto, cuenta);
  if (reservado === 'datos' || reservado === 'legal') negocioRun('UPDATE whatsapp_conversations SET prioritaria_at = COALESCE(prioritaria_at, ?) WHERE id = ?', ahora, conv.id);
  if (!retiraElPermiso(texto)) return;
  transaction(() => {
    if (avisosDelNumero(conv.wa_id)) anotarSistema(conv, 'Ha solicitado que no se le escriba. Los avisos por WhatsApp quedan desactivados.', ahora);
    negocioRun('UPDATE whatsapp_conversations SET baja_at = ?, avisos_whatsapp = 0 WHERE id = ?', ahora, conv.id);
    cancelarSalidasNumero(conv.wa_id, false, ahora);
  });
}

/** Días que lleva sin resolver cuando se avisa: para contestar a una petición sobre los datos hay un mes desde que llega. */
export const DIAS_AVISO_PETICION = [3, 14, 25];
export const claveAvisoPeticion = (c: Pick<ConversacionRow, 'id' | 'prioritaria_at'>, dias: number): string => `whatsapp_peticion:${c.id}:${c.prioritaria_at}:${dias}`;

const SIN_TEXTO = 'Ha enviado un archivo, que se encuentra en la bandeja de WhatsApp de Skyway. Si no se puede abrir, solicítaselo por correo.';

/** Mensaje recibido por el bot. Idempotente por `wamid`. */
export function registrarEntrada(e: Entrada, ahora = Date.now()) {
  const { conv, nueva } = asegurarConversacion(e.waId, ahora, e.nombrePerfil);
  const duplicado = negocioGet<{ id: string }>('SELECT id FROM whatsapp_messages WHERE wamid = ?', e.wamid) !== undefined;
  let primeraVez = false;
  let callar = false;
  if (!duplicado) {
    primeraVez = nueva || conv.estado === 'cerrada';
    const deAdmin = esNumeroAdmin(e.waId);
    const sinCuenta = !deAdmin && !cuentaDeNumero(e.waId);
    // La de un negocio con propuesta no caduca: puede contestar días después y nunca le atiende el bot.
    // Tampoco una reclamación o una petición sobre sus datos: la resuelve una persona.
    if (conv.estado === 'persona' && conv.persona_fija !== 1 && conv.prioritaria_at === null) {
      const atendida = personaHaContestado(conv.id, conv.derivada_at ?? 0);
      const bandeja = leerAjustesBandeja();
      const plazo = bandeja.cierreAutomatico ? Math.max(VUELTA_ATENDIDA_MS, bandeja.cierreHoras * HORA) : VUELTA_ATENDIDA_MS;
      if (ahora - ultimaActividad(conv) >= (atendida ? plazo : VUELTA_SIN_ATENDER_MS)) {
        cerrarConversacion(conv.id, 'bot', ahora);
        if (!atendida) negocioRun('UPDATE whatsapp_conversations SET sin_atender = 1, motivo = ? WHERE id = ?', conv.motivo, conv.id);
        anotarSistema(conv, atendida ? `Vuelve al asistente tras ${plazo / HORA} horas sin mensajes.` : `Conversación devuelta al asistente: ninguna persona ha respondido en ${VUELTA_SIN_ATENDER_MS / HORA} horas.`, ahora);
        if (!atendida) avisarAdminWhatsapp({ conversationId: conv.id, texto: `${tituloDe(conv, '🔔')}\n\nHa vuelto al asistente sin que el personal haya respondido.`, pie: CITAR, botones: [botonVer(conv)] });
      }
    }
    if (conv.estado === 'cerrada') negocioRun("UPDATE whatsapp_conversations SET estado = 'bot', motivo = NULL, updated_at = ? WHERE id = ?", ahora, conv.id);
    const esOpcion = e.tipo === 'boton' || e.tipo === 'lista';
    const texto = esOpcion ? (e.texto ?? e.botonId ?? '') : retirarDatos(textoSinPin(e.waId, e.texto ?? ''));
    anotarMensaje({ conversation_id: conv.id, wa_id: e.waId, direccion: 'in', autor: 'cliente', tipo: e.tipo, texto, wamid: e.wamid, cita_wamid: e.citaWamid ?? null }, ahora);
    if (!deAdmin && !esOpcion) anotarPeticion(conv, e.textoFirmado ?? texto, ahora);
    if (sinCuenta) callar = atenderSinCuenta(getConversacion(conv.id)!, e, texto, primeraVez, ahora);
    const tras = getConversacion(conv.id)!;
    // Quien atiende desde su teléfono recibe la conversación entera, no solo el primer mensaje.
    if (!callar && !deAdmin && tras.estado === 'persona' && !esOpcion && !VUELVE_AL_MENU.test(texto)) {
      avisarConversacion(tras, 'mensaje', `${tituloDe(tras, texto ? '💬' : '📎')}\n\n${mensajeEnAviso(texto)}`, ahora);
    }
  }
  const actual = getConversacion(conv.id)!;
  return {
    duplicado,
    // Con «persona», el bot calla: también cuando el negocio ha dicho que no y la conversación queda cerrada.
    conversacion: { id: actual.id, estado: callar ? ('persona' as const) : actual.estado, pendiente: actual.persona_fija !== 1 && sinContestar(actual, ahora) },
    identidad: identidadDe(e.waId, ahora),
    primeraVez,
  };
}

/** Constancia de lo que el bot ha enviado por su cuenta. */
export function registrarSalidaDelBot(m: { waId: string; wamid?: string; tipo: string; texto: string; forma?: Forma }, ahora = Date.now()): void {
  const { conv } = asegurarConversacion(m.waId, ahora);
  anotarMensaje({ conversation_id: conv.id, wa_id: m.waId, direccion: 'out', autor: 'bot', tipo: m.tipo, texto: retirarDatos(m.texto), wamid: m.wamid ?? null, cita_wamid: null, forma: m.forma }, ahora);
}

/** Lo que espera el aviso de una derivación a su resumen: pasado este tiempo, sale sin él. */
export const ESPERA_RESUMEN_MS = 45_000;
/** Sin resumen, quien atiende recibe los últimos mensajes. */
const ULTIMOS_EN_AVISO = 3;
const MAX_ULTIMO = 300;
/** Un mensaje con botones admite 1.024 caracteres. */
const MAX_AVISO_DERIVADA = 950;

/** El aviso de una derivación que espera el resumen de la conversación (`whatsappresumen.ts`). */
export interface AvisoEnEspera {
  avisoId: string;
  conversationId: string;
  motivo: string;
}

/**
 * Lo que recibe quien atiende: quién es, por qué le llega y qué necesita. Sin
 * resumen, lo último que ha escrito; de lo reservado o de una contraseña, solo que lo
 * es. A quien no quiere una IA lo lee una persona: sus mensajes sí van.
 */
export function textoDerivada(conv: ConversacionRow, motivo: string, resumen: string | null, ahora = Date.now()): string {
  const ws = cuentaDeNumero(conv.wa_id) ?? undefined;
  const partes = [tituloDe(conv, '🔔'), `Espera tu respuesta.\n\n*Motivo:* ${motivo.replace(/[.\s]+$/, '')}.`];
  if (resumen) partes.push(`*Resumen:* ${resumen}`);
  else {
    const historial = historialDe(conv.wa_id, '', ahora, true);
    const textos = historial.map((m) => m.texto);
    const reservado = (t: string, i: number) => historial[i].escrito && ![null, 'ia'].includes(motivoReservado(t, ws));
    // En una línea y sin los signos del aviso: lo que escribe el cliente no puede parecer nuestro.
    const escritos = sinAccesos(textos).filter((_, i) => historial[i].escrito).map((t) => enUnaLinea(t.replace(/[*«»]/g, ''))).filter(Boolean);
    if (conv.prioritaria_at !== null || nombraClave(textos) || textos.some(reservado)) partes.push('Consulta reservada, sin resumen. Revísala en la conversación.');
    else if (escritos.length) partes.push(['*Sus últimos mensajes:*', ...escritos.slice(-ULTIMOS_EN_AVISO).map((t) => `«${t.length > MAX_ULTIMO ? `${t.slice(0, MAX_ULTIMO - 1)}…` : t}»`)].join('\n'));
  }
  return partes.join('\n\n').slice(0, MAX_AVISO_DERIVADA);
}

/** Abre la conversación en el chat de la administración: la misma consulta que su menú (`idConsulta`), con su PIN. */
const botonVer = (conv: ConversacionRow): Boton => ({ id: `admin:conversacion:${conv.id}`, titulo: 'Ver la conversación' });

/**
 * La conversación pasa a `persona` y se avisa a Eduardo con lo que necesita quien
 * escribe. Con `conResumen`, el aviso de un cliente espera unos segundos a que
 * esté: devuelve cuál es. Ya está en la cola: si el resumen no llega, sale igual.
 */
export function derivar(waId: string, motivoRecibido: string, ahora = Date.now(), conResumen = false): AvisoEnEspera | null {
  const motivo = retirarDatos(motivoRecibido).slice(0, 500);
  const conversationId = asegurarConversacion(waId, ahora).conv.id;
  negocioRun("UPDATE whatsapp_conversations SET estado = 'persona', motivo = ?, derivada_at = ?, updated_at = ? WHERE id = ?", motivo, ahora, ahora, conversationId);
  const conv = getConversacion(conversationId)!;
  anotarSistema(conv, `Derivada a una persona: ${motivo}`, ahora);
  const espera = conResumen && !!cuentaDeNumero(waId);
  const avisoId = avisarConversacion(conv, 'derivada', textoDerivada(conv, motivo, null, ahora), ahora, true, {
    botones: [botonVer(conv)],
    noAntesDe: espera ? ahora + ESPERA_RESUMEN_MS : undefined,
  });
  return espera && avisoId ? { avisoId, conversationId, motivo } : null;
}

export function avisosDelNumero(waId: string): boolean {
  return !!negocioGet(
    'SELECT 1 FROM whatsapp_conversations c JOIN whatsapp_numbers n ON n.wa_id = c.wa_id AND n.workspace_id = c.workspace_id WHERE c.wa_id = ? AND c.avisos_whatsapp = 1',
    waId,
  );
}

export function cambiarAvisos(waId: string, activar: boolean, ahora = Date.now(), firmadoAt = ahora): void {
  if (activar) {
    const numero = negocioGet<NumeroRow>('SELECT * FROM whatsapp_numbers WHERE wa_id = ?', waId);
    if (!numero || !cuentaDeNumero(waId) || bloqueadoHasta('verificacion', waId, ahora)) {
      throw new WhatsappError(403, 'no_verificado', 'Vincula tu número a una cuenta antes de activar los avisos.');
    }
    // Meta marca segundos: un botón que precede a la vinculación no concede
    // consentimiento para el nuevo titular.
    if (firmadoAt < Math.floor(numero.verified_at / 1000) * 1000) {
      throw new WhatsappError(403, 'consentimiento_antiguo', 'Vuelve a elegir si quieres recibir avisos.');
    }
  }
  transaction(() => {
    const { conv } = asegurarConversacion(waId, ahora);
    negocioRun('UPDATE whatsapp_conversations SET avisos_whatsapp = ?, baja_at = CASE WHEN ? = 1 THEN NULL ELSE baja_at END, updated_at = ? WHERE id = ?', activar ? 1 : 0, activar ? 1 : 0, ahora, conv.id);
    if (!activar) cancelarSalidasNumero(waId, false, ahora);
  });
}

// ---------- ficha común ----------

export interface FichaComun {
  codigo: string;
  nombre: string;
  contacto: { nombre: string | null; correo: string | null; telefono: string | null };
  facturas: { id: string; numero: string; estado: 'issued' | 'paid' | 'void'; totalCents: number; pendienteCents: number; vence: number | null; pagable: boolean; vencida: boolean; transferenciaAvisada: boolean }[];
  /** Presupuestos enviados. `aceptable`: espera la respuesta del cliente. */
  presupuestos: { id: string; numero: string; titulo: string; estado: QuoteStatus; unicoCents: number; mensualCents: number; anualCents: number; validoHasta: number | null; aceptable: boolean }[];
  /** Nombres de los servicios con cuota activa. */
  servicios: string[];
  /** Títulos de los documentos que esperan la firma del cliente. */
  porFirmar: string[];
  solicitudes: { numero: string | null; asunto: string; estado: string; fecha: number }[];
  altas: { id: string; estado: string; dominio: string | null; opciones?: { dominio: string; precioCents: number; sobrecosteCents: number }[] }[];
  dominios: { nombre: string; web: boolean; correo: boolean; caduca?: number }[];
  correo: {
    plan?: string;
    buzones: { id: string; direccion: string; usadoMb: number | null; cuotaMb: number }[];
    alias: { direccion: string; destinos: string[] }[];
  } | null;
  avisosWhatsapp: boolean;
}

export function venceDe(inv: InvoiceRow): number | null {
  if (inv.due_at != null) return inv.due_at;
  if (inv.status !== 'issued') return null;
  const dias = getBillingProfile().paymentTermsDays;
  return (inv.issued_at ?? inv.created_at) + (Number.isFinite(dias) ? dias : 30) * DIA;
}

function facturasVisibles(workspaceId: string): InvoiceRow[] {
  return listInvoices(workspaceId)
    .filter((i) => i.status !== 'draft')
    .sort((a, b) => (b.issued_at ?? b.created_at) - (a.issued_at ?? a.created_at));
}

/**
 * Ficha común de una cuenta: la misma para el bot, el panel y el Área de
 * clientes. Lista cerrada de campos: nada de notas internas, borradores,
 * costes, IBAN, contraseñas ni llaves. El correo, si Mailway no responde, va
 * a null (la ficha no espera a nadie más de lo que espera el Área de clientes).
 */
export async function fichaComun(workspaceId: string): Promise<FichaComun | null> {
  const ws = getWorkspace(workspaceId);
  if (!ws) return null;
  const ahora = Date.now();
  const facturas = facturasVisibles(ws.id)
    .slice(0, 20)
    .map((i) => {
      const pendienteCents = Math.max(0, pendienteDeFactura(i));
      const vence = venceDe(i);
      return {
        id: i.id,
        numero: i.number ?? '',
        estado: i.status as 'issued' | 'paid' | 'void',
        totalCents: i.total_cents,
        pendienteCents,
        vence,
        pagable: pendienteCents > 0,
        vencida: pendienteCents > 0 && vence !== null && vence < ahora,
        transferenciaAvisada: !!i.transfer_notified_at,
      };
    });
  const presupuestos = portalQuoteSummaries(ws.id, 5).map((q) => ({
    id: q.id,
    numero: q.number,
    titulo: q.title,
    estado: q.status,
    unicoCents: q.onceTotalCents,
    mensualCents: q.monthlyTotalCents,
    anualCents: q.yearlyTotalCents,
    validoHasta: q.validUntil,
    aceptable: q.status === 'sent',
  }));
  const servicios = [...new Set(listSubscriptions(ws.id).filter((s) => s.status === 'active').flatMap((s) => getProduct(s.product_id)?.name ?? []))];
  const porFirmar = documentosDeCliente(ws.id).filter((d) => d.estado === 'pendiente').map((d) => d.titulo).slice(0, 5);
  if (porFirmar.length === 0 && contratoPorFirmar(ws.id)) porFirmar.push('Contrato de encargo');
  const solicitudes = portalRequestSummaries(ws.id).slice(0, 5).map((x) => ({ numero: x.numero, asunto: x.subject, estado: x.status, fecha: x.createdAt }));
  const altas = listAltas({ workspaceId: ws.id })
    .filter((a) => a.estado !== 'cancelada')
    .slice(0, 10)
    .map(comoLaVeElCliente)
    .map((a) => {
      const puedeElegir = a.estado === 'esperando_dominio' && a.modo === 'nuevo' && !a.dominio;
      return {
        id: a.id,
        estado: a.estado,
        dominio: a.dominio,
        ...(puedeElegir ? { opciones: opcionesDe(a).map((o) => ({ dominio: o.dominio, precioCents: o.precioCents, sobrecosteCents: o.sobrecosteCents })) } : {}),
      };
    });
  let correo: FichaComun['correo'] = null;
  const dominiosCorreo = new Set<string>();
  try {
    const v = await vistaCorreoCuenta(ws.id, { canManage: false });
    if (v.enabled) {
      for (const d of v.domains) dominiosCorreo.add(d.domain.toLowerCase());
      correo = {
        ...(v.plan ? { plan: v.plan } : {}),
        buzones: v.mailboxes.map((m) => ({ id: m.id, direccion: m.email, usadoMb: m.usedBytes === null ? null : Math.round(m.usedBytes / 1048576), cuotaMb: m.quotaMb })),
        alias: v.aliases.map((a) => ({ direccion: a.address, destinos: a.destinations })),
      };
    }
  } catch {
    correo = null;
  }
  const web = new Set<string>();
  for (const p of serviciosDeProyectos(listWorkspaceProjects(ws.id))) {
    for (const s of p.services) for (const d of s.domains) web.add(d.toLowerCase().replace(/^www\./, ''));
  }
  const registrados = negocioAll<{ dominio: string; expira_at: number | null }>(
    "SELECT dominio, expira_at FROM registros_dominio WHERE workspace_id = ? AND estado = 'hecho'",
    ws.id,
  );
  const nombres = new Set([...web, ...dominiosCorreo, ...registrados.map((r) => r.dominio.toLowerCase())]);
  const dominios = [...nombres].sort().map((nombre) => {
    const reg = registrados.find((r) => r.dominio.toLowerCase() === nombre);
    return { nombre, web: web.has(nombre), correo: dominiosCorreo.has(nombre), ...(reg?.expira_at ? { caduca: reg.expira_at } : {}) };
  });
  const avisos = negocioGet<{ n: number }>(
    'SELECT COUNT(*) AS n FROM whatsapp_conversations c JOIN whatsapp_numbers w ON w.wa_id = c.wa_id WHERE w.workspace_id = ? AND c.avisos_whatsapp = 1',
    ws.id,
  )!.n;
  return {
    codigo: ws.client_code ?? '',
    nombre: ws.name,
    contacto: { nombre: ws.contact_name ?? null, correo: ws.billing_email ?? null, telefono: ws.contact_phone ?? null },
    facturas,
    presupuestos,
    servicios,
    porFirmar,
    solicitudes,
    altas,
    dominios,
    correo,
    avisosWhatsapp: avisos > 0,
  };
}

// ---------- acciones con confirmación ----------

export const TIPOS_ACCION = [
  'enlace_pago',
  'elegir_dominio',
  'dominio_propio',
  'crear_buzon',
  'crear_alias',
  'reenviar_configuracion',
  'contratar',
  'cambio_web',
  'aviso_transferencia',
  'soporte',
  'cambio_tienda',
  'baja',
] as const;
// Sin `enlace_contrasena` (veto de Ciberseguridad, 21-12-2026): por WhatsApp no se cambia ni se pide
// cambiar ninguna contraseña. Si el cliente lo pide, el bot ofrece una persona o el Área de clientes.

/** Un id nuestro o de Mailway: letras, cifras, «_» y «-». Nada que pueda salir de un texto libre. */
const idCorto = z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/, 'El identificador no es válido.');
/** Dominio por etiquetas (1–63, sin guion en los bordes) y un TLD de letras. */
const dominioTexto = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'El dominio no es válido.');
/** Parte local de un buzón o alias: sin puntos seguidos ni en los bordes. */
const parteLocal = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/, 'El nombre del buzón no es válido.')
  .refine((v) => !v.includes('..'), 'El nombre del buzón no es válido.');
/** Nombre visible: letras, cifras, espacios y poca puntuación; sin saltos de línea ni símbolos de marcado. */
const nombreVisible = z.string().trim().min(1).max(80).regex(/^[\p{L}\p{M}0-9 .'’-]+$/u, 'El nombre no es válido.');
const direccion = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .refine((v) => {
    const [local, dominio, ...resto] = v.split('@');
    return resto.length === 0 && parteLocal.safeParse(local).success && dominioTexto.safeParse(dominio).success;
  }, 'La dirección no es válida.');

/** Un cambio solicitado por el cliente: texto normal, con saltos de línea y sin caracteres de control. */
const textoCambio = z
  .string()
  .trim()
  .min(5, 'Descríbelo con algo más de detalle.')
  .max(2000, 'El texto admite hasta 2000 caracteres.')
  // eslint-disable-next-line no-control-regex
  .refine((v) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v), 'El texto no es válido.');

export const PARAMS_ACCION = {
  enlace_pago: z.object({ facturaId: idCorto }).strict(),
  elegir_dominio: z.object({ altaId: idCorto, dominio: dominioTexto }).strict(),
  dominio_propio: z.object({ altaId: idCorto, dominio: dominioTexto }).strict(),
  crear_buzon: z.object({ dominio: dominioTexto, usuario: parteLocal, nombre: nombreVisible.optional() }).strict(),
  crear_alias: z.object({ dominio: dominioTexto, alias: parteLocal, destino: direccion }).strict(),
  reenviar_configuracion: z.object({ buzonId: idCorto }).strict(),
  contratar: z.object({ servicio: idCorto }).strict(),
  cambio_web: z.object({ texto: textoCambio }).strict(),
  aviso_transferencia: z.object({ facturaId: idCorto }).strict(),
  soporte: z.object({ texto: textoCambio }).strict(),
  // `aceptado` lo pone siempre `prepararAccion`: lo que llegue del bot se sustituye.
  cambio_tienda: z.object({ texto: textoCambio, aceptado: z.object({ extra: z.number().int().min(0), extraCents: z.number().int().min(0) }).strict().optional() }).strict(),
  baja: z.object({}).strict(),
} as const;

export type TipoAccion = (typeof TIPOS_ACCION)[number];

interface AccionRow {
  id: string;
  tipo: TipoAccion;
  params: string;
  workspace_id: string;
  wa_id: string;
  resumen: string;
  expires_at: number;
  used_at: number | null;
  resultado: string | null;
  created_at: number;
}

/** Factura emitida y pagable de la cuenta; si no, `no_encontrado` (sin decir por qué). */
function facturaPagable(ws: WorkspaceRow, facturaId: string): InvoiceRow {
  const inv = getInvoice(facturaId);
  if (!inv || inv.workspace_id !== ws.id || pendienteDeFactura(inv) <= 0) throw noEncontrado();
  return inv;
}

function altaDeCuenta(ws: WorkspaceRow, altaId: string): AltaRow {
  const a = getAlta(altaId);
  if (!a || a.workspace_id !== ws.id) throw noEncontrado();
  return a;
}

/** Correo de la cuenta en Mailway, con los recursos comprobados contra ella. Sin correo: `no_encontrado`. */
async function correoDeLaCuenta(ws: WorkspaceRow) {
  if (!admiteBuzones(ws.id)) throw new WhatsappError(409, 'correo_en_area', 'Tus buzones se gestionan en tu Área de clientes, en «Correo».');
  let v;
  try {
    v = await vistaCorreoCuenta(ws.id, { canManage: true });
  } catch (err) {
    if (err instanceof CuentaCorreoError && err.status === 404) throw noEncontrado();
    throw new WhatsappError(502, 'correo_no_disponible', 'No se ha podido consultar el correo en este momento.');
  }
  if (!v.enabled) throw noEncontrado();
  return v;
}

function datosDeFactura(inv: InvoiceRow): Dato[] {
  const vence = venceDe(inv);
  return [['Factura', inv.number], ['Importe', euros(pendienteDeFactura(inv))], ['Vencimiento', vence !== null && fechaLarga(vence)]];
}

/** El título de lo que trata de una factura: con una vencida, sin emoji. */
const tituloDeFactura = (inv: InvoiceRow, titulo: string, emoji: string): string => `${(venceDe(inv) ?? Infinity) < Date.now() ? '' : `${emoji} `}*${titulo}*`;

/**
 * Valida la acción y comprueba que todo es de la cuenta, sin efecto. El
 * resumen es lo que el bot enseña con el botón «Confirmar». Puede completar
 * `params` con lo que se acepta (el precio de unos cambios).
 */
async function prepararAccion(ws: WorkspaceRow, tipo: TipoAccion, params: Record<string, unknown>): Promise<string> {
  switch (tipo) {
    case 'enlace_pago': {
      const inv = facturaPagable(ws, String(params.facturaId));
      return mensaje(tituloDeFactura(inv, 'Pagar con tarjeta', '💳'), datosDeFactura(inv), '¿Confirmas la solicitud del enlace de pago?');
    }
    case 'elegir_dominio': {
      const a = comoLaVeElCliente(altaDeCuenta(ws, String(params.altaId)));
      const opcion = opcionesDe(a).find((o) => o.dominio === params.dominio);
      // Por WhatsApp, como por correo, solo una de las opciones propuestas: un nombre escrito a mano se elige en la web.
      if (a.estado !== 'esperando_dominio' || a.modo !== 'nuevo' || a.dominio || !opcion) throw noEncontrado();
      return mensaje(
        '🌐 *Elegir el dominio de tu web y tu correo*',
        [['Dominio', opcion.dominio], ['Coste adicional', opcion.sobrecosteCents > 0 && euros(opcion.sobrecosteCents)]],
        `${opcion.sobrecosteCents > 0 ? 'Primero recibirás el presupuesto.' : 'El dominio quedará registrado a tu nombre.'} ¿Confirmas la elección?`,
      );
    }
    case 'dominio_propio': {
      const a = comoLaVeElCliente(altaDeCuenta(ws, String(params.altaId)));
      if (a.estado !== 'esperando_dominio' || a.modo === 'nuevo') throw noEncontrado();
      return mensaje('🌐 *Utilizar tu dominio actual*', [['Dominio', String(params.dominio)]], 'Después te explicaremos qué registros DNS debes configurar. ¿Confirmas la elección?');
    }
    case 'crear_buzon': {
      const v = await correoDeLaCuenta(ws);
      const d = v.domains.find((x) => x.domain.toLowerCase() === params.dominio);
      if (!d || !d.canCreate) throw noEncontrado();
      if (v.usage.mailboxes >= v.limits.maxMailboxes) throw new WhatsappError(409, 'limite_plan', sinMasBuzones(ws, v.usage.mailboxes));
      const correo = correoDeCuenta(ws);
      if (!correo) throw new WhatsappError(409, 'sin_correo', 'La cuenta no tiene un correo al que enviar la configuración.');
      return mensaje('📧 *Crear un buzón*', [['Buzón', `${String(params.usuario)}@${d.domain}`], ['Enlace de configuración', `envío a ${correoEnmascarado(correo)}`]], '¿Confirmas el alta del buzón?');
    }
    case 'crear_alias': {
      const v = await correoDeLaCuenta(ws);
      const d = v.domains.find((x) => x.domain.toLowerCase() === params.dominio);
      const destino = v.mailboxes.find((m) => m.email.toLowerCase() === params.destino);
      if (!d || !d.canCreate || !destino) throw noEncontrado();
      if (v.limits.maxAliases > 0 && v.usage.aliases >= v.limits.maxAliases) {
        throw new WhatsappError(409, 'limite_plan', 'Tu plan de correo no admite más alias.');
      }
      return mensaje('📧 *Crear un alias*', [['Alias', `${String(params.alias)}@${d.domain}`], ['Destino de los mensajes', destino.email]], '¿Confirmas la creación del alias?');
    }
    case 'reenviar_configuracion': {
      const v = await correoDeLaCuenta(ws);
      const m = v.mailboxes.find((x) => x.id === params.buzonId);
      if (!m) throw noEncontrado();
      const correo = correoDeCuenta(ws);
      if (!correo || correo === m.email.toLowerCase()) throw new WhatsappError(409, 'sin_correo', 'La cuenta no tiene otro correo al que enviar el enlace.');
      return mensaje('📧 *Enviar el enlace de configuración*', [['Buzón', m.email], ['Correo de destino', correoEnmascarado(correo)]], '¿Confirmas el envío del enlace?');
    }
    case 'contratar': {
      const s = servicioOfrecido(ws, String(params.servicio));
      if (!s) throw noEncontrado();
      exigirSolicitud(ws);
      return mensaje('📄 *Solicitar un presupuesto*', [['Servicio', s.titulo], ['Precio', s.precio]], 'Solo contratas y pagas si después aceptas el presupuesto. ¿Confirmas la solicitud?');
    }
    case 'cambio_web': {
      exigirSolicitud(ws);
      return resumenCambio(String(params.texto));
    }
    case 'aviso_transferencia': {
      const inv = facturaPagable(ws, String(params.facturaId));
      if (inv.transfer_notified_at) throw new WhatsappError(409, 'ya_avisada', 'Ya nos has avisado de esta transferencia. Registraremos el pago al recibir el ingreso.');
      return mensaje('*Comunicar una transferencia*', datosDeFactura(inv), '¿Quieres que comunique al equipo el pago de esta factura por transferencia? Registraremos el pago al recibir el ingreso.');
    }
    case 'soporte':
    case 'cambio_tienda':
    case 'baja': {
      // Quien quiere irse no espera a mañana porque hoy haya enviado otras solicitudes.
      if (tipo === 'baja') return conCorreoDeCuenta(ws) && prepararGestion(ws, tipo, '').final;
      exigirSolicitud(ws);
      const texto = String(params.texto);
      const { inicio, final, aceptado } = prepararGestion(ws, tipo, texto);
      if (aceptado) params.aceptado = aceptado;
      return resumenConTexto(inicio, texto, [final, ...(tipo === 'cambio_tienda' ? [DECLARACION_CAMBIO.texto] : [])]);
    }
  }
}

/** Lo que admite WhatsApp en un mensaje con botones. */
const MAX_MENSAJE_CON_BOTONES = 1024;

/** El correo al que se envían las fotografías de un cambio. */
const correoDeCambios = (): string | null => leerAjustesWhatsapp().correoCambios || supportEmail() || null;

/** Lo que ha escrito el cliente y lo que acepta al confirmar: si no cabe todo, se recorta lo primero y nunca lo segundo. */
function resumenConTexto(inicio: string, texto: string, final: string[]): string {
  const resto = [
    ...(texto.includes(DATO_RETIRADO) ? ['Por seguridad, he retirado del texto un número de cuenta, de tarjeta o de documento de identidad.'] : []),
    ...final,
  ].join('\n\n');
  const con = (t: string) => `${inicio}\n\n«${t}»\n\n${resto}`;
  return con(recortado(texto, MAX_MENSAJE_CON_BOTONES - con('').length));
}

/** El texto es de Legal. El código para las fotografías se da después, a quien ya ha aceptado la declaración. */
const resumenCambio = (cambio: string): string =>
  resumenConTexto('✏️ *Solicitar un cambio en tu web*\n\nEnviaré esta petición al equipo de Nubimio:', cambio, ['Si el cambio tiene un coste adicional, recibirás antes el presupuesto.', DECLARACION_CAMBIO.texto]);

/** Solicitudes confirmadas por WhatsApp que admite una cuenta al día: cada una llega a una persona. */
export const SOLICITUDES_POR_CUENTA_Y_DIA = 5;

function conCorreoDeCuenta(ws: WorkspaceRow): string {
  const correo = correoDeCuenta(ws);
  if (!correo) throw new WhatsappError(409, 'sin_correo', 'La cuenta no tiene un correo al que responder.');
  return correo;
}

/** El correo al que se responde la solicitud; falla sin correo o con el tope del día agotado. */
function exigirSolicitud(ws: WorkspaceRow, ahora = Date.now()): string {
  const correo = conCorreoDeCuenta(ws);
  const hoy = negocioGet<{ n: number }>(
    "SELECT COUNT(*) AS n FROM whatsapp_acciones WHERE workspace_id = ? AND tipo IN ('contratar', 'cambio_web', 'soporte', 'cambio_tienda') AND resultado = 'hecho' AND used_at >= ?",
    ws.id,
    ahora - DIA,
  )!.n;
  if (hoy >= SOLICITUDES_POR_CUENTA_Y_DIA) throw new WhatsappError(409, 'tope_solicitudes', 'Hoy ya has enviado varias solicitudes. Las revisaremos antes de registrar más.');
  return correo;
}

const recortado = (t: string, max: number) => (t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`);

/** Por qué no puede crear otro buzón y, si le corresponde uno adicional, su precio y dónde pedirlo. */
function sinMasBuzones(ws: WorkspaceRow, creados: number): string {
  const contratados = buzonesContratados(ws.id);
  if (contratados === null) return 'Tu plan de correo no admite más buzones.';
  const oferta = ofertaBuzonAdicional(ws.id, accountCurrency(ws));
  const faltan = Math.max(1, creados - contratados + 1);
  // Sin un buzón adicional a la venta para esta cuenta, o con los que admite su plan, lo resuelve una persona.
  if (!oferta || faltan > oferta.maxQty) return 'Ya has creado los buzones que tienes contratados. Para añadir otro, solicítalo en el Área de clientes, en «Ayuda».';
  const precio = `${euros(oferta.product.price_cents)} al año`;
  const iva = oferta.product.tax_exempt ? '' : ', más IVA';
  return faltan === 1
    ? `Ya has creado los buzones que tienes contratados. Otro buzón cuesta ${precio}${iva}: puedes solicitarlo en el Área de clientes, en «Correo».`
    : `Tienes más buzones que los contratados. Para crear otro, contrata ${faltan} más por ${precio} cada uno${iva}. Puedes solicitarlos en el Área de clientes, en «Correo».`;
}

/** Propone una acción: la guarda con un id de un solo uso y devuelve el resumen. */
export async function proponerAccion(waId: string, tipo: TipoAccion, params: unknown, ahora = Date.now()): Promise<{ id: string; resumen: string }> {
  const ws = cuentaDeNumero(waId);
  if (!ws) throw noVerificado();
  const parsed = PARAMS_ACCION[tipo].safeParse(params ?? {});
  if (!parsed.success) throw new WhatsappError(400, 'validation', parsed.error.issues[0]?.message ?? 'Los datos de la acción no son válidos.');
  const tope = leerAjustesWhatsapp().topeAccionesDiario;
  const hoy = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM whatsapp_acciones WHERE created_at >= ?', ahora - DIA)!.n;
  if (hoy >= tope) {
    avisarAdminWhatsapp({ clave: `tope_acciones:${Math.floor(ahora / DIA)}`, texto: `⚠️ *Tope diario de acciones alcanzado*\n\nHoy se han realizado las ${tope} acciones que admite WhatsApp.` });
    throw new WhatsappError(429, 'tope_acciones', 'Se ha alcanzado el máximo de acciones de hoy.');
  }
  const datos: Record<string, unknown> = { ...parsed.data };
  if (typeof datos.texto === 'string') datos.texto = retirarDatos(datos.texto).slice(0, 2000);
  const resumen = await prepararAccion(ws, tipo, datos);
  const id = crypto.randomBytes(16).toString('base64url');
  negocioRun(
    `INSERT INTO whatsapp_acciones (id, tipo, params, workspace_id, wa_id, resumen, expires_at, used_at, resultado, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    id,
    tipo,
    JSON.stringify(datos),
    ws.id,
    waId,
    resumen,
    ahora + ACCION_TTL_MS,
    ahora,
  );
  return { id, resumen };
}

export interface ResultadoAccion {
  resultado: 'hecho' | 'no_disponible';
  texto: string;
  url?: string;
  /** Título del botón que abre `url` (20 caracteres como mucho). */
  boton?: string;
}

/** Recupera solo el acuse de recepción de un cambio web: nunca vuelve a ejecutarlo.
 * El resultado de la acción no basta: puede faltar tras un apagado o existir sin la solicitud.
 * Tampoco basta el externalId; el registro y la declaración tienen que corresponder al número y cuenta.
 */
function recuperarAcuseCambio(a: AccionRow, waId: string): ResultadoAccion {
  const ws = cuentaDeNumero(waId);
  if (!ws || ws.id !== a.workspace_id || !igualesEnTiempoConstante(a.wa_id, waId)) throw noEncontrado();
  const fila = negocioGet<{ id: string }>(
    `SELECT r.id FROM requests r WHERE r.external_id = ? AND r.workspace_id = ?
       AND EXISTS (SELECT 1 FROM declaraciones_contenidos d WHERE d.solicitud_id = r.id
         AND d.workspace_id = r.workspace_id AND d.canal = 'whatsapp' AND d.numero = ?)`,
    `whatsapp:${a.id}`, ws.id, waId,
  );
  const solicitud = fila ? getRequest(fila.id) : null;
  const base = portalPublicUrl();
  const enlace = base ? { url: `${base}/clientes/solicitudes`, boton: 'Ver mis solicitudes' } : {};
  if (solicitud && solicitud.workspaceId === ws.id && solicitud.kind === 'change' && solicitud.canal === 'whatsapp'
      && esReferencia(solicitud.referencia) && solicitud.numero === solicitud.referencia) {
    return {
      resultado: 'hecho',
      texto: mensaje('✅ *Petición de cambio recibida*', [['Número', solicitud.referencia]], 'La solicitud ya estaba registrada. Consulta su estado en el Área de clientes.'),
      ...enlace,
    };
  }
  return {
    resultado: 'no_disponible',
    texto: 'No he podido comprobar si la petición quedó registrada. Consulta tus solicitudes en el Área de clientes o contacta con el equipo de Nubimio antes de volver a enviarla.',
    ...enlace,
  };
}

/** Ejecuta una acción confirmada. Una sola vez, por el mismo número y antes de que caduque.
 * El cambio web ya utilizado puede recuperar su acuse, sin repetir la operación.
 * La ruta sigue exigiendo una nueva pulsación firmada antes de caducar: no se reutiliza el wamid.
 */
export async function confirmarAccion(id: string, waId: string, ahora = Date.now()): Promise<{ accion: AccionRow; resultado: ResultadoAccion }> {
  const a = negocioGet<AccionRow>('SELECT * FROM whatsapp_acciones WHERE id = ?', id);
  // El id se compara en la consulta (índice); el número, en tiempo constante.
  if (!a || !igualesEnTiempoConstante(a.wa_id, waId)) throw noEncontrado();
  if (a.expires_at <= ahora || (a.used_at !== null && a.tipo !== 'cambio_web')) throw new WhatsappError(410, 'accion_caducada', 'La acción ya se ha utilizado o ha caducado.');
  // Un tipo retirado (p. ej. `enlace_contrasena`) o unos parámetros que ya no pasan la validación no se ejecutan.
  if (!(TIPOS_ACCION as readonly string[]).includes(a.tipo) || !PARAMS_ACCION[a.tipo].safeParse(JSON.parse(a.params)).success) {
    throw new WhatsappError(410, 'accion_caducada', 'La acción ya se ha utilizado o ha caducado.');
  }
  const ws = cuentaDeNumero(waId);
  // El número tiene que seguir siendo de la misma cuenta que cuando se propuso.
  if (!ws || ws.id !== a.workspace_id) throw noEncontrado();
  if (a.used_at !== null) return { accion: a, resultado: recuperarAcuseCambio(a, waId) };
  if (negocioRun('UPDATE whatsapp_acciones SET used_at = ? WHERE id = ? AND used_at IS NULL', ahora, a.id) !== 1) {
    if (a.tipo === 'cambio_web') return { accion: a, resultado: recuperarAcuseCambio(a, waId) };
    throw new WhatsappError(410, 'accion_caducada', 'La acción ya se ha utilizado o ha caducado.');
  }
  let resultado: ResultadoAccion;
  try {
    resultado = await ejecutar(ws, a, PARAMS_ACCION[a.tipo].parse(JSON.parse(a.params)) as Record<string, unknown>);
  } catch (err) {
    if (err instanceof WhatsappError && err.status === 404) throw err;
    const texto =
      err instanceof AltaError || err instanceof CuentaCorreoError || err instanceof WhatsappError || err instanceof QuoteError
        ? err.message
        : 'No se ha podido completar en este momento. El personal de Nubimio lo revisará.';
    resultado = { resultado: 'no_disponible', texto };
  }
  negocioRun('UPDATE whatsapp_acciones SET resultado = ? WHERE id = ?', resultado.resultado, a.id);
  return { accion: a, resultado };
}

async function ejecutar(ws: WorkspaceRow, a: AccionRow, p: Record<string, unknown>): Promise<ResultadoAccion> {
  const { tipo } = a;
  switch (tipo) {
    case 'enlace_pago': {
      const inv = facturaPagable(ws, String(p.facturaId));
      const urls = urlsDeVuelta(undefined, vueltaFacturasAreaClientes());
      if (!urls) return { resultado: 'no_disponible', texto: 'No se ha podido generar el enlace de pago. Puedes pagar la factura desde tu Área de clientes.' };
      const r = await enlaceStripeFactura(inv, {
        ...urls,
        emitirBorrador: false,
        soloTarjeta: true,
        guardar: null,
        alRegistrar: (accion, detail) =>
          auditSystem(accion === 'caducado' ? 'whatsapp_enlace_pago_caducado' : 'whatsapp_enlace_pago', `${inv.number ?? inv.id} · ${detail}`, { type: 'invoice', id: inv.id }),
      });
      if (!r.ok) return { resultado: 'no_disponible', texto: 'No se ha podido generar el enlace de pago. Puedes pagar la factura desde tu Área de clientes.' };
      return {
        resultado: 'hecho',
        texto: mensaje(tituloDeFactura(inv, 'Tu enlace de pago', '💳'), datosDeFactura(inv), 'Puedes pagar con tarjeta aquí:'),
        url: r.url,
        boton: 'Pagar ahora',
      };
    }
    case 'elegir_dominio': {
      const a = altaDeCuenta(ws, String(p.altaId));
      if (!opcionesDe(a).some((o) => o.dominio === p.dominio)) throw noEncontrado();
      let r;
      try {
        r = await elegirDominio(a, String(p.dominio), 'whatsapp');
      } catch (err) {
        const url = enlaceAlta(a, String(p.dominio));
        if (!(err instanceof AltaError) || err.code !== 'faltan_datos_titular') throw err;
        if (!url) return { resultado: 'no_disponible', texto: '*Faltan algunos datos*\n\nSon necesarios para registrar el dominio a tu nombre. Solicita ayuda desde el Área de clientes para completar tu elección.' };
        return { resultado: 'no_disponible', texto: '*Faltan algunos datos*\n\nSon necesarios para registrar el dominio a tu nombre. Puedes completarlos y confirmar tu elección en esta página:', url, boton: 'Completar datos' };
      }
      return r.presupuestoUrl
        ? { resultado: 'hecho', texto: mensaje('✅ *Dominio elegido*', [['Dominio', String(p.dominio)]], 'Para continuar, acepta y paga el presupuesto del coste adicional:'), url: r.presupuestoUrl, boton: 'Ver presupuesto' }
        : { resultado: 'hecho', texto: mensaje('✅ *Dominio elegido*', [['Dominio', String(p.dominio)]], 'Registraremos el dominio a tu nombre y te avisaremos cuando tu web y tu correo estén preparados.') };
    }
    case 'dominio_propio': {
      const a = altaDeCuenta(ws, String(p.altaId));
      const alta = await indicarDominioPropio(a, String(p.dominio));
      const url = enlaceAlta(alta);
      return { resultado: 'hecho', texto: mensaje('✅ *Dominio elegido*', [['Dominio', alta.dominio ?? String(p.dominio)]], url ? 'Sigue los pasos de configuración en esta página:' : 'Solicita ayuda desde el Área de clientes para consultar los siguientes pasos.'), ...(url ? { url, boton: 'Ver los pasos' } : {}) };
    }
    case 'crear_buzon': {
      const v = await correoDeLaCuenta(ws);
      const d = v.domains.find((x) => x.domain.toLowerCase() === p.dominio);
      const correo = correoDeCuenta(ws);
      if (!d || !d.canCreate || !correo) throw noEncontrado();
      // La contraseña que devuelve el alta no sale de aquí: el titular la recibe dentro del enlace.
      const { mailbox } = await crearBuzon(ws, { domainId: d.id, localPart: String(p.usuario), ...(p.nombre ? { displayName: String(p.nombre) } : {}) });
      await enviarConfiguracionBuzon(ws, mailbox.id, { to: correo, includePassword: true });
      return { resultado: 'hecho', texto: mensaje('✅ *Buzón creado*', [['Buzón', mailbox.email], ['Enlace de configuración', `enviado a ${correoEnmascarado(correo)}`]]) };
    }
    case 'crear_alias': {
      const v = await correoDeLaCuenta(ws);
      const d = v.domains.find((x) => x.domain.toLowerCase() === p.dominio);
      const destino = v.mailboxes.find((m) => m.email.toLowerCase() === p.destino);
      if (!d || !d.canCreate || !destino) throw noEncontrado();
      const alias = await crearAlias(ws, { domainId: d.id, localPart: String(p.alias), destinations: [destino.email] });
      return { resultado: 'hecho', texto: mensaje('✅ *Alias creado*', [['Alias', alias.address], ['Destino de los mensajes', destino.email]]) };
    }
    case 'reenviar_configuracion': {
      const correo = correoDeCuenta(ws);
      // El buzón se vuelve a comprobar contra la cuenta al ejecutar, no solo al proponer.
      const v = await correoDeLaCuenta(ws);
      const m = v.mailboxes.find((x) => x.id === p.buzonId);
      if (!correo || !m) throw noEncontrado();
      // Nunca con contraseña: el enlace de configuración, tal cual.
      const r = await enviarConfiguracionBuzon(ws, m.id, { to: correo, includePassword: false });
      return { resultado: 'hecho', texto: mensaje('✅ *Enlace de configuración enviado*', [['Buzón', r.email], ['Enviado a', correoEnmascarado(correo)]]) };
    }
    case 'contratar': {
      const s = servicioOfrecido(ws, String(p.servicio));
      if (!s) throw noEncontrado();
      const correo = exigirSolicitud(ws);
      // La misma petición que «Ampliar servicios» del Área de clientes: ni cobra ni activa nada.
      const r = await pedirAmpliacion({
        ws,
        userEmail: correo,
        externalId: `whatsapp:${a.id}`,
        items: s.productos.map((x) => ({ productId: x.id, qty: 1 })),
        message: `Pedido por WhatsApp: ${s.titulo} (${s.precio}).`,
        canal: 'WhatsApp',
        todoElCatalogo: true,
        notaInterna: 'Creado automáticamente desde una petición por WhatsApp.',
        alCrear: (id, detail) => auditSystem('whatsapp_solicitud', `${ws.client_code ?? ws.id} · ${detail}`, { type: 'request', id }),
        alFallar: () => auditSystem('whatsapp_presupuesto_fallido', `${ws.client_code ?? ws.id} · el presupuesto se prepara manualmente`, { type: 'workspace', id: ws.id }),
      });
      const q = r.quote ? getQuote(r.quote.id) : null;
      const url = q ? quotePublicUrl(q) : null;
      return url
        ? { resultado: 'hecho', texto: mensaje('📄 *Tu presupuesto ya está disponible*', [['Servicio', s.titulo], ['Presupuesto', r.quote!.number]], 'Puedes revisar el presupuesto y aceptarlo en este enlace:'), url, boton: 'Ver presupuesto' }
        : { resultado: 'hecho', texto: mensaje('✅ *Solicitud recibida*', [['Servicio', s.titulo]], `¡Gracias! Prepararemos el presupuesto y lo recibirás en ${correoEnmascarado(correo)}.`) };
    }
    case 'cambio_web': {
      const correo = exigirSolicitud(ws);
      const r = createRequest({
        externalId: `whatsapp:${a.id}`,
        kind: 'change',
        source: 'portal',
        name: (ws.contact_name || ws.name).slice(0, 120),
        company: ws.name.slice(0, 160),
        email: correo,
        subject: 'Cambio en la página web',
        message: String(p.texto),
        meta: { canal: 'WhatsApp' },
        workspaceId: ws.id,
        userEmail: correo,
        referencia: referenciaNueva(),
      });
      registrarDeclaracion({ workspaceId: ws.id, solicitudId: r.id, numero: a.wa_id });
      void avisarAlTitular(ws, correo, 'cambio_web', r);
      auditSystem('whatsapp_solicitud', `${ws.client_code ?? ws.id} · cambio en la web`, { type: 'request', id: r.id });
      const base = portalPublicUrl();
      const ayuda = correoDeCambios();
      const fotografias = ayuda
        ? `\n\n*Fotografías*\nSi el cambio incluye fotografías, envíalas en JPG o PNG a ${ayuda} desde ${correoEnmascarado(correo)}, con este código en el asunto: *${getRequest(r.id)!.referencia}*\n\nNo envíes documentos de identidad, datos de salud ni fotos de clientes o pacientes sin su permiso por escrito para publicarlas.`
        : '';
      return {
        resultado: 'hecho',
        texto: `✅ *Petición de cambio recibida*\n\n${r.numero ? `*Número:* ${r.numero}\n\n` : ''}¡Gracias! El equipo de Nubimio la revisará y te responderá por correo.${fotografias}`,
        ...(base ? { url: `${base}/clientes/solicitudes`, boton: 'Ver mis solicitudes' } : {}),
      };
    }
    case 'aviso_transferencia': {
      const inv = facturaPagable(ws, String(p.facturaId));
      const r = avisarTransferencia(ws, inv, {
        desde: 'por WhatsApp',
        por: telefonoEnmascarado(a.wa_id),
        auditar: (numero) => auditSystem('whatsapp_aviso_transferencia', numero, { type: 'invoice', id: inv.id }),
      });
      if (r === 'cerrada' || r === 'sin_pendiente') throw noEncontrado();
      return { resultado: 'hecho', texto: mensaje('*Transferencia comunicada*', [['Factura', inv.number]], '¡Gracias por avisarnos! Registraremos el pago al recibir el ingreso.') };
    }
    case 'soporte':
    case 'cambio_tienda':
    case 'baja': {
      const correo = tipo === 'baja' ? conCorreoDeCuenta(ws) : exigirSolicitud(ws);
      const aceptado = p.aceptado as { extra: number; extraCents: number } | undefined;
      const r = registrarGestion({ ws, tipo, texto: String(p.texto ?? ''), accionId: a.id, correo, waId: a.wa_id, aceptado });
      auditSystem('whatsapp_solicitud', `${ws.client_code ?? ws.id} · ${tipo === 'baja' ? 'baja del contrato' : tipo === 'soporte' ? 'consulta' : 'cambios en la tienda'}`, { type: 'request', id: r.id });
      void avisarAlTitular(ws, correo, tipo, r, aceptado);
      const base = portalPublicUrl();
      return { resultado: 'hecho', texto: TEXTO_HECHA[tipo](r.numero), ...(base ? { url: `${base}/clientes/solicitudes`, boton: 'Ver mis solicitudes' } : {}) };
    }
  }
}

// ---------- cola de salida (lo que el bot envía) ----------

interface SalidaRow {
  id: string;
  wa_id: string;
  texto: string;
  pie: string | null;
  botones: string | null;
  tipo: string;
  acuse_wamid: string | null;
  conversation_id: string | null;
  estado: string;
  intentos: number;
  wamid: string | null;
  error: string | null;
  envio_id: string | null;
  numero_id_envio: string | null;
  dedupe_key: string | null;
  created_at: number;
}

const SALIDA_INCIERTA = 'confirmacion_pendiente';
const ALERTA_SALIDA_INCIERTA = 'whatsapp:salida_sin_confirmar';

export function salidasSinConfirmar(): number {
  return negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM whatsapp_salida WHERE estado = 'fallido' AND error = ?", SALIDA_INCIERTA)?.n ?? 0;
}

function avisarSalidasInciertas(): void {
  if (!salidasSinConfirmar()) { resolveAlertsByDedupe(ALERTA_SALIDA_INCIERTA); return; }
  fireAlert({ severity: 'warning', type: 'whatsapp_envio_incierto', title: 'WhatsApp: envíos sin confirmación',
    message: 'No se ha podido confirmar si Meta aceptó uno o más envíos. No se volverán a enviar automáticamente.',
    explanation: 'Revisa la bandeja y el estado del proveedor antes de volver a enviar un mensaje.', dedupeKey: ALERTA_SALIDA_INCIERTA, quiet: true });
}

const SALIDA_CANCELADA = 'cancelada_por_destino_o_consentimiento';

/** El bot no puede retirar una petición que ya mandó a Meta, pero no se vuelve a ofrecer. */
export function cancelarSalidasNumero(waId: string, incluirRespuestas: boolean, ahora = Date.now()): void {
  negocioRun(
    `UPDATE whatsapp_salida SET estado = 'fallido', error = ?, enviando_hasta = NULL, updated_at = ?
      WHERE wa_id = ? AND estado IN ('pendiente', 'enviando') AND (tipo IN ('aviso_cliente', 'recordatorio', 'despedida') OR (? = 1 AND tipo = 'respuesta'))`,
    SALIDA_CANCELADA, ahora, waId, incluirRespuestas ? 1 : 0,
  );
}

/** Fuera de la ventana de 24 h, Meta solo admite una plantilla aprobada. */
const VENTANA_MS = DIA;
export const enVentana = (c: Pick<ConversacionRow, 'last_inbound_at'> | undefined, ahora: number): boolean => !!c?.last_inbound_at && ahora - c.last_inbound_at < VENTANA_MS;
/** El cuerpo de una plantilla admite 1.024 caracteres, con su texto fijo. */
const MAX_PLANTILLA = 900;
/** Meta rechaza una variable con saltos de línea, tabuladores o más de cuatro espacios seguidos. */
const enUnaLinea = (t: string): string => t.trim().replace(/\s*\n\s*/g, ' · ').replace(/\s+/g, ' ');
/** Con lo que empieza lo que escribe una persona. */
const FIRMA = /^\*?Equipo de Nubimio:\*?\s*/i;

/**
 * La plantilla con la que sale un mensaje fuera de la ventana, o null si Meta no
 * tiene ninguna de servicio para él: entonces espera a que esa persona escriba.
 */
function plantillaDe(f: Pick<SalidaRow, 'tipo' | 'texto' | 'wa_id' | 'dedupe_key' | 'created_at'>): { nombre: string; idioma: 'es'; variables: string[] } | null {
  const usar = (nombre: string, variables: string[]) => (plantillaUtil(nombre) ? { nombre, idioma: 'es' as const, variables } : null);
  if (f.tipo === 'respuesta') {
    const linea = enUnaLinea(f.texto.replace(FIRMA, ''));
    return usar(PLANTILLA_RESPUESTA, [linea.length > MAX_PLANTILLA ? `${linea.slice(0, MAX_PLANTILLA - 1)}…` : linea]);
  }
  // A la administración solo se le llama: los avisos salen cuando abre el chat.
  if (f.tipo === 'aviso_admin') return f.dedupe_key?.startsWith(LLAMADA) ? usar(PLANTILLA_ADMINISTRACION, [fechaYHoraMadrid(f.created_at), String(avisosEnEspera(f.wa_id, f.created_at))]) : null;
  const p = f.tipo === 'aviso_cliente' ? plantillaDeTexto(f.texto) : null;
  return p ? usar(p.nombre, [p.negocio]) : null;
}

/** Con lo que empieza la clave de una llamada a la administración. */
const LLAMADA = 'llamada:';
const ENTRE_LLAMADAS_MS = 4 * HORA;
const MAX_AVISOS_EN_ESPERA = 30;
const ALERTA_AVISOS_EN_ESPERA = 'whatsapp:avisos_en_espera';

/** Los avisos que ya podrían salir, sin contar la propia llamada. */
function avisosEnEspera(admin: string, ahora: number, soloDeClientes = false, desde = 0): number {
  return negocioGet<{ n: number }>(
    `SELECT COUNT(*) AS n FROM whatsapp_salida WHERE wa_id = ? AND tipo = 'aviso_admin' AND estado = 'pendiente' AND dedupe_key IS NULL AND no_antes_de <= ? AND created_at > ?${soloDeClientes ? ' AND conversation_id IS NOT NULL' : ''}`,
    admin, ahora, desde,
  )!.n;
}

/**
 * Meta no admite hoy la llamada y hay un cliente esperando: se avisa por los canales
 * de Skyway, sin decir quién es. Otra vez solo si llegan más pasadas unas horas.
 */
function avisarPorOtraVia(admin: string, ahora: number): void {
  const ultima = ultimaAlertaAt(ALERTA_AVISOS_EN_ESPERA);
  if (ahora - ultima < ENTRE_LLAMADAS_MS || !avisosEnEspera(admin, ahora, true, ultima)) return;
  const n = avisosEnEspera(admin, ahora, true);
  resolveAlertsByDedupe(ALERTA_AVISOS_EN_ESPERA);
  fireAlert({
    severity: 'warning',
    type: 'whatsapp_avisos_en_espera',
    title: 'WhatsApp: hay clientes pendientes de respuesta',
    message: `${n === 1 ? 'Hay un aviso que no se ha podido entregar' : `Hay ${n} avisos que no se han podido entregar`} en tu WhatsApp: han pasado más de 24 horas desde tu último mensaje al asistente.`,
    explanation: 'Para recibirlos, escribe cualquier mensaje al número de la empresa. También puedes responder desde la bandeja de WhatsApp de Skyway.',
    dedupeKey: ALERTA_AVISOS_EN_ESPERA,
  });
}

/**
 * La administración no ha escrito en 24 horas y tiene avisos esperando: una sola
 * plantilla para todos, y otra solo si llegan más avisos pasadas unas horas.
 */
function llamarAdministracion(admin: string, ahora: number): void {
  if (!admin) return;
  if (enVentana(conversacionDe(admin), ahora)) return void resolveAlertsByDedupe(ALERTA_AVISOS_EN_ESPERA);
  // Al volver no recibe cientos de avisos: los anteriores siguen en la bandeja y en su menú.
  negocioRun(
    `UPDATE whatsapp_salida SET estado = 'fallido', error = ?, updated_at = ? WHERE id IN (
       SELECT id FROM whatsapp_salida WHERE wa_id = ? AND tipo = 'aviso_admin' AND estado = 'pendiente' ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
    SALIDA_CANCELADA, ahora, admin, MAX_AVISOS_EN_ESPERA,
  );
  if (!plantillaUtil(PLANTILLA_ADMINISTRACION)) return avisarPorOtraVia(admin, ahora);
  const ultima = negocioGet<{ at: number | null }>("SELECT MAX(created_at) AS at FROM whatsapp_salida WHERE wa_id = ? AND dedupe_key LIKE 'llamada:%'", admin)?.at ?? 0;
  if (ahora - ultima < ENTRE_LLAMADAS_MS) return;
  if (!avisosEnEspera(admin, ahora, false, ultima)) return;
  encolarSalida({ waId: admin, texto: 'Tienes avisos pendientes de revisar.', tipo: 'aviso_admin', urgente: true }, `${LLAMADA}${ahora}`, ahora);
}
/** Lo que nadie ha podido leer en este tiempo ya no sale. */
const ESPERA_MAXIMA_MS = 7 * DIA;

const LEASE_MS = 2 * MIN;
const MAX_INTENTOS_SALIDA = 3;

/** Una reserva perdida no demuestra que el mensaje no saliera. Persiste
 * la incertidumbre aunque el bot se reinicie; jamás vuelve a la cola. */
/** `llega`: la salida de la que se está recibiendo el resultado, que se dice con él. */
function caducarReservasSalida(ahora: number, llega?: string): void {
  const caducadas = transaction(() => {
    const filas = negocioAll<SalidaRow>("SELECT * FROM whatsapp_salida WHERE estado = 'enviando' AND enviando_hasta < ?", ahora);
    for (const f of filas) negocioRun("UPDATE whatsapp_salida SET estado = 'fallido', error = ?, enviando_hasta = NULL, updated_at = ? WHERE id = ?", SALIDA_INCIERTA, ahora, f.id);
    return filas;
  });
  if (!caducadas.length) return;
  avisarSalidasInciertas();
  for (const f of caducadas) if (f.id !== llega) avisarSinAcuse(f, 'incierta');
}

/** Mensajes que tocan, reservados una sola vez por intento. */
export function tomarSalida(limite: number, ahora = Date.now(), confirmacionV2 = false) {
  caducarReservasSalida(ahora);
  const ajustes = leerAjustesWhatsapp();
  if (!ajustes.activo) return [];
  // Antes de reservar, no solo al encolar: se protege también cualquier
  // aviso que espera una ventana horaria o un reintento.
  negocioRun(
    `UPDATE whatsapp_salida SET estado = 'fallido', error = ?, enviando_hasta = NULL, updated_at = ?
      WHERE estado = 'pendiente'
        AND ((tipo = 'aviso_admin' AND wa_id <> ?)
          OR (tipo = 'aviso_cliente' AND NOT EXISTS (
            SELECT 1 FROM whatsapp_conversations c JOIN whatsapp_numbers n ON n.wa_id = c.wa_id AND n.workspace_id = c.workspace_id
             WHERE c.wa_id = whatsapp_salida.wa_id AND c.avisos_whatsapp = 1
          ))
          OR (tipo = 'recordatorio' AND NOT EXISTS (
            SELECT 1 FROM whatsapp_conversations c
             WHERE c.id = whatsapp_salida.conversation_id AND c.estado = 'persona' AND c.last_inbound_at < whatsapp_salida.created_at AND c.last_inbound_at > ?
          ))
          OR (tipo = 'despedida' AND NOT EXISTS (
            SELECT 1 FROM whatsapp_conversations c
             WHERE c.id = whatsapp_salida.conversation_id AND c.estado <> 'persona' AND c.last_inbound_at < whatsapp_salida.created_at AND whatsapp_salida.created_at > ?
          )))`,
    // Un recordatorio no sale si el cliente ya ha escrito ni como plantilla de pago. Una despedida, tampoco tarde.
    SALIDA_CANCELADA, ahora, ajustes.adminNumber, ahora - VENTANA_MS, ahora - DESPEDIDA_VALE_MS,
  );
  llamarAdministracion(ajustes.adminNumber, ahora);
  // Solo lo que hoy puede salir o ya no va a salir: lo que espera a que alguien escriba no detiene a los demás.
  const patrones = patronesUtiles();
  const filas = negocioAll<SalidaRow>(
    `SELECT * FROM whatsapp_salida s
      WHERE estado = 'pendiente' AND no_antes_de <= ?
        AND (created_at < ?
          OR EXISTS (SELECT 1 FROM whatsapp_conversations c WHERE c.wa_id = s.wa_id AND c.last_inbound_at > ?)
          OR dedupe_key LIKE '${LLAMADA}%'
          OR (tipo = 'respuesta' AND ? = 1)
          OR (tipo = 'aviso_cliente' AND (0 ${patrones.map(() => 'OR texto LIKE ?').join(' ')})))
      ORDER BY no_antes_de, created_at LIMIT 500`,
    ahora, ahora - ESPERA_MAXIMA_MS, ahora - VENTANA_MS, plantillaUtil(PLANTILLA_RESPUESTA) ? 1 : 0, ...patrones,
  );
  const mensajes = [];
  for (const f of filas) {
    if (mensajes.length >= limite) break;
    const conv = conversacionDe(f.wa_id);
    const abierta = enVentana(conv, ahora);
    // Ha escrito antes de que saliera la llamada: ya no hace falta.
    const sobra = abierta ? !!f.dedupe_key?.startsWith(LLAMADA) : ahora - f.created_at > ESPERA_MAXIMA_MS;
    if (sobra) {
      negocioRun("UPDATE whatsapp_salida SET estado = 'fallido', error = ?, updated_at = ? WHERE id = ? AND estado = 'pendiente'", SALIDA_CANCELADA, ahora, f.id);
      avisarNoEntregada(f, ahora);
      continue;
    }
    const plantilla = abierta ? null : plantillaDe(f);
    if (!abierta && !plantilla) continue;
    const envioId = confirmacionV2 ? crypto.randomUUID() : null;
    const numero = negocioGet<NumeroRow>('SELECT * FROM whatsapp_numbers WHERE wa_id = ?', f.wa_id);
    if (transaction(() => negocioRun("UPDATE whatsapp_salida SET estado = 'enviando', envio_id = ?, numero_id_envio = ?, enviando_hasta = ?, updated_at = ? WHERE id = ? AND estado = 'pendiente'", envioId, numero?.id ?? null, ahora + LEASE_MS, ahora, f.id)) !== 1) continue;
    const botones = f.botones ? (JSON.parse(f.botones) as Boton[]) : undefined;
    mensajes.push({
      id: f.id,
      ...(envioId ? { envioId } : {}),
      waId: f.wa_id,
      texto: f.texto,
      ...(f.pie ? { pie: f.pie } : {}),
      ...(botones?.length ? { botones } : {}),
      ...(plantilla ? { plantilla } : {}),
      // Cuando salga, el bot pone un ✅ al mensaje con el que se ha contestado.
      ...(f.acuse_wamid && ajustes.adminNumber ? { reaccion: { waId: ajustes.adminNumber, wamid: f.acuse_wamid } } : {}),
    });
  }
  return mensajes;
}

/** Lo que ha pasado con una respuesta que no ha salido, con quién la espera y qué se le había escrito. */
function avisarDeRespuesta(f: SalidaRow, conv: ConversacionRow, titulo: string, final: string): void {
  avisarAdminWhatsapp({
    urgente: true,
    conversationId: conv.id,
    texto: `⚠️ *${titulo}*\n\n*Para:* ${quienEs(conv)}\n*Tu mensaje:* «${recortado(enUnaLinea(f.texto.replace(FIRMA, '')), 200)}»\n\n${final}`,
  });
}

/** Quien ha contestado cuenta con que sale: si al final no sale, tiene que saberlo. */
function avisarNoEntregada(f: SalidaRow, ahora: number): void {
  const conv = f.tipo === 'respuesta' ? conversacionDe(f.wa_id) : undefined;
  if (!conv) return;
  anotarSistema(conv, 'WhatsApp no ha entregado la última respuesta del equipo.', ahora);
  avisarDeRespuesta(f, conv, 'Respuesta no entregada', 'Escríbele por correo.');
}

/** Quien contesta desde su WhatsApp espera un ✅: si tarda o no se sabe, se le dice con palabras. */
function avisarSinAcuse(f: SalidaRow, que: 'espera' | 'incierta'): void {
  const conv = f.tipo === 'respuesta' && f.acuse_wamid ? conversacionDe(f.wa_id) : undefined;
  if (!conv) return;
  if (que === 'espera') avisarDeRespuesta(f, conv, 'Respuesta pendiente de envío', 'WhatsApp no la ha admitido en este momento. Se enviará de nuevo automáticamente en unos minutos.');
  else avisarDeRespuesta(f, conv, 'Respuesta sin confirmar', 'No se ha podido comprobar si la ha recibido. Consúltalo en la bandeja de WhatsApp de Skyway antes de escribirle de nuevo.');
}

/**
 * El resultado pertenece a la reserva, no a otra lectura. Un éxito repetido
 * con el mismo identificador es idempotente. Solo un rechazo explícito en
 * el contrato nuevo autoriza otro intento; no se presume que un fallo de
 * comunicación o de un bot anterior signifique que Meta no aceptó.
 */
export function marcarSalida(id: string, r: { estado: 'enviado' | 'fallido' | 'incierto'; envioId?: string; wamid?: string; error?: string }, ahora = Date.now()): boolean {
  caducarReservasSalida(ahora, r.estado === 'enviado' ? id : undefined);
  const f = negocioGet<SalidaRow>('SELECT * FROM whatsapp_salida WHERE id = ?', id);
  if (!f || (r.envioId ?? null) !== f.envio_id) return false;
  if (f.estado === 'enviado') return r.estado === 'enviado' && !!r.wamid && r.wamid === f.wamid;
  if (f.error === SALIDA_CANCELADA && r.estado !== 'enviado') return true;
  if (f.error === SALIDA_INCIERTA && r.estado !== 'enviado') return true;
  if (r.estado === 'enviado') {
    // Solo una reserva activa o un resultado terminal cuya confirmación
    // pudiera haber quedado pendiente; nunca una salida sin reservar.
    if (!r.wamid || !['enviando', 'fallido'].includes(f.estado)) return false;
    if (f.estado === 'fallido' && (!f.envio_id || ![SALIDA_CANCELADA, SALIDA_INCIERTA].includes(f.error ?? ''))) return false;
    if (negocioGet('SELECT 1 FROM whatsapp_salida WHERE wamid = ? AND id <> ?', r.wamid, id)) return false;
    transaction(() => {
      negocioRun("UPDATE whatsapp_salida SET estado = 'enviado', wamid = ?, error = NULL, enviando_hasta = NULL, updated_at = ? WHERE id = ?", r.wamid, ahora, id);
      const numero = negocioGet<NumeroRow>('SELECT * FROM whatsapp_numbers WHERE wa_id = ?', f.wa_id);
      // Si cambió el titular, no se atribuye el mensaje tardío a su nueva cuenta.
      if ((numero?.id ?? null) === f.numero_id_envio && (f.tipo !== 'aviso_admin' || esNumeroAdmin(f.wa_id))) {
        const { conv } = asegurarConversacion(f.wa_id, ahora);
        const autor = f.tipo === 'respuesta' ? 'persona' : 'sistema';
        anotarMensaje({ conversation_id: f.conversation_id && f.tipo === 'respuesta' ? f.conversation_id : conv.id, wa_id: f.wa_id, direccion: 'out', autor, tipo: f.tipo, texto: f.texto, wamid: r.wamid!, cita_wamid: null, forma: formaDeBotones(f.botones) }, ahora);
      }
    });
    if (f.error === SALIDA_INCIERTA) avisarSalidasInciertas();
    return true;
  }
  // Una confirmación de rechazo duplicada no suma otro intento; una reserva
  // nueva tiene otro identificador y rechaza el resultado anterior.
  if (f.estado !== 'enviando') return f.estado === 'pendiente' || f.estado === 'fallido';
  if (r.estado === 'incierto' || !f.envio_id || r.error !== 'rechazo_meta') {
    transaction(() => negocioRun("UPDATE whatsapp_salida SET estado = 'fallido', error = ?, enviando_hasta = NULL, updated_at = ? WHERE id = ?", SALIDA_INCIERTA, ahora, id));
    avisarSalidasInciertas();
    avisarSinAcuse(f, 'incierta');
    return true;
  }
  const intentos = f.intentos + 1;
  transaction(() => negocioRun(
    'UPDATE whatsapp_salida SET estado = ?, intentos = ?, error = ?, enviando_hasta = NULL, no_antes_de = ?, updated_at = ? WHERE id = ?',
    intentos >= MAX_INTENTOS_SALIDA ? 'fallido' : 'pendiente',
    intentos,
    'rechazo_meta',
    ahora + intentos * 5 * MIN,
    ahora,
    id,
  ));
  if (intentos >= MAX_INTENTOS_SALIDA) avisarNoEntregada(f, ahora);
  else if (intentos === 1) avisarSinAcuse(f, 'espera');
  return true;
}

/** Pasadas 24 horas, sin una plantilla de servicio no se puede escribir: mejor decirlo antes que dejarlo esperando. */
export function exigirPlantilla(nombre: string): void {
  if (!plantillaUtil(nombre)) throw new WhatsappError(409, 'sin_plantilla', 'Han pasado más de 24 horas desde su último mensaje y Meta todavía no ha aprobado el texto para escribirle. Envíale un correo.');
}

/** Respuesta de una persona (Eduardo, desde WhatsApp o el panel) a un cliente. `acuseWamid`: su mensaje, si la escribe en WhatsApp. */
export function responderACliente(conversacionId: string, texto: string, ahora = Date.now(), acuseWamid?: string): ConversacionRow {
  const conv = getConversacion(conversacionId);
  if (!conv) throw noEncontrado();
  const limpio = texto.trim().replace(FIRMA, '');
  // Lo escribe una persona: tampoco ella puede mandar a Meta un IBAN, una tarjeta o un DNI (Legal, 23-12-2026).
  if (retirarDatos(limpio) !== limpio) throw new WhatsappError(400, 'dato_reservado', 'El mensaje contiene un dato que no se puede enviar por WhatsApp. Envíalo por correo o desde el Área de clientes.');
  if (!enVentana(conv, ahora) && enUnaLinea(limpio).length > MAX_PLANTILLA) {
    throw new WhatsappError(400, 'demasiado_largo', `Han pasado más de 24 horas desde su último mensaje y WhatsApp solo admite ${MAX_PLANTILLA} caracteres. Acorta la respuesta o envíala por correo.`);
  }
  if (!enVentana(conv, ahora)) exigirPlantilla(PLANTILLA_RESPUESTA);
  encolarSalida({ waId: conv.wa_id, texto: `*Equipo de Nubimio:*\n${limpio}`, tipo: 'respuesta', acuseWamid, conversationId: conv.id, urgente: true }, null, ahora);
  if (conv.estado !== 'persona') negocioRun("UPDATE whatsapp_conversations SET estado = 'persona', updated_at = ? WHERE id = ?", ahora, conv.id);
  // Sin cuenta, sigue con la persona que le ha contestado hasta que se devuelva al asistente.
  if (!cuentaDeNumero(conv.wa_id)) negocioRun('UPDATE whatsapp_conversations SET persona_fija = 1 WHERE id = ?', conv.id);
  return getConversacion(conv.id)!;
}

/**
 * Devuelve la conversación al bot (`bot`) o la cierra (`cerrada`). A un negocio con
 * propuesta le sigue atendiendo una persona si vuelve a escribir: el bot no tiene nada que ofrecerle.
 */
export function cerrarConversacion(conversacionId: string, estado: 'bot' | 'cerrada', ahora = Date.now()): ConversacionRow {
  const conv = getConversacion(conversacionId);
  if (!conv) throw noEncontrado();
  if (estado === 'cerrada' && conv.prioritaria_at !== null) for (const dias of DIAS_AVISO_PETICION) resolveAlertsByDedupe(claveAvisoPeticion(conv, dias));
  negocioRun("UPDATE whatsapp_conversations SET estado = ?, motivo = NULL, sin_atender = NULL, persona_fija = CASE WHEN negocio_slug IS NULL THEN 0 ELSE persona_fija END, prioritaria_at = CASE WHEN ? = 'cerrada' THEN NULL ELSE prioritaria_at END, updated_at = ? WHERE id = ?", estado, estado, ahora, conv.id);
  return getConversacion(conv.id)!;
}

/** El texto es del Editor. Sin emoji: puede cerrar una queja. */
export const DESPEDIDA = '*Conversación finalizada*\n\nGracias por escribirnos. Si necesitas algo más, escríbenos aquí y te atenderá nuestro asistente.';
/** Pasado este tiempo sin salir, ya no viene a cuento. */
const DESPEDIDA_VALE_MS = 10 * MIN;
/** Los últimos mensajes en los que se busca un «no». */
const MENSAJES_RECIENTES = 20;

/** Por qué no se le envía la despedida; null, si se le envía. */
function sinDespedida(conv: ConversacionRow, ahora: number): 'ya_finalizada' | 'no_escribir' | 'negocio' | 'ventana' | null {
  if (conv.estado !== 'persona') return 'ya_finalizada';
  // A quien dice que no, no se le escribe ni para confirmarlo.
  const recientes = negocioAll<{ texto: string }>("SELECT texto FROM whatsapp_messages WHERE conversation_id = ? AND autor = 'cliente' AND created_at >= ? ORDER BY created_at DESC LIMIT ?", conv.id, ahora - 30 * DIA, MENSAJES_RECIENTES);
  if (conv.baja_at !== null || recientes.some((m) => pideBaja('', m.texto))) return 'no_escribir';
  // A un negocio con propuesta solo le escribe una persona.
  if (conv.negocio_slug && !cuentaDeNumero(conv.wa_id)) return 'negocio';
  return enVentana(conv, ahora) ? null : 'ventana';
}

/** «Finalizar chat», desde el WhatsApp de la administración: la cierra y se despide del cliente (Eduardo, 27-12-2026). */
export function finalizarDesdeWhatsapp(conversacionId: string, ahora = Date.now()): { conv: ConversacionRow; despedida: boolean; motivo?: string } {
  return transaction(() => {
    const antes = getConversacion(conversacionId);
    if (!antes) throw noEncontrado();
    const motivo = sinDespedida(antes, ahora);
    // La de un negocio con propuesta no vuelve al bot: queda cerrada hasta que escriba.
    const conv = cerrarConversacion(conversacionId, antes.negocio_slug ? 'cerrada' : 'bot', ahora);
    if (motivo) return { conv, despedida: false, motivo };
    encolarSalida({ waId: conv.wa_id, texto: DESPEDIDA, tipo: 'despedida', conversationId: conv.id, urgente: true }, null, ahora);
    return { conv, despedida: true };
  });
}

/** Conversación de un aviso de derivación citado por Eduardo (por el `wamid` con el que se envió). */
export function conversacionCitada(citaWamid: string): string | null {
  const s = negocioGet<{ conversation_id: string | null }>("SELECT conversation_id FROM whatsapp_salida WHERE wamid = ? AND tipo = 'aviso_admin'", citaWamid);
  if (s?.conversation_id) return s.conversation_id;
  const m = negocioGet<{ conversation_id: string }>('SELECT conversation_id FROM whatsapp_messages WHERE wamid = ?', citaWamid);
  return m?.conversation_id ?? null;
}

// ---------- Eduardo: PIN y consultas ----------

export function esNumeroAdmin(waId: string): boolean {
  const a = leerAjustesWhatsapp().adminNumber;
  return !!a && igualesEnTiempoConstante(a, waId);
}

export function pinVigente(ahora = Date.now()): boolean {
  const hasta = negocioGet<{ hasta: number }>("SELECT hasta FROM whatsapp_bloqueos WHERE tipo = 'pin_vigente' AND clave = 'admin'");
  return !!hasta && hasta.hasta > ahora;
}

export function comprobarPin(pin: string, ahora = Date.now()): 'ok' | 'incorrecto' | 'bloqueado' {
  if (bloqueadoHasta('pin', 'admin', ahora)) return 'bloqueado';
  const hash = leerAjustesWhatsapp().adminPinHash;
  // Sin PIN configurado, nunca vale ninguno (y el intento cuenta igual).
  const bien = !!hash && /^\d{4,12}$/.test(pin) && verifyPassword(pin, hash);
  if (bien) {
    bloquear('pin_vigente', 'admin', ahora + PIN_VIGENCIA_MS, ahora);
    return 'ok';
  }
  registrarIntento('pin', 'admin', ahora);
  if (contarIntentos('pin', 'admin', ahora - HORA) >= PIN_FALLOS) {
    bloquear('pin', 'admin', ahora + PIN_BLOQUEO_MS, ahora);
    negocioRun("DELETE FROM whatsapp_bloqueos WHERE tipo = 'pin_vigente' AND clave = 'admin'");
    auditSystem('whatsapp_pin_bloqueado', 'demasiados intentos del PIN');
    avisarAdminWhatsapp({ clave: `pin_bloqueado:${Math.floor(ahora / HORA)}`, urgente: true, texto: '🔒 *PIN bloqueado durante una hora*\n\nSe han realizado 5 intentos fallidos. Si no has sido tú, revisa quién tiene acceso a tu teléfono.' });
    return 'bloqueado';
  }
  return 'incorrecto';
}

// ---------- panel: bandeja ----------

export function vistaConversacion(c: ConversacionRow) {
  const ws = c.workspace_id ? getWorkspace(c.workspace_id) : undefined;
  const ultimo = negocioGet<{ texto: string; autor: string }>(
    'SELECT texto, autor FROM whatsapp_messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1',
    c.id,
  );
  return {
    id: c.id,
    numero: sinTelefono(c.wa_id) ?? telefonoEnmascarado(c.wa_id),
    nombrePerfil: c.nombre_perfil,
    estado: c.estado,
    motivo: c.motivo,
    avisosWhatsapp: c.avisos_whatsapp === 1,
    salidasSinConfirmar: negocioGet<{ n: number }>(
      "SELECT COUNT(*) AS n FROM whatsapp_salida WHERE wa_id = ? AND estado = 'fallido' AND error = ?", c.wa_id, SALIDA_INCIERTA,
    )?.n ?? 0,
    cuenta: ws ? { id: ws.id, codigo: ws.client_code ?? '', nombre: ws.name } : null,
    // Sin cuenta: el negocio con propuesta que escribe.
    negocio: ws ? null : nombreDeNegocio(c.negocio_slug),
    ultimoMensaje: c.last_message_at,
    ultimoDelCliente: c.last_inbound_at,
    derivadaEl: c.derivada_at,
    ultimoTexto: ultimo ? ultimo.texto.slice(0, 200) : '',
    ultimoAutor: ultimo?.autor ?? 'cliente',
    // Derivada y el último en escribir fue el cliente: espera una respuesta.
    sinResponder: c.estado === 'persona' && ultimo?.autor === 'cliente',
    // Fuera de la ventana de 24 h, la respuesta sale como plantilla.
    enVentana: enVentana(c, Date.now()),
  };
}

/** Bandeja: derivadas primero, después por el último mensaje. */
export function listarConversaciones(filtro: { estado?: string; limite?: number } = {}) {
  const limite = Math.min(Math.max(filtro.limite ?? 100, 1), 200);
  const filas = filtro.estado
    ? negocioAll<ConversacionRow>(
        "SELECT * FROM whatsapp_conversations WHERE estado = ? ORDER BY CASE estado WHEN 'persona' THEN 0 ELSE 1 END, COALESCE(last_message_at, created_at) DESC LIMIT ?",
        filtro.estado,
        limite,
      )
    : negocioAll<ConversacionRow>(
        "SELECT * FROM whatsapp_conversations ORDER BY CASE estado WHEN 'persona' THEN 0 ELSE 1 END, COALESCE(last_message_at, created_at) DESC LIMIT ?",
        limite,
      );
  return filas.map(vistaConversacion);
}

export function mensajesDe(conversacionId: string, limite = 200) {
  return negocioAll<MensajeRow>('SELECT * FROM whatsapp_messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?', conversacionId, limite)
    .reverse()
    .map((m) => ({ id: m.id, direccion: m.direccion, autor: m.autor, tipo: m.tipo, texto: m.texto, forma: leerForma(m.forma), fecha: m.created_at }));
}

// ---------- topes de IA ----------

/** «2026-12-21»: el día de Madrid, que es el que cuenta para los topes. */
export function diaMadrid(ms: number): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' }).format(ms);
}

/** `texto`: el mensaje sin los datos que no van a la IA. `persona`: lo contesta una persona (`motivoReservado`). */
export type UsoIa = { permitido: true; texto: string } | { permitido: false; motivo: 'numero' | 'global' | 'persona' };

/** Respuestas con IA a quien todavía no es cliente, al día: aparte, para que nadie agote las de los clientes. */
export const IA_SIN_CUENTA_POR_NUMERO = 10;
export const IA_SIN_CUENTA_AL_DIA = 100;
/** Con lo que se cuentan en `whatsapp_ia_usos`. */
export const SIN_CUENTA = 'sin:';

/**
 * Un uso de la IA, si quedan: por número y día (`topeIaPorNumero`) y entre todos
 * (`topeIaDiario`); quien no es cliente tiene su propio tope. Persistente: el bot
 * pregunta antes de cada llamada y, si no, sigue con el menú sin IA. Con el
 * tope global agotado, un aviso a la administración al día. Lo reservado, en
 * este mensaje o en los del historial, no llega a la IA ni gasta un uso.
 */
export function usarIa(waId: string, mensaje: { wamid: string; texto: string }, ahora = Date.now()): UsoIa {
  const ws = cuentaDeNumero(waId) ?? undefined;
  const delCliente = historialDe(waId, mensaje.wamid, ahora, true).filter((m) => m.escrito).map((m) => m.texto);
  if ([mensaje.texto, ...delCliente].some((t) => motivoReservado(t, ws))) return { permitido: false, motivo: 'persona' };
  const a = leerAjustesWhatsapp();
  const dia = diaMadrid(ahora);
  const clave = ws ? waId : `${SIN_CUENTA}${waId}`;
  // Con 0 en los ajustes, la IA está desactivada para todos.
  const porNumero = ws ? a.topeIaPorNumero : Math.min(a.topeIaPorNumero, IA_SIN_CUENTA_POR_NUMERO);
  const alDia = ws ? a.topeIaDiario : Math.min(a.topeIaDiario, IA_SIN_CUENTA_AL_DIA);
  const delNumero = negocioGet<{ n: number }>('SELECT n FROM whatsapp_ia_usos WHERE dia = ? AND wa_id = ?', dia, clave)?.n ?? 0;
  if (delNumero >= porNumero) return { permitido: false, motivo: 'numero' };
  const total = negocioGet<{ n: number | null }>(`SELECT SUM(n) AS n FROM whatsapp_ia_usos WHERE dia = ? AND wa_id ${ws ? 'NOT ' : ''}LIKE '${SIN_CUENTA}%'`, dia)?.n ?? 0;
  if (total >= alDia) {
    avisarAdminWhatsapp({
      clave: `tope_ia${ws ? '' : '_sin_cuenta'}:${dia}`,
      texto: `⚠️ *Tope diario de respuestas con IA alcanzado*\n\nHoy se han enviado ${alDia}${ws ? '' : ' a quien todavía no es cliente'}. Hasta mañana, el asistente responde solo con el menú.`,
    });
    return { permitido: false, motivo: 'global' };
  }
  negocioRun('INSERT INTO whatsapp_ia_usos (dia, wa_id, n) VALUES (?, ?, 1) ON CONFLICT(dia, wa_id) DO UPDATE SET n = n + 1', dia, clave);
  return { permitido: true, texto: retirarDatos(mensaje.texto) };
}

// ---------- tareas periódicas ----------


/** Purga lo caducado: mensajes de más de 12 meses, códigos, intentos, acciones y salida vieja. */
export function purgarWhatsapp(ahora = Date.now()): void {
  negocioRun('DELETE FROM whatsapp_messages WHERE created_at < ?', ahora - RETENCION_MENSAJES_MS);
  negocioRun(
    'DELETE FROM whatsapp_conversations WHERE COALESCE(last_message_at, created_at) < ? AND NOT EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.conversation_id = whatsapp_conversations.id)',
    ahora - RETENCION_MENSAJES_MS,
  );
  negocioRun('DELETE FROM whatsapp_tramos WHERE hasta < ?', ahora - RETENCION_MENSAJES_MS);
  purgarSinCuenta(ahora);
  olvidarUsuariosSinConversacion();
  negocioRun('DELETE FROM whatsapp_verifications WHERE created_at < ?', ahora - 7 * DIA);
  negocioRun('DELETE FROM whatsapp_intentos WHERE created_at < ?', ahora - 2 * DIA);
  negocioRun('DELETE FROM whatsapp_bloqueos WHERE hasta < ?', ahora - DIA);
  negocioRun('DELETE FROM whatsapp_acciones WHERE created_at < ?', ahora - 90 * DIA);
  negocioRun("DELETE FROM whatsapp_salida WHERE estado IN ('enviado', 'fallido') AND updated_at < ?", ahora - 90 * DIA);
  negocioRun('DELETE FROM whatsapp_ia_usos WHERE dia < ?', diaMadrid(ahora - 7 * DIA));
  purgarPruebas(ahora);
}

/**
 * Quien nunca ha sido cliente ni es un negocio con propuesta: 30 días desde su
 * último mensaje, también si le atendía una persona, y con los avisos que lo citan.
 * De una conversación que lleva siempre una persona queda solo esa marca, sin
 * ningún texto: si vuelve a escribir, el bot no le contesta. Una reclamación o una
 * petición sobre sus datos se conserva hasta que una persona la resuelve: tiene plazo legal.
 */
function purgarSinCuenta(ahora: number): void {
  const vencidas = negocioAll<{ id: string; wa_id: string; persona_fija: number | null }>(
    `SELECT id, wa_id, persona_fija FROM whatsapp_conversations
      WHERE negocio_slug IS NULL AND prioritaria_at IS NULL AND COALESCE(last_message_at, created_at) < ?
        AND NOT EXISTS (SELECT 1 FROM whatsapp_tramos t WHERE t.conversation_id = whatsapp_conversations.id)
        AND NOT EXISTS (SELECT 1 FROM whatsapp_numbers n WHERE n.wa_id = whatsapp_conversations.wa_id)
        AND (COALESCE(persona_fija, 0) = 0 OR EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.conversation_id = whatsapp_conversations.id))`,
    ahora - RETENCION_SIN_CUENTA_MS,
  );
  for (const c of vencidas) {
    transaction(() => {
      negocioRun('DELETE FROM whatsapp_salida WHERE conversation_id = ? OR wa_id = ?', c.id, c.wa_id);
      if (!c.persona_fija) {
        negocioRun('DELETE FROM whatsapp_conversations WHERE id = ?', c.id);
        return;
      }
      negocioRun('DELETE FROM whatsapp_messages WHERE conversation_id = ?', c.id);
      negocioRun('DELETE FROM whatsapp_notas WHERE conversation_id = ?', c.id);
      negocioRun('DELETE FROM whatsapp_bandeja WHERE conversation_id = ?', c.id);
      negocioRun('UPDATE whatsapp_conversations SET nombre_perfil = NULL, motivo = NULL WHERE id = ?', c.id);
      olvidarNombreDeUsuario(c.id);
    });
  }
}

let tickEnCurso = false;

/** Purga y altas atascadas. Nunca lanza ni se solapa. */
export async function whatsappTick(ahora = Date.now()): Promise<void> {
  if (tickEnCurso) return;
  tickEnCurso = true;
  try {
    retirarNumerosSinVigencia();
    purgarWhatsapp(ahora);
    caducarReservasSalida(ahora);
    const ajustes = leerAjustesWhatsapp();
    if (!ajustes.activo) return;
    void vigilarPlantillas(ahora).catch(() => undefined);
    // Alta atascada: pasó a «atención» (14 días sin elegir dominio o sin DNS). Una vez por alta.
    for (const a of listAltas({ estado: 'atencion' })) {
      avisarAdminWhatsapp({
        clave: `alta_atencion:${a.id}`,
        texto: `⚠️ *Alta por revisar*\n\n*Negocio:* ${a.negocio}${a.dominio ? `\n*Dominio:* ${a.dominio}` : ''}\n*Motivo:* ${(a.ultimo_error ?? 'lleva 14 días detenida').replace(/[.\s]+$/, '')}.`,
      });
    }
    // Cuando un alta sale de «atención», el siguiente atasco vuelve a avisar.
    for (const { clave } of negocioAll<{ clave: string }>("SELECT clave FROM whatsapp_avisos WHERE clave LIKE 'alta_atencion:%'")) {
      const a = getAlta(clave.slice('alta_atencion:'.length));
      if (!a || a.estado !== 'atencion') olvidarAviso(clave);
    }
  } catch {
    /* aislado: el resto del tick sigue */
  } finally {
    tickEnCurso = false;
  }
}

let escuchaPagos = false;

/** Pago recibido: aviso (no urgente) a Eduardo. Se apunta una sola vez por proceso. */
export function escucharPagosWhatsapp(): void {
  if (escuchaPagos) return;
  escuchaPagos = true;
  alCobrarFactura((invoiceId) => {
    const inv = getInvoice(invoiceId);
    if (!inv) return;
    const ws = getWorkspace(inv.workspace_id);
    avisarAdminWhatsapp({
      // Un cobro que el banco devolvió y se vuelve a pagar es otro pago.
      clave: `pago:${inv.id}${cobrosRetiradosDe(inv.id).length || ''}`,
      texto: `✅ *Pago recibido*\n\n*Cliente:* ${ws ? `${ws.name} (${ws.client_code})` : 'sin identificar'}\n*Factura:* ${inv.number ?? inv.id}\n*Importe:* ${euros(inv.total_cents)}`,
    });
  });
}
