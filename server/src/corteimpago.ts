/**
 * Corte de la web y el correo de una cuenta, por impago o por el fin del contrato.
 *
 * `billingauto.ts` decide la etapa de impago dentro del ciclo, que es síncrono
 * y no puede esperar a Docker ni a Mailway, y `supresion.ts` termina el
 * contrato. Este módulo hace el trabajo de fuera: para los servicios web de la
 * cuenta y suspende su cliente de Mailway (los buzones no inician sesión ni
 * envían; el correo que llega se sigue recibiendo); al levantar el corte,
 * deshace las dos cosas.
 *
 * - Hay UN corte por cuenta, con su motivo. Pagar levanta el del impago, nunca
 *   el del contrato: quien se fue debiendo una factura y la paga no vuelve a
 *   tener la web publicada. El del contrato se levanta al deshacer su fin o
 *   cuando el cliente vuelve con una cuota nueva (`levantarAlVolver`).
 * - El objetivo se guarda en `cortes_impago` ANTES de tocar nada: un reinicio,
 *   Docker parado o Mailway caído dejan el trabajo pendiente y el ciclo
 *   siguiente lo retoma. Nada de aquí lanza fuera del ciclo.
 * - Solo se deshace lo que hizo el corte. Los servicios que para quedan en
 *   `cortes_impago_servicios`; al levantarlo se arrancan esos y ninguno más (uno que
 *   el operador había parado a mano sigue parado). Del correo, igual: solo se
 *   reactiva un cliente de Mailway que suspendió el corte.
 * - Mientras dura el corte nada vuelve a poner en marcha la web sin que la
 *   administración la inicie: los despliegues quedan retenidos y el propietario
 *   no puede iniciarla (`cortado.ts`). Al levantarlo se despliega lo retenido.
 * - Un contrato terminado cierra también la recepción del correo, después: al
 *   acabar el plazo de descarga o cuando el cliente lo pide por escrito
 *   (`programarRecepcion`). Mientras tanto, lo que llega se guarda para él.
 * - Las bases de datos no se paran: no sirven nada al público y pararlas solo
 *   arriesga los datos. Tampoco el proyecto de Mailway, aunque sea de la cuenta.
 */
import { auditSystem } from './audit';
import { fireWorkspaceAlert } from './alerts';
import { avisarReactivacion } from './avisosimpago';
import { corteDeCuenta, type MotivoCorte } from './cortado';
import { getMailwayLink, getProject, getService, getWorkspace, listServices, listWorkspaceProjects, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, setServiceStopped, trasGuardar } from './db';
import { desplegarRetenidos, retenerDespliegueEnMarcha } from './deploy/deployer';
import { dockerAvailable } from './docker/client';
import { enOtroServidor } from './enotroservidor';
import { type MailwayDomain, getClientByRef, listClientDomains, mailwayConfigured, mailwayProject, noExisteEnMailway, projectExternalRef, setClientReceptionClosed, setClientSuspended, workspaceExternalRef } from './mailway';
import { pararOArrancarServicio } from './routes/services';
import { safeParse } from './util';

export type ObjetivoCorte = 'suspendido' | 'activo';

interface FilaCorte {
  workspace_id: string;
  objetivo: ObjetivoCorte;
  motivo: MotivoCorte;
  web_hecho: number;
  correo_hecho: number;
  correo_clientes: string;
  /** Desde cuándo sus buzones rechazan el correo que llega; null, lo reciben. */
  recepcion_at: number | null;
  recepcion_hecho: number;
  /** Desde cuándo todos sus dominios reciben el correo en otro proveedor; null, alguno sigue aquí. */
  correo_fuera_at: number | null;
  /** Reactivada tras el pago: desde cuándo se debe al cliente el correo que se lo dice; null, ninguno. */
  vuelta_at: number | null;
  vuelta_intento_at: number | null;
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

/** Actividad de la cuenta en cada paso, según el motivo del corte. */
const ACCIONES: Record<MotivoCorte, Record<'correoFuera' | 'correoDentro' | 'webFuera' | 'webDentro' | 'webRecreada', string>> = {
  impago: {
    correoFuera: 'dunning_mail_suspended',
    correoDentro: 'dunning_mail_resumed',
    webFuera: 'dunning_service_stopped',
    webDentro: 'dunning_service_started',
    webRecreada: 'dunning_service_recreated',
  },
  contrato: {
    correoFuera: 'contrato_correo_cerrado',
    correoDentro: 'contrato_correo_abierto',
    webFuera: 'contrato_servicio_parado',
    webDentro: 'contrato_servicio_arrancado',
    webRecreada: 'contrato_servicio_recreado',
  },
};

/**
 * Anota lo que se quiere para la cuenta. Síncrona e idempotente: la llaman el
 * ciclo de facturación al suspender (y al cancelar, por si la cuenta pasó
 * directamente a esa etapa) y al reactivarse tras el pago, y `supresion.ts` al
 * terminar el contrato o deshacer su fin. Arranca el trabajo en segundo plano
 * sin esperarlo. Con `avisar`, el cliente recibe un correo cuando ya ha vuelto
 * todo, no antes.
 */
export function programarCorte(workspaceId: string, objetivo: ObjetivoCorte, motivo: MotivoCorte = 'impago', { avisar = false } = {}): void {
  const ahora = Date.now();
  const actual = negocioGet<FilaCorte>('SELECT * FROM cortes_impago WHERE workspace_id = ?', workspaceId);
  if (objetivo === 'activo') {
    // Sin nada cortado no hay nada que deshacer (una cuenta que solo llegó a «vencida»).
    const servicios = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM cortes_impago_servicios WHERE workspace_id = ?', workspaceId)?.n ?? 0;
    if (!actual && servicios === 0) return;
    if (actual?.objetivo === 'activo') return;
    // Pagar no devuelve los servicios de un contrato terminado.
    if (actual && actual.motivo !== motivo) return;
  } else if (actual?.objetivo === 'suspendido') {
    // Ya está todo cortado. El fin del contrato manda sobre el impago: pagar ya no lo levanta.
    if (motivo === 'contrato' && actual.motivo !== motivo) {
      negocioRun("UPDATE cortes_impago SET motivo = 'contrato', updated_at = ? WHERE workspace_id = ?", ahora, workspaceId);
    }
    return;
  }
  if (actual) {
    // Al cambiar de objetivo, cada parte vuelve a estar por hacer. La lista de
    // clientes de Mailway suspendidos se conserva: es lo que hay que reactivar.
    // La recepción no: Mailway la abre al reactivar el cliente.
    negocioRun(
      'UPDATE cortes_impago SET objetivo = ?, motivo = ?, web_hecho = 0, correo_hecho = 0, recepcion_at = NULL, recepcion_hecho = 1, correo_fuera_at = NULL, vuelta_at = ?, vuelta_intento_at = NULL, intentos = 0, ultimo_error = NULL, updated_at = ? WHERE workspace_id = ?',
      objetivo,
      motivo,
      objetivo === 'activo' && avisar ? ahora : null,
      ahora,
      workspaceId,
    );
  } else {
    negocioRun(
      'INSERT INTO cortes_impago (workspace_id, objetivo, motivo, web_hecho, correo_hecho, correo_clientes, created_at, updated_at) VALUES (?, ?, ?, 0, 0, ?, ?, ?)',
      workspaceId,
      objetivo,
      motivo,
      '[]',
      ahora,
      ahora,
    );
  }
  // La reactivación se anota en la misma transacción que el cobro: el trabajo empieza al quedar guardada.
  trasGuardar(() => void aplicarCorte(workspaceId).catch(() => undefined));
}

/**
 * El fin del contrato ya no cuenta: vuelven la web y el correo, salvo que la
 * cuenta siga suspendida por impago; entonces vuelven al pagar.
 */
export function levantarCorteDeContrato(workspaceId: string): void {
  if (corteDeCuenta(workspaceId) !== 'contrato') return;
  if ((getWorkspace(workspaceId)?.dunning_stage ?? 0) >= 2) {
    // Por impago no se accede al correo, pero se sigue recibiendo.
    programarRecepcion(workspaceId, false);
    negocioRun("UPDATE cortes_impago SET motivo = 'impago', updated_at = ? WHERE workspace_id = ?", Date.now(), workspaceId);
    return;
  }
  programarCorte(workspaceId, 'activo', 'contrato');
}

/**
 * Cuánto siguen recibiendo los buzones desde que el dominio usa otro
 * proveedor: cubre los mensajes que aún llegan por la dirección anterior
 * (Legal, 23-12-2026).
 */
const TRAS_CAMBIO_DE_PROVEEDOR_MS = 3 * 86_400_000;

export interface EstadoRecepcion {
  cerradaAt: number | null;
  aplicada: boolean;
  /** Sus dominios ya reciben en otro proveedor: cuándo se cierran, o se cerraron, sus buzones por ese motivo. */
  cierreAt: number | null;
}

/** Estado de la recepción de correo de un contrato terminado; null si su corte no es ese o no ha cerrado ningún buzón. */
export function recepcionDe(workspaceId: string): EstadoRecepcion | null {
  const f = negocioGet<FilaCorte>("SELECT * FROM cortes_impago WHERE workspace_id = ? AND objetivo = 'suspendido' AND motivo = 'contrato'", workspaceId);
  if (!f || safeParse<string[]>(f.correo_clientes, []).length === 0) return null;
  return { cerradaAt: f.recepcion_at, aplicada: f.recepcion_hecho === 1, cierreAt: f.correo_fuera_at === null ? null : f.correo_fuera_at + TRAS_CAMBIO_DE_PROVEEDOR_MS };
}

/**
 * Cierra la recepción tres días después de que todos los dominios de la cuenta
 * reciban su correo en otro proveedor. Con los buzones abiertos, el motor se
 * queda con lo que otros clientes escriben a esa dirección y el nuevo proveedor
 * no lo recibe. La medición es de Mailway; si no responde, no se cierra nada.
 */
export async function cerrarSiRecibeFuera(workspaceId: string, ahora = Date.now()): Promise<void> {
  const f = negocioGet<FilaCorte>("SELECT * FROM cortes_impago WHERE workspace_id = ? AND objetivo = 'suspendido' AND motivo = 'contrato' AND recepcion_at IS NULL", workspaceId);
  const clientes = safeParse<string[]>(f?.correo_clientes, []);
  if (clientes.length === 0 || !mailwayConfigured()) return;
  const dominios: MailwayDomain[] = [];
  for (const id of clientes) dominios.push(...(await listClientDomains(id)));
  const fuera = dominios.length > 0 && dominios.every((d) => d.recepcionExterna === true);
  negocioRun(
    "UPDATE cortes_impago SET correo_fuera_at = CASE WHEN ? THEN COALESCE(correo_fuera_at, ?) END WHERE workspace_id = ? AND objetivo = 'suspendido' AND motivo = 'contrato' AND recepcion_at IS NULL",
    fuera ? 1 : 0,
    ahora,
    workspaceId,
  );
  const r = recepcionDe(workspaceId);
  if (r?.cierreAt != null && ahora >= r.cierreAt) programarRecepcion(workspaceId, true, ahora);
}

/**
 * Los buzones de un contrato terminado dejan de recibir correo, o vuelven a
 * recibirlo. Como el corte: se anota antes de tocar nada y se repite hasta que
 * Mailway lo tenga. Devuelve si ha cambiado algo.
 */
export function programarRecepcion(workspaceId: string, cerrada: boolean, ahora = Date.now()): boolean {
  const actual = recepcionDe(workspaceId);
  if (!actual || (actual.cerradaAt !== null) === cerrada) return false;
  // Al abrirla se vuelve a contar desde cuándo recibe en otro proveedor: quien la pide abierta puede haber cancelado el cambio.
  negocioRun(
    'UPDATE cortes_impago SET recepcion_at = ?, recepcion_hecho = 0, correo_fuera_at = CASE WHEN ? THEN correo_fuera_at END, intentos = 0, updated_at = ? WHERE workspace_id = ?',
    cerrada ? ahora : null,
    cerrada ? 1 : 0,
    ahora,
    workspaceId,
  );
  trasGuardar(() => void aplicarCorte(workspaceId).catch(() => undefined));
  return true;
}

/**
 * Un cliente que se fue y ha vuelto recupera lo que se le retiró cuando tiene
 * una cuota en vigor. Aceptar un presupuesto no basta: puede no llegar a
 * pagarlo. Tampoco la de un dominio, que se puede contratar solo para no
 * perderlo. Al terminar el contrato se cancelan todas, así que cualquiera en
 * vigor es posterior.
 */
function levantarAlVolver(): void {
  const vueltos = negocioAll<{ workspace_id: string }>(
    `SELECT c.workspace_id FROM cortes_impago c
      WHERE c.objetivo = 'suspendido' AND c.motivo = 'contrato'
        AND EXISTS (SELECT 1 FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
                     WHERE s.workspace_id = c.workspace_id AND s.status = 'active' AND COALESCE(json_extract(p.provision, '$.kind'), '') <> 'domain')
        AND NOT EXISTS (SELECT 1 FROM supresiones x WHERE x.workspace_id = c.workspace_id)`,
  );
  for (const v of vueltos) levantarCorteDeContrato(v.workspace_id);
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
  if (!mailwayConfigured()) {
    // Una integración desconectada no demuestra que sus servicios hayan desaparecido.
    const correoConocido = safeParse<string[]>(f.correo_clientes, []).length > 0
      || listWorkspaceProjects(f.workspace_id).some((p) => !!getMailwayLink(p.id))
      || !!negocioGet("SELECT 1 FROM provision_jobs WHERE workspace_id = ? AND kind = 'mail' AND status = 'done' LIMIT 1", f.workspace_id)
      || !!negocioGet("SELECT 1 FROM altas_web WHERE workspace_id = ? AND (mail_domain_id IS NOT NULL OR buzon_id IS NOT NULL) LIMIT 1", f.workspace_id);
    if (correoConocido) throw new Error('Mailway no está configurado: no se ha confirmado la suspensión del correo.');
    return; // no hay constancia local de un servicio de correo
  }
  const yaSuspendidos = new Set(safeParse<string[]>(f.correo_clientes, []));
  for (const c of await clientesDeCorreo(f.workspace_id)) {
    // Uno que ya estaba suspendido y no lo suspendió el corte es decisión del
    // operador: no se apunta, y levantar el corte no lo reactiva.
    if (c.suspended && !yaSuspendidos.has(c.id)) continue;
    // Se apunta ANTES de pedirlo: si la respuesta se pierde, al levantar el corte se reactiva igual.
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
    // El panel puede haber guardado la reactivación sin aplicarla a la recepción.
    // Una petición explícita también recupera la apertura de una pasada anterior.
    await setClientReceptionClosed(id, false);
    quedan.splice(quedan.indexOf(id), 1);
    negocioRun('UPDATE cortes_impago SET correo_clientes = ? WHERE workspace_id = ?', JSON.stringify(quedan), f.workspace_id);
  }
}

async function aplicarRecepcion(f: FilaCorte): Promise<void> {
  if (!mailwayConfigured()) throw new Error('Mailway no está configurado: la recepción de correo no se ha cambiado.');
  for (const id of safeParse<string[]>(f.correo_clientes, [])) {
    try {
      await setClientReceptionClosed(id, f.recepcion_at !== null);
    } catch (err) {
      // Eliminado en Mailway: sin cliente no hay buzones que cerrar.
      if (!noExisteEnMailway(err)) throw err;
    }
  }
}

async function pararWeb({ workspace_id: workspaceId, motivo }: FilaCorte): Promise<void> {
  const mailway = mailwayProject()?.id ?? null;
  let fallo: unknown = null;
  for (const project of listWorkspaceProjects(workspaceId)) {
    if (project.id === mailway) continue;
    if (enOtroServidor(project.id)) {
      fallo = new Error(`El proyecto «${project.name}» está en otro servidor: hay que detenerlo allí.`);
      continue;
    }
    for (const service of listServices(project.id)) {
      if (service.type === 'database') continue;
      const ya = negocioGet<FilaServicioCortado>('SELECT * FROM cortes_impago_servicios WHERE service_id = ?', service.id);
      // Un despliegue a medias crearía su contenedor después de la parada: se
      // corta antes. Si no termina a tiempo, el ciclo siguiente lo reintenta.
      if (!(await retenerDespliegueEnMarcha(service.id, motivo))) {
        fallo = new Error(`«${service.name}» tiene un despliegue en curso que no se ha podido detener.`);
        continue;
      }
      // Uno parado a mano (y que no paró el corte) se queda como está y no se apunta.
      if (service.stopped_at && !ya) continue;
      if (ya?.parado) continue;
      if (!ya) {
        negocioRun('INSERT INTO cortes_impago_servicios (service_id, workspace_id, parado, created_at) VALUES (?, ?, 0, ?)', service.id, workspaceId, Date.now());
      }
      try {
        await pararOArrancarServicio(project, service, 'stop', silencioso);
        negocioRun('UPDATE cortes_impago_servicios SET parado = 1 WHERE service_id = ?', service.id);
        auditSystem(ACCIONES[motivo].webFuera, `${service.name} (${project.name})`, { type: 'service', id: service.id });
      } catch (err) {
        fallo = err;
      }
    }
  }
  if (fallo) throw fallo;
}

async function arrancarWeb({ workspace_id: workspaceId, motivo }: FilaCorte): Promise<void> {
  let fallo: unknown = null;
  const sinContenedor: string[] = [];
  for (const fila of negocioAll<FilaServicioCortado>('SELECT * FROM cortes_impago_servicios WHERE workspace_id = ?', workspaceId)) {
    const service = getService(fila.service_id);
    const project = service ? getProject(service.project_id) : undefined;
    // Se arranca lo que paró el corte y sigue parado. Si el operador lo arrancó
    // entretanto (o lo borró), no hay nada que hacer. Uno que no llegó a pararse
    // del todo se arranca igualmente: arrancar lo que ya está en marcha no cambia nada.
    const arrancar = !!service && !!project && (fila.parado ? !!service.stopped_at : !service.stopped_at);
    if (arrancar) {
      try {
        if ((await pararOArrancarServicio(project!, service!, 'start', silencioso)) === 0) {
          sinContenedor.push(service!.id); // su fila se quita cuando se haya pedido recrearlo
          continue;
        }
        auditSystem(ACCIONES[motivo].webDentro, `${service!.name} (${project!.name})`, { type: 'service', id: service!.id });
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
    auditSystem(ACCIONES[motivo].webRecreada, getService(id)?.name ?? id, { type: 'service', id });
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
  const f = negocioGet<FilaCorte>('SELECT * FROM cortes_impago WHERE workspace_id = ?', workspaceId);
  let r: FilaCorte | undefined;
  try {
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
        auditSystem(ACCIONES[f.motivo][suspender ? 'correoFuera' : 'correoDentro'], ws.name, { type: 'workspace', id: workspaceId });
      } catch (err) {
        errores.push(`correo: ${errorTexto(err)}`);
      }
    }
    // Después del acceso: solo se cierra la recepción de un cliente ya suspendido.
    r = suspender ? negocioGet<FilaCorte>("SELECT * FROM cortes_impago WHERE workspace_id = ? AND objetivo = 'suspendido' AND correo_hecho = 1 AND recepcion_hecho = 0", workspaceId) : undefined;
    if (r) {
      try {
        await aplicarRecepcion(r);
        const hecho = negocioRun('UPDATE cortes_impago SET recepcion_hecho = 1 WHERE workspace_id = ? AND recepcion_at IS ?', workspaceId, r.recepcion_at);
        if (hecho > 0) auditSystem(r.recepcion_at === null ? 'contrato_recepcion_abierta' : 'contrato_recepcion_cerrada', ws.name, { type: 'workspace', id: workspaceId });
      } catch (err) {
        errores.push(`recepción de correo: ${errorTexto(err)}`);
      }
    }
    if (!f.web_hecho) {
      // Sin Docker no se puede parar ni arrancar nada: se deja para el ciclo siguiente, sin alerta.
      if (await dockerAvailable()) {
        try {
          if (suspender) await pararWeb(f);
          else await arrancarWeb(f);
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
    if (final && final.objetivo === f.objetivo && final.web_hecho && final.correo_hecho && final.recepcion_hecho) {
      resolveAlertsByDedupe(dedupe);
      if (final.ultimo_error !== null) negocioRun('UPDATE cortes_impago SET intentos = 0, ultimo_error = NULL WHERE workspace_id = ?', workspaceId);
      // Reactivada del todo: la fila ya no hace falta (la de los servicios se vació al arrancarlos), salvo que el cliente aún no lo sepa.
      if (final.objetivo === 'activo' && safeParse<string[]>(final.correo_clientes, []).length === 0 && (await clienteAvisadoDeLaVuelta(final))) {
        negocioRun("DELETE FROM cortes_impago WHERE workspace_id = ? AND objetivo = 'activo'", workspaceId);
      }
    }
  } catch (err) {
    auditSystem('dunning_cut_failed', `${workspaceId}: ${errorTexto(err).slice(0, 200)}`, { type: 'workspace', id: workspaceId });
  } finally {
    enCurso.delete(workspaceId);
  }
  // Lo contrario se ha pedido mientras trabajaba (deshacer el fin del contrato
  // recién puesto, un pago): se hace ya, sin esperar al ciclo siguiente.
  const ahora = negocioGet<FilaCorte>('SELECT * FROM cortes_impago WHERE workspace_id = ?', workspaceId);
  const otraRecepcion = !!ahora && ahora.correo_hecho === 1 && ahora.recepcion_hecho === 0 && ahora.recepcion_at !== r?.recepcion_at;
  if (f && ahora && (ahora.objetivo !== f.objetivo || otraRecepcion)) await aplicarCorte(workspaceId);
}

/** Cuánto se insiste en el correo de la reactivación: después ya no es noticia, y su fallo tiene su propia alerta. */
const VUELTA_PLAZO_MS = 86_400_000;
const VUELTA_REINTENTO_MS = 3_600_000;

/** Envía al cliente el correo de que sus servicios han vuelto, si se le debe. Devuelve si ya no queda nada que enviar. */
async function clienteAvisadoDeLaVuelta(f: FilaCorte): Promise<boolean> {
  if (f.vuelta_at === null) return true;
  const ahora = Date.now();
  // El plazo cuenta desde que los servicios han vuelto, no desde el pago: entre los dos puede haber estado parado el servidor.
  const desde = f.vuelta_intento_at === null ? ahora : f.vuelta_at;
  if (ahora - desde > VUELTA_PLAZO_MS) return true;
  if (ahora - (f.vuelta_intento_at ?? 0) < VUELTA_REINTENTO_MS) return false;
  negocioRun('UPDATE cortes_impago SET vuelta_at = ?, vuelta_intento_at = ? WHERE workspace_id = ?', desde, ahora, f.workspace_id);
  const conCorreo = mailwayConfigured() && (await clientesDeCorreo(f.workspace_id).catch(() => [])).length > 0;
  return avisarReactivacion(f.workspace_id, { conCorreo, clave: `reactivacion:${f.workspace_id}:${desde}` });
}

/** Ciclo de 10 minutos: retoma cada corte o reactivación pendiente. Nunca lanza. */
export async function cortesImpagoTick(): Promise<void> {
  let pendientes: { workspace_id: string }[] = [];
  try {
    levantarAlVolver();
    pendientes = negocioAll<{ workspace_id: string }>('SELECT workspace_id FROM cortes_impago WHERE web_hecho = 0 OR correo_hecho = 0 OR recepcion_hecho = 0 OR vuelta_at IS NOT NULL');
  } catch {
    return;
  }
  for (const p of pendientes) await aplicarCorte(p.workspace_id);
}
