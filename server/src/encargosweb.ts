/**
 * Encargos web: la producción de una web a medida o de una aplicación, desde
 * que se cobra el presupuesto hasta que se entrega.
 *
 *   ficha ─▶ construccion ─▶ revision ─▶ cliente ─▶ publicacion ─▶ entregado
 *                 ▲              │           │
 *                 └──────────────┴───────────┘   (cancelado: desde cualquiera)
 *
 * - La web sencilla no pasa por aquí: su alta automática (`altaweb.ts`) ya
 *   registra cada paso.
 * - Un encargo no copia ningún dato del cliente: guarda el presupuesto y lo lee.
 *   La excepción es quién dio la conformidad; al suprimir la cuenta se vacía.
 * - Trabajan varios agentes a la vez y sus sesiones se cortan. Por eso cada
 *   encargo se RESERVA: quien lo toma recibe un secreto que caduca, y sin él no
 *   se avanza. Una reserva caducada la puede tomar cualquiera.
 * - Un control vale para UN commit. El commit solo cambia en construcción, así
 *   que lo revisado, lo que prueba el cliente y lo que se publica es lo mismo.
 * - El bloqueo es aparte de la etapa: al quitarlo, el encargo sigue donde estaba.
 * - Hacen falta dos «sí» distintos, y ninguno vale por el otro: el del cliente a
 *   su web, desde su Área de clientes, y el de publicarla, de la administración.
 * - Repetir un paso ya dado no hace nada: devuelve el encargo como está.
 * - Este módulo no publica, no cobra y no escribe al cliente. Registra.
 */
import { createHash, randomBytes } from 'node:crypto';
import { fireAlert } from './alerts';
import { guardarPruebaDeConformidad, textoConformidad } from './conformidadweb';
import { getSetting, negocioAll, negocioGet, negocioRun, setSetting, transaction } from './db';
import { QuienMinutos, minutosDeEncargo, registrarMinutos } from './minutostrabajo';
import { auditSystem } from './audit';
import { cuentaEnVigor } from './encargosagentes';
import { acceptedContent, activateRecurring, createBalanceInvoice, getQuote, QuoteError, segundoPagoPendiente } from './quotes';
import { id as newId, safeParse } from './util';

export const TIPOS_ENCARGO = ['web', 'reservas', 'asistente', 'listado', 'aplicacion'] as const;
export type TipoEncargo = (typeof TIPOS_ENCARGO)[number];

/** Lo que obliga a que Ciberseguridad y Legal revisen el encargo. */
export const RASGOS_ENCARGO = ['datos_personales', 'cuentas', 'reservas', 'ia', 'salud', 'pagos'] as const;
export type RasgoEncargo = (typeof RASGOS_ENCARGO)[number];

export const ETAPAS_ENCARGO = ['ficha', 'construccion', 'revision', 'cliente', 'publicacion', 'entregado', 'cancelado'] as const;
export type EtapaEncargo = (typeof ETAPAS_ENCARGO)[number];

/** `publicada`: la web responde en su dominio. Se anota tras publicar; los demás, antes. */
export const CONTROLES_ENCARGO = ['pruebas', 'diseno', 'calidad', 'ciberseguridad', 'legal', 'publicada'] as const;
export type ControlEncargo = (typeof CONTROLES_ENCARGO)[number];

/** A qué etapas se puede pasar desde cada una (cancelar va aparte). */
const PASOS: Record<EtapaEncargo, readonly EtapaEncargo[]> = {
  ficha: ['construccion'],
  construccion: ['revision'],
  revision: ['cliente', 'construccion'],
  cliente: ['publicacion', 'construccion'],
  publicacion: ['entregado', 'construccion'],
  entregado: [],
  cancelado: [],
};

export const RESERVA_MS = 4 * 3_600_000;
/** Controles fallidos seguidos, sin que nadie lo mire, que paran el encargo. */
export const FALLOS_PARA_BLOQUEAR = 3;
const AJUSTE_MAX_CONSTRUCCION = 'encargos_web_max_construccion';
const MAX_CONSTRUCCION_DEFECTO = 2;
const MAX_EVENTOS = 100;

export class EncargoError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface EncargoRow {
  id: string;
  quote_id: string;
  titulo: string;
  tipo: TipoEncargo;
  rasgos: string;
  etapa: EtapaEncargo;
  bloqueo: string | null;
  fallos: number;
  devoluciones: number;
  equipo: string | null;
  reserva_hash: string | null;
  reserva_hasta: number | null;
  repositorio: string | null;
  commit_sha: string | null;
  url_prueba: string | null;
  conformidad_commit: string | null;
  conformidad_at: number | null;
  conformidad_por: string | null;
  aprobacion_commit: string | null;
  aprobacion_at: number | null;
  aprobacion_por: string | null;
  created_at: number;
  updated_at: number;
  entregado_at: number | null;
}

/** Quién actúa. Sin `reserva`, es la administración, que no necesita reservar. */
export interface Actor {
  /** Lo que queda en el historial, que leen los agentes: nunca un correo. */
  nombre: string;
  /** El correo de la persona, solo para el sello de cada «sí». */
  persona?: string;
  admin: boolean;
  reserva?: string;
}

interface ControlRow {
  control: ControlEncargo;
  commit_sha: string;
  superado: number;
  nota: string | null;
  actor: string;
  created_at: number;
}

const hash = (secreto: string): string => createHash('sha256').update(secreto).digest('hex');

export function getEncargo(id: string): EncargoRow {
  const e = negocioGet<EncargoRow>('SELECT * FROM encargos_web WHERE id = ?', id);
  if (!e) throw new EncargoError(404, 'not_found', 'El encargo no existe.');
  return e;
}

function rasgosDe(e: EncargoRow): RasgoEncargo[] {
  return safeParse<RasgoEncargo[]>(e.rasgos, []);
}

/** Controles que hay que superar antes de enseñar la web al cliente. */
export function controlesExigidos(rasgos: readonly RasgoEncargo[]): ControlEncargo[] {
  return ['pruebas', 'diseno', 'calidad', ...(rasgos.length ? (['ciberseguridad', 'legal'] as const) : [])];
}

/** El último resultado de cada control en el commit del encargo. */
function controlesVigentes(e: EncargoRow): ControlRow[] {
  if (!e.commit_sha) return [];
  return negocioAll<ControlRow>(
    `SELECT control, commit_sha, superado, nota, actor, created_at FROM encargos_web_controles
      WHERE id IN (SELECT MAX(id) FROM encargos_web_controles WHERE encargo_id = ? AND commit_sha = ? GROUP BY control)
      ORDER BY id`,
    e.id,
    e.commit_sha,
  );
}

function pendientes(e: EncargoRow): ControlEncargo[] {
  const ok = new Set(controlesVigentes(e).filter((c) => c.superado).map((c) => c.control));
  return controlesExigidos(rasgosDe(e)).filter((c) => !ok.has(c));
}

/** ¿Puede publicarse ya? Controles, conformidad del cliente y aprobación, todo del mismo commit. */
function publicable(e: EncargoRow): boolean {
  return (
    (e.etapa === 'cliente' || e.etapa === 'publicacion') &&
    !e.bloqueo &&
    !!e.commit_sha &&
    e.conformidad_commit === e.commit_sha &&
    e.aprobacion_commit === e.commit_sha &&
    pendientes(e).length === 0
  );
}

function anotar(e: Pick<EncargoRow, 'id' | 'etapa'>, tipo: string, actor: string, detalle: string | null = null): void {
  negocioRun(
    'INSERT INTO encargos_web_eventos (encargo_id, tipo, etapa, actor, detalle, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    e.id,
    tipo,
    e.etapa,
    actor,
    detalle,
    Date.now(),
  );
}

const reservado = (e: EncargoRow): boolean => !!e.reserva_hash && (e.reserva_hasta ?? 0) > Date.now();

function exigirReserva(e: EncargoRow, actor: Actor): void {
  if (actor.admin) return;
  if (!actor.reserva || !reservado(e) || hash(actor.reserva) !== e.reserva_hash) {
    throw new EncargoError(409, 'sin_reserva', 'Reserva el encargo antes de cambiarlo, o renueva la reserva si ha caducado.');
  }
}

function exigirAbierto(e: EncargoRow): void {
  if (e.etapa === 'entregado' || e.etapa === 'cancelado') throw new EncargoError(409, 'cerrado', 'El encargo está cerrado.');
}

function exigirSinBloqueo(e: EncargoRow): void {
  if (e.bloqueo) throw new EncargoError(409, 'bloqueado', `El encargo está bloqueado: ${e.bloqueo}`);
}

export function maxConstruccion(): number {
  const n = Number(getSetting(AJUSTE_MAX_CONSTRUCCION));
  return Number.isInteger(n) && n > 0 ? n : MAX_CONSTRUCCION_DEFECTO;
}

export function guardarMaxConstruccion(n: number): void {
  setSetting(AJUSTE_MAX_CONSTRUCCION, String(n));
}

/** Crea el encargo de un presupuesto aceptado. Uno por presupuesto. */
export function crearEncargo(input: { quoteId: string; titulo: string; tipo: TipoEncargo; rasgos: RasgoEncargo[] }, actor: Actor): EncargoRow {
  return transaction(() => {
    const q = getQuote(input.quoteId);
    if (!q) throw new EncargoError(404, 'quote_not_found', 'El presupuesto no existe.');
    if (q.status !== 'accepted') throw new EncargoError(409, 'quote_not_accepted', 'El presupuesto todavía no está aceptado.');
    if (negocioGet('SELECT 1 FROM encargos_web WHERE quote_id = ?', q.id)) {
      throw new EncargoError(409, 'ya_existe', 'Ese presupuesto ya tiene un encargo.');
    }
    const t = Date.now();
    const id = newId('enc');
    negocioRun(
      'INSERT INTO encargos_web (id, quote_id, titulo, tipo, rasgos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      q.id,
      input.titulo,
      input.tipo,
      JSON.stringify([...new Set(input.rasgos)]),
      t,
      t,
    );
    const e = getEncargo(id);
    anotar(e, 'creado', actor.nombre);
    return e;
  });
}

/**
 * Reserva el encargo o renueva la reserva propia. El secreto solo se devuelve
 * al tomarlo; al renovar, sigue valiendo el mismo.
 */
export function reservarEncargo(id: string, equipo: string, actor: Actor): { encargo: EncargoRow; reserva?: string } {
  return transaction(() => {
    const e = getEncargo(id);
    exigirAbierto(e);
    const hasta = Date.now() + RESERVA_MS;
    if (reservado(e)) {
      if (!actor.reserva || hash(actor.reserva) !== e.reserva_hash) {
        throw new EncargoError(409, 'reservado', `El encargo lo lleva «${e.equipo}».`);
      }
      negocioRun('UPDATE encargos_web SET reserva_hasta = ?, updated_at = ? WHERE id = ?', hasta, Date.now(), id);
      return { encargo: getEncargo(id) };
    }
    const reserva = randomBytes(24).toString('hex');
    negocioRun(
      'UPDATE encargos_web SET equipo = ?, reserva_hash = ?, reserva_hasta = ?, updated_at = ? WHERE id = ?',
      equipo,
      hash(reserva),
      hasta,
      Date.now(),
      id,
    );
    anotar(e, 'reservado', actor.nombre, equipo);
    return { encargo: getEncargo(id), reserva };
  });
}

/** Deja el encargo libre. La administración puede quitárselo a quien lo tenga. */
export function soltarEncargo(id: string, actor: Actor): EncargoRow {
  return transaction(() => {
    const e = getEncargo(id);
    exigirReserva(e, actor);
    negocioRun('UPDATE encargos_web SET equipo = NULL, reserva_hash = NULL, reserva_hasta = NULL, updated_at = ? WHERE id = ?', Date.now(), id);
    anotar(e, 'soltado', actor.nombre, e.equipo);
    return getEncargo(id);
  });
}

export interface CambiosEncargo {
  repositorio?: string;
  commit?: string;
  urlPrueba?: string;
  /** Un agente solo puede añadir rasgos; quitarlos rebajaría los controles. */
  rasgos?: RasgoEncargo[];
}

export function cambiarEncargo(id: string, cambios: CambiosEncargo, actor: Actor): EncargoRow {
  return transaction(() => {
    const e = getEncargo(id);
    exigirAbierto(e);
    exigirReserva(e, actor);
    const cambiaVersion =
      (cambios.repositorio !== undefined && cambios.repositorio !== e.repositorio) ||
      (cambios.commit !== undefined && cambios.commit !== e.commit_sha) ||
      // La dirección es lo que abre el cliente: con otra, su conformidad quedaría
      // atada a un commit que no ha visto.
      (cambios.urlPrueba !== undefined && cambios.urlPrueba !== e.url_prueba);
    // Fuera de construcción cambiaría lo que ya se ha revisado o enseñado.
    if (cambiaVersion && e.etapa !== 'construccion') {
      throw new EncargoError(409, 'version_cerrada', 'La versión solo se cambia en construcción. Devuelve antes el encargo a esa etapa.');
    }
    const antes = rasgosDe(e);
    const rasgos = cambios.rasgos ? [...new Set(actor.admin ? cambios.rasgos : [...antes, ...cambios.rasgos])] : antes;
    negocioRun(
      'UPDATE encargos_web SET repositorio = ?, commit_sha = ?, url_prueba = ?, rasgos = ?, updated_at = ? WHERE id = ?',
      cambios.repositorio ?? e.repositorio,
      cambios.commit ?? e.commit_sha,
      cambios.urlPrueba ?? e.url_prueba,
      JSON.stringify(rasgos),
      Date.now(),
      id,
    );
    if (cambiaVersion) anotar(e, 'version', actor.nombre, cambios.commit ?? cambios.repositorio ?? cambios.urlPrueba ?? null);
    if (rasgos.length !== antes.length || rasgos.some((r) => !antes.includes(r))) anotar(e, 'rasgos', actor.nombre, rasgos.join(', '));
    return getEncargo(id);
  });
}

function comprobarPaso(e: EncargoRow, a: EtapaEncargo): void {
  if (!PASOS[e.etapa].includes(a)) throw new EncargoError(409, 'paso_no_valido', `Un encargo en «${e.etapa}» no puede pasar a «${a}».`);
  // Volver a construcción es corregir algo empezado: ni cobro ni límite.
  if (a === 'construccion' && e.etapa === 'ficha') {
    const q = getQuote(e.quote_id);
    if (q?.status !== 'accepted' || !q.paid_at) {
      throw new EncargoError(409, 'sin_cobro', 'No consta el cobro del presupuesto. La construcción empieza después.');
    }
    const abiertos = negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM encargos_web WHERE etapa = 'construccion' AND bloqueo IS NULL")!.n;
    const max = maxConstruccion();
    if (abiertos >= max) throw new EncargoError(409, 'limite_construccion', `Ya hay ${abiertos} encargos en construcción, con un máximo de ${max}.`);
  }
  if (a === 'revision' && !(e.repositorio && e.commit_sha && e.url_prueba)) {
    throw new EncargoError(409, 'faltan_datos', 'Anota el repositorio, el commit y la dirección de prueba antes de solicitar la revisión.');
  }
  if (a === 'cliente' || a === 'publicacion' || a === 'entregado') {
    const faltan = pendientes(e);
    if (faltan.length) throw new EncargoError(409, 'faltan_controles', `Faltan controles en este commit: ${faltan.join(', ')}.`);
  }
  if (a === 'publicacion' || a === 'entregado') {
    if (e.conformidad_commit !== e.commit_sha) throw new EncargoError(409, 'sin_conformidad', 'Falta la conformidad del cliente con esta versión.');
    if (e.aprobacion_commit !== e.commit_sha) throw new EncargoError(409, 'sin_aprobacion', 'Falta la aprobación para publicar esta versión.');
  }
  if (a === 'entregado' && !controlesVigentes(e).some((c) => c.control === 'publicada' && c.superado)) {
    throw new EncargoError(409, 'faltan_controles', 'Falta comprobar que la web responde en su dominio.');
  }
}

function pasarA(e: EncargoRow, a: EtapaEncargo, actor: string, detalle: string | null): EncargoRow {
  const t = Date.now();
  const cerrado = a === 'entregado' || a === 'cancelado';
  const devuelto = a === 'construccion' && e.etapa !== 'ficha' ? 1 : 0;
  negocioRun(
    `UPDATE encargos_web SET etapa = ?, updated_at = ?, entregado_at = ?, devoluciones = devoluciones + ?,
            fallos = CASE WHEN ? = 'cliente' THEN 0 ELSE fallos END WHERE id = ?`,
    a,
    t,
    a === 'entregado' ? t : null,
    devuelto,
    a,
    e.id,
  );
  if (cerrado) negocioRun('UPDATE encargos_web SET bloqueo = NULL, equipo = NULL, reserva_hash = NULL, reserva_hasta = NULL WHERE id = ?', e.id);
  const despues = getEncargo(e.id);
  anotar(despues, 'etapa', actor, detalle);
  return despues;
}

export function avanzarEncargo(id: string, a: EtapaEncargo, motivo: string | null, actor: Actor): EncargoRow {
  let entregado = false;
  const despues = transaction(() => {
    const e = getEncargo(id);
    if (e.etapa === a) return e;
    exigirAbierto(e);
    exigirReserva(e, actor);
    exigirSinBloqueo(e);
    comprobarPaso(e, a);
    entregado = a === 'entregado';
    return pasarA(e, a, actor.nombre, motivo);
  });
  // Fuera de la transacción y solo al entregar por primera vez: un fallo de facturación no deshace la entrega.
  if (entregado) facturarEntrega(despues);
  return despues;
}

/**
 * Lo que la entrega de una web a medida pone en marcha, según lo aceptado: el
 * borrador de la factura del resto y, con inicio manual, las cuotas. La factura
 * queda en borrador. Si algo no se puede hacer, se avisa y queda para una persona.
 */
function facturarEntrega(e: EncargoRow): void {
  const ws = getQuote(e.quote_id)?.workspace_id ?? null;
  if (!cuentaEnVigor(ws)) {
    avisarSinFacturar(e, 'la factura del resto ni las cuotas', 'la cuenta está suspendida, con el contrato terminado o en supresión');
    return;
  }
  const pasos: [string, () => void][] = [
    ['la factura del resto', () => {
      const q = getQuote(e.quote_id);
      if (q && segundoPagoPendiente(q) && createBalanceInvoice(q, 'sistema').created) {
        auditSystem('quote_balance_invoice', `${q.number}: borrador al entregar la web`);
      }
    }],
    ['las cuotas', () => {
      const q = getQuote(e.quote_id);
      if (!q || q.recurring_activated_at || acceptedContent(q).recurringStart !== 'manual') return;
      try {
        if (activateRecurring(q, 'sistema').activated) auditSystem('quote_recurring_activated', `${q.number}: al entregar la web`);
      } catch (err) {
        if (!(err instanceof QuoteError && err.code === 'quote_no_recurring')) throw err;
      }
    }],
  ];
  for (const [que, paso] of pasos) {
    try {
      paso();
    } catch (err) {
      avisarSinFacturar(e, que, err instanceof Error ? err.message : 'fallo interno');
    }
  }
}

function avisarSinFacturar(e: EncargoRow, que: string, motivo: string): void {
  fireAlert({
    severity: 'warning',
    type: 'encargo_web_factura',
    title: `Web entregada: revisa ${que}`,
    message: `El encargo «${e.titulo}» está entregado y no se ha preparado ${que}: ${motivo}.`,
    explanation: 'Revísalo en la ficha del presupuesto.',
    dedupeKey: `encargo_web:${e.id}:${que}`,
  });
}

export function cancelarEncargo(id: string, motivo: string, actor: Actor): EncargoRow {
  return transaction(() => {
    const e = getEncargo(id);
    if (e.etapa === 'cancelado') return e;
    exigirAbierto(e);
    return pasarA(e, 'cancelado', actor.nombre, motivo);
  });
}

const REVISIONES: readonly ControlEncargo[] = ['diseno', 'calidad', 'ciberseguridad', 'legal'];
const llano = (t: string) => t.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Quien construye no revisa su propio trabajo: ni con el secreto de la reserva ni
 * con el nombre de un equipo que haya reservado el encargo, aunque ya lo soltara.
 */
function esRevisionPropia(e: EncargoRow, equipo: string | undefined, actor: Actor): boolean {
  if (actor.reserva && hash(actor.reserva) === e.reserva_hash) return true;
  if (!equipo) return false;
  return negocioAll<{ detalle: string | null }>("SELECT detalle FROM encargos_web_eventos WHERE encargo_id = ? AND tipo = 'reservado'", e.id).some(
    (r) => llano(r.detalle ?? '') === llano(equipo),
  );
}

/**
 * Anota un control. Quien revisa no reserva el encargo: solo dice qué commit ha
 * mirado, y si ya no es el vigente se rechaza. Un control no superado en
 * revisión devuelve el encargo a construcción; tres seguidos lo bloquean y avisan.
 */
export function anotarControl(
  id: string,
  c: { control: ControlEncargo; commit: string; superado: boolean; nota: string | null; equipo?: string },
  actor: Actor,
): EncargoRow {
  const { encargo, bloqueado } = transaction(() => {
    let e = getEncargo(id);
    exigirAbierto(e);
    if (c.commit !== e.commit_sha) throw new EncargoError(409, 'otra_version', 'Ese commit ya no es la versión en revisión.');
    if (!actor.admin && REVISIONES.includes(c.control) && esRevisionPropia(e, c.equipo, actor)) {
      throw new EncargoError(409, 'revision_propia', 'Quien construye la web no anota su propia revisión: la hace otro equipo.');
    }
    // En el historial queda quién ha revisado, no solo con qué clave.
    const quien = c.equipo ? `${actor.nombre} · ${c.equipo}` : actor.nombre;
    if (c.control === 'publicada' ? e.etapa !== 'publicacion' : e.etapa === 'ficha') {
      throw new EncargoError(409, 'paso_no_valido', `El control «${c.control}» no corresponde a la etapa «${e.etapa}».`);
    }
    negocioRun(
      'INSERT INTO encargos_web_controles (encargo_id, control, commit_sha, superado, nota, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      c.control,
      c.commit,
      c.superado ? 1 : 0,
      c.nota,
      quien,
      Date.now(),
    );
    anotar(e, c.superado ? 'control_superado' : 'control_fallido', quien, c.nota ? `${c.control}: ${c.nota}` : c.control);
    if (c.superado) return { encargo: e, bloqueado: false };
    // Mientras se construye, una prueba que falla es parte del trabajo: queda
    // anotada, pero no cuenta para bloquear.
    if (e.etapa === 'construccion') return { encargo: e, bloqueado: false };
    // «publicada» fallida es de la publicación: la versión sigue siendo buena.
    if (c.control !== 'publicada') e = pasarA(e, 'construccion', quien, `Control no superado: ${c.control}`);
    const fallos = e.fallos + 1;
    const parar = fallos >= FALLOS_PARA_BLOQUEAR && !e.bloqueo;
    negocioRun(
      'UPDATE encargos_web SET fallos = ?, bloqueo = COALESCE(bloqueo, ?), updated_at = ? WHERE id = ?',
      fallos,
      parar ? `${fallos} controles no superados` : null,
      Date.now(),
      id,
    );
    if (parar) anotar(e, 'bloqueado', 'sistema', `${fallos} controles no superados`);
    return { encargo: getEncargo(id), bloqueado: parar };
  });
  if (bloqueado) avisarBloqueo(encargo);
  return encargo;
}

function avisarBloqueo(e: EncargoRow): void {
  fireAlert({
    severity: 'warning',
    type: 'encargo_web_bloqueado',
    title: `Encargo bloqueado: ${e.titulo}`,
    message: `Motivo: ${e.bloqueo}`,
    explanation: 'El encargo no avanza hasta que se retire el bloqueo. La web publicada del cliente, si la hay, no cambia.',
    dedupeKey: `encargo_web:${e.id}:${e.updated_at}`,
  });
}

export function bloquearEncargo(id: string, motivo: string, actor: Actor): EncargoRow {
  const e = transaction(() => {
    const actual = getEncargo(id);
    exigirAbierto(actual);
    exigirReserva(actual, actor);
    exigirSinBloqueo(actual);
    negocioRun('UPDATE encargos_web SET bloqueo = ?, updated_at = ? WHERE id = ?', motivo, Date.now(), id);
    anotar(actual, 'bloqueado', actor.nombre, motivo);
    return getEncargo(id);
  });
  avisarBloqueo(e);
  return e;
}

/** Retira el bloqueo y pone a cero los fallos: alguien ya lo ha mirado. */
export function desbloquearEncargo(id: string, actor: Actor): EncargoRow {
  return transaction(() => {
    const e = getEncargo(id);
    if (!e.bloqueo) return e;
    negocioRun('UPDATE encargos_web SET bloqueo = NULL, fallos = 0, updated_at = ? WHERE id = ?', Date.now(), id);
    anotar(e, 'desbloqueado', actor.nombre);
    return getEncargo(id);
  });
}

/**
 * La conformidad del cliente (`conformidad`, que da su propietario en el Área de
 * clientes) o la aprobación para publicar (`aprobacion`, de la administración).
 * Quedan con el commit que se ha visto, la fecha y la persona.
 */
export function aceptarVersion(id: string, que: 'conformidad' | 'aprobacion', commit: string, actor: Actor): EncargoRow {
  return transaction(() => {
    const e = getEncargo(id);
    if (e.etapa !== 'cliente' && e.etapa !== 'publicacion') {
      throw new EncargoError(409, 'paso_no_valido', 'La versión todavía no ha llegado al cliente.');
    }
    if (commit !== e.commit_sha) throw new EncargoError(409, 'otra_version', 'Ese commit ya no es la versión en revisión.');
    if (e[`${que}_commit`] === commit) return e;
    const t = Date.now();
    negocioRun(`UPDATE encargos_web SET ${que}_commit = ?, ${que}_at = ?, ${que}_por = ?, updated_at = ? WHERE id = ?`, commit, t, actor.persona ?? actor.nombre, t, id);
    anotar(e, que, actor.nombre, commit);
    return getEncargo(id);
  });
}

/** Minutos de construcción. Devuelve false si esa referencia ya estaba anotada. */
export function anotarMinutos(id: string, m: { referencia: string; quien: QuienMinutos; minutos: number }, actor: Actor): boolean {
  const e = getEncargo(id);
  return registrarMinutos({ ...m, workspaceId: getQuote(e.quote_id)?.workspace_id ?? null, encargoId: id, concepto: 'construccion', actor: actor.nombre });
}

// ---------------------------------------------------------------------------
// Vistas
// ---------------------------------------------------------------------------

export function listarEncargos(f: { etapa?: EtapaEncargo; limite: number }): EncargoRow[] {
  return f.etapa
    ? negocioAll<EncargoRow>('SELECT * FROM encargos_web WHERE etapa = ? ORDER BY created_at LIMIT ?', f.etapa, f.limite)
    : negocioAll<EncargoRow>(
        "SELECT * FROM encargos_web WHERE etapa IN ('ficha', 'construccion', 'revision', 'cliente', 'publicacion') ORDER BY created_at LIMIT ?",
        f.limite,
      );
}

/** Con la conformidad del cliente en la versión vigente y sin la aprobación de la administración. */
export function encargosPorAprobar(limite: number) {
  return negocioAll<{ id: string; titulo: string; commit_sha: string; conformidad_at: number; ws: string | null; nombre: string | null }>(
    `SELECT e.id, e.titulo, e.commit_sha, e.conformidad_at, w.id AS ws, w.name AS nombre
       FROM encargos_web e JOIN quotes q ON q.id = e.quote_id LEFT JOIN workspaces w ON w.id = q.workspace_id
      WHERE e.etapa = 'cliente' AND e.bloqueo IS NULL
        AND e.conformidad_commit = e.commit_sha AND e.aprobacion_commit IS NOT e.commit_sha
      ORDER BY e.conformidad_at LIMIT ?`,
    limite,
  ).map((e) => ({ id: e.id, titulo: e.titulo, commit: e.commit_sha, desde: e.conformidad_at, cuenta: e.ws && e.nombre ? { id: e.ws, nombre: e.nombre } : null }));
}

/** Lo que ve cualquiera con acceso a los encargos: nada del cliente ni de su dinero. */
export function vistaEncargo(e: EncargoRow) {
  const rasgos = rasgosDe(e);
  return {
    id: e.id,
    titulo: e.titulo,
    tipo: e.tipo,
    rasgos,
    etapa: e.etapa,
    bloqueo: e.bloqueo,
    equipo: reservado(e) ? e.equipo : null,
    reservadoHasta: reservado(e) ? e.reserva_hasta : null,
    repositorio: e.repositorio,
    commit: e.commit_sha,
    urlPrueba: e.url_prueba,
    controlesExigidos: controlesExigidos(rasgos),
    creado: e.created_at,
    actualizado: e.updated_at,
    entregado: e.entregado_at,
  };
}

const sello = (e: EncargoRow, que: 'conformidad' | 'aprobacion') =>
  e[`${que}_commit`] ? { commit: e[`${que}_commit`], fecha: e[`${que}_at`], persona: e[`${que}_por`] } : null;

/** La ficha completa. `admin` añade el presupuesto, el cliente y quién dio cada «sí». */
export function fichaEncargo(e: EncargoRow, admin: boolean) {
  const q = admin ? getQuote(e.quote_id) : undefined;
  return {
    ...vistaEncargo(e),
    pasos: e.bloqueo ? [] : PASOS[e.etapa],
    controlesPendientes: pendientes(e),
    controles: controlesVigentes(e).map((c) => ({ control: c.control, superado: c.superado === 1, nota: c.nota, actor: c.actor, fecha: c.created_at })),
    conformidad: !!e.commit_sha && e.conformidad_commit === e.commit_sha,
    aprobacion: !!e.commit_sha && e.aprobacion_commit === e.commit_sha,
    publicable: publicable(e),
    minutos: minutosDeEncargo(e.id),
    devoluciones: e.devoluciones,
    eventos: negocioAll<{ tipo: string; etapa: string; actor: string; detalle: string | null; created_at: number }>(
      'SELECT tipo, etapa, actor, detalle, created_at FROM encargos_web_eventos WHERE encargo_id = ? ORDER BY id DESC LIMIT ?',
      e.id,
      MAX_EVENTOS,
    ).map((v) => ({ tipo: v.tipo, etapa: v.etapa, actor: v.actor, detalle: v.detalle, fecha: v.created_at })),
    ...(q ? { presupuesto: { id: q.id, numero: q.number, cliente: q.customer_name, cobrado: q.paid_at }, conformidadDe: sello(e, 'conformidad'), aprobacionDe: sello(e, 'aprobacion') } : {}),
  };
}

/** Cifras por tipo de los encargos entregados, y cuántos hay abiertos en cada etapa. */
export function resumenEncargos() {
  const etapas = negocioAll<{ etapa: EtapaEncargo; n: number }>('SELECT etapa, COUNT(*) AS n FROM encargos_web GROUP BY etapa');
  const tipos = negocioAll<{ tipo: TipoEncargo; entregados: number; dias: number | null; agente: number; persona: number; limpios: number }>(
    `SELECT e.tipo,
            COUNT(*) AS entregados,
            AVG((e.entregado_at - q.paid_at) / 86400000.0) AS dias,
            AVG((SELECT COALESCE(SUM(m.minutos), 0) FROM minutos_trabajo m WHERE m.encargo_id = e.id AND m.quien = 'agente')) AS agente,
            AVG((SELECT COALESCE(SUM(m.minutos), 0) FROM minutos_trabajo m WHERE m.encargo_id = e.id AND m.quien = 'persona')) AS persona,
            SUM(e.devoluciones = 0) AS limpios
       FROM encargos_web e JOIN quotes q ON q.id = e.quote_id
      WHERE e.etapa = 'entregado'
      GROUP BY e.tipo ORDER BY e.tipo`,
  );
  return {
    maxConstruccion: maxConstruccion(),
    porEtapa: Object.fromEntries(ETAPAS_ENCARGO.map((x) => [x, etapas.find((r) => r.etapa === x)?.n ?? 0])) as Record<EtapaEncargo, number>,
    entregados: tipos.map((t) => ({
      tipo: t.tipo,
      cantidad: t.entregados,
      diasDesdeElCobro: t.dias === null ? null : Math.round(t.dias * 10) / 10,
      minutosAgente: Math.round(t.agente),
      minutosPersona: Math.round(t.persona),
      aLaPrimera: t.limpios,
    })),
  };
}

/** Cómo ve el cliente cada etapa. Una cancelada no se le enseña. */
const ESTADO_CLIENTE: Record<Exclude<EtapaEncargo, 'cancelado'>, 'preparacion' | 'construccion' | 'revision' | 'para_ti' | 'publicacion' | 'entregado'> = {
  ficha: 'preparacion',
  construccion: 'construccion',
  revision: 'revision',
  cliente: 'para_ti',
  publicacion: 'publicacion',
  entregado: 'entregado',
};

/** Los encargos de una cuenta: sin repositorio, controles, notas, bloqueos ni minutos. */
export function encargosDeCuenta(workspaceId: string) {
  return negocioAll<EncargoRow>(
    `SELECT e.* FROM quotes q JOIN encargos_web e ON e.quote_id = q.id
      WHERE q.workspace_id = ? AND e.etapa <> 'cancelado' ORDER BY e.created_at DESC LIMIT 50`,
    workspaceId,
  ).map((e) => {
    const paraVer = e.etapa === 'cliente' && !e.bloqueo;
    return {
      id: e.id,
      titulo: e.titulo,
      tipo: e.tipo,
      estado: ESTADO_CLIENTE[e.etapa as Exclude<EtapaEncargo, 'cancelado'>],
      // La dirección y la versión, solo cuando puede dar su conformidad.
      urlPrueba: paraVer ? e.url_prueba : null,
      version: paraVer ? e.commit_sha : null,
      // Lo que acepta: se enseña tal cual, y al aceptar se devuelve su huella.
      texto: paraVer ? textoConformidad(getQuote(e.quote_id)!) : null,
      conformidad: e.conformidad_commit && e.conformidad_commit === e.commit_sha ? e.conformidad_at : null,
      entregado: e.entregado_at,
    };
  });
}

/**
 * Los de la copia de los datos de la cuenta (RGPD): todos, también los
 * cancelados, y con la fecha de cada conformidad aunque la versión cambiara después.
 */
export function encargosParaExportar(workspaceId: string) {
  return negocioAll(
    `SELECT e.id, e.titulo, e.tipo, e.etapa, e.created_at AS creado, e.conformidad_commit AS versionConforme,
            e.conformidad_at AS conformidad, e.conformidad_por AS conformidadDe, e.entregado_at AS entregado
       FROM quotes q JOIN encargos_web e ON e.quote_id = q.id WHERE q.workspace_id = ? ORDER BY e.created_at`,
    workspaceId,
  );
}

/** El cliente da su conformidad con la versión que ha visto, siempre de un encargo de su cuenta. */
export function conformidadDelCliente(
  id: string,
  workspaceId: string,
  c: { commit: string; texto: string; nombre: string },
  persona: { id: string; email: string },
): EncargoRow {
  return transaction(() => {
    const e = getEncargo(id);
    const presupuesto = getQuote(e.quote_id);
    // La misma respuesta exista o no: no se dice nada de otras cuentas.
    if (presupuesto?.workspace_id !== workspaceId) throw new EncargoError(404, 'not_found', 'El encargo no existe.');
    exigirSinBloqueo(e);
    const texto = textoConformidad(presupuesto);
    if (c.texto !== texto.huella) throw new EncargoError(409, 'otro_texto', 'El texto de la conformidad ha cambiado. Vuelve a cargar la página y léelo antes de aceptar.');
    const despues = aceptarVersion(id, 'conformidad', c.commit, { nombre: 'cliente', persona: persona.email, admin: false });
    // Repetirla no la cambia: vale la primera.
    if (e.conformidad_commit !== c.commit) {
      guardarPruebaDeConformidad({
        workspaceId,
        presupuesto,
        texto,
        commit: c.commit,
        urlPrueba: e.url_prueba ?? '',
        nombre: c.nombre,
        email: persona.email,
        userId: persona.id,
        at: despues.conformidad_at!,
      });
    }
    return despues;
  });
}

/**
 * Supresión de la cuenta: vacía el encargo de un presupuesto que también se
 * vacía. Quedan el tipo, las fechas y los controles, que no dicen de quién era.
 * La conformidad sigue, bloqueada, en `aceptaciones_legales` (`conformidadweb.ts`).
 */
export function vaciarEncargo(quoteId: string): void {
  const e = negocioGet<EncargoRow>('SELECT * FROM encargos_web WHERE quote_id = ?', quoteId);
  if (!e) return;
  negocioRun(
    `UPDATE encargos_web SET titulo = 'Suprimido', repositorio = NULL, url_prueba = NULL, bloqueo = NULL, conformidad_por = NULL,
            equipo = NULL, reserva_hash = NULL, reserva_hasta = NULL, etapa = CASE WHEN etapa = 'entregado' THEN etapa ELSE 'cancelado' END
      WHERE id = ?`,
    e.id,
  );
  // Notas y motivos son texto libre.
  negocioRun('UPDATE encargos_web_controles SET nota = NULL WHERE encargo_id = ?', e.id);
  negocioRun('DELETE FROM encargos_web_eventos WHERE encargo_id = ?', e.id);
  // El aviso de bloqueo lleva el título y el motivo, y no la cuenta.
  negocioRun('DELETE FROM alerts WHERE dedupe_key GLOB ?', `encargo_web:${e.id}:*`);
}
