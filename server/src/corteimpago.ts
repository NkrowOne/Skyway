/**
 * Vencimiento por impago de la web y el correo de una cuenta.
 *
 * `billingauto.ts` decide la etapa de impago dentro del ciclo, que es síncrono
 * y no puede esperar a Docker ni a Mailway. Este módulo hace el trabajo de
 * fuera: en la suspensión (etapa 2) para los servicios web de la cuenta y
 * suspende su cliente de Mailway (los buzones no inician sesión ni envían; el
 * correo que llega se sigue recibiendo); al pagar, deshace las dos cosas.
 *
 * - El objetivo se guarda en `cortes_impago` ANTES de tocar nada: un reinicio,
 *   Docker parado o Mailway caído dejan el trabajo pendiente y el ciclo
 *   siguiente lo retoma. Nada de aquí lanza fuera del ciclo.
 * - Solo se deshace lo que hizo el impago. Los servicios que para quedan en
 *   `cortes_impago_servicios`; al pagar se arrancan esos y ninguno más (uno que
 *   el operador había parado a mano sigue parado). Del correo, igual: solo se
 *   reactiva un cliente de Mailway que suspendió el impago.
 * - Mientras dura el corte nada vuelve a poner en marcha la web sin que la
 *   administración la inicie: los despliegues quedan retenidos y el propietario
 *   no puede iniciarla (`cortado.ts`). Al pagar se despliega lo retenido.
 * - Las bases de datos no se paran: no sirven nada al público y pararlas solo
 *   arriesga los datos. Tampoco el proyecto de Mailway, aunque sea de la cuenta.
 */
import { auditSystem } from './audit';
import { fireWorkspaceAlert } from './alerts';
import { getProject, getService, getWorkspace, listServices, listWorkspaceProjects, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, setServiceStopped, trasGuardar } from './db';
import { desplegarRetenidos, retenerDespliegueEnMarcha } from './deploy/deployer';
import { dockerAvailable } from './docker/client';
import { getClientByRef, mailwayConfigured, mailwayProject, projectExternalRef, setClientSuspended, workspaceExternalRef } from './mailway';
import { pararOArrancarServicio } from './routes/services';
import { safeParse } from './util';

export type ObjetivoCorte = 'suspendido' | 'activo';

interface FilaCorte {
  workspace_id: string;
  objetivo: ObjetivoCorte;
  web_hecho: number;
  correo_hecho: number;
  correo_clientes: string;
  intentos: number;
  ultimo_error: string | null;
}

interface FilaServicioCortado {
  service_id: string;
  workspace_id: string;
  parado: number;
}

/** Trabajo en marcha por cuenta: dos pasadas no paran ni arrancan lo mismo a la vez. */
const enCurso = new Set<string>();

const silencioso = { info: () => undefined, warn: () => undefined };

/**
 * Anota lo que el impago quiere para la cuenta. Síncrona e idempotente: la
 * llama el ciclo de facturación al suspender (y al cancelar, por si la cuenta
 * pasó directamente a esa etapa) y al reactivarse tras el pago. Arranca el
 * trabajo en segundo plano sin esperarlo.
 */
export function programarCorte(workspaceId: string, objetivo: ObjetivoCorte): void {
  const ahora = Date.now();
  const actual = negocioGet<FilaCorte>('SELECT * FROM cortes_impago WHERE workspace_id = ?', workspaceId);
  if (objetivo === 'activo') {
    // Sin nada cortado no hay nada que deshacer (una cuenta que solo llegó a «vencida»).
    const servicios = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM cortes_impago_servicios WHERE workspace_id = ?', workspaceId)?.n ?? 0;
    if (!actual && servicios === 0) return;
    if (actual?.objetivo === 'activo') return;
  } else if (actual?.objetivo === 'suspendido') {
    return;
  }
  if (actual) {
    // Al cambiar de objetivo, cada parte vuelve a estar por hacer. La lista de
    // clientes de Mailway suspendidos se conserva: es lo que hay que reactivar.
    negocioRun(
      'UPDATE cortes_impago SET objetivo = ?, web_hecho = 0, correo_hecho = 0, intentos = 0, ultimo_error = NULL, updated_at = ? WHERE workspace_id = ?',
      objetivo,
      ahora,
      workspaceId,
    );
  } else {
    negocioRun(
      'INSERT INTO cortes_impago (workspace_id, objetivo, web_hecho, correo_hecho, correo_clientes, created_at, updated_at) VALUES (?, ?, 0, 0, ?, ?, ?)',
      workspaceId,
      objetivo,
      '[]',
      ahora,
      ahora,
    );
  }
  // La reactivación se anota en la misma transacción que el cobro: el trabajo empieza al quedar guardada.
  trasGuardar(() => void aplicarCorte(workspaceId).catch(() => undefined));
}

function errorTexto(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/** Clientes de Mailway de la cuenta: el de la cuenta y los propios de sus proyectos (los de antes de compartirlo). */
async function clientesDeCorreo(workspaceId: string): Promise<{ id: string; suspended: boolean }[]> {
  const refs = [workspaceExternalRef(workspaceId), ...listWorkspaceProjects(workspaceId).map((p) => projectExternalRef(p.id))];
  const vistos = new Map<string, { id: string; suspended: boolean }>();
  for (const ref of refs) {
    const c = await getClientByRef(ref);
    if (c && !vistos.has(c.id)) vistos.set(c.id, { id: c.id, suspended: !!c.suspended });
  }
  return [...vistos.values()];
}

async function suspenderCorreo(f: FilaCorte): Promise<void> {
  if (!mailwayConfigured()) return; // sin Mailway no hay correo que suspender
  const yaSuspendidos = new Set(safeParse<string[]>(f.correo_clientes, []));
  for (const c of await clientesDeCorreo(f.workspace_id)) {
    // Uno que ya estaba suspendido y no lo suspendió el impago es decisión del
    // operador: no se apunta, y pagar no lo reactiva.
    if (c.suspended && !yaSuspendidos.has(c.id)) continue;
    // Se apunta ANTES de pedirlo: si la respuesta se pierde, al pagar se reactiva igual.
    yaSuspendidos.add(c.id);
    negocioRun('UPDATE cortes_impago SET correo_clientes = ? WHERE workspace_id = ?', JSON.stringify([...yaSuspendidos]), f.workspace_id);
    await setClientSuspended(c.id, true);
  }
}

async function reactivarCorreo(f: FilaCorte): Promise<void> {
  const pendientes = safeParse<string[]>(f.correo_clientes, []);
  if (pendientes.length === 0) return;
  if (!mailwayConfigured()) throw new Error('Mailway no está configurado: el correo sigue suspendido.');
  const quedan = [...pendientes];
  for (const id of pendientes) {
    await setClientSuspended(id, false);
    quedan.splice(quedan.indexOf(id), 1);
    negocioRun('UPDATE cortes_impago SET correo_clientes = ? WHERE workspace_id = ?', JSON.stringify(quedan), f.workspace_id);
  }
}

async function pararWeb(workspaceId: string): Promise<void> {
  const mailway = mailwayProject()?.id ?? null;
  let fallo: unknown = null;
  for (const project of listWorkspaceProjects(workspaceId)) {
    if (project.id === mailway) continue;
    for (const service of listServices(project.id)) {
      if (service.type === 'database') continue;
      const ya = negocioGet<FilaServicioCortado>('SELECT * FROM cortes_impago_servicios WHERE service_id = ?', service.id);
      // Un despliegue a medias crearía su contenedor después de la parada: se
      // corta antes. Si no termina a tiempo, el ciclo siguiente lo reintenta.
      if (!(await retenerDespliegueEnMarcha(service.id))) {
        fallo = new Error(`«${service.name}» tiene un despliegue en curso que no se ha podido detener.`);
        continue;
      }
      // Uno parado a mano (y que no paró el impago) se queda como está y no se apunta.
      if (service.stopped_at && !ya) continue;
      if (ya?.parado) continue;
      if (!ya) {
        negocioRun('INSERT INTO cortes_impago_servicios (service_id, workspace_id, parado, created_at) VALUES (?, ?, 0, ?)', service.id, workspaceId, Date.now());
      }
      try {
        await pararOArrancarServicio(project, service, 'stop', silencioso);
        negocioRun('UPDATE cortes_impago_servicios SET parado = 1 WHERE service_id = ?', service.id);
        auditSystem('dunning_service_stopped', `${service.name} (${project.name})`, { type: 'service', id: service.id });
      } catch (err) {
        fallo = err;
      }
    }
  }
  if (fallo) throw fallo;
}

async function arrancarWeb(workspaceId: string): Promise<void> {
  let fallo: unknown = null;
  const sinContenedor: string[] = [];
  for (const fila of negocioAll<FilaServicioCortado>('SELECT * FROM cortes_impago_servicios WHERE workspace_id = ?', workspaceId)) {
    const service = getService(fila.service_id);
    const project = service ? getProject(service.project_id) : undefined;
    // Se arranca lo que paró el impago y sigue parado. Si el operador lo arrancó
    // entretanto (o lo borró), no hay nada que hacer. Uno que no llegó a pararse
    // del todo se arranca igualmente: arrancar lo que ya está en marcha no cambia nada.
    const arrancar = !!service && !!project && (fila.parado ? !!service.stopped_at : !service.stopped_at);
    if (arrancar) {
      try {
        if ((await pararOArrancarServicio(project!, service!, 'start', silencioso)) === 0) {
          sinContenedor.push(service!.id); // su fila se quita cuando se haya pedido recrearlo
          continue;
        }
        auditSystem('dunning_service_started', `${service!.name} (${project!.name})`, { type: 'service', id: service!.id });
      } catch (err) {
        fallo = err;
        continue;
      }
    }
    negocioRun('DELETE FROM cortes_impago_servicios WHERE service_id = ?', fila.service_id);
  }
  // Primero vuelve la versión que había y después se despliega lo que llegó
  // durante el corte: si falla, la web sigue en marcha con la anterior.
  await desplegarRetenidos(workspaceId, sinContenedor);
  for (const id of sinContenedor) {
    setServiceStopped(id, false);
    negocioRun('DELETE FROM cortes_impago_servicios WHERE service_id = ?', id);
    auditSystem('dunning_service_recreated', getService(id)?.name ?? id, { type: 'service', id });
  }
  if (fallo) throw fallo;
}

/**
 * Lleva una cuenta a su objetivo. Nunca lanza: lo que falla queda en la fila,
 * con una alerta en la cuenta, y se reintenta en el ciclo siguiente.
 */
export async function aplicarCorte(workspaceId: string): Promise<void> {
  if (enCurso.has(workspaceId)) return;
  enCurso.add(workspaceId);
  try {
    const f = negocioGet<FilaCorte>('SELECT * FROM cortes_impago WHERE workspace_id = ?', workspaceId);
    if (!f) return;
    const ws = getWorkspace(workspaceId);
    if (!ws) {
      negocioRun('DELETE FROM cortes_impago WHERE workspace_id = ?', workspaceId);
      negocioRun('DELETE FROM cortes_impago_servicios WHERE workspace_id = ?', workspaceId);
      return;
    }
    const suspender = f.objetivo === 'suspendido';
    const errores: string[] = [];
    if (!f.correo_hecho) {
      try {
        if (suspender) await suspenderCorreo(f);
        else await reactivarCorreo(negocioGet<FilaCorte>('SELECT * FROM cortes_impago WHERE workspace_id = ?', workspaceId) ?? f);
        negocioRun('UPDATE cortes_impago SET correo_hecho = 1 WHERE workspace_id = ? AND objetivo = ?', workspaceId, f.objetivo);
        auditSystem(suspender ? 'dunning_mail_suspended' : 'dunning_mail_resumed', ws.name, { type: 'workspace', id: workspaceId });
      } catch (err) {
        errores.push(`correo: ${errorTexto(err)}`);
      }
    }
    if (!f.web_hecho) {
      // Sin Docker no se puede parar ni arrancar nada: se deja para el ciclo siguiente, sin alerta.
      if (await dockerAvailable()) {
        try {
          if (suspender) await pararWeb(workspaceId);
          else await arrancarWeb(workspaceId);
          negocioRun('UPDATE cortes_impago SET web_hecho = 1 WHERE workspace_id = ? AND objetivo = ?', workspaceId, f.objetivo);
        } catch (err) {
          errores.push(`web: ${errorTexto(err)}`);
        }
      }
    }
    const ahora = Date.now();
    const dedupe = `ws:${workspaceId}:corte_impago_fallido`;
    if (errores.length > 0) {
      negocioRun(
        'UPDATE cortes_impago SET intentos = intentos + 1, ultimo_error = ?, updated_at = ? WHERE workspace_id = ? AND objetivo = ?',
        errores.join(' · ').slice(0, 500),
        ahora,
        workspaceId,
        f.objetivo,
      );
      // Una sola alerta viva por cuenta: el ciclo reintenta cada 10 minutos.
      fireWorkspaceAlert({
        severity: 'warning',
        workspaceId,
        type: 'dunning_cut_failed',
        title: suspender ? `No se ha podido suspender la web o el correo — ${ws.name}` : `No se ha podido reactivar la web o el correo — ${ws.name}`,
        message: errores.join(' · ').slice(0, 300),
        explanation: 'Se reintenta automáticamente cada 10 minutos. Si persiste, revisa Docker y la conexión con Mailway.',
        dedupeKey: dedupe,
      });
      if (f.intentos === 0) auditSystem('dunning_cut_failed', `${ws.name}: ${errores.join(' · ').slice(0, 200)}`, { type: 'workspace', id: workspaceId });
      return;
    }
    const final = negocioGet<FilaCorte>('SELECT * FROM cortes_impago WHERE workspace_id = ?', workspaceId);
    if (final && final.objetivo === f.objetivo && final.web_hecho && final.correo_hecho) {
      resolveAlertsByDedupe(dedupe);
      // Reactivada del todo: la fila ya no hace falta (la de los servicios se vació al arrancarlos).
      if (final.objetivo === 'activo' && safeParse<string[]>(final.correo_clientes, []).length === 0) {
        negocioRun("DELETE FROM cortes_impago WHERE workspace_id = ? AND objetivo = 'activo'", workspaceId);
      }
    }
  } catch (err) {
    auditSystem('dunning_cut_failed', `${workspaceId}: ${errorTexto(err).slice(0, 200)}`, { type: 'workspace', id: workspaceId });
  } finally {
    enCurso.delete(workspaceId);
  }
}

/** Ciclo de 10 minutos: retoma cada corte o reactivación pendiente. Nunca lanza. */
export async function cortesImpagoTick(): Promise<void> {
  let pendientes: { workspace_id: string }[] = [];
  try {
    pendientes = negocioAll<{ workspace_id: string }>('SELECT workspace_id FROM cortes_impago WHERE web_hecho = 0 OR correo_hecho = 0');
  } catch {
    return;
  }
  for (const p of pendientes) await aplicarCorte(p.workspace_id);
}
