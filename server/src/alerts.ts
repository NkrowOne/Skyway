import { auditSystem } from './audit';
import { getProject, getService, insertAlert, resolveAllOpenServiceAlerts, resolveOpenServiceAlerts, trasGuardar } from './db';
import { OutgoingAlert, dispatchToChannelsDetailed } from './notify';
import { AlertSeverity } from './types';

/** Última auditoría de fallo por canal: como mucho una entrada por hora y canal. */
const ultimoFalloAuditado = new Map<string, number>();
const AUDITAR_FALLO_CADA_MS = 3_600_000;

function registrarFalloEnvio(canal: string, contexto: string, motivo: string): void {
  // Sin logger a mano fuera de una petición: el prefijo permite filtrarlo.
  console.warn(`[alertas] no se pudo enviar ${contexto} por ${canal}: ${motivo}`);
  const ahora = Date.now();
  if (ahora - (ultimoFalloAuditado.get(canal) ?? 0) < AUDITAR_FALLO_CADA_MS) return;
  ultimoFalloAuditado.set(canal, ahora);
  auditSystem('alert_dispatch_failed', `${canal}: ${motivo} — ${contexto}`.slice(0, 300));
}

/**
 * Un aviso que no sale a la primera se repite, solo por el canal que ha fallado.
 * El 23-12-2026, con las webs sin entrada, Telegram tardó más de 6 segundos y los
 * primeros avisos graves no llegaron: era la única vía que no pasaba por esa entrada.
 */
const REINTENTOS_MS = [15_000, 60_000, 5 * 60_000];

function enviarConReintentos(alerta: OutgoingAlert, contexto: string, intento = 0, solo?: string[]): void {
  dispatchToChannelsDetailed(alerta, solo)
    .then((fallos) => {
      const espera = REINTENTOS_MS[intento];
      const repetir = espera === undefined ? [] : fallos.filter((f) => !f.definitivo).map((f) => f.channel);
      for (const f of fallos) if (!repetir.includes(f.channel)) registrarFalloEnvio(f.channel, contexto, f.error);
      if (repetir.length > 0) setTimeout(() => enviarConReintentos(alerta, contexto, intento + 1, repetir), espera).unref();
    })
    .catch((err: unknown) => registrarFalloEnvio('canales', contexto, err instanceof Error ? err.message : String(err)));
}

/**
 * Envío a los canales externos en segundo plano, sin bloquear al llamante. El
 * antiguo `.catch(() => {})` tragaba tanto un rechazo como la lista de canales
 * fallidos que devuelve el envío: Discord o Telegram podían llevar semanas rotos
 * sin que nadie lo supiera. Se deja traza en el log y, acotada, en la auditoría
 * (las alertas ya llegan deduplicadas, así que no hay avalancha de entradas).
 */
function enviarACanales(alerta: OutgoingAlert): void {
  const contexto = `«${alerta.title}»${alerta.project ? ` · ${alerta.project}` : ''}`;
  // Fuera de la transacción de quien avisa: si se deshace, no ha pasado nada que contar.
  trasGuardar(() => enviarConReintentos(alerta, contexto));
}

/**
 * Tipo de la alerta del sondeo del auto-deploy que no consigue leer la rama.
 * Vive aquí, y no en autodeploy.ts, para que el desplegador pueda excluirla al
 * resolver sin importar el sondeo (que ya importa al desplegador).
 */
export const AUTODEPLOY_ALERT_TYPE = 'autodeploy_failing';

/**
 * Aviso único de los servicios ya desplegados que pasan a «una sola copia» de
 * forma automática (`deploy/avisoestrategia.ts`). Un despliegue correcto no lo
 * resuelve: precisamente desde el despliegue siguiente se nota el cambio.
 */
export const ESTRATEGIA_ALERT_TYPE = 'estrategia_una_sola_copia';
/**
 * La versión anterior no atendió SIGTERM y se detuvo con SIGKILL en un
 * despliegue con «una sola copia»: la gracia entera fue tiempo sin servicio. La
 * resuelve el siguiente despliegue cuya parada no se fuerza, no cualquiera.
 */
export const PARADA_FORZADA_ALERT_TYPE = 'parada_forzada';

export interface FireAlertInput {
  severity: AlertSeverity;
  type: string;
  serviceId?: string | null;
  projectId?: string | null;
  title: string;
  message: string;
  explanation?: string | null;
  /** Con dedupe, no se crea otra alerta si ya hay una abierta del mismo tipo. */
  dedupe?: boolean;
  /** Clave de dedupe explícita para alertas sin servicio (p. ej. de sistema). */
  dedupeKey?: string;
  /**
   * Un problema que va y viene es una sola alerta: si vuelve antes de este
   * tiempo se reabre la anterior y no se envía otra vez a los canales.
   */
  repetirTrasMs?: number;
  /** No enviar a canales externos (solo campana in-app). */
  quiet?: boolean;
  /** Enviarla también con el servidor en espera (`espera.ts`). */
  aunEnEspera?: boolean;
  /**
   * Despliegue correcto al que volvía el despliegue fallido o interrumpido: la
   * alerta ofrece «Volver a esta versión» en vez de «Desplegar» (la cabeza).
   */
  rollbackTo?: string | null;
}

/** Crea una alerta (con dedupe) y la envía a los canales configurados. Devuelve si es nueva. */
export function fireAlert(input: FireAlertInput): boolean {
  const service = input.serviceId ? getService(input.serviceId) : undefined;
  const projectId = input.projectId ?? service?.project_id ?? null;
  const project = projectId ? getProject(projectId) : undefined;

  if (service && (service.config as any).alertsMuted) return false;

  const dedupeKey =
    input.dedupeKey ?? (input.dedupe && input.serviceId ? `${input.serviceId}:${input.type}` : null);
  const row = insertAlert({
    severity: input.severity,
    type: input.type,
    project_id: projectId,
    service_id: input.serviceId ?? null,
    title: input.title,
    message: input.message,
    explanation: input.explanation ?? null,
    dedupe_key: dedupeKey,
    rollback_to: input.rollbackTo ?? null,
    repeat_after_ms: input.repetirTrasMs,
  });
  if (!row) return false; // ya había una abierta idéntica, o se ha reabierto la anterior

  if (!input.quiet) {
    enviarACanales({
      severity: input.severity,
      title: input.title,
      message: input.message,
      explanation: input.explanation,
      project: project?.name ?? null,
      service: service?.name ?? null,
      aunEnEspera: input.aunEnEspera,
    });
  }
  return true;
}

/** Dice en los canales que ha terminado un problema grave que no es de un servicio. */
export function avisarResuelto(titulo: string): void {
  enviarACanales({ severity: 'info', title: `Resuelto: ${titulo}`, message: 'La incidencia ya está resuelta.' });
}

/** Crea una alerta ligada a una CUENTA de cliente (facturación, uso, morosidad). */
export function fireWorkspaceAlert(input: {
  severity: AlertSeverity;
  workspaceId: string;
  type: string;
  title: string;
  message: string;
  explanation?: string | null;
  /** Clave de dedupe (incluye el ciclo para que se reevalúe cada periodo). */
  dedupeKey: string;
  quiet?: boolean;
}): void {
  const row = insertAlert({
    severity: input.severity,
    type: input.type,
    workspace_id: input.workspaceId,
    title: input.title,
    message: input.message,
    explanation: input.explanation ?? null,
    dedupe_key: input.dedupeKey,
  });
  if (!row) return; // ya había una abierta idéntica
  if (!input.quiet) {
    enviarACanales({
      severity: input.severity,
      title: input.title,
      message: input.message,
      explanation: input.explanation,
      project: null,
      service: null,
    });
  }
}

/** Resuelve las alertas abiertas de un tipo para un servicio (p. ej. al recuperarse). */
export function resolveServiceAlerts(serviceId: string, type: string, notifyRecovery = false): void {
  const resolved = resolveOpenServiceAlerts(serviceId, type);
  if (resolved.length > 0 && notifyRecovery) {
    const service = getService(serviceId);
    const project = service ? getProject(service.project_id) : undefined;
    enviarACanales({
      severity: 'info',
      title: 'Servicio recuperado',
      message: `"${service?.name ?? serviceId}" vuelve a estar en ejecución.`,
      project: project?.name ?? null,
      service: service?.name ?? null,
    });
  }
}

/**
 * Resuelve las alertas abiertas de un servicio (p. ej. al redesplegar con
 * éxito), salvo las de `exceptTypes`: las que un despliegue correcto no
 * desmiente, como la del sondeo del auto-deploy.
 */
export function resolveAllServiceAlerts(serviceId: string, notifyRecovery = false, exceptTypes: readonly string[] = []): void {
  const resolved = resolveAllOpenServiceAlerts(serviceId, exceptTypes);
  if (resolved.length > 0 && notifyRecovery) {
    const service = getService(serviceId);
    const project = service ? getProject(service.project_id) : undefined;
    enviarACanales({
      severity: 'info',
      title: 'Servicio recuperado',
      message: `"${service?.name ?? serviceId}" se ha desplegado correctamente y sus incidencias se han resuelto.`,
      project: project?.name ?? null,
      service: service?.name ?? null,
    });
  }
}
