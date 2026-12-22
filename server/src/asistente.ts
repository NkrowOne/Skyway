/**
 * Conversaciones del asistente con IA de la web de un cliente: recuento, máximo
 * del mes, avisos y conversaciones adicionales.
 *
 * Las reglas son las de la cláusula de uso del asistente (Legal, 22-12-2026) y la
 * ficha de Finanzas; no se cambian aquí sin que cambien allí:
 *
 * - Una conversación son los mensajes de una visita si el asistente contesta al
 *   menos una vez. Termina tras 30 minutos sin mensajes. Con más de 20 mensajes
 *   vale por dos, y nunca por más.
 * - No se cuentan las pruebas, los errores ni el uso bloqueado por abuso.
 * - Hay un máximo al mes, que elige el cliente. De partida es lo incluido: así no
 *   se cobra ninguna adicional si no lo ha pedido. El recuento nunca lo pasa.
 * - Si el aviso del 80 % de su máximo no sale, las adicionales de ese mes no se cobran.
 *
 * La web pregunta antes de contestar (`registrarMensaje`) y dice después qué pasó
 * (`registrarRespuesta`). Lo que no se confirma no se cuenta. El consumo de tokens
 * sigue su propio camino (`aigateway.ts`) y va incluido: por eso el asistente
 * exige la IA del proyecto marcada como incluida, o se cobraría dos veces.
 *
 * Apagado de fábrica (`ajusteAsistente`): sin activarlo no se da de alta ningún
 * asistente, no se elige un máximo mayor, no sale ningún aviso y no se cobra nada.
 */
import crypto from 'crypto';
import { fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { brandName, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { getBillingProfile } from './company';
import { mailReady } from './correo';
import { createPendingCharge, getProject, getProjectAiKey, getSetting, getWorkspace, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, setSetting, transaction } from './db';
import type { ProjectRow } from './types';

/** Lo que incluye la cuota y lo que cuesta cada adicional, sin IVA (tarifa de Nubimio, `docs/PRECIOS.md`). */
export const INCLUIDAS = 1000;
export const PRECIO_ADICIONAL_CENTS = 5;
/** Máximos que se pueden elegir, en veces lo incluido: 1.000, 2.000 o 3.000. */
const MULTIPLOS_TOPE = [1, 2, 3] as const;

export const MENSAJES_POR_CONVERSACION = 20;
export const PAUSA_MS = 30 * 60_000;
/** Los identificadores de las conversaciones se borran a los 30 días (Legal). */
const DIAS_CONVERSACION = 30;
const DIA_MS = 86_400_000;
const REINTENTO_AVISO_MS = 3_600_000;
const AJUSTE = 'asistente:activo';

export type Resultado = 'ok' | 'error' | 'abuso';
type Motivo = 'prueba' | 'error' | 'abuso' | 'tope';
type Clase = 'incluidas80' | 'incluidas100' | 'tope80';

export interface AsistenteRow {
  project_id: string;
  workspace_id: string;
  nombre: string;
  activo: number;
  incluidas: number;
  precio_cents: number;
  tope: number;
  activado_at: number;
}

interface ConversacionRow {
  id: string;
  project_id: string;
  workspace_id: string;
  ultimo_at: number;
  pendiente: string | null;
  respuestas: number;
  unidades: number;
  prueba: number;
  motivo: Motivo | null;
  anotada: number;
}

interface DiaRow {
  dia: string;
  contadas: number;
  dobles: number;
  sin_respuesta: number;
  errores: number;
  pruebas: number;
  abusos: number;
  sobre_tope: number;
}

interface MesRow {
  mes: string;
  contadas: number;
  incluidas: number;
  tope: number;
  precio_cents: number;
  adicionales: number;
  cobradas: number;
  motivo_sin_cobro: 'apagado' | 'sin_aviso' | 'sin_cuenta' | null;
}

/** Error de una acción sobre el asistente, con el estado HTTP y un código estable. */
export class AsistenteError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

// ---------- interruptor ----------

export const asistenteEncendido = (): boolean => getSetting(AJUSTE) === '1';

export function encenderAsistente(activo: boolean): void {
  setSetting(AJUSTE, activo ? '1' : null);
}

// ---------- fechas: día y mes naturales de Madrid, sea cual sea la zona del servidor ----------

const DIA_MADRID = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' });

export const diaDe = (ms: number): string => DIA_MADRID.format(ms);
export const mesDe = (ms: number): string => diaDe(ms).slice(0, 7);

function mesSiguiente(mes: string): string {
  const [a, m] = mes.split('-').map(Number);
  return m === 12 ? `${a + 1}-01` : `${a}-${String(m + 1).padStart(2, '0')}`;
}

/** «enero de 2027». A mediodía del día 1: en ninguna zona cambia de mes. */
function nombreMes(mes: string): string {
  return new Intl.DateTimeFormat('es-ES', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${mes}-01T12:00:00Z`));
}

/** «1 de febrero»: cuándo vuelve a contestar. */
function primerDiaSiguiente(mes: string): string {
  return new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${mesSiguiente(mes)}-01T12:00:00Z`));
}

// ---------- lecturas ----------

function getAsistente(projectId: string, workspaceId: string): AsistenteRow | undefined {
  return negocioGet<AsistenteRow>('SELECT * FROM asistentes WHERE project_id = ? AND workspace_id = ?', projectId, workspaceId);
}

export function asistentesDeCuenta(workspaceId: string): AsistenteRow[] {
  return negocioAll<AsistenteRow>('SELECT * FROM asistentes WHERE workspace_id = ? ORDER BY activado_at ASC', workspaceId);
}

/** Con un asistente activo, la IA del proyecto tiene que seguir incluida: cobrarla aparte sería cobrar dos veces. */
export function tieneAsistenteActivo(projectId: string): boolean {
  return !!negocioGet('SELECT 1 FROM asistentes WHERE project_id = ? AND activo = 1', projectId);
}

function contadasEn(a: Pick<AsistenteRow, 'project_id' | 'workspace_id'>, mes: string): number {
  return negocioGet<{ n: number }>(
    'SELECT COALESCE(SUM(contadas), 0) AS n FROM asistente_dias WHERE project_id = ? AND workspace_id = ? AND dia >= ? AND dia < ?',
    a.project_id,
    a.workspace_id,
    `${mes}-01`,
    `${mesSiguiente(mes)}-01`,
  )!.n;
}

/** El máximo que regía al acabar el mes: si se cambia antes del cierre, no afecta a lo ya consumido. */
function topeAlAcabar(a: AsistenteRow, mes: string): number {
  // El cierre corre como mucho unas horas después de medianoche en Madrid; se compara por mes natural.
  const cambios = negocioAll<{ nuevo: number; at: number }>(
    'SELECT nuevo, at FROM asistente_topes WHERE project_id = ? AND workspace_id = ? ORDER BY at DESC, id DESC',
    a.project_id,
    a.workspace_id,
  );
  return cambios.find((c) => mesDe(c.at) <= mes)?.nuevo ?? a.tope;
}

// ---------- alta, baja y máximo ----------

function anotarTope(a: AsistenteRow, anterior: number | null, origen: 'cliente' | 'administracion', userId: string | null, ahora: number): void {
  negocioRun(
    'INSERT INTO asistente_topes (project_id, workspace_id, anterior, nuevo, origen, user_id, at, contadas, max_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    a.project_id,
    a.workspace_id,
    anterior,
    a.tope,
    origen,
    userId,
    ahora,
    contadasEn(a, mesDe(ahora)),
    (a.tope - a.incluidas) * a.precio_cents,
  );
}

/** Activa el recuento en un proyecto. Repetirlo sobre uno activo no cambia nada. */
export function activarAsistente(project: ProjectRow, userId: string | null, ahora = Date.now()): AsistenteRow {
  if (!asistenteEncendido()) throw new AsistenteError(409, 'assistant_off', 'El servicio de asistente con IA está desactivado en Skyway.');
  if (!project.workspace_id) throw new AsistenteError(409, 'no_workspace', 'El proyecto no pertenece a ninguna cuenta de cliente.');
  if (!getProjectAiKey(project.id)?.incluida) {
    throw new AsistenteError(409, 'ai_not_included', 'Activa antes la IA del proyecto y márcala como incluida en el servicio. Si no, el cliente pagaría dos veces el mismo uso.');
  }
  const previo = getAsistente(project.id, project.workspace_id);
  if (previo?.activo) return previo;
  return transaction(() => {
    if (previo) {
      // Vuelve con lo que tenía: el máximo ya lo eligió el cliente.
      negocioRun('UPDATE asistentes SET activo = 1, nombre = ? WHERE project_id = ? AND workspace_id = ?', project.name, previo.project_id, previo.workspace_id);
    } else {
      negocioRun(
        'INSERT INTO asistentes (project_id, workspace_id, nombre, incluidas, precio_cents, tope, activado_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        project.id,
        project.workspace_id,
        project.name,
        INCLUIDAS,
        PRECIO_ADICIONAL_CENTS,
        INCLUIDAS,
        ahora,
      );
    }
    const a = getAsistente(project.id, project.workspace_id!)!;
    if (!previo) anotarTope(a, null, 'administracion', userId, ahora);
    return a;
  });
}

/** Deja de contestar desde el siguiente mensaje. Lo ya contado se cierra y se cobra igual al acabar el mes. */
export function desactivarAsistente(projectId: string, workspaceId: string): boolean {
  return negocioRun('UPDATE asistentes SET activo = 0 WHERE project_id = ? AND workspace_id = ? AND activo = 1', projectId, workspaceId) > 0;
}

/** Máximos que se pueden elegir, con lo más que se puede pagar al mes por cada uno (sin IVA). */
export function topesDe(a: AsistenteRow): { conversaciones: number; maxCents: number }[] {
  return MULTIPLOS_TOPE.map((n) => ({ conversaciones: a.incluidas * n, maxCents: a.incluidas * (n - 1) * a.precio_cents }));
}

/** Cambia el máximo del mes. Devuelve el anterior. */
export function cambiarTope(projectId: string, workspaceId: string, tope: number, origen: 'cliente' | 'administracion', userId: string | null, ahora = Date.now()): number {
  const a = getAsistente(projectId, workspaceId);
  if (!a?.activo) throw new AsistenteError(404, 'assistant_not_found', 'El asistente no existe o no está activo.');
  if (!topesDe(a).some((t) => t.conversaciones === tope)) throw new AsistenteError(400, 'invalid_limit', 'Elige uno de los máximos disponibles.');
  if (tope > a.tope && !asistenteEncendido()) throw new AsistenteError(409, 'assistant_off', 'Ahora no se puede aumentar el máximo de conversaciones.');
  if (tope === a.tope) return tope;
  transaction(() => {
    negocioRun('UPDATE asistentes SET tope = ? WHERE project_id = ? AND workspace_id = ?', tope, projectId, workspaceId);
    anotarTope({ ...a, tope }, a.tope, origen, userId, ahora);
  });
  // Bajar el máximo se confirma por correo (Legal, 22-12-2026). Que no salga no impide el cobro.
  if (tope < a.tope && asistenteEncendido()) void confirmarBajada({ ...a, tope }, a.tope, ahora);
  return a.tope;
}

// ---------- recuento ----------

const COLUMNA: Record<Motivo | 'sin_respuesta', keyof Omit<DiaRow, 'dia'>> = {
  prueba: 'pruebas',
  error: 'errores',
  abuso: 'abusos',
  tope: 'sobre_tope',
  sin_respuesta: 'sin_respuesta',
};

function sumarDia(c: Pick<ConversacionRow, 'project_id' | 'workspace_id'>, ms: number, columna: keyof Omit<DiaRow, 'dia'>): void {
  // `columna` sale siempre de las constantes de este fichero, nunca de la petición.
  negocioRun(
    `INSERT INTO asistente_dias (project_id, workspace_id, dia, ${columna}) VALUES (?, ?, ?, 1)
     ON CONFLICT (project_id, workspace_id, dia) DO UPDATE SET ${columna} = ${columna} + 1`,
    c.project_id,
    c.workspace_id,
    diaDe(ms),
  );
}

export type Permiso =
  | { responder: true; conversacion: string; mensaje: string }
  | { responder: false; motivo: 'inactivo' | 'tope' | 'abuso' };

/**
 * La persona ha escrito: ¿contesta el asistente? Sin conversación, o con una ya
 * terminada o de otra web, empieza otra. Al llegar al máximo no empiezan
 * conversaciones nuevas; las que ya han recibido una respuesta terminan sin coste
 * añadido (condición de uso del asistente).
 */
export function registrarMensaje(p: { projectId: string; workspaceId: string; conversacion?: string | null; prueba?: boolean }, ahora = Date.now()): Permiso {
  return transaction((): Permiso => {
    const a = getAsistente(p.projectId, p.workspaceId);
    if (!a?.activo) return { responder: false, motivo: 'inactivo' };
    const previa = p.conversacion
      ? negocioGet<ConversacionRow>(
          'SELECT * FROM asistente_conversaciones WHERE id = ? AND project_id = ? AND workspace_id = ? AND ultimo_at > ?',
          p.conversacion,
          a.project_id,
          a.workspace_id,
          ahora - PAUSA_MS,
        )
      : undefined;
    if (previa?.motivo === 'abuso') return { responder: false, motivo: 'abuso' };
    const prueba = previa ? !!previa.prueba : !!p.prueba;
    const empezada = !!previa && previa.respuestas > 0;
    if (!prueba && !empezada && contadasEn(a, mesDe(ahora)) >= a.tope) return { responder: false, motivo: 'tope' };
    const mensaje = crypto.randomUUID();
    if (previa) {
      negocioRun('UPDATE asistente_conversaciones SET pendiente = ?, ultimo_at = ? WHERE id = ?', mensaje, ahora, previa.id);
      return { responder: true, conversacion: previa.id, mensaje };
    }
    const id = crypto.randomUUID();
    negocioRun(
      'INSERT INTO asistente_conversaciones (id, project_id, workspace_id, ultimo_at, pendiente, prueba, motivo) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      a.project_id,
      a.workspace_id,
      ahora,
      mensaje,
      prueba ? 1 : 0,
      prueba ? 'prueba' : null,
    );
    return { responder: true, conversacion: id, mensaje };
  });
}

/**
 * Qué ha pasado con ese mensaje. Solo cuenta el que se contestó, y una vez: el
 * aviso repetido, o el de un mensaje al que siguió otro, no cambia nada.
 * Devuelve si era el que se esperaba.
 */
export function registrarRespuesta(p: { projectId: string; workspaceId: string; conversacion: string; mensaje: string; resultado: Resultado }, ahora = Date.now()): boolean {
  return transaction(() => {
    const c = negocioGet<ConversacionRow>(
      'SELECT * FROM asistente_conversaciones WHERE id = ? AND project_id = ? AND workspace_id = ? AND pendiente = ?',
      p.conversacion,
      p.projectId,
      p.workspaceId,
      p.mensaje,
    );
    const a = getAsistente(p.projectId, p.workspaceId);
    if (!c || !a) return false;
    c.pendiente = null;
    c.ultimo_at = ahora;
    if (p.resultado === 'abuso') c.motivo = 'abuso';
    else if (p.resultado === 'error') c.motivo ??= 'error';
    else {
      c.respuestas += 1;
      // Solo en el mensaje 21: si entonces no se contó por estar en el máximo, ya no se cuenta después.
      const larga = c.unidades === 1 && c.respuestas === MENSAJES_POR_CONVERSACION + 1;
      if (!c.prueba && ((c.unidades === 0 && c.motivo !== 'tope') || larga)) {
        // Varias visitas a la vez pueden pasar el control de entrada con una sola
        // plaza libre: aquí se decide, y lo que pasa del máximo no se cuenta.
        if (contadasEn(a, mesDe(ahora)) >= a.tope) {
          if (!larga) c.motivo = 'tope';
        } else {
          c.unidades += 1;
          c.motivo = null;
          sumarDia(c, ahora, 'contadas');
          if (larga) sumarDia(c, ahora, 'dobles');
          // Si el recuento ya la había dado por no contada, la pausa la habría cerrado: aquí nunca está anotada dos veces.
          c.anotada = 1;
        }
      }
    }
    negocioRun(
      'UPDATE asistente_conversaciones SET pendiente = NULL, ultimo_at = ?, respuestas = ?, unidades = ?, motivo = ?, anotada = ? WHERE id = ?',
      c.ultimo_at,
      c.respuestas,
      c.unidades,
      c.motivo,
      c.anotada,
      c.id,
    );
    return true;
  });
}

/** Apunta en su día las conversaciones terminadas que no se cuentan, con el motivo, y borra las de más de 30 días. */
export function repasarConversaciones(ahora = Date.now()): void {
  transaction(() => {
    const sinAnotar = negocioAll<ConversacionRow>('SELECT * FROM asistente_conversaciones WHERE anotada = 0 AND ultimo_at <= ?', ahora - PAUSA_MS);
    for (const c of sinAnotar) {
      sumarDia(c, c.ultimo_at, COLUMNA[c.motivo ?? 'sin_respuesta']);
      negocioRun('UPDATE asistente_conversaciones SET anotada = 1, pendiente = NULL WHERE id = ?', c.id);
    }
    negocioRun('DELETE FROM asistente_conversaciones WHERE ultimo_at < ?', ahora - DIAS_CONVERSACION * DIA_MS);
  });
}

// ---------- avisos ----------

/** Lo que hay que haber avisado con esos máximos. El del máximo sobra si es lo incluido: diría lo mismo. */
function umbrales(incluidas: number, tope: number): { clase: Clase; umbral: number }[] {
  return [
    { clase: 'incluidas80', umbral: Math.ceil(incluidas * 0.8) },
    { clase: 'incluidas100', umbral: incluidas },
    ...(tope > incluidas ? [{ clase: 'tope80' as const, umbral: Math.ceil(tope * 0.8) }] : []),
  ];
}

const num = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const euros = (cents: number): string => `${num(Math.floor(cents / 100))},${String(cents % 100).padStart(2, '0')} €`;

/** Texto de cada aviso. Pura, para probarla sin correo. */
export function textoAvisoAsistente(a: Pick<AsistenteRow, 'nombre' | 'incluidas' | 'tope' | 'precio_cents'>, clase: Clase, contadas: number, mes: string, marca: string) {
  const conAdicionales = a.tope > a.incluidas;
  const reinicio = primerDiaSiguiente(mes);
  const precio = `${euros(a.precio_cents)} + IVA`;
  const details = [
    { label: 'Página web', value: a.nombre },
    { label: 'Mes', value: nombreMes(mes) },
    { label: 'Conversaciones', value: num(contadas) },
    { label: 'Incluidas en la cuota', value: num(a.incluidas) },
    { label: 'Máximo elegido', value: num(a.tope) },
  ];
  const alLlegar = `Al llegar a tu máximo de ${num(a.tope)}, el asistente dejará de contestar hasta el ${reinicio} y mostrará el contacto de tu negocio.`;
  if (clase === 'incluidas80') {
    return {
      subject: `Asistente con IA: 80 % de las conversaciones incluidas · ${marca}`,
      preheader: 'Tu asistente ha usado el 80 % de las conversaciones incluidas este mes.',
      heading: 'Tu asistente ha usado el 80 % de las conversaciones incluidas',
      paragraphs: conAdicionales
        ? [`Tu cuota incluye ${num(a.incluidas)} conversaciones al mes. A partir de ahí, cada conversación adicional cuesta ${precio}, hasta tu máximo de ${num(a.tope)} al mes.`]
        : [alLlegar, 'No se cobrará ninguna conversación adicional. Si quieres que siga contestando, elige un máximo mayor en tu Área de clientes.'],
      details,
    };
  }
  if (clase === 'incluidas100') {
    return {
      subject: `Asistente con IA: has usado las conversaciones incluidas · ${marca}`,
      preheader: 'Tu asistente ha usado todas las conversaciones incluidas este mes.',
      heading: 'Tu asistente ha usado todas las conversaciones incluidas',
      paragraphs: conAdicionales
        ? [`Desde ahora, cada conversación adicional cuesta ${precio} y se cobra en la factura del mes siguiente. ${alLlegar}`]
        : [
            `El asistente deja de atender conversaciones nuevas hasta el ${reinicio} y muestra el contacto de tu negocio. No se cobra ninguna conversación adicional.`,
            `Si quieres que vuelva a contestar antes, elige un máximo mayor en tu Área de clientes. Cada conversación adicional cuesta ${precio}.`,
          ],
      details,
    };
  }
  return {
    subject: `Asistente con IA: 80 % de tu máximo del mes · ${marca}`,
    preheader: 'Tu asistente ha llegado al 80 % del máximo de conversaciones que elegiste.',
    heading: 'Tu asistente ha llegado al 80 % de tu máximo',
    paragraphs: [`${alLlegar} Puedes cambiar el máximo cuando quieras en tu Área de clientes.`],
    details: [...details, { label: 'Coste adicional máximo', value: `${euros((a.tope - a.incluidas) * a.precio_cents)} + IVA` }],
  };
}

async function enviarAviso(a: AsistenteRow, clase: Clase, umbral: number, contadas: number, mes: string, intento: number): Promise<boolean> {
  const ws = getWorkspace(a.workspace_id);
  if (!ws) return false;
  const dedupeKey = `asistente:${a.project_id}:${a.workspace_id}:aviso`;
  const fallo = (detalle: string): false => {
    fireWorkspaceAlert({
      severity: 'warning',
      workspaceId: ws.id,
      type: 'portal_assistant_notice_failed',
      title: `No se pudo avisar a ${ws.name} del uso de su asistente`,
      message: detalle.slice(0, 300),
      explanation: 'Se reintenta cada hora. Si el aviso del 80 % de su máximo no sale antes de que acabe el mes, las conversaciones adicionales de ese mes no se cobran.',
      dedupeKey,
      quiet: true,
    });
    return false;
  };
  try {
    if (!mailReady()) return fallo('No hay correo saliente configurado.');
    const destino = ws.billing_email?.trim();
    if (!destino) return fallo('La cuenta no tiene correo de facturación.');
    const base = portalPublicUrl();
    const { paragraphs, ...texto } = textoAvisoAsistente(a, clase, contadas, mes, brandName());
    const r = await sendBrandMail({
      ...texto,
      to: destino,
      kind: 'assistant_usage',
      workspaceId: ws.id,
      label: 'Asistente con IA',
      paragraphs: [saludoCorreo(ws.contact_name || ws.name), ...paragraphs],
      action: base ? { label: 'Ver el uso del asistente', url: `${base}/clientes/asistente` } : undefined,
      idempotencyKey: `asistente:${a.project_id}:${a.workspace_id}:${mes}:${clase}:${umbral}:${intento}`,
    });
    if (!r.ok) return fallo(r.error);
    auditSystem('assistant_notice_sent', `${a.nombre} · ${clase} (${num(umbral)}) · ${mes}`, { type: 'workspace', id: ws.id });
    resolveAlertsByDedupe(dedupeKey);
    return true;
  } catch (err) {
    return fallo(err instanceof Error ? err.message : 'error desconocido');
  }
}

/** Texto de la confirmación al bajar el máximo. Pura, para probarla sin correo. */
export function textoBajadaDeTope(a: Pick<AsistenteRow, 'nombre' | 'incluidas' | 'tope' | 'precio_cents'>, anterior: number, contadas: number, mes: string, marca: string) {
  const adicionales = Math.max(0, contadas - a.incluidas);
  return {
    subject: `Asistente con IA: nuevo máximo de conversaciones · ${marca}`,
    preheader: `El máximo de tu asistente es ahora de ${num(a.tope)} conversaciones al mes.`,
    heading: 'Tu asistente tiene un máximo nuevo',
    paragraphs: [
      `El asistente atenderá como máximo ${num(a.tope)} conversaciones al mes. El cambio ya se ha aplicado y no afecta a las conversaciones ya atendidas.`,
      ...(contadas >= a.tope ? [`Este mes ya ha llegado a ese máximo: no atenderá conversaciones nuevas hasta el ${primerDiaSiguiente(mes)}.`] : []),
    ],
    details: [
      { label: 'Página web', value: a.nombre },
      { label: 'Máximo anterior', value: num(anterior) },
      { label: 'Máximo nuevo', value: num(a.tope) },
      { label: `Conversaciones de ${nombreMes(mes)}`, value: num(contadas) },
      ...(adicionales > 0 ? [{ label: 'Coste adicional de este mes', value: `${euros(adicionales * a.precio_cents)} + IVA` }] : []),
      { label: 'Coste adicional máximo al mes', value: `${euros((a.tope - a.incluidas) * a.precio_cents)} + IVA` },
    ],
  };
}

async function confirmarBajada(a: AsistenteRow, anterior: number, ahora: number): Promise<void> {
  const ws = getWorkspace(a.workspace_id);
  const destino = ws?.billing_email?.trim();
  if (!ws || !destino || !mailReady()) return;
  const mes = mesDe(ahora);
  try {
    const base = portalPublicUrl();
    const { paragraphs, ...texto } = textoBajadaDeTope(a, anterior, contadasEn(a, mes), mes, brandName());
    // Si no sale, queda en el registro de correos de la cuenta, con su motivo.
    await sendBrandMail({
      ...texto,
      to: destino,
      kind: 'assistant_usage',
      workspaceId: ws.id,
      label: 'Asistente con IA',
      paragraphs: [saludoCorreo(ws.contact_name || ws.name), ...paragraphs],
      action: base ? { label: 'Ver el uso del asistente', url: `${base}/clientes/asistente` } : undefined,
      idempotencyKey: `asistente:${a.project_id}:${a.workspace_id}:maximo:${ahora}`,
    });
  } catch (err) {
    auditSystem('assistant_notice_failed', `${a.nombre}: ${(err instanceof Error ? err.message : 'error desconocido').slice(0, 200)}`, { type: 'workspace', id: ws.id });
  }
}

/** Envía los avisos que tocan y aún no han salido. El intento se guarda antes, para no repetirlo si se reinicia. */
export async function avisosAsistente(ahora = Date.now()): Promise<void> {
  if (!asistenteEncendido()) return;
  const mes = mesDe(ahora);
  const conUso = negocioAll<AsistenteRow & { contadas: number }>(
    `SELECT a.*, SUM(d.contadas) AS contadas FROM asistentes a
       JOIN asistente_dias d ON d.project_id = a.project_id AND d.workspace_id = a.workspace_id AND d.dia >= ? AND d.dia < ?
      WHERE a.activo = 1 GROUP BY a.project_id, a.workspace_id`,
    `${mes}-01`,
    `${mesSiguiente(mes)}-01`,
  );
  for (const a of conUso) {
    for (const { clase, umbral } of umbrales(a.incluidas, a.tope)) {
      if (a.contadas < umbral) continue;
      const clave = [a.project_id, a.workspace_id, mes, clase, umbral] as const;
      const reservado = negocioRun(
        `INSERT INTO asistente_avisos (project_id, workspace_id, mes, clase, umbral, intento_en) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, workspace_id, mes, clase, umbral) DO UPDATE SET intento_en = excluded.intento_en
           WHERE enviado_en IS NULL AND intento_en <= ?`,
        ...clave,
        ahora,
        ahora - REINTENTO_AVISO_MS,
      );
      if (reservado === 0) continue;
      if (await enviarAviso(a, clase, umbral, a.contadas, mes, ahora)) {
        negocioRun(
          'UPDATE asistente_avisos SET enviado_en = ? WHERE project_id = ? AND workspace_id = ? AND mes = ? AND clase = ? AND umbral = ?',
          ahora,
          ...clave,
        );
      }
    }
  }
}

// ---------- cierre del mes ----------

/**
 * Cierra los meses acabados: guarda lo contado y deja las adicionales como un cargo
 * pendiente, que entra en la siguiente factura de la cuenta. Va antes de generar
 * las facturas del ciclo. Idempotente: un mes cerrado no se vuelve a cobrar.
 */
export function cerrarMeses(ahora = Date.now()): number {
  const actual = mesDe(ahora);
  const abiertos = negocioAll<AsistenteRow & { mes: string; contadas: number }>(
    `SELECT a.*, substr(d.dia, 1, 7) AS mes, SUM(d.contadas) AS contadas
       FROM asistente_dias d JOIN asistentes a ON a.project_id = d.project_id AND a.workspace_id = d.workspace_id
      WHERE d.dia >= ? AND d.dia < ?
        AND NOT EXISTS (SELECT 1 FROM asistente_meses m WHERE m.project_id = d.project_id AND m.workspace_id = d.workspace_id AND m.mes = substr(d.dia, 1, 7))
      GROUP BY d.project_id, d.workspace_id, mes ORDER BY mes`,
    // Un año atrás basta aunque el servidor haya estado parado, y evita leer seis años en cada repaso.
    diaDe(ahora - 366 * DIA_MS),
    `${actual}-01`,
  );
  for (const m of abiertos) {
    transaction(() => {
      const tope = topeAlAcabar(m, m.mes);
      const adicionales = Math.max(0, m.contadas - m.incluidas);
      const cuenta = getWorkspace(m.workspace_id);
      let motivo: MesRow['motivo_sin_cobro'] = null;
      if (adicionales > 0) {
        if (!cuenta) motivo = 'sin_cuenta';
        else if (!asistenteEncendido()) motivo = 'apagado';
        else if (faltaAvisoDelTope(m, m.mes, m.contadas)) motivo = 'sin_aviso';
      }
      const cobradas = motivo ? 0 : adicionales;
      const cargo =
        cobradas > 0
          ? createPendingCharge({
              workspace_id: m.workspace_id,
              product_id: null,
              label: `Asistente con IA: conversaciones adicionales de ${nombreMes(m.mes)}`,
              kind: 'custom',
              qty: cobradas,
              unit_cents: m.precio_cents,
              tax_rate: getBillingProfile().vatRate,
              irpf_rate: 0,
            })
          : null;
      negocioRun(
        `INSERT INTO asistente_meses (project_id, workspace_id, mes, contadas, incluidas, tope, precio_cents, adicionales, cobradas, motivo_sin_cobro, charge_id, cerrado_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        m.project_id,
        m.workspace_id,
        m.mes,
        m.contadas,
        m.incluidas,
        tope,
        m.precio_cents,
        adicionales,
        cobradas,
        motivo,
        cargo?.id ?? null,
        ahora,
      );
      if (adicionales > 0) {
        auditSystem('assistant_month_closed', `${m.nombre} · ${m.mes}: ${adicionales} adicionales, ${cobradas} cobradas${motivo ? ` (${motivo})` : ''}`, {
          type: 'workspace',
          id: m.workspace_id,
        });
      }
    });
  }
  return abiertos.length;
}

/**
 * ¿Falta algún aviso del 80 % del máximo? Se mira cada máximo que rigió en el
 * mes: su aviso tocaba si el recuento llegó a ese 80 % mientras regía. Si el
 * cliente eligió el máximo con ese 80 % ya superado, no hace falta otro aviso,
 * porque lo eligió viendo su recuento; el del máximo anterior sigue haciendo
 * falta. Si lo cambió la administración, el aviso se exige siempre.
 */
function faltaAvisoDelTope(a: AsistenteRow, mes: string, contadas: number): boolean {
  const cambios = negocioAll<{ nuevo: number; at: number; origen: 'cliente' | 'administracion'; contadas: number }>(
    'SELECT nuevo, at, origen, contadas FROM asistente_topes WHERE project_id = ? AND workspace_id = ? ORDER BY at, id',
    a.project_id,
    a.workspace_id,
  );
  const delMes = cambios.filter((c) => mesDe(c.at) === mes);
  const previo = cambios.filter((c) => mesDe(c.at) < mes).pop();
  const tramos = [
    ...(previo ? [{ tope: previo.nuevo, desde: 0 }] : []),
    ...delMes.map((c) => ({ tope: c.nuevo, desde: c.origen === 'cliente' ? c.contadas : 0 })),
  ];
  const finales = [...delMes.map((c) => c.contadas).slice(previo ? 0 : 1), contadas];
  return tramos.some(({ tope, desde }, i) => {
    const aviso = umbrales(a.incluidas, tope).find((u) => u.clase === 'tope80');
    if (!aviso || desde >= aviso.umbral || finales[i] < aviso.umbral) return false;
    return !negocioGet(
      "SELECT 1 FROM asistente_avisos WHERE project_id = ? AND workspace_id = ? AND mes = ? AND clase = 'tope80' AND umbral = ? AND enviado_en IS NOT NULL",
      a.project_id,
      a.workspace_id,
      mes,
      aviso.umbral,
    );
  });
}

/**
 * Borra el recuento anterior a `dia`, con los avisos, los cierres y los cambios de
 * máximo de entonces (`plazos.ts`). Se quedan los asistentes en marcha y el último
 * cambio de cada uno: es el máximo que sigue rigiendo.
 */
export function purgarRecuento(dia: string): number {
  return transaction(() => {
    const n = negocioRun('DELETE FROM asistente_dias WHERE dia < ?', dia);
    const mes = dia.slice(0, 7);
    negocioRun('DELETE FROM asistente_avisos WHERE mes < ?', mes);
    negocioRun('DELETE FROM asistente_meses WHERE mes < ?', mes);
    negocioRun(
      `DELETE FROM asistente_topes WHERE at < ? AND id NOT IN (SELECT MAX(id) FROM asistente_topes GROUP BY project_id, workspace_id)`,
      Date.parse(`${dia}T00:00:00Z`),
    );
    return n;
  });
}

let repasando = false;

/** Tarea del planificador: sin solaparse y sin lanzar nunca. El cierre va aparte, antes de facturar. */
export async function asistenteTick(ahora = Date.now()): Promise<void> {
  if (repasando) return;
  repasando = true;
  try {
    repasarConversaciones(ahora);
    await avisosAsistente(ahora);
  } catch (err) {
    auditSystem('assistant_error', (err instanceof Error ? err.message : String(err)).slice(0, 200));
  } finally {
    repasando = false;
  }
}

// ---------- vista ----------

/** Uso del asistente en un mes, igual para el panel y para el Área de clientes: sin costes ni datos de visitantes. */
export function vistaAsistente(a: AsistenteRow, mes = mesDe(Date.now())) {
  const actual = mesDe(Date.now());
  const dias = negocioAll<DiaRow>(
    'SELECT * FROM asistente_dias WHERE project_id = ? AND workspace_id = ? AND dia >= ? AND dia < ? ORDER BY dia ASC',
    a.project_id,
    a.workspace_id,
    `${mes}-01`,
    `${mesSiguiente(mes)}-01`,
  );
  const contadas = dias.reduce((s, d) => s + d.contadas, 0);
  const adicionales = Math.max(0, contadas - a.incluidas);
  return {
    id: a.project_id,
    nombre: getProject(a.project_id)?.name ?? a.nombre,
    activo: !!a.activo,
    mes,
    incluidas: a.incluidas,
    precioCents: a.precio_cents,
    tope: a.tope,
    topes: topesDe(a),
    /** Se puede aumentar el máximo: con el servicio apagado solo se puede reducir. */
    ampliable: asistenteEncendido() && !!a.activo,
    contadas,
    adicionales,
    adicionalesCents: adicionales * a.precio_cents,
    /** Ha llegado al máximo de este mes: no empieza conversaciones nuevas hasta el día 1. */
    detenido: mes === actual && contadas >= a.tope,
    dias: dias.map((d) => ({
      dia: d.dia,
      contadas: d.contadas,
      dobles: d.dobles,
      sinContar: { sinRespuesta: d.sin_respuesta, errores: d.errores, pruebas: d.pruebas, abusos: d.abusos, sobreMaximo: d.sobre_tope },
    })),
    meses: negocioAll<MesRow>(
      'SELECT * FROM asistente_meses WHERE project_id = ? AND workspace_id = ? ORDER BY mes DESC LIMIT 72',
      a.project_id,
      a.workspace_id,
    ).map((m) => ({
      mes: m.mes,
      contadas: m.contadas,
      incluidas: m.incluidas,
      tope: m.tope,
      adicionales: m.adicionales,
      cobradas: m.cobradas,
      importeCents: m.cobradas * m.precio_cents,
      sinCobro: m.motivo_sin_cobro,
    })),
  };
}

export function vistaDeProyecto(project: ProjectRow, mes?: string) {
  const a = project.workspace_id ? getAsistente(project.id, project.workspace_id) : undefined;
  return a ? vistaAsistente(a, mes) : null;
}
