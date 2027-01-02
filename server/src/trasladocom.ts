/**
 * Traslado automático de un .com a Cloudflare, donde Nubimio registra los suyos (Eduardo, 27-12-2026).
 *
 * El orden es lo que evita cobrar algo que no se puede hacer:
 * 1. El registro dice si se puede (`exigirTrasladable`) y se preparan sus servidores DNS (`trasladodns.ts`).
 * 2. Cloudflare confirma, sin el código, que lo admite y lo que cuesta (`exigirEnCloudflare`).
 * 3. El cliente acepta y paga el presupuesto, con las condiciones de traslado de Legal.
 * 4. Escribe el código. Cloudflare lo comprueba al momento, y solo si vale se solicita el traslado.
 * 5. Se pregunta cada dos minutos cómo va y, al terminar, el dominio entra en su cuenta con su cuota.
 *
 * El código nunca se guarda ni se registra. Una solicitud sin respuesta no se repite: se pregunta por ella.
 * Con el traslado automático de los .com desactivado, cada dominio lo autoriza antes una persona, que recibe un
 * aviso al solicitarlo el cliente. En cualquier punto puede terminarlo a mano: al añadir el dominio desde la
 * ficha del cliente, el traslado se da por hecho.
 */
import { auditSystem } from './audit';
import { type PasoCorreo, brandName, getPortalSettings, notifyAdmin, saludoCorreo, sendBrandMail } from './brandmail';
import { getWorkspace, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, yaAvisado } from './db';
import { direccionDeAviso } from './direccionaviso';
import type { DatosDominio } from './empresadominio';
import { DominioTrasladadoError, incorporarDominio } from './dominiotrasladado';
import { finDeContrato, cuentaConContrato } from './legal';
import { isWorkspaceActive } from './quota';
import { getQuote } from './quotes';
import { RegistradorError, comprobarTrasladoACloudflare, desactivarRenovacionAutomatica, topeDominioCents, trasladarACloudflare, trasladoEnCloudflare } from './registrador';
import { accountCurrency } from './routes/launch';
import { conDnssec, dnsAlLlegar, dnsEnPreparacion, exigirDnsListo, pasarAPersona, retirarDns, sinServidores } from './trasladodns';
import { type Fila, TrasladoError, autorizado, avisar, cobroDelTraslado, desautorizarTraslado, enEmpresa, enlaceGuia, esperaCodigo, exigirTrasladable, importe, loPideOtraCuenta, marcar, noAdmitido, pagado, titularPara } from './trasladoentrada';
import type { WorkspaceRow } from './types';
import { volverAMirarDominio } from './vigiladominios';

const DIA = 86_400_000;
export const VIA_COM = 'cloudflare';
/** Recién solicitado, Cloudflare puede no tenerlo todavía o contestar por el intento anterior. */
const DE_CAMINO_MS = 10 * 60_000;
/** Terminado en Cloudflare, lo que puede tardar en mostrar el dominio activo y con su año sumado. */
const LLEGAR_MS = DIA;
/** Lo habitual son de cinco a siete días. */
const PLAZO_DIAS = 15;

/** Dónde está un .com que se traslada automáticamente. */
export interface TrasladoCom {
  /** `revision`: pagado, y falta que una persona lo autorice. `aceptar`: tiene que confirmarlo en un correo de Cloudflare. */
  paso: 'presupuesto' | 'revision' | 'codigo' | 'solicitado' | 'aceptar';
  /** Por qué se le solicita otro código. `traslado`: su empresa o él lo han rechazado. */
  rechazado: 'codigo' | 'traslado' | null;
}

const autorizadoCom = (ws: WorkspaceRow, dominio: string): boolean => getPortalSettings().selfService.transfersCom || autorizado(ws, dominio);

/** `registrador_estado` de un intento que ha terminado mal: `failed:<código de Cloudflare>`. */
const RECHAZADO = 'transfer_rejected';

export function vistaTrasladoCom(f: Fila, ws: WorkspaceRow): TrasladoCom | null {
  if (f.via !== VIA_COM || (f.estado !== 'presupuesto' && f.estado !== 'en_curso')) return null;
  const rechazado = f.estado === 'presupuesto' || f.codigo_estado !== 'no_valido' ? null : f.registrador_estado?.includes(RECHAZADO) ? 'traslado' : 'codigo';
  if (!esperaCodigo(f)) return { paso: f.registrador_estado?.startsWith('action_required') ? 'aceptar' : 'solicitado', rechazado };
  const cobro = cobroDelTraslado(f.quote_id!);
  if (cobro === 'sin_cobrar') return { paso: 'presupuesto', rechazado };
  return { paso: cobro === 'firme' && autorizadoCom(ws, f.dominio) ? 'codigo' : 'revision', rechazado };
}

/**
 * Lo que un .com automático espera de una persona (`pendientes.ts`): que lo autorice, ya pagado, o que lo cierre si el
 * pago se ha devuelto o se ha reclamado. `null`: no es automático, o se cerró y lo hace una persona.
 */
export function esperaPersona(quoteId: string, ws: WorkspaceRow | undefined): { dominio: string; espera: 'autorizar' | 'cobro' | null } | null {
  const f = negocioGet<Fila>("SELECT * FROM traslados_entrada WHERE quote_id = ? AND via = ? AND estado <> 'fallido'", quoteId, VIA_COM);
  if (!f) return null;
  if (!ws || !esperaCodigo(f)) return { dominio: f.dominio, espera: null };
  const cobro = cobroDelTraslado(quoteId);
  return { dominio: f.dominio, espera: cobro === 'devuelto' || cobro === 'en_duda' ? 'cobro' : cobro === 'firme' && !autorizadoCom(ws, f.dominio) ? 'autorizar' : null };
}

const conBloqueo = () => new TrasladoError(409, 'transfer_locked', 'El dominio está bloqueado contra traslados. Desbloquéalo en tu proveedor y vuelve a intentarlo: el cambio puede tardar unas horas en verse.');
const codigoMalo = () => new TrasladoError(409, 'transfer_code_invalid', 'El código no es válido. Compruébalo o solicita uno nuevo en tu proveedor.');
const sinRespuesta = () => new TrasladoError(502, 'transfer_unavailable', 'El registrador no responde. Vuelve a intentarlo en unos minutos.');
const noDisponible = () => new TrasladoError(409, 'transfer_not_available', 'En este momento no se puede solicitar el traslado en línea.');
const sinPagar = () => new TrasladoError(409, 'transfer_unpaid', 'Antes de escribir el código, acepta y paga el presupuesto.');
const enRevision = () => new TrasladoError(409, 'transfer_review', 'Estamos revisando el traslado. Te escribiremos cuando puedas continuar.');

/**
 * Lo que contesta Cloudflare, en lo que puede hacer el cliente. Lo demás es `noAdmitido`. Los de otro fichero van con su
 * propia función: se importan entre sí y, según por dónde arranque, todavía no existen al leer esta tabla.
 */
const MOTIVOS: Record<string, () => TrasladoError> = {
  invalid_auth_code: codigoMalo,
  invalid_auth_code_format: codigoMalo,
  domain_locked: conBloqueo,
  dnssec_enabled: () => conDnssec(),
  zone_not_found: () => sinServidores(),
  zone_status_invalid: () => sinServidores(),
  domain_outside_transfer_window: () => new TrasladoError(409, 'transfer_recent', 'Un .com no se puede trasladar en los 60 días siguientes a su registro o a su último traslado o cambio de titular.'),
};

/** Lo que se comprueba siempre, antes de cobrar y antes de enviar el código: puede haber cambiado entre medias. */
export function exigirPreparado(ws: WorkspaceRow, dominio: string, datos: DatosDominio): void {
  exigirTrasladable(dominio, datos);
  if (datos.com?.dnssec) throw conDnssec();
  exigirDnsListo(ws.id, dominio);
  if (datos.bloqueado) throw conBloqueo();
}

async function preguntar(ws: WorkspaceRow, dominio: string, codigo?: string): Promise<{ costeCents: number }> {
  let r: Awaited<ReturnType<typeof comprobarTrasladoACloudflare>>;
  try {
    r = await comprobarTrasladoACloudflare(dominio, codigo);
  } catch (e) {
    if (!(e instanceof RegistradorError)) throw e;
    if (e.code !== 'red') await avisarFallo(ws, dominio, 'comprobar', e.message);
    throw sinRespuesta();
  }
  if (r.trasladable && r.costeCents !== null) return { costeCents: r.costeCents };
  const motivos = codigo === undefined ? r.motivos.filter((m) => !m.startsWith('invalid_auth_code')) : r.motivos;
  auditSystem('domain_transfer_status', `${dominio}: Cloudflare no lo admite (${r.motivos.join(', ') || 'sin motivo'})`, { type: 'workspace', id: ws.id });
  const conocido = motivos.find((m) => Object.hasOwn(MOTIVOS, m));
  if (conocido) throw MOTIVOS[conocido]();
  if (motivos.length > 0) throw noAdmitido();
  throw noDisponible();
}

/** Antes de cobrar: si Cloudflare no lo admite o cuesta más de lo autorizado, no hay presupuesto automático. */
export async function exigirEnCloudflare(ws: WorkspaceRow, dominio: string): Promise<void> {
  let costeCents: number;
  try {
    ({ costeCents } = await preguntar(ws, dominio));
  } catch (e) {
    if (e instanceof TrasladoError && e.code === 'transfer_not_available') await pasarAPersona(ws, dominio, 'sin_precio', 'Cloudflare no ha dado el precio del traslado sin el código, así que no se le ha cobrado nada.');
    throw e;
  }
  if (costeCents <= topeDominioCents()) return;
  await pasarAPersona(ws, dominio, 'precio', `El traslado cuesta ${importe(costeCents, 'EUR')} y el máximo autorizado por dominio es ${importe(topeDominioCents(), 'EUR')}. No se le ha cobrado nada.`);
  throw noDisponible();
}

/** Al solicitarlo el cliente: hay tiempo de autorizarlo antes de que pague. */
export async function avisarPorAutorizar(f: Fila, ws: WorkspaceRow, yaPagado = false): Promise<void> {
  const clave = `traslado-com-autorizar:${f.id}:${yaPagado ? 'pagado' : 'solicitado'}`;
  if (autorizadoCom(ws, f.dominio) || yaAvisado(clave)) return;
  await notifyAdmin({
    subject: `${yaPagado ? 'Traslado pagado, por autorizar' : 'Autoriza el traslado de un .com'}: ${f.dominio}`,
    label: 'Dominio',
    heading: yaPagado ? 'Un cliente ha pagado un traslado y espera tu autorización' : 'Un cliente quiere trasladar un .com',
    paragraphs: [
      'Cloudflare ha confirmado que se puede trasladar y su DNS ya está preparado.',
      `**Autorízalo en Skyway, en «Área de clientes → Gestiones disponibles para el cliente», en «Traslado automático de un solo dominio».** ${yaPagado ? 'Al autorizarlo' : 'Cuando lo pague'}, se le solicita el código por correo y el resto del traslado es automático.`,
    ],
    details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: f.dominio }],
    workspaceId: ws.id,
    dedupeKey: clave,
  });
}

async function avisarFallo(ws: WorkspaceRow, dominio: string, paso: string, motivo: string): Promise<void> {
  const clave = `traslado-com-fallo:${ws.id}:${dominio}:${paso}`;
  if (yaAvisado(clave)) return;
  await notifyAdmin({
    subject: `Traslado de un .com por revisar: ${dominio}`,
    label: 'Dominio',
    heading: 'Un traslado de entrada necesita revisión',
    paragraphs: [motivo, 'Compruébalo en Cloudflare. Si lo terminas manualmente, añade el dominio desde la ficha del cliente: el traslado se dará por hecho. Si no se puede completar, se le devuelve el importe.'],
    details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: dominio }],
    workspaceId: ws.id,
    dedupeKey: clave,
  });
}

/** Se mira antes de cada envío: el pago puede haberse devuelto o reclamado después, y el traslado lo paga Nubimio. */
function exigirPagado(f: Fila): void {
  const cobro = cobroDelTraslado(f.quote_id!);
  if (cobro === 'en_duda') throw enRevision();
  if (cobro !== 'firme') throw sinPagar();
}

const abiertoDe = (ws: WorkspaceRow, dominio: string): Fila | undefined =>
  negocioGet<Fila>("SELECT * FROM traslados_entrada WHERE workspace_id = ? AND dominio = ? AND via = ? AND estado IN ('presupuesto', 'en_curso')", ws.id, dominio, VIA_COM);
export const hayTrasladoCom = (ws: WorkspaceRow, dominio: string): boolean => !!abiertoDe(ws, dominio);

/**
 * El cliente ha pagado y escribe el código, el primero o otro. Si Cloudflare lo rechaza, queda como estaba y puede
 * corregirlo: no se cobra nada más.
 */
export async function enviarCodigoCom(ws: WorkspaceRow, dominio: string, codigo: string, correo: string, leer: () => Promise<DatosDominio>): Promise<void> {
  const f = abiertoDe(ws, dominio);
  if (!f) throw new TrasladoError(404, 'transfer_not_found', 'No hay ningún traslado de ese dominio en curso.');
  // Sin mirar si debe algo: este traslado ya está pagado.
  if (!isWorkspaceActive(ws)) throw new TrasladoError(409, 'account_suspended', 'La cuenta está suspendida.');
  if (finDeContrato(ws.id) !== null) throw new TrasladoError(409, 'contract_ended', 'El contrato de la cuenta ha terminado.');
  if (esperaCodigo(f)) exigirPagado(f);
  if (!autorizadoCom(ws, dominio)) throw enRevision();
  if (!cuentaConContrato(ws.id)) throw new TrasladoError(409, 'transfer_contract', 'Acepta el contrato y las condiciones de dominios en tu Área de clientes.');
  const titular = titularPara(ws, dominio, correo);
  const ahora = Date.now();
  // Antes de hablar con nadie: dos pulsaciones no solicitan dos traslados.
  let suyo: number;
  try {
    suyo = negocioRun(
      `UPDATE traslados_entrada SET estado = 'en_curso', codigo_estado = 'comprobando', codigo_at = ?, confirmado = 0, registrador_estado = NULL, avisado = NULL, aviso_intento_at = NULL, updated_at = ?
        WHERE id = ? AND (estado = 'presupuesto' OR codigo_estado = 'no_valido')`,
      ahora, ahora, f.id,
    );
  } catch (e) {
    if (/UNIQUE/.test((e as Error).message)) throw noAdmitido();
    throw e;
  }
  if (suyo === 0) throw new TrasladoError(409, 'transfer_code_sent', 'El código ya se ha enviado.');
  const deshacer = () =>
    negocioRun(
      'UPDATE traslados_entrada SET estado = ?, codigo_estado = ?, codigo_at = ?, confirmado = ?, registrador_estado = ?, avisado = ?, aviso_intento_at = NULL WHERE id = ? AND codigo_at = ?',
      f.estado, f.codigo_estado, f.codigo_at, f.confirmado, f.registrador_estado, f.avisado, f.id, ahora,
    );
  try {
    // El intento anterior puede haber llegado sin que se supiera: otro lo solicitaría dos veces.
    if (f.estado === 'en_curso' && (await enMarcha(dominio))) {
      negocioRun('UPDATE traslados_entrada SET confirmado = 1 WHERE id = ?', f.id);
      return await seguirCom(releer(f), ws, Date.now());
    }
    exigirPreparado(ws, dominio, await leer());
    const { costeCents } = await preguntar(ws, dominio, codigo);
    if (costeCents > topeDominioCents()) {
      await avisarFallo(ws, dominio, 'precio', `El traslado cuesta ahora ${importe(costeCents, 'EUR')} y el máximo autorizado por dominio es ${importe(topeDominioCents(), 'EUR')}. El cliente ya lo ha pagado.`);
      throw enRevision();
    }
    // Mientras contestaban, ha podido devolverse.
    exigirPagado(f);
    await trasladarACloudflare({ dominio, codigo, titular });
  } catch (e) {
    // Sin respuesta puede haberle llegado: no se repite, se pregunta en cada pasada.
    if (e instanceof RegistradorError && e.code === 'en_curso') {
      auditSystem('domain_transfer_status', `${dominio}: Cloudflare no ha contestado al solicitar el traslado`, { type: 'workspace', id: ws.id });
      return;
    }
    deshacer();
    if (!(e instanceof RegistradorError)) throw e;
    auditSystem('domain_transfer_status', `${dominio}: ${e.message}`, { type: 'workspace', id: ws.id });
    if (e.code === 'red') throw sinRespuesta();
    await avisarFallo(ws, dominio, 'solicitar', `${e.message} El código se había comprobado antes y era válido, y el cliente ya ha pagado.`);
    throw enRevision();
  }
  negocioRun("UPDATE traslados_entrada SET confirmado = 1, codigo_estado = 'aceptado' WHERE id = ?", f.id);
  auditSystem('domain_transfer_code_sent', `${dominio}: Cloudflare ha admitido el traslado`, { type: 'workspace', id: ws.id });
  resolveAlertsByDedupe(`traslado-com-fallo:${ws.id}:${dominio}:solicitar`);
  await seguirCom(releer(f), ws, Date.now()).catch((e) => console.error('[traslados] No se ha podido consultar un traslado:', (e as Error).message));
}

const releer = (f: Fila): Fila => negocioGet<Fila>('SELECT * FROM traslados_entrada WHERE id = ?', f.id) ?? f;

async function enMarcha(dominio: string): Promise<boolean> {
  try {
    const r = await trasladoEnCloudflare(dominio);
    return !!r && r.estado !== 'failed' && r.estado !== 'desconocido';
  } catch (e) {
    if (e instanceof RegistradorError) throw sinRespuesta();
    throw e;
  }
}

/** Una pasada por un .com automático: solicita el código cuando está pagado y, después, sigue el traslado. */
export async function revisarCom(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  if (!esperaCodigo(f)) return seguirCom(f, ws, ahora);
  if (!pagado(f.quote_id!)) return;
  if (f.estado === 'en_curso') return avisarOtroCodigo(f, ws, ahora);
  if (!autorizadoCom(ws, f.dominio)) return avisarPorAutorizar(f, ws, true);
  await avisarEscribir(f, ws, ahora);
}

/** Pregunta a Cloudflare y se lo dice al cliente cuando cambia algo. Si no contesta, se vuelve a preguntar en la siguiente. */
async function seguirCom(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  let r: Awaited<ReturnType<typeof trasladoEnCloudflare>>;
  try {
    r = await trasladoEnCloudflare(f.dominio);
  } catch (e) {
    if (!(e instanceof RegistradorError)) throw e;
    console.error('[traslados] Cloudflare no ha dado el estado de un traslado:', e.message);
    return vencer(f, ws, ahora);
  }
  const deCamino = ahora - (f.codigo_at ?? f.created_at) < DE_CAMINO_MS;
  if (!r) {
    if (deCamino) return;
    // Nunca se supo si se había solicitado, y no consta: el código no se guarda, así que lo escribe otra vez.
    if (!f.confirmado) return rechazar(f, ws, ahora, 'sin_solicitar');
    // Ya no consta: puede haber terminado.
    return llegar(f, ws, ahora);
  }
  // Lo que dice de uno recién solicitado puede ser del intento anterior.
  if (r.estado === 'failed' && deCamino) return;
  const dice = r.detalle ? `${r.estado}:${r.detalle}` : r.estado;
  if (dice !== f.registrador_estado || !f.confirmado) {
    negocioRun('UPDATE traslados_entrada SET registrador_estado = ?, confirmado = 1, updated_at = ? WHERE id = ? AND codigo_at IS ?', dice, ahora, f.id, f.codigo_at);
    if (dice !== f.registrador_estado) auditSystem('domain_transfer_status', `${f.dominio}: Cloudflare contesta «${dice}»`, { type: 'workspace', id: ws.id });
  }
  const actual = releer(f);
  // Otro código, o una persona, mientras contestaba.
  if (actual.estado !== 'en_curso' || actual.codigo_at !== f.codigo_at) return;
  if (r.estado === 'failed') return rechazar(actual, ws, ahora, dice);
  if (r.estado === 'succeeded') return llegar(actual, ws, ahora);
  if (actual.codigo_estado !== 'aceptado') negocioRun("UPDATE traslados_entrada SET codigo_estado = 'aceptado' WHERE id = ? AND codigo_at IS ?", f.id, f.codigo_at);
  if (r.estado === 'action_required') await avisarConfirmar(actual, ws, ahora);
  // Si ya tuvo que confirmarlo, no se le dice otra vez que no tiene que hacer nada.
  else if (actual.avisado !== 'confirmar') await avisarSolicitado(actual, ws, ahora);
  await vencer(actual, ws, ahora);
}

/** Ya está pagado: no se da por fallido solo. Lo mira una persona. */
async function vencer(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  if (ahora - (f.codigo_at ?? f.created_at) < PLAZO_DIAS * DIA) return;
  await avisarFallo(ws, f.dominio, `plazo:${f.codigo_at}`, `Han pasado ${PLAZO_DIAS} días y el traslado no ha terminado (Cloudflare contesta «${f.registrador_estado ?? 'nada'}»).`);
}

async function rechazar(f: Fila, ws: WorkspaceRow, ahora: number, motivo: string): Promise<void> {
  if (negocioRun("UPDATE traslados_entrada SET codigo_estado = 'no_valido', registrador_estado = ?, avisado = NULL, aviso_intento_at = NULL, updated_at = ? WHERE id = ? AND estado = 'en_curso' AND codigo_estado <> 'no_valido' AND codigo_at IS ?", motivo, ahora, f.id, f.codigo_at) === 0) return;
  const actual = releer(f);
  await avisarOtroCodigo(actual, ws, ahora);
  if (motivo === 'sin_solicitar') return;
  await avisarFallo(ws, f.dominio, `rechazo:${f.codigo_at}`, `Cloudflare da el traslado por fallido («${motivo}»). Al cliente se le ha solicitado otro código, sin otro pago.`);
}

async function llegar(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  const moneda = accountCurrency(ws).toUpperCase();
  try {
    if (loPideOtraCuenta(f)) throw new DominioTrasladadoError(409, 'otra_peticion', 'Otra cuenta también ha solicitado este dominio. Comprueba de quién es antes de añadirlo a una de las dos.');
    // `referencia: null`: tiene que estar en Cloudflare, que no da ninguna, y no en Dondominio.
    const { expiraMs } = await incorporarDominio(ws, f.dominio, { unitCents: f.cuota_cents, moneda, referencia: null });
    marcar(f.id, 'hecho');
    cerrarCom(f);
    auditSystem('domain_transferred_in', `${f.dominio} (cloudflare)`, { type: 'workspace', id: ws.id });
    volverAMirarDominio(f.dominio);
    await desactivarRenovacionAutomatica(f.dominio).catch(() => undefined);
    await avisarTerminado(f, ws, expiraMs, moneda);
  } catch (e) {
    if (!(e instanceof DominioTrasladadoError)) throw e;
    // `updated_at` es cuando Cloudflare dijo que había terminado.
    const esperando = ['no_trasladado', 'traslado_en_curso', 'sin_renovar'].includes(e.code) || e.status === 502;
    if (esperando && ahora - f.updated_at < LLEGAR_MS) return;
    await avisarFallo(ws, f.dominio, `llegar:${e.code}`, `El traslado debería haber terminado y el dominio no se ha podido añadir a la cuenta. ${e.message}`);
  }
}

/** El dominio ya consta en la cuenta, lo haya añadido la pasada o una persona. */
export function cerrarCom(f: Pick<Fila, 'workspace_id' | 'dominio'>): void {
  dnsAlLlegar(f.workspace_id, f.dominio);
  if (getPortalSettings().transferDomains.some((t) => t.dominio === f.dominio && t.cuenta === f.workspace_id)) desautorizarTraslado(f.dominio);
}

// ---------- lo que decide una persona ----------

export type SituacionCom = 'preparando' | 'otra_cuenta' | 'por_aceptar' | 'por_pagar' | 'por_autorizar' | 'codigo' | 'devuelto' | 'en_duda' | 'solicitado';

function situacion(f: Fila, ws: WorkspaceRow): SituacionCom {
  if (!esperaCodigo(f)) return 'solicitado';
  if (getQuote(f.quote_id!)?.status !== 'accepted') return 'por_aceptar';
  const cobro = cobroDelTraslado(f.quote_id!);
  if (cobro !== 'firme') return cobro === 'sin_cobrar' ? 'por_pagar' : cobro;
  return autorizadoCom(ws, f.dominio) ? 'codigo' : 'por_autorizar';
}

/** Los .com que se están preparando o trasladando en cualquier cuenta, para la administración. */
export function trasladosComAbiertos(): { dominio: string; cuenta: string; nombre: string; situacion: SituacionCom; desde: number }[] {
  const filas = negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE via = ? AND estado IN ('presupuesto', 'en_curso')", VIA_COM);
  const pedidos = new Set(filas.map((f) => `${f.workspace_id} ${f.dominio}`));
  const preparados = dnsEnPreparacion().filter((p) => !pedidos.has(`${p.cuenta} ${p.dominio}`));
  return [
    ...filas.flatMap((f) => {
      const ws = getWorkspace(f.workspace_id);
      return ws ? [{ dominio: f.dominio, cuenta: ws.id, nombre: ws.name, situacion: situacion(f, ws), desde: f.created_at }] : [];
    }),
    ...preparados.map(({ motivo, ...p }) => ({ ...p, nombre: getWorkspace(p.cuenta)?.name ?? '', situacion: motivo === 'otra_cuenta' ? ('otra_cuenta' as const) : ('preparando' as const) })),
  ].sort((a, b) => b.desde - a.desde);
}

/**
 * Una persona da por terminado un traslado que no va a seguir: el pago se ha devuelto, o el dominio no es de quien lo
 * ha empezado. Nunca con Cloudflare tramitándolo: llegaría igual, sin cuenta ni cuota. Devuelve si había algo que cerrar.
 */
export async function cerrarTrasladoCom(ws: WorkspaceRow, dominio: string): Promise<boolean> {
  const f = abiertoDe(ws, dominio);
  if (f?.estado === 'en_curso') {
    const reciente = !esperaCodigo(f) && Date.now() - (f.codigo_at ?? f.created_at) < DE_CAMINO_MS;
    if (reciente || (await enMarcha(dominio))) throw new TrasladoError(409, 'transfer_in_progress', 'Cloudflare está tramitando el traslado. Cancélalo antes allí y vuelve a intentarlo en unos minutos.');
  }
  // Mientras Cloudflare contestaba, el cliente ha podido escribir otro código.
  if (f && negocioRun("UPDATE traslados_entrada SET estado = 'fallido', updated_at = ? WHERE id = ? AND estado = ? AND codigo_at IS ?", Date.now(), f.id, f.estado, f.codigo_at) === 0) {
    throw new TrasladoError(409, 'transfer_in_progress', 'El traslado ha cambiado mientras se cerraba. Vuelve a intentarlo.');
  }
  if (autorizado(ws, dominio)) desautorizarTraslado(dominio);
  const habia = await retirarDns(ws.id, dominio);
  negocioRun('DELETE FROM traslados_preparados WHERE workspace_id = ? AND dominio = ?', ws.id, dominio);
  return !!f || habia;
}

// ---------- los correos ----------

const COMPROBAR_SERVICIOS = 'Comprueba que tu web y tu correo funcionan tras el cambio de servidores DNS. Si algo no funciona, escríbenos desde «Ayuda».';
const boton = (dominio: string, label: string) => {
  const url = enlaceGuia(dominio);
  return url ? { label, url } : undefined;
};
const pasosCodigo = (f: Fila): PasoCorreo[] => [
  { texto: `Accede a ${enEmpresa(f)} y solicita el código de traslado de **${f.dominio}**. También se llama «Auth Code» o «código EPP».` },
  { texto: 'Comprueba que el dominio sigue desbloqueado.' },
  { texto: 'Escribe el código en tu Área de clientes. No lo envíes por correo.' },
];

/** Pagado: lo único que falta es el código. */
const avisarEscribir = (f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> =>
  avisar(f, ws, 'escribir', ahora, () => ({
    subject: `Escribe el código de traslado de ${f.dominio}`,
    preheader: 'Es lo único que falta para trasladar tu dominio.',
    heading: 'Escribe el código de traslado',
    paragraphs: [saludoCorreo(ws.contact_name?.trim() || ws.name), `Hemos recibido el pago del traslado de ${f.dominio}. **Solo falta su código de traslado.**`],
    pasos: pasosCodigo(f),
    details: [{ label: 'Dominio', value: f.dominio }],
    action: boton(f.dominio, 'Escribir el código'),
    kind: 'domain_transfer_code_needed',
  }));

const avisarSolicitado = (f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> =>
  avisar(f, ws, 'solicitado', ahora, () => ({
    subject: `Hemos solicitado el traslado de ${f.dominio}`,
    preheader: 'El código es válido. El traslado puede tardar hasta 7 días.',
    heading: 'El traslado está en curso',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      `El código de ${f.dominio} es válido y ya hemos solicitado el traslado. **Puede tardar hasta 7 días.** ${COMPROBAR_SERVICIOS}`,
      `Es posible que ${enEmpresa(f)} te escriba para confirmarlo. Si lo apruebas, terminará antes. Si no respondes, continuará igualmente. **No lo rechaces ni lo canceles.**`,
    ],
    details: [{ label: 'Dominio', value: f.dominio }],
    action: boton(f.dominio, 'Ver el estado del traslado'),
    kind: 'domain_transfer_waiting',
  }));

const avisarConfirmar = (f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> =>
  avisar(f, ws, 'confirmar', ahora, () => ({
    subject: `Falta un paso: confirma el traslado de ${f.dominio}`,
    preheader: 'Tienes un correo de Cloudflare por aprobar.',
    heading: 'Confirma el traslado en el correo de Cloudflare',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      `Cloudflare es el registrador con el que ${brandName()} gestiona los dominios .com. **Te ha enviado un correo para que confirmes el traslado de ${f.dominio}.**`,
      `Llega a la dirección de contacto que tienes en ${enEmpresa(f)}. Sin esa confirmación, el traslado no continúa.`,
    ],
    pasos: ['Busca el correo de Cloudflare. Revisa también la carpeta de correo no deseado.', `Comprueba que menciona ${f.dominio}.`, 'Pulsa el enlace para aprobar el traslado.'],
    details: [{ label: 'Dominio', value: f.dominio }],
    action: boton(f.dominio, 'Ver el estado del traslado'),
    kind: 'domain_transfer_requested',
  }));

function avisarOtroCodigo(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  const rechazado = f.registrador_estado?.includes(RECHAZADO);
  return avisar(f, ws, 'codigo', ahora, () => ({
    subject: `Escribe otro código para trasladar ${f.dominio}`,
    preheader: 'El traslado no se ha completado. Puedes continuar sin otro pago.',
    heading: rechazado ? 'El traslado se ha rechazado' : 'El traslado no se ha completado',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      rechazado
        ? `El traslado de ${f.dominio} se ha rechazado desde ${enEmpresa(f)}. Si no lo has hecho tú, consulta con esa empresa antes de continuar.`
        : `El traslado de ${f.dominio} no se ha completado.`,
      `El dominio permanece en ${enEmpresa(f)}. ${COMPROBAR_SERVICIOS} **Para continuar, escribe un código nuevo. No es necesario pagar de nuevo.**`,
    ],
    pasos: pasosCodigo(f),
    details: [{ label: 'Dominio', value: f.dominio }],
    action: boton(f.dominio, 'Escribir otro código'),
    kind: 'domain_transfer_code_rejected',
  }));
}

async function avisarTerminado(f: Fila, ws: WorkspaceRow, expiraMs: number, moneda: string): Promise<void> {
  const { correo } = await direccionDeAviso(ws);
  if (!correo) return;
  const caduca = new Date(expiraMs).toLocaleDateString('es-ES', { timeZone: 'UTC', dateStyle: 'long' });
  await sendBrandMail({
    to: correo,
    subject: `El dominio ${f.dominio} ya está en Nubimio`,
    label: 'Dominio',
    preheader: 'El traslado ha terminado.',
    heading: 'El traslado de tu dominio ha terminado',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      `El dominio ya está en ${brandName()}, a tu nombre, y se ha renovado un año. ${COMPROBAR_SERVICIOS}`,
      `Si tienes la web o el correo en ${enEmpresa(f)}, **no canceles esos servicios**: el traslado solo incluye el dominio.`,
      'La factura de cada año se emite 30 días antes de la caducidad. El dominio se renueva cuando está pagada.',
    ],
    details: [
      { label: 'Dominio', value: f.dominio },
      { label: 'Caducidad', value: caduca },
      { label: 'Cuota anual', value: `${importe(f.cuota_cents, moneda)} + IVA` },
    ],
    kind: 'domain_transferred_in',
    workspaceId: ws.id,
  });
}
