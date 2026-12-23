/**
 * Fin del contrato de una cuenta (decisión de Dirección, 23-12-2026). Es el
 * primer paso antes de suprimir sus datos (`supresion.ts`).
 *
 * 1. **La fecha la pone una persona**: hoy o, para que el cliente cambie de
 *    proveedor sin quedarse sin servicio, un día de los 30 siguientes
 *    (`contratos_fin_previsto`). Hasta entonces la web y el correo siguen en
 *    marcha y las cuotas se cobran como siempre.
 * 2. **En la fecha, todo a la vez** (`terminarContrato`): se anota el fin, se
 *    cancelan las cuotas y se pide el corte de la web y el correo, el mismo que
 *    el del impago (`corteimpago.ts`) pero con su motivo: pagar no lo levanta.
 *    No se borra nada. Empiezan los 30 días para descargar los datos, y el
 *    cliente recibe un correo que lo explica.
 * 3. **Se puede deshacer** (`deshacerFin`) mientras no se haya pedido la
 *    supresión: vuelven las cuotas, la web y el correo.
 *
 * Un contrato que terminó antes de existir el corte no se corta por su cuenta:
 * sale en «Pendiente» y lo revisa una persona (`contratosPorRevisar`).
 */
import { auditSystem } from './audit';
import { repetirAvisoConFecha } from './avisosimpago';
import { portalPublicUrl, sendBrandMail } from './brandmail';
import { mailReady } from './correo';
import { levantarCorteDeContrato, programarCorte } from './corteimpago';
import { corteDeCuenta } from './cortado';
import { aniversario } from './cuotaanual';
import { vistaCorreoCuenta } from './cuentacorreo';
import { countLiveWorkspaceApiKeys, getMailwayLink, getPlan, getProduct, getWorkspace, listServices, listSubscriptions, listWorkspaceProjects, negocioAll, negocioGet, negocioRun, recordPlanChange, transaction, updateWorkspace } from './db';
import { diaMadrid, inicioDiaMadrid } from './fechamadrid';
import { DIAS_DESCARGA, finDeContrato, finDeDescarga, registrarFinContrato } from './legal';
import { mailwayProject } from './mailway';
import { DIAS_PARA_SUPRIMIR, ErrorSupresion, contactoDe, fechaEs, getSupresion } from './supresion';
import { dominiosDeCuenta } from './titulardominio';
import type { SubscriptionRow, WorkspaceRow } from './types';
import { safeParse } from './util';

const DIA_MS = 86_400_000;
/** Lo más que se puede aplazar el fin para el cambio de proveedor. */
export const DIAS_CAMBIO = 30;
/** Entre dos intentos de enviar un aviso que no salió. */
const REINTENTO_AVISO_MS = 60 * 60_000;

/** Lo que canceló el fin del contrato, como estaba (`contratos_fin.antes`). */
interface Antes {
  plan: { id: string; desde: number | null } | null;
  cuotas: Pick<SubscriptionRow, 'id' | 'status' | 'cancelled_at' | 'status_changed_at' | 'paused_by'>[];
}

interface FilaPrevisto {
  workspace_id: string;
  fin_at: number;
  aviso_at: number | null;
  created_at: number;
}

export const finPrevisto = (workspaceId: string): FilaPrevisto | undefined =>
  negocioGet<FilaPrevisto>('SELECT * FROM contratos_fin_previsto WHERE workspace_id = ?', workspaceId);

/** El fin del contrato para quien lo mira desde fuera (el Área de clientes): el que ya ha llegado o el que tiene fecha. */
export function finParaCliente(workspaceId: string): { at: number; ended: boolean; downloadUntil: number } | null {
  const at = finDeContrato(workspaceId);
  // Terminado antes de existir el corte, sus servicios siguen en marcha hasta que alguien lo revise: no se le dice lo contrario.
  if (at !== null) return corteDeCuenta(workspaceId) === 'contrato' ? { at, ended: true, downloadUntil: finDeDescarga(workspaceId)! } : null;
  const previsto = finPrevisto(workspaceId)?.fin_at;
  return previsto === undefined ? null : { at: previsto, ended: false, downloadUntil: previsto + DIAS_DESCARGA * DIA_MS };
}

export interface Retirada {
  web: boolean;
  correo: boolean;
  ia: boolean;
}

/** Qué servicios tiene la cuenta que el fin del contrato vaya a retirar (o haya retirado). */
export async function serviciosDeCuenta(workspaceId: string): Promise<Retirada> {
  const mailway = mailwayProject()?.id;
  const proyectos = listWorkspaceProjects(workspaceId);
  const web = proyectos.some((p) => p.id !== mailway && listServices(p.id).some((s) => s.type !== 'database'));
  let correo: boolean;
  try {
    correo = (await vistaCorreoCuenta(workspaceId, { canManage: false })).enabled;
  } catch {
    // Mailway no responde: vale lo que sabe Skyway.
    correo =
      proyectos.some((p) => getMailwayLink(p.id)) ||
      !!negocioGet("SELECT 1 FROM provision_jobs WHERE workspace_id = ? AND kind = 'mail' AND status = 'done' LIMIT 1", workspaceId);
  }
  return { web, correo, ia: countLiveWorkspaceApiKeys(workspaceId) > 0 };
}

/** Cuotas anuales que vencen antes del último día que se puede elegir: se cobran enteras si el fin es posterior. */
export function anualidadesProximas(workspaceId: string, ahora = Date.now()): { nombre: string; venceAt: number }[] {
  const hasta = ahora + (DIAS_CAMBIO + 1) * DIA_MS;
  return listSubscriptions(workspaceId)
    .filter((s) => s.status === 'active' && s.interval === 'yearly')
    .flatMap((s) => {
      for (let k = 0; k < 200; k++) {
        const venceAt = k === 0 ? s.started_at : aniversario(s.started_at, k);
        if (venceAt > hasta) return [];
        if (venceAt > ahora) return [{ nombre: getProduct(s.product_id)?.name ?? 'Cuota anual', venceAt }];
      }
      return [];
    })
    .sort((a, b) => a.venceAt - b.venceAt);
}

function cuentaViva(workspaceId: string): WorkspaceRow {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new ErrorSupresion('La cuenta no existe.', 404, 'workspace_not_found');
  return ws;
}

const enumerar = (partes: string[]): string => (partes.length > 1 ? `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}` : (partes[0] ?? ''));

const DOMINIOS = 'Si tienes dominios registrados a través de nosotros, tú eres su titular: puedes pedirnos el código de traslado para llevarlos a otro proveedor. Basta con responder a este correo.';

/** Párrafos del correo del día en que termina. Pura, para probarla sin correo. */
export function textoFinDeServicios(d: { finAt: number; hasta: number; retirada: Retirada; dominios: { dominio: string; expira_at: number }[] }): string[] {
  const { web, correo, ia } = d.retirada;
  const retirado = [...(web ? ['tu web ya no está publicada'] : []), ...(correo ? ['el acceso a tus buzones está cerrado'] : []), ...(ia ? ['tus claves de IA ya no funcionan'] : [])];
  return [
    `Los servicios de tu cuenta han terminado el ${fechaEs(d.finAt)}.${retirado.length > 0 ? ` Desde entonces, ${enumerar(retirado)}. No hemos borrado nada.` : ''}`,
    `Hasta el ${fechaEs(d.hasta)} puedes descargar una copia de tus datos desde el Área de clientes, sin coste y tantas veces como necesites. Después los suprimiremos en un plazo máximo de ${DIAS_PARA_SUPRIMIR} días, o antes si nos lo pides por escrito.`,
    ...(correo
      ? [
          'La copia no incluye los mensajes de tus buzones. Para conservarlos, responde a este correo antes de esa fecha: los trasladaremos a tu nuevo proveedor o te los entregaremos en un archivo, sin coste. Los mensajes que lleguen hasta entonces también se guardan.',
        ]
      : []),
    DOMINIOS,
    ...d.dominios.map((x) => `Tu dominio ${x.dominio} caduca el ${fechaEs(x.expira_at)} y no se renovará si no contratas su renovación.`),
  ];
}

/** Párrafos del correo que comunica la fecha. */
export function textoFinPrevisto(d: { finAt: number; retirada: Retirada; dominios: number }): string[] {
  const { web, correo } = d.retirada;
  const activos = enumerar([...(web ? ['tu web'] : []), ...(correo ? ['tu correo'] : [])]);
  const cierre = enumerar([...(web ? ['tu web dejará de estar publicada'] : []), ...(correo ? ['el acceso a tus buzones se cerrará'] : [])]);
  return [
    `Los servicios de tu cuenta terminarán el ${fechaEs(d.finAt)}.${activos ? ` Hasta ese día, ${activos} ${web && correo ? 'seguirán activos' : web ? 'seguirá activa' : 'seguirá activo'}.` : ''}`,
    `${cierre ? `Al terminar, ${cierre}. ` : ''}No borraremos nada en ese momento: tendrás hasta el ${fechaEs(d.finAt + DIAS_DESCARGA * DIA_MS)} para descargar una copia de tus datos desde el Área de clientes.`,
    ...(correo ? ['Si vas a llevar tus buzones a otro proveedor, responde a este correo antes de la fecha de fin: trasladaremos los mensajes sin coste y sin que pierdas el acceso.'] : []),
    ...(d.dominios > 0 ? [DOMINIOS] : []),
  ];
}

const areaDeDatos = (): { label: string; url: string } | undefined => {
  const base = portalPublicUrl();
  return base ? { label: 'Descargar mis datos', url: `${base}/clientes/datos` } : undefined;
};

const enviando = new Map<string, Promise<boolean>>();
/** Un aviso cada vez por cuenta: dos personas (o una persona y el planificador) a la vez no lo envían dos veces. */
const unaVez =
  (enviar: (ws: WorkspaceRow) => Promise<boolean>) =>
  (ws: WorkspaceRow): Promise<boolean> => {
    const clave = `${enviar.name}:${ws.id}`;
    const enCurso = enviando.get(clave);
    if (enCurso) return enCurso;
    const envio = enviar(ws).finally(() => enviando.delete(clave));
    enviando.set(clave, envio);
    return envio;
  };

/** Avisa al cliente del fin, una vez. Sus 30 días para descargar cuentan desde aquí si sale después. */
const avisarDelFin = unaVez(async function fin(ws) {
  const fila = negocioGet<{ fin_at: number; aviso_at: number | null }>('SELECT fin_at, aviso_at FROM contratos_fin WHERE workspace_id = ?', ws.id);
  const contacto = contactoDe(ws);
  if (!fila || fila.aviso_at || !contacto || !mailReady()) return false;
  const r = await sendBrandMail({
    to: contacto,
    kind: 'legal_fin_contrato',
    workspaceId: ws.id,
    subject: 'Fin de los servicios y tus datos',
    heading: 'Fin de los servicios',
    paragraphs: textoFinDeServicios({
      finAt: fila.fin_at,
      hasta: Date.now() + DIAS_DESCARGA * DIA_MS,
      retirada: await serviciosDeCuenta(ws.id),
      dominios: dominiosDeCuenta(ws.id),
    }),
    action: areaDeDatos(),
    footnote: 'Conservaremos bloqueados las facturas y los datos que exige la ley durante los plazos legales.',
    idempotencyKey: `fin-contrato:${ws.id}:${fila.fin_at}`,
  });
  if (r.ok) negocioRun('UPDATE contratos_fin SET aviso_at = ? WHERE workspace_id = ?', Date.now(), ws.id);
  return r.ok;
});

const leerAntes = (json: string | null | undefined): Antes => safeParse<Antes | null>(json ?? 'null', null) ?? { plan: null, cuotas: [] };

/**
 * Anota el fin, cancela el plan y las cuotas y pide el corte de la web y el
 * correo. Síncrona, y todo o nada: con el fin anotado y las cuotas vivas se
 * seguiría facturando a quien ya no tiene servicio, y sin el corte anotado la
 * web no se pararía nunca.
 */
function aplicarFin(workspaceId: string, at: number): number {
  return transaction(() => {
    registrarFinContrato(workspaceId, at); // si ya estaba y no ha vuelto, se queda la primera fecha
    const ws = cuentaViva(workspaceId);
    const antes = leerAntes(negocioGet<{ antes: string | null }>('SELECT antes FROM contratos_fin WHERE workspace_id = ?', workspaceId)?.antes);
    const vivas = listSubscriptions(workspaceId).filter((s) => s.status !== 'cancelled');
    if (vivas.length > 0 || ws.plan_id) {
      antes.cuotas.push(...vivas.map(({ id, status, cancelled_at, status_changed_at, paused_by }) => ({ id, status, cancelled_at, status_changed_at, paused_by })));
      if (ws.plan_id) antes.plan = { id: ws.plan_id, desde: ws.plan_since ?? null };
      negocioRun('UPDATE contratos_fin SET antes = ? WHERE workspace_id = ?', JSON.stringify(antes), workspaceId);
      negocioRun(
        "UPDATE workspace_subscriptions SET status = 'cancelled', cancelled_at = ?, status_changed_at = ?, paused_by = NULL WHERE workspace_id = ? AND status <> 'cancelled'",
        at,
        at,
        workspaceId,
      );
      // El plan se factura aparte de las cuotas: asignado, se cobraría cada mes para siempre.
      if (ws.plan_id) {
        updateWorkspace(workspaceId, { plan_id: null, plan_since: null });
        recordPlanChange(workspaceId, null, at);
      }
    }
    negocioRun('DELETE FROM contratos_fin_previsto WHERE workspace_id = ?', workspaceId);
    negocioRun('DELETE FROM contratos_fin_anulado WHERE workspace_id = ?', workspaceId);
    programarCorte(workspaceId, 'suspendido', 'contrato');
    return finDeContrato(workspaceId) ?? at;
  });
}

async function avisarYAnotar(ws: WorkspaceRow): Promise<boolean> {
  const avisado = await avisarDelFin(ws);
  auditSystem('contrato_terminado', avisado ? 'aviso enviado' : 'sin aviso', { type: 'workspace', id: ws.id });
  return avisado;
}

/**
 * Termina el contrato ahora y avisa al cliente. Repetirlo no cambia la fecha:
 * envía el aviso si no salió, y retira los servicios de un contrato terminado
 * antes de que existiera el corte.
 */
export async function terminarContrato(workspaceId: string, at = Date.now()): Promise<{ finAt: number; avisado: boolean }> {
  const ws = cuentaViva(workspaceId);
  const finAt = aplicarFin(workspaceId, at);
  return { finAt, avisado: await avisarYAnotar(ws) };
}

/**
 * Pone fecha al fin del contrato: el último día con servicio, AAAA-MM-DD en
 * Madrid. Hoy termina ahora mismo. Cambiar la fecha avisa otra vez al cliente.
 */
export async function ponerFinDeContrato(workspaceId: string, dia: string | null, ahora = Date.now()): Promise<{ finAt: number; avisado: boolean; previsto: boolean }> {
  const ws = cuentaViva(workspaceId);
  const hoy = diaMadrid(ahora);
  if (dia === null || dia === hoy) return { ...(await terminarContrato(workspaceId, ahora)), previsto: false };
  if (finDeContrato(workspaceId) !== null) throw new ErrorSupresion('El contrato de la cuenta ya ha terminado.', 409, 'contract_ended');
  const [a, m, d] = dia.split('-').map(Number);
  // Termina al acabar ese día: el inicio del siguiente, menos un milisegundo.
  const finAt = inicioDiaMadrid(a, m, d + 1) - 1;
  if (dia < hoy || dia > diaMadrid(ahora + DIAS_CAMBIO * DIA_MS) || diaMadrid(finAt) !== dia) {
    throw new ErrorSupresion(`La fecha de fin tiene que estar entre hoy y los ${DIAS_CAMBIO} días siguientes.`, 400, 'invalid_end_date');
  }
  const previo = finPrevisto(workspaceId);
  if (previo?.fin_at !== finAt) {
    transaction(() => {
      negocioRun(
        `INSERT INTO contratos_fin_previsto (workspace_id, fin_at, created_at) VALUES (?, ?, ?)
         ON CONFLICT (workspace_id) DO UPDATE SET fin_at = excluded.fin_at, aviso_at = NULL, created_at = excluded.created_at`,
        workspaceId,
        finAt,
        ahora,
      );
      negocioRun('DELETE FROM contratos_fin_anulado WHERE workspace_id = ?', workspaceId);
    });
    auditSystem('contrato_fin_previsto', dia, { type: 'workspace', id: workspaceId });
  }
  return { finAt, avisado: await avisarDeLaFecha(ws), previsto: true };
}

const avisarDeLaFecha = unaVez(async function previsto(ws) {
  const fila = finPrevisto(ws.id);
  const contacto = contactoDe(ws);
  if (!fila || fila.aviso_at || !contacto || !mailReady()) return false;
  const r = await sendBrandMail({
    to: contacto,
    kind: 'legal_fin_previsto',
    workspaceId: ws.id,
    subject: 'Fecha de fin de tus servicios',
    heading: `Tus servicios terminan el ${fechaEs(fila.fin_at)}`,
    paragraphs: textoFinPrevisto({ finAt: fila.fin_at, retirada: await serviciosDeCuenta(ws.id), dominios: dominiosDeCuenta(ws.id).length }),
    action: areaDeDatos(),
    idempotencyKey: `fin-previsto:${ws.id}:${fila.fin_at}`,
  });
  if (r.ok) negocioRun('UPDATE contratos_fin_previsto SET aviso_at = ? WHERE workspace_id = ? AND fin_at = ?', Date.now(), ws.id, fila.fin_at);
  return r.ok;
});

/**
 * Anula el fin del contrato, haya llegado o no: las cuotas vuelven como estaban
 * y, con ellas, la web y el correo. Solo mientras no se haya pedido la
 * supresión, porque entonces ya no hay a qué volver.
 */
export async function deshacerFin(workspaceId: string, ahora = Date.now()): Promise<{ cuotas: number; avisado: boolean }> {
  const ws = cuentaViva(workspaceId);
  if (getSupresion(workspaceId)) throw new ErrorSupresion('La supresión de los datos ya está pedida: el fin del contrato no se puede deshacer.', 409, 'deletion_requested');
  const previsto = finPrevisto(workspaceId);
  const fila = finDeContrato(workspaceId) === null ? undefined : negocioGet<{ fin_at: number; aviso_at: number | null; antes: string | null }>('SELECT fin_at, aviso_at, antes FROM contratos_fin WHERE workspace_id = ?', workspaceId);
  if (!previsto && !fila) throw new ErrorSupresion('El contrato de la cuenta sigue activo.', 409, 'contract_active');
  const conDeuda = (ws.dunning_stage ?? 0) >= 2;
  const cuotas = transaction(() => {
    let vueltas = 0;
    negocioRun('DELETE FROM contratos_fin_previsto WHERE workspace_id = ?', workspaceId);
    // Solo se le dice a quien ya sabía que terminaba.
    if (fila ? fila.aviso_at : previsto?.aviso_at) {
      negocioRun(
        'INSERT OR REPLACE INTO contratos_fin_anulado (workspace_id, fin_at, terminado, created_at) VALUES (?, ?, ?, ?)',
        workspaceId,
        fila?.fin_at ?? previsto!.fin_at,
        fila ? 1 : 0,
        ahora,
      );
    }
    if (!fila) return vueltas;
    // Corregido el mismo día, es como si no hubiera pasado. Después se cobra
    // desde ahora: los días sin servicio no se facturan.
    const enseguida = ahora - fila.fin_at < DIA_MS;
    const { plan, cuotas: canceladas } = leerAntes(fila.antes);
    for (const c of canceladas) {
      // La que pausó el impago vuelve en pausa solo si se sigue debiendo.
      const status = c.status === 'paused' && c.paused_by === 'dunning' && !conDeuda ? 'active' : c.status;
      vueltas += negocioRun(
        "UPDATE workspace_subscriptions SET status = ?, cancelled_at = ?, status_changed_at = ?, paused_by = ? WHERE id = ? AND workspace_id = ? AND status = 'cancelled'",
        status,
        c.cancelled_at,
        enseguida ? c.status_changed_at : ahora,
        status === 'active' ? null : c.paused_by,
        c.id,
        workspaceId,
      );
    }
    // Salvo que entretanto se le haya puesto otro, o el suyo ya no exista.
    if (plan && !ws.plan_id && getPlan(plan.id)) {
      updateWorkspace(workspaceId, { plan_id: plan.id, plan_since: plan.desde });
      recordPlanChange(workspaceId, plan.id, enseguida ? fila.fin_at : ahora);
    }
    negocioRun('DELETE FROM contratos_fin WHERE workspace_id = ?', workspaceId);
    levantarCorteDeContrato(workspaceId);
    repetirAvisoConFecha(workspaceId);
    return vueltas;
  });
  auditSystem('contrato_fin_deshecho', `fin del ${diaMadrid(fila?.fin_at ?? previsto!.fin_at)}`, { type: 'workspace', id: workspaceId });
  return { cuotas, avisado: await avisarAnulado(ws) };
}

/** Dice al cliente que su contrato continúa. La fila se borra solo cuando el correo ha salido. */
const avisarAnulado = unaVez(async function anulado(ws) {
  const fila = negocioGet<{ fin_at: number; terminado: number; created_at: number }>('SELECT fin_at, terminado, created_at FROM contratos_fin_anulado WHERE workspace_id = ?', ws.id);
  const contacto = contactoDe(ws);
  if (!fila || !contacto || !mailReady()) return false;
  const r = await sendBrandMail({
    to: contacto,
    kind: 'legal_fin_anulado',
    workspaceId: ws.id,
    subject: 'Tus servicios continúan',
    heading: 'Tus servicios continúan',
    paragraphs: textoFinAnulado({ terminado: !!fila.terminado, conDeuda: (ws.dunning_stage ?? 0) >= 2 }),
    idempotencyKey: `fin-anulado:${ws.id}:${fila.fin_at}:${fila.created_at}`,
  });
  if (r.ok) negocioRun('DELETE FROM contratos_fin_anulado WHERE workspace_id = ? AND created_at = ?', ws.id, fila.created_at);
  return r.ok;
});

/** Párrafos del correo que anula el fin. */
export function textoFinAnulado(d: { terminado: boolean; conDeuda: boolean }): string[] {
  if (!d.terminado) return ['Hemos anulado la fecha de fin de tus servicios. Tu contrato y tus cuotas continúan con las mismas condiciones.'];
  return [
    'Hemos anulado el fin de tus servicios. Tu contrato y tus cuotas continúan con las mismas condiciones, y no suprimiremos tus datos.',
    d.conDeuda ? 'Tu cuenta tiene un pago pendiente: los servicios se reactivarán automáticamente al recibirlo.' : 'Tus servicios vuelven a estar disponibles en unos minutos.',
  ];
}

// ---------------------------------------------------------------------------
// Lo que hace el planificador
// ---------------------------------------------------------------------------

/** Después de ponerle fecha ha contratado otra cosa: terminar entonces le quitaría lo que acaba de contratar. */
const HA_CONTRATADO = `(EXISTS (SELECT 1 FROM quotes q WHERE q.workspace_id = p.workspace_id AND q.accepted_at > p.created_at)
  OR EXISTS (SELECT 1 FROM workspace_subscriptions s WHERE s.workspace_id = p.workspace_id AND s.created_at > p.created_at AND s.status <> 'cancelled'))`;

let ultimoReintento = 0;
const AVISOS = { terminado: avisarDelFin, previsto: avisarDeLaFecha, anulado: avisarAnulado };

/**
 * Termina los contratos cuya fecha ha llegado y repite los avisos que no
 * salieron. Nunca lanza. Los fines se aplican antes de la primera espera: el
 * planificador la llama antes de facturar, y una cuota anual que vence al día
 * siguiente del fin no se cobra.
 */
export async function finesDeContratoTick(ahora = Date.now()): Promise<void> {
  const fallo = (id: string, err: unknown): void =>
    auditSystem('contrato_fin_fallido', (err instanceof Error ? err.message : String(err)).slice(0, 200), { type: 'workspace', id });
  try {
    const terminados: WorkspaceRow[] = [];
    for (const p of negocioAll<FilaPrevisto>(`SELECT p.* FROM contratos_fin_previsto p WHERE p.fin_at <= ? AND NOT ${HA_CONTRATADO}`, ahora)) {
      try {
        // La fecha del fin es la que se comunicó, aunque Skyway estuviera parado ese día.
        aplicarFin(p.workspace_id, p.fin_at);
        terminados.push(cuentaViva(p.workspace_id));
      } catch (err) {
        fallo(p.workspace_id, err);
      }
    }
    for (const ws of terminados) await avisarYAnotar(ws).catch((err) => fallo(ws.id, err));
    // En valor absoluto: si el reloj del servidor se corrige hacia atrás, no se quedan sin repetir.
    if (Math.abs(ahora - ultimoReintento) < REINTENTO_AVISO_MS) return;
    ultimoReintento = ahora;
    const sinAviso = negocioAll<{ id: string; aviso: keyof typeof AVISOS }>(
      `SELECT f.workspace_id AS id, 'terminado' AS aviso FROM contratos_fin f JOIN cortes_impago c ON c.workspace_id = f.workspace_id AND c.motivo = 'contrato' AND c.objetivo = 'suspendido'
        WHERE f.aviso_at IS NULL AND NOT EXISTS (SELECT 1 FROM supresiones s WHERE s.workspace_id = f.workspace_id)
       UNION ALL
       SELECT p.workspace_id, 'previsto' FROM contratos_fin_previsto p WHERE p.aviso_at IS NULL AND p.fin_at > ?
       UNION ALL
       SELECT a.workspace_id, 'anulado' FROM contratos_fin_anulado a`,
      ahora,
    );
    for (const f of sinAviso) {
      const ws = getWorkspace(f.id);
      if (ws) await AVISOS[f.aviso](ws).catch((err) => fallo(f.id, err));
    }
  } catch (err) {
    auditSystem('contrato_fin_fallido', (err instanceof Error ? err.message : String(err)).slice(0, 200));
  }
}

export interface ContratoPorRevisar {
  id: string;
  nombre: string;
  /** `en_marcha`: terminó y sus servicios siguen activos. `sin_aplicar`: su fecha ha pasado y no se ha terminado. */
  motivo: 'en_marcha' | 'sin_aplicar';
  desde: number;
}

/**
 * Contratos que decide una persona: los que terminaron antes de que el fin
 * retirara los servicios, y los que han contratado algo después de tener fecha.
 */
export function contratosPorRevisar(ahora = Date.now()): ContratoPorRevisar[] {
  const mailway = mailwayProject()?.id ?? '';
  const enMarcha = negocioAll<{ id: string; name: string; fin_at: number }>(
    `SELECT w.id, w.name, f.fin_at FROM contratos_fin f JOIN workspaces w ON w.id = f.workspace_id
      WHERE NOT EXISTS (SELECT 1 FROM supresiones s WHERE s.workspace_id = w.id)
        AND (EXISTS (SELECT 1 FROM projects p WHERE p.workspace_id = w.id AND p.id <> ?)
          OR EXISTS (SELECT 1 FROM provision_jobs j WHERE j.workspace_id = w.id AND j.kind = 'mail' AND j.status = 'done'))`,
    mailway,
  )
    .filter((w) => finDeContrato(w.id) !== null && corteDeCuenta(w.id) !== 'contrato')
    .map((w): ContratoPorRevisar => ({ id: w.id, nombre: w.name, motivo: 'en_marcha', desde: w.fin_at }));
  const sinAplicar = negocioAll<{ id: string; name: string; fin_at: number }>(
    'SELECT w.id, w.name, p.fin_at FROM contratos_fin_previsto p JOIN workspaces w ON w.id = p.workspace_id WHERE p.fin_at < ?',
    ahora - REINTENTO_AVISO_MS,
  ).map((w): ContratoPorRevisar => ({ id: w.id, nombre: w.name, motivo: 'sin_aplicar', desde: w.fin_at }));
  return [...enMarcha, ...sinAplicar];
}
