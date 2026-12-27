/**
 * La bandeja del WhatsApp: lo que necesita una persona para atender a muchos
 * clientes a la vez (Eduardo, 26-12-2026). Los mensajes, el bot y la cola de
 * salida siguen en `whatsapp.ts`; aquí está lo que se añade encima.
 *
 * - Montones: «por responder», «en espera» (ya se ha contestado), «asistente»
 *   (la lleva el bot) y «resueltas». No se guardan: se calculan, para que nunca
 *   digan algo distinto de los mensajes.
 * - Recordatorio y cierre automáticos cuando el cliente deja de responder. Solo
 *   si lo último es nuestro y lo escribió una persona; nunca en lo reservado
 *   (Legal, 26-12-2026). El recordatorio sale dentro de las 24 h de Meta: fuera
 *   de ellas haría falta una plantilla, que tiene coste.
 * - Notas, etiquetas, resumen y tema: solo los ve la administración, pero son
 *   datos de esa persona. Se borran con la conversación y van en su exportación.
 */
import { z } from 'zod';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { pideBaja } from './captacionrespuestas';
import { getWorkspace, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, transaction, yaAvisado } from './db';
import { fechaLargaMadrid } from './fechamadrid';
import type { MotivoAMano } from './respuestasia';
import { id as newId, safeParse, sumarMeses } from './util';
import {
  ConversacionRow,
  DIAS_AVISO_PETICION,
  ESPERA_PERSONA,
  RETENCION_MENSAJES_MS,
  WhatsappError,
  avisosDelNumero,
  cerrarConversacion,
  claveAvisoPeticion,
  contarIntentos,
  enVentana,
  esNumeroAdmin,
  exigirPlantilla,
  fichaComun,
  getConversacion,
  registrarIntento,
  vistaConversacion,
} from './whatsapp';
import { CLAVES_PLANTILLA, PLANTILLAS_MENSAJE, PlantillaMensaje, textoPlantilla } from './whatsappplantillas';
import { encolarSalida, finDelSilencio, leerAjustesWhatsapp, telefonoLegible, type Silencio } from './whatsappavisos';
import { sinTelefono, usuarioDe } from './whatsappidentidad';
import { leerAjustesBandeja, type AjustesBandeja } from './whatsappbandejaajustes';
import { nombreDeNegocio } from './whatsappnegocios';
import { motivoReservado, retirarDatos } from './whatsappprivacidad';

const MIN = 60_000;
const HORA = 60 * MIN;
const DIA = 24 * HORA;

/** Meta admite texto libre durante 24 h desde el último mensaje del cliente. */
const VENTANA_MS = DIA;
/** Margen para que el bot recoja el recordatorio antes de que acabe esa ventana. */
const MARGEN_VENTANA_MS = 15 * MIN;
/** No se recuerda nada a quien acaba de recibir nuestra respuesta. */
const TRAS_RESPONDER_MS = 4 * HORA;
/** Mensajes del cliente que se miran para saber si hay algo reservado. */
const MENSAJES_RESERVA = 20;
const DIAS_RESERVA = 30;
export const MAX_ETIQUETAS = 8;
export const MENSAJES_NUEVOS_AL_DIA = 20;
/** A una misma persona. */
const MENSAJES_NUEVOS_POR_CLIENTE = 2;

export const MONTONES = ['por_responder', 'en_espera', 'asistente', 'resueltas'] as const;
export type Monton = (typeof MONTONES)[number];

// ---------- estado de cada conversación ----------

interface BandejaRow {
  leida_at: number;
  atendida_at: number;
  mantener_abierta: number;
  recordatorio_at: number | null;
  cerrada_at: number | null;
  cerrada_por: 'persona' | 'automatico' | null;
  etiquetas: string;
  tema: string | null;
  resumen: string | null;
  resumen_at: number | null;
}

interface Fila extends ConversacionRow, BandejaRow {
  /** Última respuesta enviada por una persona. */
  persona_at: number | null;
  /** Hay una respuesta en la cola que el bot aún no ha enviado. */
  enviando_at: number | null;
}

const CAMPOS = `
  c.*, COALESCE(b.leida_at, 0) AS leida_at, COALESCE(b.atendida_at, 0) AS atendida_at, COALESCE(b.mantener_abierta, 0) AS mantener_abierta,
  b.recordatorio_at, b.cerrada_at, b.cerrada_por, COALESCE(b.etiquetas, '[]') AS etiquetas, b.tema, b.resumen, b.resumen_at,
  (SELECT MAX(m.created_at) FROM whatsapp_messages m WHERE m.conversation_id = c.id AND m.autor = 'persona') AS persona_at,
  (SELECT MAX(s.created_at) FROM whatsapp_salida s WHERE s.estado IN ('pendiente', 'enviando') AND s.conversation_id = c.id AND s.tipo = 'respuesta') AS enviando_at
  FROM whatsapp_conversations c LEFT JOIN whatsapp_bandeja b ON b.conversation_id = c.id`;

const filaDe = (id: string): Fila | undefined => negocioGet<Fila>(`SELECT ${CAMPOS} WHERE c.id = ?`, id);

function exigirFila(id: string): Fila {
  const f = filaDe(id);
  if (!f) throw new WhatsappError(404, 'no_encontrado', 'La conversación no existe.');
  return f;
}

/** Cambia columnas propias de la bandeja. Los nombres son fijos: nunca llegan de una petición. */
function anotar(id: string, cambios: Partial<BandejaRow>): void {
  const columnas = Object.keys(cambios) as (keyof BandejaRow)[];
  negocioRun(
    `INSERT INTO whatsapp_bandeja (conversation_id, ${columnas.join(', ')}) VALUES (?, ${columnas.map(() => '?').join(', ')})
     ON CONFLICT(conversation_id) DO UPDATE SET ${columnas.map((c) => `${c} = excluded.${c}`).join(', ')}`,
    id,
    ...columnas.map((c) => cambios[c] ?? null),
  );
}

/** Lo último que el equipo le ha escrito: una respuesta o un mensaje nuevo. Atenderla sin escribir no cuenta. */
const atendidaHasta = (f: Fila): number => Math.max(f.persona_at ?? 0, f.enviando_at ?? 0, f.atendida_at);

function montonDe(f: Fila): Monton {
  if (f.estado === 'bot') return f.sin_atender === null ? 'asistente' : 'por_responder';
  if (f.estado === 'cerrada') return 'resueltas';
  return (f.last_inbound_at ?? 0) > atendidaHasta(f) ? 'por_responder' : 'en_espera';
}

interface Reserva {
  motivo: MotivoAMano | null;
  /** Ha dicho que no: ni recordatorio ni un mensaje nuevo, aunque además escriba de algo reservado. */
  rechaza: boolean;
}
const reservas = new Map<string, { hasta: number; ws: string | null; reserva: Reserva }>();

/**
 * Por qué no se le puede insistir: lo que ha escrito hace poco es reservado o es un
 * «no». Lo que no puede caducar (una baja, una reclamación) se guarda al llegar, en
 * `registrarEntrada`. Se recuerda hasta su siguiente mensaje: la bandeja se pide
 * cada pocos segundos.
 */
function reservaDe(f: Fila, ahora: number): Reserva {
  const hasta = f.last_inbound_at ?? 0;
  const vista = reservas.get(f.id);
  if (vista && vista.hasta === hasta && vista.ws === f.workspace_id) return vista.reserva;
  const ws = f.workspace_id ? getWorkspace(f.workspace_id) : undefined;
  const textos = negocioAll<{ texto: string }>(
    "SELECT texto FROM whatsapp_messages WHERE conversation_id = ? AND autor = 'cliente' AND created_at >= ? AND texto <> '' ORDER BY created_at DESC LIMIT ?",
    f.id,
    ahora - DIAS_RESERVA * DIA,
    MENSAJES_RESERVA,
  ).map((m) => m.texto);
  const motivos = textos.map((t) => motivoReservado(t, ws)).filter((m) => m !== null);
  // Lo que tiene plazo legal manda sobre lo demás.
  const reserva: Reserva = { motivo: motivos.find((m) => m === 'datos' || m === 'legal') ?? motivos[0] ?? null, rechaza: textos.some((t) => pideBaja('', t)) };
  if (reservas.size > 1000) reservas.clear();
  reservas.set(f.id, { hasta, ws: f.workspace_id, reserva });
  return reserva;
}

/** Una reclamación o una petición sobre sus datos. */
function esPrioritaria(f: Fila, ahora: number): boolean {
  if (f.prioritaria_at !== null) return true;
  const motivo = f.estado === 'persona' ? reservaDe(f, ahora).motivo : null;
  return motivo === 'datos' || motivo === 'legal';
}

/** No se le escribe sin que escriba antes: ni un recordatorio ni un mensaje nuevo. */
const noEscribirle = (f: Fila, ahora: number): boolean => f.baja_at !== null || reservaDe(f, ahora).rechaza;

// ---------- recordatorio y cierre ----------

export interface Plazos {
  /** Cuándo sale el recordatorio; null si no toca o ya no hay tiempo. */
  recordatorio: number | null;
  cierre: number | null;
}

/** Hora del recordatorio dentro de las 24 h del cliente, fuera del silencio y no antes de 4 h desde nuestra respuesta. */
export function horaDelRecordatorio(ultimoCliente: number, ultimaNuestra: number, horas: number, silencio: Silencio): number | null {
  const at = finDelSilencio(Math.max(ultimoCliente + horas * HORA, ultimaNuestra + TRAS_RESPONDER_MS), silencio);
  return at <= ultimoCliente + VENTANA_MS - MARGEN_VENTANA_MS ? at : null;
}

function plazosDe(f: Fila, a: AjustesBandeja, silencio: Silencio, ahora: number): Plazos {
  const nada = { recordatorio: null, cierre: null };
  // Un negocio con propuesta puede contestar días después: la resuelve una persona.
  if (!a.cierreAutomatico || f.mantener_abierta || f.enviando_at || f.negocio_slug || montonDe(f) !== 'en_espera' || esNumeroAdmin(f.wa_id)) return nada;
  const nuestra = atendidaHasta(f);
  if (!nuestra) return nada;
  // La cierra siempre una persona.
  if (esPrioritaria(f, ahora)) return nada;
  // Una que se ha vuelto a abrir cuenta desde entonces: con la fecha de la respuesta se cerraría al momento.
  const desde = Math.max(nuestra, f.derivada_at ?? 0);
  const cliente = f.last_inbound_at ?? 0;
  const recordada = (f.recordatorio_at ?? 0) > cliente;
  // Solo tras una respuesta: a quien se ha escrito primero no se le insiste.
  const cabe = a.recordatorio && !reservaDe(f, ahora).motivo && !noEscribirle(f, ahora) && !recordada && (f.persona_at ?? 0) > cliente && nuestra === f.persona_at;
  return { recordatorio: cabe ? horaDelRecordatorio(cliente, desde, a.recordatorioHoras, silencio) : null, cierre: desde + a.cierreHoras * HORA };
}

function textoDelRecordatorio(f: Fila, a: AjustesBandeja): string {
  const contacto = f.workspace_id ? getWorkspace(f.workspace_id)?.contact_name?.trim().split(/\s+/)[0] : undefined;
  // Sin el nombre de su ficha, sin nombre: el del perfil de WhatsApp puede ser cualquier cosa.
  return contacto ? a.textoRecordatorio.replaceAll('{nombre}', contacto) : a.textoRecordatorio.replaceAll(/,?\s*\{nombre\}/g, '');
}

/** Recordatorios y cierres que tocan. La llama el planificador, solo en el servidor activo. */
export function bandejaTick(ahora = Date.now()): { recordadas: number; cerradas: number } {
  const r = { recordadas: 0, cerradas: 0 };
  purgarBandeja(ahora);
  avisarPeticiones(ahora);
  const wa = leerAjustesWhatsapp();
  const a = leerAjustesBandeja();
  if (!wa.activo || !a.cierreAutomatico) return r;
  for (const { id } of negocioAll<{ id: string }>("SELECT id FROM whatsapp_conversations WHERE estado = 'persona'")) {
    transaction(() => {
      // Se vuelve a leer dentro: el cliente ha podido escribir mientras se atendían las anteriores.
      const f = filaDe(id);
      if (!f) return;
      const p = plazosDe(f, a, wa.silencio, ahora);
      if (p.cierre !== null && ahora >= p.cierre) {
        resolver(f, 'automatico', ahora);
        r.cerradas++;
      } else if (p.recordatorio !== null && ahora >= p.recordatorio && finDelSilencio(ahora, wa.silencio) === ahora) {
        // Anotado antes de que salga: si algo falla después, no se repite.
        anotar(f.id, { recordatorio_at: ahora });
        encolarSalida({ waId: f.wa_id, texto: textoDelRecordatorio(f, a), tipo: 'recordatorio', conversationId: f.id, urgente: true }, null, ahora);
        auditSystem('whatsapp_recordatorio', 'sin respuesta del cliente', { type: 'whatsapp_conversacion', id: f.id });
        r.recordadas++;
      }
    });
  }
  return r;
}

/**
 * Una reclamación o una petición sobre sus datos que nadie ha resuelto se recuerda
 * antes de que acabe el plazo (Legal, 26-12-2026), también con el cierre automático
 * o el WhatsApp apagados. El aviso sale por correo: ni nombre, ni teléfono, ni texto.
 */
function avisarPeticiones(ahora: number): void {
  for (const c of negocioAll<ConversacionRow>('SELECT * FROM whatsapp_conversations WHERE prioritaria_at IS NOT NULL')) {
    const llego = c.prioritaria_at!;
    const dias = DIAS_AVISO_PETICION.filter((d) => ahora - llego >= d * DIA).pop();
    if (dias === undefined || yaAvisado(claveAvisoPeticion(c, dias))) continue;
    for (const d of DIAS_AVISO_PETICION) resolveAlertsByDedupe(claveAvisoPeticion(c, d));
    fireAlert({
      severity: dias === DIAS_AVISO_PETICION.at(-1) ? 'critical' : 'warning',
      type: 'whatsapp_peticion',
      title: 'WhatsApp: una reclamación o una petición sobre datos sin resolver',
      message: `Llegó el ${fechaLargaMadrid(llego)}. Si es una petición sobre sus datos, hay que contestar antes del ${fechaLargaMadrid(sumarMeses(llego, 1))}.`,
      explanation: 'Está marcada como prioritaria en la bandeja de WhatsApp. El aviso termina al marcar la conversación como resuelta.',
      dedupeKey: claveAvisoPeticion(c, dias),
    });
  }
}

function resolver(f: ConversacionRow, por: 'persona' | 'automatico', ahora: number): void {
  cerrarConversacion(f.id, 'cerrada', ahora);
  anotar(f.id, { cerrada_at: ahora, cerrada_por: por, mantener_abierta: 0 });
  if (por === 'automatico') auditSystem('whatsapp_cierre_automatico', 'sin respuesta del cliente', { type: 'whatsapp_conversacion', id: f.id });
}

/** Notas y resúmenes caducan como los mensajes. Las de la cuenta que hoy tiene la conversación duran lo que ella (Legal, 26-12-2026). */
function purgarBandeja(ahora: number): void {
  const antes = ahora - RETENCION_MENSAJES_MS;
  negocioRun('DELETE FROM whatsapp_notas WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM whatsapp_conversations c WHERE c.id = whatsapp_notas.conversation_id AND c.workspace_id = whatsapp_notas.workspace_id)', antes);
  negocioRun('UPDATE whatsapp_bandeja SET resumen = NULL, tema = NULL, resumen_at = NULL WHERE resumen_at < ?', antes);
}

// ---------- lo que ve el panel ----------

const etiquetasDe = (f: Pick<BandejaRow, 'etiquetas'>): string[] => safeParse<string[]>(f.etiquetas, []);

/**
 * Lo último que se han dicho. Lo que anota Skyway («Derivada a una persona…») llega siempre
 * después del mensaje del cliente, y en la lista taparía lo que pide.
 */
function loUltimo(id: string) {
  const m = negocioGet<{ texto: string; autor: string; tipo: string }>(
    "SELECT texto, autor, tipo FROM whatsapp_messages WHERE conversation_id = ? AND tipo <> 'derivacion' ORDER BY created_at DESC LIMIT 1",
    id,
  );
  // Lo que escribe primero el equipo se guarda como del sistema, porque sale con una plantilla.
  return m ? { ultimoTexto: m.texto.slice(0, 200), ultimoAutor: m.tipo === 'aviso_cliente' ? 'persona' : m.autor } : {};
}

function vistaFila(f: Fila, a: AjustesBandeja, silencio: Silencio, ahora: number) {
  const monton = montonDe(f);
  const plazos = plazosDe(f, a, silencio, ahora);
  // Lo anterior a pasar al equipo ya lo contestó el asistente.
  const espera =
    monton === 'por_responder'
      ? Math.max(f.derivada_at ?? 0, negocioGet<{ at: number | null }>("SELECT MIN(created_at) AS at FROM whatsapp_messages WHERE conversation_id = ? AND autor = 'cliente' AND created_at > ?", f.id, atendidaHasta(f))?.at ?? f.last_inbound_at ?? 0)
      : null;
  return {
    ...vistaConversacion(f),
    ...loUltimo(f.id),
    monton,
    prioritaria: esPrioritaria(f, ahora),
    /** Desde cuándo espera el cliente una respuesta. */
    esperaDesde: espera,
    noLeida: (f.last_inbound_at ?? 0) > f.leida_at && monton !== 'resueltas',
    ventanaHasta: f.last_inbound_at ? f.last_inbound_at + VENTANA_MS : null,
    etiquetas: etiquetasDe(f),
    tema: f.tema,
    mantenerAbierta: f.mantener_abierta === 1,
    recordatorioEnviado: f.recordatorio_at && f.recordatorio_at > (f.last_inbound_at ?? 0) ? f.recordatorio_at : null,
    recordatorioPrevisto: plazos.recordatorio,
    cierrePrevisto: plazos.cierre,
    // Cerrada desde el teléfono de la administración: no queda cuándo ni por qué.
    cerrada: f.estado === 'cerrada' && f.cerrada_at && f.cerrada_at >= (f.last_inbound_at ?? 0) ? { fecha: f.cerrada_at, por: f.cerrada_por } : null,
  };
}

export type VistaBandeja = ReturnType<typeof vistaFila>;

const llano = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function coincide(f: Fila, busca: string): boolean {
  const ws = f.workspace_id ? getWorkspace(f.workspace_id) : undefined;
  const pajar = llano([f.nombre_perfil, usuarioDe(f.wa_id)?.nombre, nombreDeNegocio(f.negocio_slug), ws?.name, ws?.client_code, ws?.contact_name, f.motivo, f.tema, ...etiquetasDe(f)].filter(Boolean).join(' '));
  const cifras = busca.replace(/[\s+().-]/g, '');
  return llano(busca).split(/\s+/).filter(Boolean).every((p) => pajar.includes(p)) || (/^\d{4,}$/.test(cifras) && f.wa_id.includes(cifras));
}

const MAX_LISTA = 100;
/** Lo que se lee para buscar. Por encima, manda lo más reciente. */
const MAX_LEIDAS = 2000;

/** Las que atiende el equipo y cuántas hay en cada montón. Las órdenes de la administración al bot no son la conversación de un cliente. */
function contar(adminNumber: string): { atendidas: Fila[]; recuento: Record<Monton, number> } {
  const cuantas = (estado: string) => negocioGet<{ n: number }>(`SELECT COUNT(*) AS n FROM whatsapp_conversations WHERE estado = ? AND NOT ${ESPERA_PERSONA} AND wa_id <> ?`, estado, adminNumber)!.n;
  const atendidas = negocioAll<Fila>(`SELECT ${CAMPOS} WHERE ${ESPERA_PERSONA} AND c.wa_id <> ?`, adminNumber);
  const porResponder = atendidas.filter((f) => montonDe(f) === 'por_responder').length;
  return { atendidas, recuento: { por_responder: porResponder, en_espera: atendidas.length - porResponder, asistente: cuantas('bot'), resueltas: cuantas('cerrada') } };
}

/** Solo las cifras, para el panel de Nubimio: los mensajes se leen y se contestan aquí. */
export const recuentoBandeja = (): Record<Monton, number> => contar(leerAjustesWhatsapp().adminNumber).recuento;

/** La lista de un montón, o de todos si se busca algo, y cuántas hay en cada uno. */
export function listaBandeja(q: { monton?: Monton; buscar?: string; etiqueta?: string }, ahora = Date.now()) {
  const a = leerAjustesBandeja();
  const { silencio, adminNumber } = leerAjustesWhatsapp();
  const { atendidas, recuento } = contar(adminNumber);

  const deEstado = (estado: string) =>
    negocioAll<Fila>(`SELECT ${CAMPOS} WHERE c.estado = ? AND NOT ${ESPERA_PERSONA} AND c.wa_id <> ? ORDER BY COALESCE(c.last_message_at, c.created_at) DESC LIMIT ?`, estado, adminNumber, q.buscar || q.etiqueta ? MAX_LEIDAS : MAX_LISTA + 1);
  const filas = [
    ...(!q.monton || q.monton === 'por_responder' || q.monton === 'en_espera' ? atendidas.filter((f) => !q.monton || montonDe(f) === q.monton) : []),
    ...(!q.monton || q.monton === 'asistente' ? deEstado('bot') : []),
    ...(!q.monton || q.monton === 'resueltas' ? deEstado('cerrada') : []),
  ].filter((f) => (!q.buscar || coincide(f, q.buscar)) && (!q.etiqueta || etiquetasDe(f).includes(q.etiqueta)));

  const orden: Record<Monton, number> = { por_responder: 0, en_espera: 1, asistente: 2, resueltas: 3 };
  const conversaciones = filas
    .map((f) => vistaFila(f, a, silencio, ahora))
    .sort(
      (x, y) =>
        orden[x.monton] - orden[y.monton] ||
        // Por responder: primero lo prioritario y después quien más tiempo lleva esperando. El resto, por lo más reciente.
        (x.monton === 'por_responder' ? Number(y.prioritaria) - Number(x.prioritaria) || (x.esperaDesde ?? 0) - (y.esperaDesde ?? 0) : (y.ultimoMensaje ?? 0) - (x.ultimoMensaje ?? 0)),
    );
  return { conversaciones: conversaciones.slice(0, MAX_LISTA), hayMas: conversaciones.length > MAX_LISTA, recuento, etiquetas: etiquetasEnUso() };
}

function etiquetasEnUso(): string[] {
  const filas = negocioAll<{ etiquetas: string }>("SELECT etiquetas FROM whatsapp_bandeja WHERE etiquetas <> '[]'");
  return [...new Set(filas.flatMap(etiquetasDe))].sort((x, y) => x.localeCompare(y, 'es'));
}

interface NotaRow {
  id: string;
  texto: string;
  autor: string;
  created_at: number;
}

export const vistaNota = (n: NotaRow) => ({ id: n.id, texto: n.texto, autor: n.autor, fecha: n.created_at });

/** Lo que espera en la cola o no ha salido: sin esto, quien responde no sabría que su mensaje no llegó. */
function enviosDe(conversacionId: string, desde: number) {
  return negocioAll<{ id: string; tipo: string; texto: string; estado: string; error: string | null; no_antes_de: number; created_at: number }>(
    `SELECT id, tipo, texto, estado, error, no_antes_de, created_at FROM whatsapp_salida
      WHERE conversation_id = ? AND tipo IN ('respuesta', 'recordatorio', 'aviso_cliente') AND estado <> 'enviado' AND created_at >= ? ORDER BY created_at`,
    conversacionId,
    desde,
  ).map((s) => ({
    id: s.id,
    tipo: s.tipo,
    texto: s.texto,
    fecha: s.created_at,
    sale: s.estado === 'pendiente' ? s.no_antes_de : null,
    estado: s.estado !== 'fallido' ? 'enviando' : s.error === 'confirmacion_pendiente' ? 'sin_confirmar' : 'no_enviado',
  }));
}

export function detalleBandeja(id: string, ahora = Date.now()) {
  const f = exigirFila(id);
  return {
    conversacion: vistaFila(f, leerAjustesBandeja(), leerAjustesWhatsapp().silencio, ahora),
    resumen: f.resumen ? { texto: f.resumen, fecha: f.resumen_at } : null,
    envios: enviosDe(f.id, ahora - 7 * DIA),
    // Las de la cuenta que la tiene hoy: un número puede haber sido antes de otra.
    notas: negocioAll<NotaRow>('SELECT id, texto, autor, created_at FROM whatsapp_notas WHERE conversation_id = ? AND workspace_id IS ? ORDER BY created_at', f.id, f.workspace_id).map(vistaNota),
  };
}

/** Quién es: su teléfono y, si es cliente, su ficha. Aparte del detalle porque pregunta a Mailway. */
export async function fichaBandeja(id: string) {
  const f = exigirFila(id);
  return { telefono: sinTelefono(f.wa_id) ?? telefonoLegible(f.wa_id), nombrePerfil: f.nombre_perfil, desde: f.created_at, cuentaId: f.workspace_id, ficha: f.workspace_id ? await fichaComun(f.workspace_id) : null };
}

// ---------- acciones de una persona ----------

export function marcarLeida(id: string, leida: boolean, ahora = Date.now()): void {
  exigirFila(id);
  anotar(id, { leida_at: leida ? ahora : 0 });
}

/** «resuelta» la cierra, «asistente» la devuelve al bot y «persona» la atiende el equipo (también si estaba cerrada). */
export function cambiarEstado(id: string, a: 'resuelta' | 'asistente' | 'persona', ahora = Date.now()): void {
  transaction(() => {
    const f = exigirFila(id);
    if (a === 'resuelta') return resolver(f, 'persona', ahora);
    if (a === 'asistente') {
      cerrarConversacion(id, 'bot', ahora);
      anotar(id, { mantener_abierta: 0 });
      return;
    }
    if (f.estado === 'persona') return;
    // Sin cuenta, la lleva una persona hasta que se devuelva al asistente (`registrarEntrada`).
    negocioRun("UPDATE whatsapp_conversations SET estado = 'persona', derivada_at = ?, persona_fija = CASE WHEN workspace_id IS NULL THEN 1 ELSE persona_fija END, updated_at = ? WHERE id = ?", ahora, ahora, id);
  });
}

export function mantenerAbierta(id: string, activa: boolean): void {
  const f = exigirFila(id);
  if (f.estado !== 'persona') throw new WhatsappError(409, 'no_atendida', 'Solo se puede mantener abierta una conversación que atiende el equipo.');
  transaction(() => {
    anotar(id, { mantener_abierta: activa ? 1 : 0 });
    // Tampoco vuelve al asistente por falta de mensajes. Sin cuenta ya la lleva siempre una persona.
    negocioRun('UPDATE whatsapp_conversations SET persona_fija = ? WHERE id = ? AND workspace_id IS NOT NULL', activa ? 1 : 0, id);
  });
}

export const etiquetasSchema = z
  .array(z.string().trim().min(1).max(30, 'Una etiqueta no puede pasar de 30 caracteres.').regex(/^[^\n\r\t]+$/, 'La etiqueta no es válida.'))
  .max(MAX_ETIQUETAS, `Una conversación admite ${MAX_ETIQUETAS} etiquetas como máximo.`);

export function guardarEtiquetas(id: string, etiquetas: string[]): string[] {
  exigirFila(id);
  // «Urgente» y «urgente» son la misma: se queda como estaba escrita la primera vez.
  const escritas = new Map(etiquetasEnUso().map((e) => [llano(e), e]));
  for (const e of etiquetas) if (!escritas.has(llano(e))) escritas.set(llano(e), e);
  const limpias = [...new Set(etiquetas.map((e) => escritas.get(llano(e))!))];
  anotar(id, { etiquetas: JSON.stringify(limpias) });
  return limpias;
}

export function crearNota(id: string, texto: string, autor: string, ahora = Date.now()) {
  const { workspace_id } = exigirFila(id);
  const nota: NotaRow = { id: newId('wan'), texto: retirarDatos(texto), autor, created_at: ahora };
  negocioRun('INSERT INTO whatsapp_notas (id, conversation_id, workspace_id, texto, autor, created_at) VALUES (?, ?, ?, ?, ?, ?)', nota.id, id, workspace_id, nota.texto, nota.autor, nota.created_at);
  return vistaNota(nota);
}

export function borrarNota(id: string, notaId: string): void {
  if (negocioRun('DELETE FROM whatsapp_notas WHERE id = ? AND conversation_id = ?', notaId, id) !== 1) throw new WhatsappError(404, 'no_encontrado', 'La nota no existe.');
}

// ---------- escribir primero ----------

const INTENTO_NUEVO = 'mensaje_nuevo';
const quedanHoy = (ahora: number): number => Math.max(0, MENSAJES_NUEVOS_AL_DIA - contarIntentos(INTENTO_NUEVO, 'todos', ahora - DIA));

/** Por qué no se le puede escribir primero; null si se puede. */
function impedimento(f: Fila, ahora: number): string | null {
  if (noEscribirle(f, ahora)) return 'Ha pedido que no se le escriba.';
  if (!avisosDelNumero(f.wa_id)) return 'No ha aceptado recibir avisos por WhatsApp.';
  if (contarIntentos(INTENTO_NUEVO, f.id, ahora - DIA) >= MENSAJES_NUEVOS_POR_CLIENTE) return `Ya ha recibido ${MENSAJES_NUEVOS_POR_CLIENTE} mensajes nuevos en las últimas 24 horas.`;
  return null;
}

/** Clientes con conversación, puedan o no recibir un mensaje: el motivo se enseña al lado. */
export function destinatarios(buscar: string, ahora = Date.now()) {
  const filas = negocioAll<Fila>(`SELECT ${CAMPOS} WHERE c.workspace_id IS NOT NULL ORDER BY COALESCE(c.last_message_at, c.created_at) DESC LIMIT ?`, MAX_LEIDAS).filter((f) => !esNumeroAdmin(f.wa_id) && (!buscar || coincide(f, buscar)));
  return {
    destinatarios: filas.slice(0, 20).map((f) => ({ ...vistaConversacion(f), impedimento: impedimento(f, ahora) })),
    plantillas: CLAVES_PLANTILLA.map((clave) => ({ clave, titulo: PLANTILLAS_MENSAJE[clave].titulo, texto: textoPlantilla(clave, '[nombre del negocio]') })),
    quedanHoy: quedanHoy(ahora),
  };
}

/** Escribe primero a un cliente. `envio` es el identificador del formulario: repetido, no sale otra vez. */
export function escribirPrimero(m: { conversacionId: string; plantilla: PlantillaMensaje; envio: string }, ahora = Date.now()): { sale: number; repetido: boolean } {
  return transaction(() => {
    const f = exigirFila(m.conversacionId);
    const clave = `nuevo:${m.envio}`;
    const ya = negocioGet<{ no_antes_de: number; conversation_id: string }>('SELECT no_antes_de, conversation_id FROM whatsapp_salida WHERE dedupe_key = ?', clave);
    if (ya) {
      if (ya.conversation_id !== f.id) throw new WhatsappError(409, 'envio_ya_hecho', 'Este envío ya se ha utilizado para otra conversación.');
      return { sale: ya.no_antes_de, repetido: true };
    }
    if (!leerAjustesWhatsapp().activo) throw new WhatsappError(409, 'whatsapp_apagado', 'El WhatsApp no está activo.');
    const no = impedimento(f, ahora);
    if (no) throw new WhatsappError(409, 'sin_permiso', no);
    if (!enVentana(f, ahora)) exigirPlantilla(PLANTILLAS_MENSAJE[m.plantilla].nombre);
    if (quedanHoy(ahora) === 0) throw new WhatsappError(429, 'tope_mensajes', `Se ha alcanzado el máximo de ${MENSAJES_NUEVOS_AL_DIA} mensajes nuevos al día.`);
    registrarIntento(INTENTO_NUEVO, 'todos', ahora);
    registrarIntento(INTENTO_NUEVO, f.id, ahora);
    encolarSalida({ waId: f.wa_id, texto: textoPlantilla(m.plantilla, getWorkspace(f.workspace_id!)?.name || 'tu negocio'), tipo: 'aviso_cliente', conversationId: f.id }, clave, ahora);
    // Lo que conteste lo atiende el equipo, que es quien ha escrito, aunque tarde.
    if (f.estado !== 'persona') negocioRun("UPDATE whatsapp_conversations SET estado = 'persona', motivo = NULL, derivada_at = NULL, persona_fija = 1, updated_at = ? WHERE id = ?", ahora, f.id);
    anotar(f.id, { atendida_at: ahora });
    return { sale: finDelSilencio(ahora, leerAjustesWhatsapp().silencio), repetido: false };
  });
}

// ---------- resumen y tema ----------

export const TEMAS = ['Web', 'Correo', 'Dominio', 'Factura', 'Presupuesto', 'Cambio', 'Otro'] as const;

/** Con los ajustes activados y nada reservado (Legal): ni a quien ha dicho que no. */
const admiteResumen = (f: Fila, ahora: number): boolean => !esPrioritaria(f, ahora) && !reservaDe(f, ahora).motivo && !noEscribirle(f, ahora);
const hayResumenes = (): boolean => leerAjustesBandeja().resumenAutomatico && leerAjustesWhatsapp().activo;

/** La conversación que acaba de pasar a una persona, si se puede resumir ya. */
export function paraResumirAhora(id: string, ahora = Date.now()): ConversacionRow | null {
  const f = hayResumenes() ? filaDe(id) : undefined;
  return f && f.estado === 'persona' && f.workspace_id && admiteResumen(f, ahora) ? f : null;
}

/** Conversaciones por responder cuyo resumen falta o se ha quedado antiguo. Nunca lo reservado. */
export function pendientesDeResumen(limite: number, ahora = Date.now()): ConversacionRow[] {
  if (!hayResumenes()) return [];
  return negocioAll<Fila>(`SELECT ${CAMPOS} WHERE c.estado = 'persona' AND c.workspace_id IS NOT NULL AND c.last_inbound_at > COALESCE(b.resumen_at, 0) AND c.last_inbound_at < ? ORDER BY c.last_inbound_at LIMIT 50`, ahora - MIN)
    .filter((f) => montonDe(f) === 'por_responder' && admiteResumen(f, ahora))
    .slice(0, limite);
}

/** `resumen` nulo: no se ha podido hacer. La fecha se anota igual, para no repetirlo hasta que vuelva a escribir. Si mientras tanto ha cambiado de cuenta, no se guarda. */
export function guardarResumen(c: ConversacionRow, r: { resumen: string; tema: (typeof TEMAS)[number] } | null, ahora = Date.now()): void {
  if (getConversacion(c.id)?.workspace_id === c.workspace_id) anotar(c.id, { resumen: r?.resumen ?? null, tema: r?.tema ?? null, resumen_at: ahora });
}
