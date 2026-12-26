/**
 * Traer a Nubimio un dominio que el cliente tiene en otro proveedor, pedido desde
 * su Área de clientes. Dos caminos:
 *
 * - **Con presupuesto** (todos los .com; un .es que caduca pronto, sin contrato
 *   aceptado o con el traslado automático desactivado): se crea y se envía con las
 *   condiciones de traslado de Legal. Aceptado y pagado, sale en «Pendiente» y el
 *   traslado lo hace una persona: Cloudflare no lo permite por su API.
 * - **Automático** (.es con margen y contrato aceptado): no cuesta nada, así que se
 *   pide a Dondominio con el código del cliente y sus servidores DNS actuales.
 *
 * La pasada periódica añade a la cuenta, con su cuota, solo lo que el registrador
 * aceptó con el código de ese cliente: haber pagado un presupuesto no demuestra que
 * el dominio sea suyo, y ahí lo añade quien ha hecho el traslado.
 */
import { saludoCorreo, brandName, getPortalSettings, notifyAdmin, sendBrandMail } from './brandmail';
import { lineaTraslado } from './captacioncircuito';
import { auditSystem } from './audit';
import { workspaceOverdueCents } from './billingauto';
import { listProducts, negocioAll, negocioGet, negocioRun, transaction, getWorkspace, yaAvisado } from './db';
import { direccionDeAviso, direccionesDelCliente, esDelDominio } from './direccionaviso';
import { DominioTrasladadoError, incorporarDominio } from './dominiotrasladado';
import { cuentaConContrato, documentoLegal, finDeContrato, registrarAceptacionesLegales } from './legal';
import { productoDominio } from './provision';
import { isWorkspaceActive } from './quota';
import { QuoteError, createQuote, enviarPresupuestoPendiente, getQuote, getQuoteSettings, registrarEnvio } from './quotes';
import { NombreRegistrador, RegistradorError, Titular, buscarEnRegistradores, desactivarRenovacionAutomatica, extensionDe, registradorConfigurado, renovacionManualDondominio, titularDeCuenta, trasladarADondominio } from './registrador';
import { accountCurrency, customerFromWorkspace } from './routes/launch';
import type { ProductRow, WorkspaceRow } from './types';
import { id as newId } from './util';

const DIA = 86_400_000;
/** 31 días para añadirlo con su cuota y 10 que puede tardar el traslado: con menos, se cobra antes la renovación. */
export const MARGEN_TRASLADO_DIAS = 41;
/** Un .es sin confirmar se cancela a los 10 días. */
const PLAZO_DIAS = 15;
const CADA_MS = 30 * 60_000;
const DOMINIO_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:es|com)$/;

type Extension = 'es' | 'com';
interface Fila {
  id: string;
  workspace_id: string;
  dominio: string;
  estado: 'presupuesto' | 'en_curso' | 'hecho' | 'fallido';
  quote_id: string | null;
  confirmado: number;
  referencia: string | null;
  cuota_cents: number;
  created_at: number;
  updated_at: number;
}

export class TrasladoError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface PeticionTrasladoEntrada {
  dominio: string;
  /** Caducidad que indica el cliente, en milisegundos. */
  caducaMs: number;
  codigo?: string;
  /** La cuota anual que ha visto: si ha cambiado, no vale su «sí». */
  cuotaCents: number;
}

/** Quien lo pide desde el Área de clientes, para apuntar que ha aceptado las condiciones. */
export interface QuienPide {
  id: string;
  correo: string;
  nombre: string;
  ip: string;
  ua: string;
}

export interface TrasladoDeCuenta {
  id: string;
  dominio: string;
  estado: 'por_aceptar' | 'por_pagar' | 'en_curso' | 'hecho' | 'fallido' | 'cancelado';
  presupuesto: string | null;
  desde: number;
}

/**
 * Uno que ya está aquí o que ha pedido otra cuenta: la misma respuesta que uno bloqueado.
 * Decir por qué revelaría qué dominios tienen los demás.
 */
const noAdmitido = () => new TrasladoError(409, 'transfer_not_allowed', 'El dominio no se puede trasladar ahora. Comprueba en tu proveedor que está desbloqueado.');

const importe = (cents: number, moneda: string): string => new Intl.NumberFormat('es-ES', { style: 'currency', currency: moneda }).format(cents / 100);

const cuotaAnual = (ext: Extension, moneda: string): ProductRow | undefined => {
  const p = productoDominio(listProducts(false).filter((x) => x.active), ext);
  return p && p.interval === 'yearly' && p.billing_model === 'subscription' && p.currency.toUpperCase() === moneda ? p : undefined;
};

/** ¿Se puede pedir al registrador sin presupuesto? Nunca sin las condiciones de dominios aceptadas (Legal). */
const automatico = (ws: WorkspaceRow): boolean => getPortalSettings().selfService.transfers && registradorConfigurado('es') && cuentaConContrato(ws.id);

/** Aceptado y sin nada por pagar. */
function pagado(quoteId: string): boolean {
  const q = negocioGet<{ status: string; paid_at: number | null; inv: string | null; lines: string }>(
    'SELECT q.status, q.paid_at, q.lines, i.status AS inv FROM quotes q LEFT JOIN workspace_invoices i ON i.id = q.deposit_invoice_id WHERE q.id = ?',
    quoteId,
  );
  if (!q || q.status !== 'accepted') return false;
  return q.paid_at !== null || q.inv === 'paid' || (JSON.parse(q.lines) as { unitCents: number }[]).every((l) => l.unitCents === 0);
}

function vista(f: Fila): TrasladoDeCuenta {
  const base = { id: f.id, dominio: f.dominio, presupuesto: f.quote_id, desde: f.created_at };
  if (f.estado !== 'presupuesto') return { ...base, estado: f.estado };
  const q = f.quote_id ? getQuote(f.quote_id) : undefined;
  if (!q || ['rejected', 'expired', 'cancelled'].includes(q.status)) return { ...base, estado: 'cancelado' };
  if (q.status !== 'accepted') return { ...base, estado: 'por_aceptar' };
  return { ...base, estado: pagado(q.id) ? 'en_curso' : 'por_pagar' };
}

export function trasladosDeCuenta(ws: WorkspaceRow) {
  const moneda = accountCurrency(ws).toUpperCase();
  const filas = negocioAll<Fila>('SELECT * FROM traslados_entrada WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 20', ws.id);
  return {
    moneda,
    automatico: automatico(ws),
    margenDias: MARGEN_TRASLADO_DIAS,
    extensiones: (['es', 'com'] as const).flatMap((ext) => {
      const p = cuotaAnual(ext, moneda);
      return p && registradorConfigurado(ext) ? [{ extension: ext, cuotaCents: p.price_cents }] : [];
    }),
    traslados: filas.map(vista),
  };
}

const marcar = (id: string, estado: Fila['estado']): void => {
  negocioRun('UPDATE traslados_entrada SET estado = ?, updated_at = ? WHERE id = ?', estado, Date.now(), id);
};

function apuntar(ws: WorkspaceRow, dominio: string, estado: 'presupuesto' | 'en_curso', cuotaCents: number, quoteId: string | null): Fila {
  const ahora = Date.now();
  const id = newId('tra');
  try {
    negocioRun(
      'INSERT INTO traslados_entrada (id, workspace_id, dominio, estado, quote_id, cuota_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, ws.id, dominio, estado, quoteId, cuotaCents, ahora, ahora,
    );
  } catch (e) {
    if (/UNIQUE/.test((e as Error).message)) {
      const suyo = negocioGet("SELECT 1 FROM traslados_entrada WHERE workspace_id = ? AND dominio = ? AND estado IN ('presupuesto', 'en_curso')", ws.id, dominio);
      throw suyo ? new TrasladoError(409, 'transfer_exists', 'El traslado de ese dominio ya está solicitado.') : noAdmitido();
    }
    throw e;
  }
  return negocioGet<Fila>('SELECT * FROM traslados_entrada WHERE id = ?', id)!;
}

async function conPresupuesto(ws: WorkspaceRow, dominio: string, ext: Extension, conRenovacion: boolean, cuotaCents: number): Promise<TrasladoDeCuenta> {
  let fila: Fila;
  try {
    fila = transaction(() => {
      const q = createQuote(
        {
          ...customerFromWorkspace(ws),
          title: `Traslado del dominio ${dominio}`,
          terms: getQuoteSettings().transferTerms,
          notesInternal: 'Creado automáticamente desde el Área de clientes. Comprueba en el registro la caducidad y el titular antes de trasladar. Un .com no se puede trasladar en los 60 días siguientes a su registro o a su último traslado.',
          lines: [lineaTraslado(listProducts(false).filter((p) => p.active), ext, conRenovacion)],
          currency: accountCurrency(ws),
        },
        'Área de clientes',
      );
      registrarEnvio(q, { automatico: true }, 'sistema');
      return apuntar(ws, dominio, 'presupuesto', cuotaCents, q.id);
    });
  } catch (e) {
    if (e instanceof QuoteError) throw new TrasladoError(409, 'transfer_not_available', 'En este momento no se puede solicitar el traslado en línea.');
    throw e;
  }
  await enviarPresupuestoPendiente(fila.quote_id!);
  return vista(fila);
}

/**
 * La confirmación en soporte duradero que pide Legal (25-12-2026) cuando no hay presupuesto: qué se ha
 * aceptado, desde cuándo se cobra y cómo dejarlo. Que no salga no anula un traslado ya pedido.
 */
async function confirmarPeticion(f: Fila, ws: WorkspaceRow, caducaMs: number): Promise<void> {
  const { correo } = await direccionDeAviso(ws);
  const condiciones = documentoLegal('dominios');
  const web = getPortalSettings().publicUrl;
  const r = !correo ? null : await sendBrandMail({
    to: correo,
    subject: `Has solicitado el traslado de ${f.dominio}`,
    label: 'Dominio',
    preheader: 'Confírmalo en el correo de Dominios.es.',
    heading: 'Has solicitado el traslado de tu dominio',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      'Dominios.es enviará un correo al contacto administrativo del dominio. Acéptalo antes de 10 días: si no, el traslado se cancela.',
      'Por el traslado no se paga nada. La cuota anual empieza en la fecha de caducidad y su factura se emite 30 días antes. Si el traslado no se completa, no se cobra.',
      'El dominio se renueva cada año. Puedes darte de baja antes de cada renovación, sin coste, desde «Servicios → Gestionar contrato y servicios», en tu Área de clientes.',
      `Al solicitarlo has aceptado las condiciones de dominios, versión ${condiciones.version}: ${condiciones.url}`,
    ],
    details: [
      { label: 'Dominio', value: f.dominio },
      { label: 'Cuota anual', value: `${importe(f.cuota_cents, accountCurrency(ws).toUpperCase())} + IVA` },
      { label: 'Desde', value: new Date(caducaMs).toLocaleDateString('es-ES', { timeZone: 'UTC', dateStyle: 'long' }) },
    ],
    action: web ? { label: 'Gestionar dominio', url: `${web}/clientes/dominios` } : undefined,
    kind: 'domain_transfer_requested',
    workspaceId: ws.id,
  });
  if (!r?.ok) auditSystem('domain_transfer_unconfirmed_mail', f.dominio, { type: 'workspace', id: ws.id });
}

async function automaticamente(ws: WorkspaceRow, dominio: string, codigo: string, cuotaCents: number, quien: QuienPide, caducaMs: number): Promise<TrasladoDeCuenta> {
  // Si el registrador suspende el dominio, el titular tiene que poder leer su mensaje: nunca una dirección de ese mismo dominio (Legal, 25-12-2026).
  // Antes la del acceso del propietario que la de facturación, que puede ser de una gestoría.
  const correo = [quien.correo, ...direccionesDelCliente(ws).reverse()].find((c) => !esDelDominio(c, dominio));
  if (!correo) throw new TrasladoError(409, 'transfer_holder_email', `El correo del titular no puede ser de ${dominio}. Añade otra dirección de correo en «Mis datos».`);
  let titular: Titular;
  try {
    titular = titularDeCuenta(ws, correo);
  } catch (e) {
    if (e instanceof RegistradorError) throw new TrasladoError(409, 'transfer_holder_data', 'Faltan datos del titular: completa el NIF/CIF, el teléfono y el domicilio en «Mis datos».');
    throw e;
  }
  // La fila antes de pedir nada: dos pulsaciones no piden dos traslados.
  const fila = apuntar(ws, dominio, 'en_curso', cuotaCents, null);
  // Sin presupuesto que lo pruebe: la versión de las condiciones que ha aceptado al pedirlo.
  registrarAceptacionesLegales(ws.id, { dominios: documentoLegal('dominios') }, { via: 'client_portal', ip: quien.ip, ua: quien.ua, nombre: quien.nombre, userId: quien.id, quoteId: null });
  try {
    const { costeCents, referencia } = await trasladarADondominio({ dominio, codigo, titular });
    negocioRun('UPDATE traslados_entrada SET confirmado = 1, referencia = ? WHERE id = ?', referencia, fila.id);
    if (costeCents !== 0) {
      await notifyAdmin({
        subject: `Traslado con coste: ${dominio}`,
        label: 'Dominio',
        heading: 'Un traslado de entrada ha tenido coste',
        paragraphs: ['El traslado de un .es no debía costar nada. Revisa en Dondominio lo que se ha cobrado y la caducidad del dominio.'],
        details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: dominio }, { label: 'Importe', value: costeCents === null ? 'Desconocido' : importe(costeCents, 'EUR') }],
        workspaceId: ws.id,
        dedupeKey: `traslado-coste:${dominio}`,
      });
    }
  } catch (e) {
    // Sin respuesta no se sabe si se pidió, y repetirlo podría pedirlo dos veces: lo comprueba una persona.
    if (e instanceof RegistradorError && e.code === 'en_curso') {
      await notifyAdmin({
        subject: `Traslado sin confirmar: ${dominio}`,
        label: 'Dominio',
        heading: 'No se sabe si un traslado se ha solicitado',
        paragraphs: ['Dondominio no ha contestado al solicitar el traslado. Comprueba allí si está en curso y, cuando termine, añade el dominio a la cuenta.'],
        details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: dominio }],
        workspaceId: ws.id,
        dedupeKey: `traslado-sin-confirmar:${fila.id}`,
      });
      await confirmarPeticion(fila, ws, caducaMs);
      return vista(fila);
    }
    negocioRun('DELETE FROM traslados_entrada WHERE id = ?', fila.id);
    if (!(e instanceof RegistradorError)) throw e;
    if (e.code === 'red') throw new TrasladoError(502, 'transfer_unavailable', 'El registrador no responde. Vuelve a intentarlo en unos minutos.');
    if (e.code === 'no_disponible') throw noAdmitido();
    throw new TrasladoError(409, 'transfer_rejected', 'El registrador no ha aceptado el traslado. Comprueba el código y que el dominio esté desbloqueado.');
  }
  await confirmarPeticion(fila, ws, caducaMs);
  return vista(fila);
}

export async function pedirTraslado(ws: WorkspaceRow, p: PeticionTrasladoEntrada, quien: QuienPide): Promise<TrasladoDeCuenta> {
  const dominio = p.dominio.trim().toLowerCase().replace(/\.$/, '');
  const ext = DOMINIO_RE.test(dominio) ? extensionDe(dominio) : null;
  if (!ext) throw new TrasladoError(400, 'transfer_domain', 'Solo se pueden trasladar dominios .es y .com, sin «www».');
  if (!isWorkspaceActive(ws)) throw new TrasladoError(409, 'account_suspended', 'La cuenta está suspendida.');
  if (finDeContrato(ws.id) !== null) throw new TrasladoError(409, 'contract_ended', 'El contrato de la cuenta ha terminado.');
  if ((ws.dunning_stage ?? 0) > 0 || workspaceOverdueCents(ws.id) > 0) throw new TrasladoError(409, 'account_overdue', 'La cuenta tiene facturas vencidas. Cuando estén pagadas se podrá solicitar el traslado.');
  const producto = cuotaAnual(ext, accountCurrency(ws).toUpperCase());
  if (!producto || !registradorConfigurado(ext)) throw new TrasladoError(409, 'transfer_not_available', 'En este momento no se puede solicitar el traslado en línea.');
  if (producto.price_cents !== p.cuotaCents) throw new TrasladoError(409, 'transfer_price', 'La cuota anual ha cambiado. Revísala y vuelve a confirmarlo.');
  const ahora = Date.now();
  if (p.caducaMs < ahora) throw new TrasladoError(409, 'transfer_expired', 'El dominio ha caducado. Renuévalo en tu proveedor antes de trasladarlo.');
  const consta = negocioGet<{ workspace_id: string | null }>("SELECT workspace_id FROM registros_dominio WHERE dominio = ? AND estado <> 'fallido' AND trasladado_at IS NULL", dominio);
  if (consta) throw consta.workspace_id === ws.id ? new TrasladoError(409, 'transfer_already_here', 'Ese dominio ya está en tu cuenta.') : noAdmitido();
  // Las que su presupuesto ya no puede cumplir no impiden pedirlo otra vez.
  for (const f of negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE workspace_id = ? AND dominio = ? AND estado = 'presupuesto'", ws.id, dominio)) {
    if (vista(f).estado === 'cancelado') marcar(f.id, 'fallido');
  }
  // Uno que ya está en nuestras cuentas sin constar aquí (el de Nubimio, por ejemplo) no se le da a quien lo pida.
  try {
    if (await buscarEnRegistradores(dominio)) throw noAdmitido();
  } catch (e) {
    if (e instanceof RegistradorError) throw new TrasladoError(502, 'transfer_unavailable', 'El registrador no responde. Vuelve a intentarlo en unos minutos.');
    throw e;
  }
  const conMargen = p.caducaMs > ahora + MARGEN_TRASLADO_DIAS * DIA;
  if (ext === 'es' && conMargen && automatico(ws)) {
    const codigo = (p.codigo ?? '').trim();
    if (!codigo) throw new TrasladoError(400, 'transfer_code', 'Introduce el código de traslado que te facilite tu proveedor.');
    return automaticamente(ws, dominio, codigo, p.cuotaCents, quien, p.caducaMs);
  }
  return conPresupuesto(ws, dominio, ext, ext === 'com' || !conMargen, p.cuotaCents);
}

// ---------- la pasada periódica ----------

async function terminado(f: Fila, ws: WorkspaceRow, expiraMs: number, cuotaCents: number, moneda: string): Promise<void> {
  const { correo } = await direccionDeAviso(ws);
  if (!correo) return;
  await sendBrandMail({
    to: correo,
    subject: `El dominio ${f.dominio} ya está en Nubimio`,
    label: 'Dominio',
    preheader: 'El traslado ha terminado.',
    heading: 'El traslado de tu dominio ha terminado',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      `El dominio ya está en ${brandName()}, a tu nombre. Conserva los servidores DNS que tenía: tu web y tu correo no cambian.`,
      'La factura de cada año se emite 30 días antes de la caducidad. El dominio se renueva cuando está pagada.',
    ],
    details: [
      { label: 'Dominio', value: f.dominio },
      { label: 'Caducidad', value: new Date(expiraMs).toLocaleDateString('es-ES', { timeZone: 'UTC', dateStyle: 'long' }) },
      { label: 'Cuota anual', value: `${importe(cuotaCents, moneda)} + IVA` },
    ],
    kind: 'domain_transferred_in',
    workspaceId: ws.id,
  });
}

async function noHaLlegado(f: Fila, ws: WorkspaceRow): Promise<void> {
  const { correo } = await direccionDeAviso(ws);
  if (!correo) return;
  await sendBrandMail({
    to: correo,
    subject: `El traslado de ${f.dominio} no se ha completado`,
    label: 'Dominio',
    preheader: 'El dominio sigue en tu proveedor actual.',
    heading: 'El traslado de tu dominio no se ha completado',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      'El dominio sigue en tu proveedor actual y no se ha cobrado nada.',
      'Suele ocurrir cuando no se confirma el traslado en el correo que envía Dominios.es al contacto administrativo del dominio. Puedes volver a solicitarlo desde «Dominios», en tu Área de clientes.',
    ],
    details: [{ label: 'Dominio', value: f.dominio }],
    kind: 'domain_transfer_failed',
    workspaceId: ws.id,
  });
}

/** ¿Ha pedido otra cuenta ese dominio, por aquí o con el alta de su web? Entonces no se sabe quién lo ha traído. */
const loPideOtraCuenta = (f: Fila): boolean =>
  !!negocioGet(
    `SELECT 1 FROM traslados_entrada WHERE dominio = ? AND workspace_id <> ? AND estado IN ('presupuesto', 'en_curso')
     UNION ALL SELECT 1 FROM altas_web WHERE lower(dominio) = ? AND workspace_id <> ? AND estado NOT IN ('hecho', 'cancelada') LIMIT 1`,
    f.dominio, f.workspace_id, f.dominio, f.workspace_id,
  );

async function revisar(f: Fila, ahora: number): Promise<void> {
  const ws = getWorkspace(f.workspace_id);
  if (!ws) return;
  // Puede haberlo añadido una persona desde la ficha del cliente.
  if (negocioGet("SELECT 1 FROM registros_dominio WHERE dominio = ? AND workspace_id = ? AND estado = 'hecho' AND trasladado_at IS NULL", f.dominio, ws.id)) return marcar(f.id, 'hecho');
  // Lo añadió una persona a otra cuenta.
  if (negocioGet("SELECT 1 FROM registros_dominio WHERE dominio = ? AND workspace_id <> ? AND estado = 'hecho' AND trasladado_at IS NULL", f.dominio, ws.id)) return marcar(f.id, 'fallido');
  const vencido = f.estado === 'en_curso' && ahora - f.created_at > PLAZO_DIAS * DIA;
  if (!f.confirmado && !vencido) return;
  const moneda = accountCurrency(ws).toUpperCase();
  try {
    if (!f.confirmado) {
      if (await buscarEnRegistradores(f.dominio)) return;
      throw new DominioTrasladadoError(409, 'no_trasladado', '');
    }
    if (loPideOtraCuenta(f) && (await buscarEnRegistradores(f.dominio))) {
      throw new DominioTrasladadoError(409, 'otra_peticion', 'Otra cuenta también ha solicitado este dominio. Comprueba de quién es antes de añadirlo a una de las dos.');
    }
    // Sin la referencia que dio el registrador al pedirlo (`''`), no se sabe si es el suyo: lo añade una persona.
    // El precio que aceptó en el Área, aunque el catálogo haya cambiado mientras tanto.
    const r = await incorporarDominio(ws, f.dominio, { unitCents: f.cuota_cents, moneda, referencia: f.referencia ?? '' });
    marcar(f.id, 'hecho');
    auditSystem('domain_transferred_in', `${f.dominio} (${r.registrador satisfies NombreRegistrador})`, { type: 'workspace', id: ws.id });
    await desactivarRenovacionAutomatica(f.dominio).catch(() => undefined);
    await terminado(f, ws, r.expiraMs, f.cuota_cents, moneda);
  } catch (e) {
    // El registrador no contesta al mirar si ha llegado: se vuelve a mirar en la pasada siguiente.
    if (e instanceof RegistradorError && !vencido) return;
    if (!(e instanceof DominioTrasladadoError)) throw e;
    const esperando = ['no_trasladado', 'traslado_en_curso'].includes(e.code) || e.status === 502;
    if (esperando && !vencido) return;
    // Ha llegado y no se puede añadir todavía: que no se renueve sin cobrar mientras lo mira una persona.
    if (!esperando) await renovacionManualDondominio(f.dominio).catch(() => undefined);
    // Si el registrador no contesta, «no está» no es seguro: no se da por perdido.
    if (vencido && e.code === 'no_trasladado') {
      marcar(f.id, 'fallido');
      await noHaLlegado(f, ws);
    }
    // Se mira cada media hora: el mismo motivo se dice una vez.
    const clave = `traslado-entrada:${f.id}:${vencido ? 'vencido' : e.code}`;
    if (yaAvisado(clave)) return;
    await notifyAdmin({
      subject: `Traslado de dominio por revisar: ${f.dominio}`,
      label: 'Dominio',
      heading: 'Un traslado de entrada necesita revisión',
      paragraphs: [vencido ? `Han pasado ${PLAZO_DIAS} días y el dominio no ha llegado. Suele faltar que el cliente lo confirme en el correo de Dominios.es.` : e.message],
      details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: f.dominio }],
      workspaceId: ws.id,
      dedupeKey: clave,
    });
  }
}

let ultima = 0;
let enCurso = false;

/** Añade a cada cuenta los dominios que ya han llegado. Nunca lanza ni se solapa. */
export async function trasladosEntradaTick(ahora = Date.now(), forzar = false): Promise<void> {
  if (enCurso || (!forzar && ahora - ultima < CADA_MS)) return;
  enCurso = true;
  ultima = ahora;
  try {
    const abiertos = negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE estado IN ('presupuesto', 'en_curso') ORDER BY updated_at LIMIT 100");
    for (const f of abiertos) {
      await revisar(f, ahora).catch((e) => console.error('[traslados] No se ha podido revisar un traslado:', (e as Error).message));
    }
  } finally {
    enCurso = false;
  }
}
