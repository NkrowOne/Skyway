/**
 * «Por aprobar»: un agente prepara una acción que necesita el «sí» de una persona
 * y Skyway la ejecuta cuando esa persona la aprueba (Eduardo, 25-12-2026;
 * condiciones de Ciberseguridad).
 *
 * - Preparar no hace nada. Solo se aprueba con la sesión del navegador, y el
 *   enlace del aviso abre la página, no aprueba.
 * - Lo que lee la persona lo escribe Skyway con lo guardado (`aprobacionesacciones.ts`,
 *   lista cerrada). La nota de quien la prepara va aparte.
 * - La huella cubre ese texto y la petición exacta. Se calcula otra vez al aprobar:
 *   si algo ha cambiado desde que se leyó, no se ejecuta.
 * - Una sola vez: el estado cambia en la base antes de ejecutar, y ni un fallo ni
 *   un resultado dudoso permiten repetir.
 */
import crypto from 'crypto';
import { fireAlert } from './alerts';
import { sha256 } from './archivocifrado';
import { negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, transaction } from './db';
import { skywayPublicUrl } from './sso';
import { safeParse } from './util';

export const HORAS_CADUCIDAD = 72;
/** Más esperando a la vez no es revisar, es pulsar «Aprobar» sin leer. */
export const MAX_PENDIENTES = 20;
/** Lo decidido se conserva un mes; después queda en la actividad. */
const DIAS_CONSERVADA = 30;
const HORA_MS = 3_600_000;

export type EstadoAprobacion = 'pendiente' | 'ejecutando' | 'hecha' | 'fallida' | 'rechazada' | 'retirada' | 'caducada';

/** La petición que se ejecuta al aprobar, contra la misma ruta que usa el panel. */
export interface PeticionAprobada {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  body?: Record<string, unknown>;
}

/** Lo que lee la persona antes de decidir. Todo lo escribe Skyway. */
export interface FichaAprobacion {
  titulo: string;
  /** Qué pasa al aprobar. */
  efecto: string;
  afecta: string;
  coste: string;
  deshacer: string;
  datos: { etiqueta: string; valor: string; enlace?: string }[];
  /** Un correo, tal como sale. */
  previa?: string;
}

export interface Preparada {
  ficha: FichaAprobacion;
  peticion: PeticionAprobada;
  /** Rutas que contestan 200 aunque algo no haya salido: qué ha fallado, o null. */
  fallo?: (respuesta: unknown) => string | null;
  /** Un dato que la ruta devuelve una sola vez y que solo ve quien aprueba. No se guarda. */
  mostrar?: (respuesta: unknown) => { etiqueta: string; valor: string } | null;
}

interface Fila {
  id: string;
  accion: string;
  datos: string;
  titulo: string;
  huella: string;
  nota: string;
  estado: EstadoAprobacion;
  creada_por: string;
  created_at: number;
  caduca_at: number;
  decidida_por: string | null;
  decidida_at: number | null;
  error: string | null;
}

export class AprobacionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const claveAviso = (id: string): string => `aprobacion:${id}`;

export const huellaDe = (accion: string, p: Preparada): string => sha256(JSON.stringify([accion, p.ficha, p.peticion]));

function vista(f: Fila) {
  return {
    id: f.id,
    accion: f.accion,
    titulo: f.titulo,
    nota: f.nota,
    estado: f.estado,
    creadaPor: f.creada_por,
    creadaEn: f.created_at,
    caducaEn: f.caduca_at,
    decididaPor: f.decidida_por,
    decididaEn: f.decidida_at,
    error: f.error,
  };
}
export type AprobacionVista = ReturnType<typeof vista>;

/** Pasa a «caducada» lo que nadie ha decidido a tiempo. */
export function caducarAprobaciones(ahora = Date.now()): void {
  for (const { id } of negocioAll<{ id: string }>("SELECT id FROM aprobaciones WHERE estado = 'pendiente' AND caduca_at <= ?", ahora)) {
    negocioRun("UPDATE aprobaciones SET estado = 'caducada', decidida_at = ? WHERE id = ? AND estado = 'pendiente'", ahora, id);
    resolveAlertsByDedupe(claveAviso(id));
  }
}

function fila(id: string): Fila {
  const f = negocioGet<Fila>('SELECT * FROM aprobaciones WHERE id = ?', id);
  if (!f) throw new AprobacionError(404, 'not_found', 'Esa solicitud no existe.');
  return f;
}

export function leerAprobacion(id: string): AprobacionVista & { datos: unknown; huella: string } {
  caducarAprobaciones();
  const f = fila(id);
  return { ...vista(f), datos: safeParse<unknown>(f.datos, null), huella: f.huella };
}

/** Primero lo que espera, lo más antiguo delante; después, lo último decidido. */
export function listarAprobaciones(): { pendientes: AprobacionVista[]; decididas: AprobacionVista[] } {
  caducarAprobaciones();
  return {
    pendientes: negocioAll<Fila>("SELECT * FROM aprobaciones WHERE estado = 'pendiente' ORDER BY created_at").map(vista),
    decididas: negocioAll<Fila>("SELECT * FROM aprobaciones WHERE estado <> 'pendiente' ORDER BY COALESCE(decidida_at, created_at) DESC LIMIT 30").map(vista),
  };
}

export function crearAprobacion(
  d: { accion: string; nombre: string; datos: unknown; nota: string; preparada: Preparada },
  autor: string,
  ahora = Date.now(),
): AprobacionVista {
  caducarAprobaciones(ahora);
  const huella = huellaDe(d.accion, d.preparada);
  const id = `apr_${crypto.randomBytes(8).toString('hex')}`;
  transaction(() => {
    if (negocioGet("SELECT 1 FROM aprobaciones WHERE huella = ? AND estado IN ('pendiente', 'ejecutando')", huella)) {
      throw new AprobacionError(409, 'duplicate', 'Esa misma acción ya está pendiente de aprobar.');
    }
    if ((negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM aprobaciones WHERE estado = 'pendiente'")?.n ?? 0) >= MAX_PENDIENTES) {
      throw new AprobacionError(429, 'too_many', `No puede haber más de ${MAX_PENDIENTES} acciones pendientes de aprobar.`);
    }
    negocioRun(
      `INSERT INTO aprobaciones (id, accion, datos, titulo, huella, nota, estado, creada_por, created_at, caduca_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pendiente', ?, ?, ?)`,
      id, d.accion, JSON.stringify(d.datos), d.preparada.ficha.titulo, huella, d.nota, autor, ahora, ahora + HORAS_CADUCIDAD * HORA_MS,
    );
  });
  // El aviso sale a canales de fuera: el nombre de la acción, sin a quién afecta.
  const panel = skywayPublicUrl();
  fireAlert({
    severity: 'info',
    type: 'por_aprobar',
    title: `Por aprobar: ${d.nombre}`,
    message: panel ? `Revísalo y decide en ${panel}/approvals?id=${id}` : 'Revísalo y decide en Skyway → «Por aprobar».',
    explanation: `La acción no se ejecutará sin tu aprobación. Si no la apruebas en ${HORAS_CADUCIDAD} horas, se descartará.`,
    dedupeKey: claveAviso(id),
  });
  return vista(fila(id));
}

function cerrar(id: string, desde: EstadoAprobacion, a: EstadoAprobacion, quien: string, ahora: number): void {
  if (negocioRun('UPDATE aprobaciones SET estado = ?, decidida_por = ?, decidida_at = ? WHERE id = ? AND estado = ?', a, quien, ahora, id, desde) !== 1) {
    const f = fila(id);
    throw f.estado === 'caducada'
      ? new AprobacionError(410, 'expired', 'Esta solicitud ha caducado. Hay que prepararla de nuevo.')
      : new AprobacionError(409, 'already_decided', 'Esta solicitud ya no está pendiente.');
  }
  resolveAlertsByDedupe(claveAviso(id));
}

/** «rechazada», una persona; «retirada», quien la preparó. */
export function descartarAprobacion(id: string, como: 'rechazada' | 'retirada', quien: string, ahora = Date.now()): AprobacionVista {
  caducarAprobaciones(ahora);
  cerrar(id, 'pendiente', como, quien, ahora);
  return vista(fila(id));
}

/**
 * Ejecuta lo aprobado. `vista` es la huella de lo que la persona tenía delante y
 * `preparada`, la acción calculada ahora mismo: las dos tienen que ser la guardada.
 */
export async function aprobar(
  id: string,
  leida: string,
  preparada: Preparada,
  quien: string,
  ejecutar: (p: PeticionAprobada) => Promise<{ status: number; body: unknown }>,
  ahora = Date.now(),
): Promise<AprobacionVista & { mostrar: { etiqueta: string; valor: string } | null }> {
  caducarAprobaciones(ahora);
  const f = fila(id);
  if (f.estado === 'pendiente' && (leida !== f.huella || huellaDe(f.accion, preparada) !== f.huella)) {
    throw new AprobacionError(409, 'changed', 'Los datos han cambiado desde que se preparó. No se ha hecho nada: hay que prepararla de nuevo.');
  }
  // Antes de ejecutar y solo desde pendiente: dos pulsaciones a la vez no la hacen dos veces.
  cerrar(id, 'pendiente', 'ejecutando', quien, ahora);
  let error: string | null = null;
  let respuesta: unknown = null;
  try {
    const r = await ejecutar(preparada.peticion);
    respuesta = r.body;
    if (r.status >= 400) {
      const motivo = (r.body as { error?: unknown } | null)?.error;
      error = typeof motivo === 'string' && motivo ? motivo.slice(0, 500) : `La acción ha respondido ${r.status}.`;
    } else error = preparada.fallo?.(r.body) ?? null;
  } catch {
    error = 'No se ha podido completar. Comprueba si ha llegado a hacerse antes de prepararla de nuevo.';
  }
  negocioRun('UPDATE aprobaciones SET estado = ?, error = ? WHERE id = ?', error ? 'fallida' : 'hecha', error, id);
  return { ...vista(fila(id)), mostrar: error ? null : (preparada.mostrar?.(respuesta) ?? null) };
}

/** Lo decidido, al mes: qué se aprobó y quién sigue en la actividad. */
export function purgarAprobaciones(ahora = Date.now()): number {
  caducarAprobaciones(ahora);
  return negocioRun("DELETE FROM aprobaciones WHERE estado <> 'pendiente' AND created_at < ?", ahora - DIAS_CONSERVADA * 24 * HORA_MS);
}
