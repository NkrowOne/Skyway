/**
 * Traer a Nubimio un dominio que el cliente tiene en otro proveedor, pedido desde
 * su Área de clientes. Tres caminos:
 *
 * - **Con presupuesto** (un .es que caduca pronto, sin contrato aceptado o con el
 *   traslado automático desactivado; un .com que no se puede preparar): se crea y se
 *   envía con las condiciones de traslado de Legal. Aceptado y pagado, sale en
 *   «Pendiente» y el traslado lo hace una persona.
 * - **.com guiado** (`via = 'cloudflare'`, desde el 27-12-2026): el mismo presupuesto,
 *   pero solo cuando está comprobado que se puede trasladar. Una vez pagado, el cliente
 *   escribe el código y el traslado es automático (`trasladocom.ts` y `trasladodns.ts`).
 * - **Automático** (.es con margen, contrato aceptado y el DNS fuera de la empresa del
 *   dominio): no cuesta nada, así que se pide a Dondominio con el código del cliente y
 *   sus servidores DNS actuales. Con el DNS en esa empresa, la web y el correo podrían
 *   dejar de funcionar cuando el dominio se vaya: una persona copia antes sus registros.
 *
 * Antes de solicitarlo, la guía de la web comprueba el dominio (`prepararTraslado`) y
 * recuerda en qué empresa está, para que el cliente siga otro día donde lo dejó.
 *
 * El registrador admite la solicitud sin decir si el código vale: se le pregunta cada dos minutos
 * (`seguirCodigo`), el cliente lo ve en la guía y recibe un correo cuando toca aceptar el traslado o
 * escribir otro código.
 *
 * La pasada periódica añade a la cuenta, con su cuota, solo lo que el registrador
 * aceptó con el código de ese cliente: haber pagado un presupuesto no demuestra que
 * el dominio sea suyo, y ahí lo añade quien ha hecho el traslado.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { type BrandMail, type PasoCorreo, saludoCorreo, brandName, getPortalSettings, notifyAdmin, savePortalSettings, sendBrandMail } from './brandmail';
import { lineaTraslado } from './captacioncircuito';
import { type EstadoCobro, estadoDelCobro } from './cobroretirado';
import { auditSystem } from './audit';
import { workspaceOverdueCents } from './billingauto';
import { getInvoice, listProducts, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, transaction, getWorkspace, yaAvisado } from './db';
import { direccionDeAviso, direccionesDelCliente, esDelDominio } from './direccionaviso';
import { MARGEN_TRASLADO_DIAS } from './condicionescorreo';
import { ALTO_DIBUJO_PASO, ANCHO_DIBUJO_PASO, DIBUJOS_TRASLADO } from './dibujostraslado';
import { DnsPropioError } from './dnspropio';
import { TRASLADO_VIVO } from './dominiodeotra';
import { DominioIncorporado, DominioTrasladadoError, incorporarDominio } from './dominiotrasladado';
import { type PreparadoCom, type RevisionDns, dnssecRetirado, olvidarDns, prepararDns, preparadoCom, reintentarDns, trasladosDnsTick } from './trasladodns';
import { type TrasladoCom, VIA_COM, avisarPorAutorizar, cerrarCom, enviarCodigoCom, exigirEnCloudflare, exigirPreparado, hayTrasladoCom, revisarCom, vistaTrasladoCom } from './trasladocom';
import { DatosDominio, EMPRESAS_DOMINIO, EmpresaDominio, NOMBRE_EMPRESA, SinRegistrarError, datosDelDominio } from './empresadominio';
import { diaMadrid, diaYHoraMadrid, fechaLargaMadrid, inicioDiaMadrid } from './fechamadrid';
import { cuentaConContrato, documentoLegal, finDeContrato, registrarAceptacionesLegales, versionesAceptadas } from './legal';
import { productoDominio } from './provision';
import { isWorkspaceActive } from './quota';
import { QuoteError, createQuote, enviarPresupuestoPendiente, getQuote, getQuoteSettings, registrarEnvio } from './quotes';
import { NombreRegistrador, RegistradorError, Titular, buscarEnRegistradores, cambiarCodigoEnDondominio, datosQueFaltan, desactivarRenovacionAutomatica, extensionDe, historialEnDondominio, registradorConfigurado, renovacionManualDondominio, titularDeCuenta, trasladarADondominio } from './registrador';
import { cuandoActivo, siActivo } from './esperavigia';
import { accountCurrency, customerFromWorkspace } from './routes/launch';
import type { ProductRow, WorkspaceRow } from './types';
import { id as newId, safeParse } from './util';
import { volverAMirarDominio } from './vigiladominios';

const DIA = 86_400_000;
/** Lo que da Dominios.es para aceptar un .es (guía de traslados de Red.es): pasados, lo cancela. */
const ACEPTAR_DIAS = 10;
/** Cuándo se da por perdido uno que no ha llegado. */
const PLAZO_DIAS = 15;
const CADA_MS = 30 * 60_000;
/** Mientras se comprueba un código, el cliente está esperando: se pregunta más a menudo. */
const CADA_CODIGO_MS = 2 * 60_000;
/** Recién enviado, el registrador puede contestar todavía con el intento anterior. */
const CODIGO_DE_CAMINO_MS = 10 * 60_000;
/**
 * Lo que puede estar «pendiente de authcode» sin que el código sea malo. El de nbmio.es (26-12-2026) valía y
 * estuvo así cuatro horas: Dondominio lo rechazó con la solicitud y lo aprobó más de hora y media después de
 * entregárselo otra vez. Pedir otro antes de tiempo solo confunde al cliente.
 */
const CODIGO_PENDIENTE_MS = DIA;
/** Cuánto se recuerda un código que Dondominio todavía no ha recogido, y cuántas veces puede rechazarlo. */
const ENTREGA_MS = 30 * 60_000;
const ENTREGA_INTENTOS = 3;
/** Cuántas líneas nuevas del historial del registrador se copian de una vez. */
const HISTORIAL_LINEAS = 6;
/** Sin respuesta en este tiempo, el cliente ve que está tardando y se avisa a la administración. Tardar horas es lo normal. */
const CODIGO_LENTO_MS = 6 * 3_600_000;
/** Si no salió al solicitarlo, cuándo se le confirma por escrito lo que ha aceptado, aunque no se sepa del código. */
const CONFIRMAR_MS = 2 * 3_600_000;
/** Cada cuánto se repite un correo que no ha salido. */
const REPETIR_AVISO_MS = 3_600_000;
/** El cliente tiene que recibir lo que ha aceptado en este plazo (LSSI, art. 28.1). */
const PLAZO_CONFIRMAR_MS = DIA;
/** Si a estas horas no ha salido, se avisa a la administración: le queda tiempo para enviarlo a mano en plazo. */
const SIN_CONFIRMAR_MS = PLAZO_CONFIRMAR_MS / 2;
/** Donde se crea la contraseña de Dominios.es: sin iniciar sesión allí no se puede aceptar un traslado (correo de Red.es, 26-12-2026). */
const CONTRASENA_DOMINIOS_ES = 'https://www.nic.es/sgnd/contacto/passRecoverInicializar.action';
/** Lo que se guarda un traslado a medio preparar, y cuántos por cuenta. */
const PREPARADO_DIAS = 60;
const MAX_PREPARADOS = 20;
/** Estado de Dondominio (tabla 5.27.1) de un dominio cuyo traslado se ha cancelado. */
const CANCELADO = 'transfer-cancel';
const DOMINIO_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:es|com)$/;

type Extension = 'es' | 'com';
/**
 * `comunicado`: el registrador se lo ha pasado al registro; `aceptado`: el registro ya tramita el
 * traslado. No es lo mismo, y nunca se le dice al cliente que vale un código que solo se ha enviado.
 */
export type EstadoCodigo = 'comprobando' | 'comunicado' | 'aceptado' | 'no_valido';
/** Los tres últimos, solo de un .com (`trasladocom.ts`). */
type Aviso = 'espera' | 'aceptar' | 'codigo' | 'escribir' | 'solicitado' | 'confirmar';
export interface Fila {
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
  codigo_estado: EstadoCodigo;
  /** Cuándo se envió el código. null en los anteriores al 26-12-2026: con la solicitud. */
  codigo_at: number | null;
  /** Lo último que dijo el registrador, con sus palabras. */
  registrador_estado: string | null;
  /** Lo que se le ha escrito al cliente sobre el código que hay ahora: solo lo que ha salido. */
  avisado: Aviso | null;
  /** El correo que está saliendo o que no ha podido salir, y cuándo se intentó. */
  aviso_intento_at: number | null;
  /** Cuándo salió el primer correo con lo que ha aceptado. null: todavía no lo tiene. */
  aceptado_at: number | null;
  caduca_ms: number | null;
  /** La hora, según el registrador, de lo último que se ha copiado de su historial a la actividad. */
  historial_hasta: string | null;
  /** Lo que ha cobrado el registrador por el traslado: con 30 días o menos por delante, incluye renovarlo. */
  coste_cents: number;
  /** `cloudflare`: un .com que se traslada automáticamente después de pagarlo. */
  via: string | null;
}

export class TrasladoError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Datos para la respuesta (una fecha, por ejemplo), nunca de otra cuenta. */
    readonly datos: Record<string, string> = {},
  ) {
    super(message);
  }
}

export interface PeticionTrasladoEntrada {
  dominio: string;
  /** Si caduca en `MARGEN_TRASLADO_DIAS`, según el cliente. Solo se le pregunta en un .es: de un .com lo dice el registro. */
  caducaPronto?: boolean;
  /** La fecha, en milisegundos, si la envía una web anterior a esa pregunta. */
  caducaMs?: number;
  codigo?: string;
  /** La cuota anual que ha visto: si ha cambiado, no vale su «sí». */
  cuotaCents: number;
  /** Un .com preparado en la guía: con todo comprobado antes de pagar y sin intervención manual después. */
  guiado?: boolean;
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
  /** De dónde viene, si se sabe: ahí tiene el correo al que escribe Dominios.es. */
  empresa: EmpresaDominio | null;
  /** Qué ha sido del código. null si se pide con presupuesto o ya no está en curso. */
  codigo: EstadoCodigo | null;
  /** El código tarda más de lo habitual en comprobarse. */
  lento: boolean;
  /** AAAA-MM-DD: el último día para aceptar el correo de Dominios.es. */
  hasta: string | null;
  /** En qué paso está un .com automático. null en los demás. */
  com: TrasladoCom | null;
}

/** Un dato del titular que exige el registrador y falta en la cuenta. */
export type FaltaDelTitular = 'nif' | 'telefono' | 'domicilio' | 'correo';

/** Un traslado que el cliente ha empezado en la guía y todavía no ha solicitado. */
export interface TrasladoPreparado {
  dominio: string;
  empresa: EmpresaDominio | null;
  /** Las marcas entre las que tiene que elegir la suya. */
  opciones: EmpresaDominio[];
  /** La empresa la dice el registro o la ha elegido el cliente: no hay que preguntarle. */
  segura: boolean;
  /** AAAA-MM-DD, solo si la dice el registro. */
  caduca: string | null;
  bloqueado: boolean;
  /** El DNS no lo da la empresa del dominio: la web y el correo siguen igual sin tocar nada. */
  dnsAparte: boolean;
  /** `directo`: se solicita con el código. `presupuesto`: antes hay que aceptarlo, y el código se pide después. */
  modo: 'directo' | 'presupuesto';
  faltan: FaltaDelTitular[];
  desde: number;
  /** Un .com que se puede trasladar automáticamente: lo que falta por preparar antes de solicitarlo. */
  com: PreparadoCom | null;
}

/**
 * Uno que ya está aquí o que ha pedido otra cuenta: la misma respuesta que uno bloqueado.
 * Decir por qué revelaría qué dominios tienen los demás.
 */
export const noAdmitido = () => new TrasladoError(409, 'transfer_not_allowed', 'El dominio no se puede trasladar en este momento. Comprueba en tu proveedor que está desbloqueado.');

export const importe = (cents: number, moneda: string): string => new Intl.NumberFormat('es-ES', { style: 'currency', currency: moneda }).format(cents / 100);

const cuotaAnual = (ext: Extension, moneda: string): ProductRow | undefined => {
  const p = productoDominio(listProducts(false).filter((x) => x.active), ext);
  return p && p.interval === 'yearly' && p.billing_model === 'subscription' && p.currency.toUpperCase() === moneda ? p : undefined;
};

/** ¿Se puede pedir al registrador sin presupuesto? Nunca sin las condiciones de dominios aceptadas (Legal). */
const automatico = (ws: WorkspaceRow, dominio?: string): boolean =>
  (getPortalSettings().selfService.transfers || (dominio !== undefined && autorizado(ws, dominio))) && registradorConfigurado('es') && cuentaConContrato(ws.id);

export const autorizado = (ws: WorkspaceRow, dominio: string): boolean => getPortalSettings().transferDomains.some((t) => t.dominio === dominio && t.cuenta === ws.id);

const MAX_AUTORIZADOS = 10;

/**
 * Autoriza el traslado automático de un dominio a una sola cuenta y una sola vez, con el general desactivado. El de un
 * .com vale hasta que termina: el cliente puede tener que escribir otro código. Su contrato se acepta con el presupuesto.
 */
export function autorizarTraslado(ws: WorkspaceRow, dominio: string): void {
  if (dominio.endsWith('.es') && !cuentaConContrato(ws.id)) throw new TrasladoError(409, 'transfer_contract', 'Esta cuenta aún no ha aceptado el contrato y las condiciones de dominios.');
  if (negocioGet("SELECT 1 FROM traslados_entrada WHERE dominio = ? AND estado = 'en_curso' AND NOT (via IS NOT NULL AND workspace_id = ?)", dominio, ws.id)) throw new TrasladoError(409, 'transfer_exists', 'El traslado de ese dominio ya está solicitado.');
  const otros = getPortalSettings().transferDomains.filter((t) => t.dominio !== dominio);
  if (otros.length >= MAX_AUTORIZADOS) throw new TrasladoError(409, 'transfer_limit', `Hay ${MAX_AUTORIZADOS} dominios autorizados. Quita uno antes de añadir otro.`);
  savePortalSettings({ transferDomains: [...otros, { dominio, cuenta: ws.id }] });
}

/** Devuelve si estaba autorizado. */
export function desautorizarTraslado(dominio: string): boolean {
  const { transferDomains } = getPortalSettings();
  const quedan = transferDomains.filter((t) => t.dominio !== dominio);
  if (quedan.length === transferDomains.length) return false;
  savePortalSettings({ transferDomains: quedan });
  return true;
}

/**
 * Si el registrador suspende el dominio, el titular tiene que poder leer su mensaje: nunca una dirección de ese
 * mismo dominio (Legal, 25-12-2026). Antes la del acceso del propietario que la de facturación, que puede ser de una gestoría.
 */
const correoDelTitular = (ws: WorkspaceRow, dominio: string, correo: string): string | undefined => [correo, ...direccionesDelCliente(ws).reverse()].find((c) => !esDelDominio(c, dominio));

function faltanDelTitular(ws: WorkspaceRow, dominio: string, correo: string): FaltaDelTitular[] {
  return [...((ws.billing_tax_id ?? '').trim() ? [] : ['nif' as const]), ...datosQueFaltan(ws), ...(correoDelTitular(ws, dominio, correo) ? [] : ['correo' as const])];
}

/** El cliente como titular del dominio, o qué dato le falta. */
export function titularPara(ws: WorkspaceRow, dominio: string, quien: string): Titular {
  const correo = correoDelTitular(ws, dominio, quien);
  if (!correo) throw new TrasladoError(409, 'transfer_holder_email', `El correo del titular no puede ser de ${dominio}. Añade otra dirección de correo en «Mis datos».`);
  try {
    return titularDeCuenta(ws, correo);
  } catch (e) {
    if (e instanceof RegistradorError) throw new TrasladoError(409, 'transfer_holder_data', 'Faltan datos del titular: completa el NIF/CIF, el teléfono y el domicilio en «Mis datos».');
    throw e;
  }
}

/** Qué ha sido del pago de un traslado. Se mira cada vez: puede haberse devuelto después de pagarlo. */
export function cobroDelTraslado(quoteId: string): EstadoCobro {
  const q = getQuote(quoteId);
  if (!q || q.status !== 'accepted') return 'sin_cobrar';
  const factura = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
  // Pagado, y se ha eliminado el borrador de su factura: ya no consta en ningún sitio si el dinero se devuelve.
  if (q.deposit_invoice_id && !factura && q.paid_at !== null) return 'en_duda';
  if (factura && factura.status !== 'draft') return estadoDelCobro(factura);
  return q.paid_at !== null || (JSON.parse(q.lines) as { unitCents: number }[]).every((l) => l.unitCents === 0) ? 'firme' : 'sin_cobrar';
}

/** Aceptado y sin nada por pagar ni devuelto. */
export const pagado = (quoteId: string): boolean => cobroDelTraslado(quoteId) === 'firme';

/** Espera a que el cliente escriba el código, el primero u otro: es cuando se vuelve a mirar el pago. Con el traslado ya solicitado, no. */
export const esperaCodigo = (f: Fila): boolean => f.estado === 'presupuesto' || (f.estado === 'en_curso' && f.quote_id !== null && f.codigo_estado === 'no_valido');

interface FilaPreparado {
  dominio: string;
  empresa: string | null;
  elegida: number;
  datos: string;
  updated_at: number;
}

export const preparadoDe = (workspaceId: string, dominio: string): FilaPreparado | undefined =>
  negocioGet<FilaPreparado>('SELECT dominio, empresa, elegida, datos, updated_at FROM traslados_preparados WHERE workspace_id = ? AND dominio = ?', workspaceId, dominio);

const empresaDe = (f: FilaPreparado | undefined): EmpresaDominio | null => EMPRESAS_DOMINIO.find((id) => id === f?.empresa) ?? null;

function vistaPreparado(ws: WorkspaceRow, f: FilaPreparado, correo: string): TrasladoPreparado {
  const d = safeParse<Partial<DatosDominio>>(f.datos, {});
  const directo = f.dominio.endsWith('.es') && d.dnsAparte === true && automatico(ws, f.dominio);
  const com = preparadoCom(ws.id, f.dominio, empresaDe(f), d);
  return {
    dominio: f.dominio,
    empresa: empresaDe(f),
    opciones: f.elegida || empresaDe(f) ? [] : (d.opciones ?? []),
    segura: f.elegida === 1 || d.segura === true,
    caduca: d.caducaMs ? new Date(d.caducaMs).toISOString().slice(0, 10) : null,
    bloqueado: d.bloqueado === true,
    dnsAparte: d.dnsAparte === true,
    modo: directo ? 'directo' : 'presupuesto',
    faltan: directo || com ? faltanDelTitular(ws, f.dominio, correo) : [],
    desde: f.updated_at,
    com,
  };
}

const codigoEnviado = (f: Fila): number => f.codigo_at ?? f.created_at;
/** Uno pedido con el código del cliente, sin presupuesto, que todavía no ha llegado. */
const conCodigo = (f: Fila): boolean => f.estado === 'en_curso' && f.quote_id === null;

function vista(f: Fila, ws: WorkspaceRow): TrasladoDeCuenta {
  const seguido = conCodigo(f);
  const base = {
    id: f.id,
    dominio: f.dominio,
    presupuesto: f.quote_id,
    desde: f.created_at,
    empresa: empresaDe(preparadoDe(f.workspace_id, f.dominio)),
    codigo: seguido ? f.codigo_estado : null,
    lento: seguido && f.codigo_estado === 'comprobando' && Date.now() - codigoEnviado(f) > CODIGO_LENTO_MS,
    hasta: seguido ? diaMadrid(aceptarHasta(codigoEnviado(f))) : null,
    com: null,
  };
  const com = vistaTrasladoCom(f, ws);
  if (!esperaCodigo(f)) return { ...base, estado: f.estado as 'en_curso' | 'hecho' | 'fallido', com };
  const q = f.quote_id ? getQuote(f.quote_id) : undefined;
  if (!q || ['rejected', 'expired', 'cancelled'].includes(q.status)) return { ...base, estado: 'cancelado' };
  if (q.status !== 'accepted') return { ...base, estado: 'por_aceptar', com };
  const cobro = cobroDelTraslado(q.id);
  // Con el dinero devuelto ya no hay traslado: puede solicitar otro.
  if (cobro === 'devuelto') return { ...base, estado: 'cancelado' };
  return { ...base, estado: cobro === 'sin_cobrar' ? 'por_pagar' : 'en_curso', com };
}

const ABIERTO = ['por_aceptar', 'por_pagar', 'en_curso'];

/** ¿Tiene ya la cuenta un traslado de ese dominio sin terminar? */
export const trasladoAbierto = (ws: WorkspaceRow, dominio: string): boolean =>
  negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE workspace_id = ? AND dominio = ? AND estado IN ('presupuesto', 'en_curso')", ws.id, dominio).some((f) => ABIERTO.includes(vista(f, ws).estado));

/** `correo`: el de quien lo mira, que sería el del titular. */
export function trasladosDeCuenta(ws: WorkspaceRow, correo: string) {
  const moneda = accountCurrency(ws).toUpperCase();
  const traslados = negocioAll<Fila>('SELECT * FROM traslados_entrada WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 20', ws.id).map((f) => vista(f, ws));
  const preparados = negocioAll<FilaPreparado>('SELECT dominio, empresa, elegida, datos, updated_at FROM traslados_preparados WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?', ws.id, MAX_PREPARADOS);
  const pedidos = new Set(traslados.filter((t) => ABIERTO.includes(t.estado)).map((t) => t.dominio));
  return {
    moneda,
    automatico: automatico(ws),
    margenDias: MARGEN_TRASLADO_DIAS,
    extensiones: (['es', 'com'] as const).flatMap((ext) => {
      const p = cuotaAnual(ext, moneda);
      return p && registradorConfigurado(ext) ? [{ extension: ext, cuotaCents: p.price_cents }] : [];
    }),
    traslados,
    preparados: preparados.filter((p) => !pedidos.has(p.dominio)).map((p) => vistaPreparado(ws, p, correo)),
  };
}

/** Lo que impide trasladar cualquier dominio a esta cuenta, y su cuota anual si se puede. */
function exigirCuenta(ws: WorkspaceRow, ext: Extension): ProductRow {
  if (!isWorkspaceActive(ws)) throw new TrasladoError(409, 'account_suspended', 'La cuenta está suspendida.');
  if (finDeContrato(ws.id) !== null) throw new TrasladoError(409, 'contract_ended', 'El contrato de la cuenta ha terminado.');
  if ((ws.dunning_stage ?? 0) > 0 || workspaceOverdueCents(ws.id) > 0) throw new TrasladoError(409, 'account_overdue', 'La cuenta tiene facturas vencidas. Cuando estén pagadas se podrá solicitar el traslado.');
  const producto = cuotaAnual(ext, accountCurrency(ws).toUpperCase());
  if (!producto || !registradorConfigurado(ext)) throw new TrasladoError(409, 'transfer_not_available', 'En este momento no se puede solicitar el traslado en línea.');
  return producto;
}

function leerDominio(escrito: string): { dominio: string; ext: Extension } {
  const dominio = escrito.trim().toLowerCase().replace(/\.$/, '');
  const ext = DOMINIO_RE.test(dominio) ? extensionDe(dominio) : null;
  if (!ext) throw new TrasladoError(400, 'transfer_domain', 'Solo se pueden trasladar dominios .es y .com, sin «www».');
  return { dominio, ext };
}

const constaEnLaCuenta = (ws: WorkspaceRow, dominio: string): boolean =>
  !!negocioGet("SELECT 1 FROM registros_dominio WHERE dominio = ? AND workspace_id = ? AND estado <> 'fallido' AND trasladado_at IS NULL", dominio, ws.id);
const yaEstaAqui = () => new TrasladoError(409, 'transfer_already_here', 'Ese dominio ya está en tu cuenta.');
const caducado = () => new TrasladoError(409, 'transfer_expired', 'El dominio ha caducado. Renuévalo en tu proveedor antes de trasladarlo.');
const demasiadoReciente = (desdeMs: number) =>
  new TrasladoError(409, 'transfer_recent', `Un .com no se puede trasladar en los 60 días siguientes a su registro o a su último traslado. Este se podrá trasladar desde el ${fechaLargaMadrid(desdeMs)}.`, { desde: new Date(desdeMs).toISOString().slice(0, 10) });

const DIAS_PARA_TRASLADAR = 15;

/** Lo que impide trasladarlo según el registro, antes de prepararlo, de cobrar y de enviar el código. */
export function exigirTrasladable(dominio: string, datos: DatosDominio, ahora = Date.now()): void {
  if (datos.com?.caducado || (datos.caducaMs !== null && datos.caducaMs < ahora)) throw caducado();
  if (datos.desdeMs !== null) throw demasiadoReciente(datos.desdeMs);
  if (datos.com?.retenido) throw noAdmitido();
  const hasta = datos.com?.renovadoHastaMs ?? 0;
  if (hasta > ahora) {
    throw new TrasladoError(409, 'transfer_renewed', `El dominio se acaba de renovar. Si se traslada antes del ${fechaLargaMadrid(hasta)}, se pierde ese año. Podrás solicitar el traslado a partir de esa fecha.`, { desde: new Date(hasta).toISOString().slice(0, 10) });
  }
  // El traslado puede tardar más de una semana: si caduca a mitad, no se completa.
  if (dominio.endsWith('.com') && datos.caducaMs !== null && datos.caducaMs < ahora + DIAS_PARA_TRASLADAR * DIA) {
    throw new TrasladoError(409, 'transfer_expiring', `El dominio caduca el ${fechaLargaMadrid(datos.caducaMs)} y el traslado podría no terminar a tiempo. Renuévalo antes en tu proveedor: el traslado añade otro año.`);
  }
}

/** Lo que dice el registro, con sus fallos ya explicados. */
async function leerDelRegistro(ws: WorkspaceRow, dominio: string): Promise<DatosDominio> {
  try {
    return await datosDelDominio(ws.id, dominio);
  } catch (e) {
    if (e instanceof SinRegistrarError) throw new TrasladoError(409, 'transfer_unregistered', 'Ese dominio no está registrado. Revisa cómo lo has escrito.');
    if (e instanceof DnsPropioError) throw new TrasladoError(502, 'transfer_lookup_failed', 'No se ha podido comprobar el dominio. Vuelve a intentarlo en unos minutos.');
    throw e;
  }
}

/**
 * El primer paso de la guía: comprueba que el dominio se puede trasladar y en qué empresa está,
 * y lo guarda para continuar. Con `empresa`, el cliente ha elegido la suya (`otra`, si no está en la lista). No dice si otra
 * cuenta lo tiene: eso solo responde, sin explicarlo, al solicitarlo (`noAdmitido`).
 */
export async function prepararTraslado(ws: WorkspaceRow, escrito: string, correo: string, empresa?: EmpresaDominio | 'otra'): Promise<TrasladoPreparado> {
  const { dominio, ext } = leerDominio(escrito);
  exigirCuenta(ws, ext);
  if (constaEnLaCuenta(ws, dominio)) throw yaEstaAqui();
  if (trasladosDeCuenta(ws, correo).traslados.some((t) => t.dominio === dominio && ABIERTO.includes(t.estado))) throw new TrasladoError(409, 'transfer_exists', 'El traslado de ese dominio ya está solicitado.');
  const ahora = Date.now();
  const guardado = preparadoDe(ws.id, dominio);
  const elegida = empresa === 'otra' ? null : empresa;
  if (elegida !== undefined && guardado) {
    negocioRun('UPDATE traslados_preparados SET empresa = ?, elegida = 1, updated_at = ? WHERE workspace_id = ? AND dominio = ?', elegida, ahora, ws.id, dominio);
    return vistaPreparado(ws, preparadoDe(ws.id, dominio)!, correo);
  }
  const datos = await leerDelRegistro(ws, dominio);
  exigirTrasladable(dominio, datos, ahora);
  reintentarDns(ws.id, dominio);
  if (guardado) mirarSiYaNoTieneDnssec(ws, guardado, datos, ahora);
  // Lo que ha elegido el cliente no lo cambia otra comprobación. Con el DNS ya en Nubimio, sus servidores no dicen de qué marca es.
  const suya = elegida !== undefined ? elegida : guardado?.elegida || (ext === 'com' && guardado && datos.empresa === null) ? empresaDe(guardado) : undefined;
  transaction(() => {
    negocioRun(
      `INSERT INTO traslados_preparados (workspace_id, dominio, empresa, elegida, datos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, dominio) DO UPDATE SET empresa = excluded.empresa, elegida = excluded.elegida, datos = excluded.datos, updated_at = excluded.updated_at`,
      ws.id, dominio, suya === undefined ? datos.empresa : suya, suya === undefined ? 0 : 1, JSON.stringify(datos), ahora, ahora,
    );
    negocioRun(
      'DELETE FROM traslados_preparados WHERE workspace_id = ? AND dominio NOT IN (SELECT dominio FROM traslados_preparados WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?)',
      ws.id, ws.id, MAX_PREPARADOS,
    );
  });
  return vistaPreparado(ws, preparadoDe(ws.id, dominio)!, correo);
}

/** La última vez que se miró constaba y ahora no: desde aquí se cuenta lo que tarda en olvidarse. */
function mirarSiYaNoTieneDnssec(ws: WorkspaceRow, antes: FilaPreparado, datos: DatosDominio, ahora: number): void {
  if (!datos.com?.dnssec && safeParse<Partial<DatosDominio>>(antes.datos, {}).com?.dnssec) dnssecRetirado(ws.id, antes.dominio, ahora);
}

/** Vuelve a leer el registro de uno que el cliente está preparando. No cuenta como que lo ha mirado él. */
export async function releerPreparado(ws: WorkspaceRow, dominio: string, ahora = Date.now()): Promise<DatosDominio> {
  const datos = await leerDelRegistro(ws, dominio);
  const antes = preparadoDe(ws.id, dominio);
  if (antes) mirarSiYaNoTieneDnssec(ws, antes, datos, ahora);
  negocioRun('UPDATE traslados_preparados SET datos = ? WHERE workspace_id = ? AND dominio = ?', JSON.stringify(datos), ws.id, dominio);
  return datos;
}

/**
 * El segundo paso de un .com: prepara sus servidores DNS y comprueba lo que falta. Se repite hasta que está todo. Con
 * `revision`, además, el cliente da por buena la copia de sus registros o añade un nombre que falta.
 */
export async function prepararServidores(ws: WorkspaceRow, escrito: string, correo: string, revision: RevisionDns = {}): Promise<TrasladoPreparado> {
  const { dominio, ext } = leerDominio(escrito);
  exigirCuenta(ws, ext);
  const guardado = preparadoDe(ws.id, dominio);
  const com = guardado && vistaPreparado(ws, guardado, correo).com;
  if (!guardado || !com) throw new TrasladoError(404, 'transfer_not_found', 'Ese dominio no se está preparando para un traslado automático.');
  if (trasladoAbierto(ws, dominio)) throw new TrasladoError(409, 'transfer_exists', 'El traslado de ese dominio ya está solicitado.');
  negocioRun('UPDATE traslados_preparados SET updated_at = ? WHERE workspace_id = ? AND dominio = ?', Date.now(), ws.id, dominio);
  const datos = await releerPreparado(ws, dominio);
  exigirTrasladable(dominio, datos);
  await prepararDns(ws, dominio, datos, revision, com.nameServers.length ? com.copiados : undefined);
  return vistaPreparado(ws, preparadoDe(ws.id, dominio) ?? guardado, correo);
}

/** El cliente deja de preparar ese traslado. */
export function olvidarPreparado(ws: WorkspaceRow, escrito: string): boolean {
  const dominio = escrito.trim().toLowerCase();
  if (negocioRun('DELETE FROM traslados_preparados WHERE workspace_id = ? AND dominio = ?', ws.id, dominio) === 0) return false;
  if (!trasladoAbierto(ws, dominio)) olvidarDns(ws.id, dominio);
  return true;
}

export const marcar = (id: string, estado: Fila['estado']): void => {
  negocioRun('UPDATE traslados_entrada SET estado = ?, updated_at = ? WHERE id = ?', estado, Date.now(), id);
};

/**
 * Lo da por fallido solo si sigue como se leyó: con otro código enviado mientras el registrador contestaba, lo
 * que ha dicho es del anterior, y cerrarlo dejaría sin añadir ni cobrar un dominio que sí puede llegar.
 */
const darPorPerdido = (f: Fila): boolean =>
  negocioRun("UPDATE traslados_entrada SET estado = 'fallido', updated_at = ? WHERE id = ? AND estado = 'en_curso' AND codigo_at IS ?", Date.now(), f.id, f.codigo_at) > 0;

function apuntar(ws: WorkspaceRow, dominio: string, estado: 'presupuesto' | 'en_curso', cuotaCents: number, quoteId: string | null, caducaMs: number | null = null): Fila {
  const ahora = Date.now();
  const id = newId('tra');
  try {
    negocioRun(
      'INSERT INTO traslados_entrada (id, workspace_id, dominio, estado, quote_id, cuota_cents, caduca_ms, codigo_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, ws.id, dominio, estado, quoteId, cuotaCents, caducaMs, ahora, ahora, ahora,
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

const NOTA_MANUAL = 'Creado automáticamente desde el Área de clientes. Comprueba en el registro la caducidad y el titular antes de trasladar. Un .com no se puede trasladar en los 60 días siguientes a su registro o a su último traslado.';
const NOTA_GUIADO = 'Creado automáticamente desde el Área de clientes, con el dominio ya comprobado en el registro y en Cloudflare y su DNS en Nubimio. Cuando lo pague, se le solicita el código y el traslado es automático.';

async function conPresupuesto(ws: WorkspaceRow, dominio: string, ext: Extension, conRenovacion: boolean, cuotaCents: number, dnsAparte: boolean, guiado = false): Promise<TrasladoDeCuenta> {
  let fila: Fila;
  try {
    fila = transaction(() => {
      const q = createQuote(
        {
          ...customerFromWorkspace(ws),
          title: `Traslado del dominio ${dominio}`,
          terms: getQuoteSettings().transferTerms,
          notesInternal: guiado ? NOTA_GUIADO : NOTA_MANUAL
            + (ext === 'es' && conRenovacion ? ' El cliente dice que caduca pronto y paga un año: si al trasladarlo le quedan más de 30 días, Dondominio no lo renueva, y hay que renovarlo antes de añadirlo a la cuenta.' : '')
            + (dnsAparte ? '' : ' Su DNS puede estar en la empresa del dominio: copia antes sus registros a Cloudflare, desactiva DNSSEC allí y cambia los servidores DNS, o la web y el correo pueden dejar de funcionar al trasladarlo.'),
          lines: [lineaTraslado(listProducts(false).filter((p) => p.active), ext, conRenovacion)],
          currency: accountCurrency(ws),
        },
        'Área de clientes',
      );
      registrarEnvio(q, { automatico: true }, 'sistema');
      const f = apuntar(ws, dominio, 'presupuesto', cuotaCents, q.id);
      // `aceptado_at`: el presupuesto es la confirmación de lo que acepta, no tiene que ir en otro correo.
      if (guiado) negocioRun('UPDATE traslados_entrada SET via = ?, aceptado_at = ? WHERE id = ?', VIA_COM, f.created_at, f.id);
      return negocioGet<Fila>('SELECT * FROM traslados_entrada WHERE id = ?', f.id)!;
    });
  } catch (e) {
    if (e instanceof QuoteError) throw new TrasladoError(409, 'transfer_not_available', 'En este momento no se puede solicitar el traslado en línea.');
    throw e;
  }
  await enviarPresupuestoPendiente(fila.quote_id!);
  if (guiado) await avisarPorAutorizar(fila, ws);
  return vista(fila, ws);
}

/** El último día para aceptarlo, el mismo que escribe Dominios.es en su correo. */
function aceptarHasta(enviadoMs: number): number {
  const [anio, mes, dia] = diaMadrid(enviadoMs).split('-').map(Number);
  return inicioDiaMadrid(anio, mes, dia + ACEPTAR_DIAS);
}

export const enEmpresa = (f: Pick<Fila, 'workspace_id' | 'dominio'>): string => {
  const empresa = empresaDe(preparadoDe(f.workspace_id, f.dominio));
  return empresa ? NOMBRE_EMPRESA[empresa] : 'tu proveedor actual';
};

export const enlaceGuia = (dominio: string): string | null => {
  const web = getPortalSettings().publicUrl;
  // Un .com continúa por donde va: la guía lo sabe.
  return web ? `${web}/clientes/dominios/traer?dominio=${encodeURIComponent(dominio)}&paso=${dominio.endsWith('.es') ? 'aceptar' : 'continuar'}` : null;
};

/** Lo que Legal pide confirmar por escrito, además de la cuota y su fecha. */
function renovacionYCondiciones(ws: WorkspaceRow): string[] {
  // La que aceptó, aunque se haya publicado otra antes de que salga el correo.
  const { version, url } = versionesAceptadas(ws.id, null).find((d) => d.documento === 'dominios') ?? documentoLegal('dominios');
  return [
    'El dominio se renueva cada año. Puedes darte de baja antes de cada renovación, sin coste, desde «Servicios → Gestionar contrato y servicios», en tu Área de clientes.',
    `Al solicitarlo has aceptado las condiciones de dominios, versión ${version}: ${url}`,
  ];
}

type Aceptado = Required<Pick<BrandMail, 'paragraphs' | 'details'>>;

/**
 * La confirmación en soporte duradero que pide Legal (25-12-2026) cuando no hay presupuesto: qué se ha aceptado,
 * desde cuándo se cobra y cómo dejarlo. Va una vez, en el primer correo que sale.
 */
function loAceptado(f: Fila, ws: WorkspaceRow): Aceptado {
  return {
    paragraphs: ['Por el traslado no se paga nada. La cuota anual empieza en la fecha de caducidad y su factura se emite 30 días antes. Si el traslado no se completa, no se cobra.', ...renovacionYCondiciones(ws)],
    details: [
      { label: 'Cuota anual', value: `${importe(f.cuota_cents, accountCurrency(ws).toUpperCase())} + IVA` },
      { label: 'Desde', value: f.caduca_ms === null ? 'La fecha de caducidad que ya tiene' : new Date(f.caduca_ms).toLocaleDateString('es-ES', { timeZone: 'UTC', dateStyle: 'long' }) },
    ],
  };
}

const claveSinConfirmar = (f: Fila): string => `traslado-sin-acuse:${f.id}`;

/** Ha salido un correo con lo aceptado: queda confirmado y, si se había avisado de que no salía, el aviso se cierra. */
function anotarConfirmacion(f: Fila): void {
  negocioRun('UPDATE traslados_entrada SET aceptado_at = ? WHERE id = ? AND aceptado_at IS NULL', Date.now(), f.id);
  resolveAlertsByDedupe(claveSinConfirmar(f));
}

/** No le ha llegado lo que ha aceptado: lo envía una persona, con el texto ya escrito. Una vez por traslado. */
async function avisarSinConfirmar(f: Fila, ws: WorkspaceRow, ahora: number, sinDireccion: boolean): Promise<void> {
  const clave = claveSinConfirmar(f);
  if (yaAvisado(clave)) return;
  const { paragraphs, details } = loAceptado(f, ws);
  const limite = f.created_at + PLAZO_CONFIRMAR_MS;
  const motivo = sinDireccion ? 'su cuenta no tiene una dirección de correo a la que escribirle' : 'el correo que lo confirma no ha salido';
  // Terminado el traslado, no queda ningún correo por salir.
  const sigue = f.estado !== 'en_curso' ? '' : sinDireccion ? ' Si se añade una en su ficha, el correo se envía automáticamente.' : ' Se sigue intentando cada hora.';
  await notifyAdmin({
    subject: `Confirmación de un traslado sin enviar: ${f.dominio}`,
    label: 'Dominio',
    heading: 'Un cliente no ha recibido la confirmación de su traslado',
    paragraphs: [
      `Ha solicitado un traslado y ${motivo}.${sigue}`,
      `La ley exige que lo reciba en 24 horas. **${ahora < limite ? `Envíaselo antes del ${fechaLargaMadrid(limite)} a las ${diaYHoraMadrid(limite).slice(11, 16)}` : 'El plazo ha terminado: envíaselo hoy'}**, con este texto:`,
      // Lo que hay que copiar va entero en el texto: el dominio, la cuota y la fecha no pueden quedarse en el resumen.
      `Has solicitado el traslado de ${f.dominio} a ${brandName()}. ${details.map((d) => `${d.label}: ${d.value}`).join('. ')}.`,
      ...paragraphs,
    ],
    details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: f.dominio }, ...details],
    workspaceId: ws.id,
    dedupeKey: clave,
  });
}

/**
 * Escribe al cliente, una vez por código aunque coincidan la solicitud y la pasada periódica. Consta como enviado
 * cuando el correo ha salido, no al intentarlo: si falla, o si Skyway se detiene a mitad, se repite. El primero que
 * sale lleva lo que ha aceptado, sea cual sea (Legal, 26-12-2026).
 */
export async function avisar(f: Fila, ws: WorkspaceRow, aviso: Aviso, ahora: number, montar: (aceptado: Aceptado | null) => Omit<BrandMail, 'to' | 'label' | 'workspaceId'>): Promise<void> {
  // El de espera, solo si no ha salido ningún otro.
  const pendiente = aviso === 'espera' ? 'avisado IS NULL' : `avisado IS NOT '${aviso}'`;
  if (
    negocioRun(
      `UPDATE traslados_entrada SET aviso_intento_at = ? WHERE id = ? AND codigo_at IS ? AND ${pendiente} AND (aviso_intento_at IS NULL OR aviso_intento_at <= ?)`,
      ahora, f.id, f.codigo_at, ahora - REPETIR_AVISO_MS,
    ) === 0
  ) return;
  // Se relee: puede haber salido otro correo desde que empezó la pasada.
  const aceptado = negocioGet('SELECT 1 FROM traslados_entrada WHERE id = ? AND aceptado_at IS NULL', f.id) ? loAceptado(f, ws) : null;
  const { correo } = await direccionDeAviso(ws);
  const r = !correo
    ? null
    : await sendBrandMail({
        ...montar(aceptado),
        to: correo,
        label: 'Dominio',
        // Si no se supo si salió, repetir el mismo no lo duplica.
        idempotencyKey: `traslado:${f.id}:${codigoEnviado(f)}:${f.via ? aviso : f.codigo_estado}:${aceptado ? 'aceptado' : 'aviso'}`,
        workspaceId: ws.id,
      });
  if (r?.ok) {
    // Con otro código escrito mientras salía, este aviso es del anterior.
    negocioRun('UPDATE traslados_entrada SET avisado = ?, aviso_intento_at = NULL WHERE id = ? AND aviso_intento_at IS ?', aviso, f.id, ahora);
    if (aceptado) anotarConfirmacion(f);
    return;
  }
  if (f.aviso_intento_at === null) auditSystem('domain_transfer_unconfirmed_mail', f.dominio, { type: 'workspace', id: ws.id });
  if (aceptado && !correo) await avisarSinConfirmar(f, ws, ahora, true);
}

/** Al solicitarlo, si todavía no se sabe del código: que tarde horas es normal y no hay nada que hacer. */
function avisarEspera(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  const url = enlaceGuia(f.dominio);
  return avisar(f, ws, 'espera', ahora, (aceptado) => ({
    subject: `Estamos comprobando el código de ${f.dominio}`,
    preheader: 'Puede tardar varias horas. No es necesaria ninguna acción por tu parte.',
    heading: 'Hemos solicitado el traslado',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      `Estamos comprobando el código de ${f.dominio}. **Puede tardar varias horas y no es necesaria ninguna acción por tu parte.** Tu web y tu correo siguen funcionando igual.`,
      'Cuando se acepte el código, Dominios.es te enviará un correo para que confirmes el traslado. También te escribiremos con los pasos.',
      ...(aceptado?.paragraphs ?? []),
    ],
    details: [{ label: 'Dominio', value: f.dominio }, ...(aceptado?.details ?? [])],
    action: url ? { label: 'Ver el estado del traslado', url } : undefined,
    kind: 'domain_transfer_waiting',
  }));
}

/** Cada paso con su dibujo, los mismos que en la pantalla de la web. Los usa también la muestra de `scripts/correos/`. */
export function pasosParaAceptar(empresa: string): PasoCorreo[] {
  const paso = (nombre: keyof typeof DIBUJOS_TRASLADO, texto: string, enlace?: PasoCorreo['enlace']): PasoCorreo => ({
    texto,
    enlace,
    dibujo: {
      imagen: { cid: `traslado-${nombre}@correo`, filename: `${nombre}.png`, content: DIBUJOS_TRASLADO[nombre] },
      ancho: ANCHO_DIBUJO_PASO,
      alto: ALTO_DIBUJO_PASO,
    },
  });
  return [
    paso('correo', `Abre el correo de **plandedominios@red.es**. Llega a la dirección de contacto que tienes en ${empresa}.`),
    paso('contrasena', 'Crea tu contraseña de Dominios.es con el identificador que aparece en ese correo. Si ya la tienes, continúa.', {
      label: 'Crear la contraseña',
      url: CONTRASENA_DOMINIOS_ES,
    }),
    paso('sesion', 'Pulsa «Acepte» en el correo e inicia sesión con ese identificador y tu contraseña.'),
    paso('confirmar', '**Vuelve al correo y pulsa «Acepte» de nuevo** para confirmarlo.'),
  ];
}

/**
 * Lo que le queda por hacer: sin aceptar el correo de Dominios.es no hay traslado (Eduardo, 26-12-2026). Los pasos,
 * los del correo que envía Red.es (nbmio.es, 26-12-2026): se inicia sesión en su panel y después hay que volver al
 * correo a confirmarlo. Los mismos que en la pantalla de la web (`TT.aceptar`): se cambian a la vez.
 */
function avisarAceptar(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  const url = enlaceGuia(f.dominio);
  const hasta = fechaLargaMadrid(aceptarHasta(codigoEnviado(f)));
  return avisar(f, ws, 'aceptar', ahora, (aceptado) => ({
    subject: `Falta un paso: acepta el traslado de ${f.dominio}`,
    preheader: `Tienes hasta el ${hasta} para aceptar el correo de Dominios.es.`,
    heading: 'Acepta el correo de Dominios.es',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      `Dominios.es ${f.codigo_estado === 'aceptado' ? 'ha aceptado' : 'ya tiene'} el código de ${f.dominio}. **Solo falta que aceptes el traslado.**`,
      `Si no lo aceptas en plazo, el traslado se cancela y el dominio permanece en ${enEmpresa(f)}.`,
      `En el correo de Dominios.es aparece «SCIP»: es el registrador con el que ${brandName()} gestiona los dominios .es.`,
      ...(aceptado?.paragraphs ?? []),
    ],
    pasos: pasosParaAceptar(enEmpresa(f)),
    details: [{ label: 'Fecha límite', value: hasta }, { label: 'Dominio', value: f.dominio }, ...(aceptado?.details ?? [])],
    action: url ? { label: 'Ver el estado del traslado', url } : undefined,
    kind: 'domain_transfer_requested',
  }));
}

/** El registro no ha aceptado el código: puede escribir otro sin solicitar otro traslado. */
function avisarCodigoNoValido(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  const url = enlaceGuia(f.dominio);
  return avisar(f, ws, 'codigo', ahora, (aceptado) => ({
    subject: `Escribe otro código para trasladar ${f.dominio}`,
    preheader: 'El que enviaste no se ha aceptado.',
    heading: 'Escribe otro código de traslado',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      `El código de traslado de ${f.dominio} no se ha aceptado. Puede estar mal escrito o haber caducado: es válido durante 10 días.`,
      `Tu web y tu correo siguen funcionando igual, y el dominio permanece en ${enEmpresa(f)}. Escribir otro código no tiene coste ni inicia otro traslado.`,
      ...(aceptado?.paragraphs ?? []),
    ],
    pasos: [
      `Busca «AuthCode» en el correo de contacto que tienes en ${enEmpresa(f)}. Si Dominios.es te lo ha enviado, utilízalo.`,
      `Si no lo encuentras, solicita uno nuevo en ${enEmpresa(f)}.`,
      'Escríbelo en tu Área de clientes.',
    ],
    details: aceptado?.details ?? [],
    action: url ? { label: 'Escribir otro código', url } : undefined,
    kind: 'domain_transfer_code_rejected',
  }));
}

/**
 * Lo aceptado tiene que llegar aunque el registrador no conteste o el correo falle (Legal, 26-12-2026; LSSI, art. 28.1):
 * sale con lo que se sabe del código y, si se acerca el plazo sin que haya salido, lo envía una persona.
 */
async function asegurarConfirmacion(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  if (f.estado === 'en_curso' && ahora - f.created_at > CONFIRMAR_MS) {
    const escribir = f.codigo_estado === 'comprobando' ? avisarEspera : f.codigo_estado === 'no_valido' ? avisarCodigoNoValido : avisarAceptar;
    await escribir(f, ws, ahora);
  }
  if (ahora - f.created_at < SIN_CONFIRMAR_MS || !negocioGet('SELECT 1 FROM traslados_entrada WHERE id = ? AND aceptado_at IS NULL', f.id)) return;
  await avisarSinConfirmar(f, ws, ahora, false);
}

/**
 * Los estados de un traslado en Dondominio (su API, tabla 5.27.2, consultada el 26-12-2026). `queued` es el que dio
 * nbmio.es al aprobarse, a la vez que salía el correo de Dominios.es. Los demás (`init`, `pending-registry` o uno
 * nuevo) no dicen nada del código, y se sigue preguntando.
 */
const ESTADO_CODIGO: Record<string, EstadoCodigo> = { 'set-auth': 'comunicado', queued: 'aceptado', completed: 'aceptado', 'pending-auth': 'no_valido' };

/**
 * Dondominio admite el código en `domain/transfer`, pero puede dejar el traslado «pendiente de authcode» y
 * esperar a que se le entregue aparte (nbmio.es, 26-12-2026). Se le entrega sin volver a pedírselo al cliente.
 * Solo en memoria: no se guarda ni se registra, y se olvida al entregarlo o a la media hora. Si Skyway se
 * reinicia antes, el cliente escribe otro.
 */
const porEntregar = new Map<string, { codigo: string; hasta: number; rechazos: number; enviando: boolean }>();

const esperarEntrega = (id: string, codigo: string): void => {
  porEntregar.set(id, { codigo, hasta: Date.now() + ENTREGA_MS, rechazos: 0, enviando: false });
};

/**
 * El último código enviado de cada traslado, para no enviar otra vez el que no se ha aceptado sin que el
 * cliente lo sepa (nbmio.es, 26-12-2026). Es una huella con una clave que solo existe en este proceso: ni ella ni el código se guardan,
 * y tras un reinicio no se compara.
 */
const enviados = new Map<string, string>();
const CLAVE_HUELLA = randomBytes(32);
const huellaDe = (id: string, codigo: string): string => createHmac('sha256', CLAVE_HUELLA).update(`${id}\n${codigo}`).digest('hex');

function olvidarCodigos(ahora: number): void {
  for (const [id, e] of porEntregar) if (e.hasta < ahora || !enCursoTodavia(id)) porEntregar.delete(id);
  for (const id of enviados.keys()) if (!enCursoTodavia(id)) enviados.delete(id);
}

const enCursoTodavia = (id: string): boolean => !!negocioGet("SELECT 1 FROM traslados_entrada WHERE id = ? AND estado = 'en_curso'", id);

const entregado = (dominio: string, estado: string): string => `${dominio}${estado ? `: Dondominio contesta «${estado}»` : ''}`;

/**
 * Copia a la actividad lo que Dondominio ha anotado desde la última vez: es lo único que explica por qué un
 * código entregado sigue pendiente (nbmio.es, 26-12-2026). El cliente no lo ve, y si falla no impide seguir.
 * Devuelve si alguna de esas líneas, posterior al código enviado, dice que no vale.
 */
async function copiarHistorial(f: Fila, ws: WorkspaceRow): Promise<boolean> {
  try {
    const lineas = await historialEnDondominio(f.dominio, f.historial_hasta, HISTORIAL_LINEAS);
    const ultima = lineas.at(-1);
    if (!ultima || negocioRun('UPDATE traslados_entrada SET historial_hasta = ? WHERE id = ? AND historial_hasta IS ?', ultima.cuando, f.id, f.historial_hasta) === 0) return false;
    for (const l of lineas) auditSystem('domain_transfer_status', `${f.dominio} (historial, ${l.cuando}): ${l.texto}`, { type: 'workspace', id: ws.id });
    const enviado = diaYHoraMadrid(codigoEnviado(f));
    return lineas.some((l) => l.rechazaCodigo && l.cuando >= enviado);
  } catch (e) {
    if (!(e instanceof RegistradorError)) throw e;
    console.error('[traslados] No se ha podido leer el historial de un dominio:', e.message);
    return false;
  }
}

/** Dondominio no recoge el código por algo de nuestra cuenta (acceso, saldo, mantenimiento): el cliente no puede arreglarlo. */
async function avisarFalloNuestro(ws: WorkspaceRow, f: Fila, err: RegistradorError, seRepite: boolean): Promise<void> {
  const clave = `traslado-codigo-fallo:${f.id}:${codigoEnviado(f)}`;
  if (yaAvisado(clave)) return;
  auditSystem('domain_transfer_status', `${f.dominio}: ${err.message}`, { type: 'workspace', id: ws.id });
  await notifyAdmin({
    subject: `Código de traslado sin entregar: ${f.dominio}`,
    label: 'Dominio',
    heading: 'Dondominio no recoge un código de traslado',
    paragraphs: [`${err.message} No es por el código del cliente: suele ser el acceso a la API, el saldo de la cuenta o un mantenimiento. ${seRepite ? 'Se vuelve a intentar cada dos minutos durante media hora; después, el cliente tendrá que escribir otro.' : 'No se vuelve a intentar automáticamente: el cliente tiene que escribirlo otra vez cuando esté resuelto.'}`],
    details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: f.dominio }],
    workspaceId: ws.id,
    dedupeKey: clave,
  });
}

/** Entrega el código que espera y vuelve a mirar. Con él en camino, no hace nada. */
async function entregarCodigo(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  const e = porEntregar.get(f.id);
  if (!e || e.enviando) return;
  // Mientras se preguntaba al registrador ha podido vencer, cerrarse el traslado o eliminarse la cuenta.
  if (e.hasta < Date.now() || !enCursoTodavia(f.id)) {
    porEntregar.delete(f.id);
    return;
  }
  e.enviando = true;
  try {
    const { costeCents, estado } = await cambiarCodigoEnDondominio(f.dominio, e.codigo);
    porEntregar.delete(f.id);
    auditSystem('domain_transfer_code_sent', entregado(f.dominio, estado), { type: 'workspace', id: ws.id });
    // La hora de ahora, no la del principio de la pasada: el rechazo de la solicitud puede estar anotado entre las dos.
    negocioRun("UPDATE traslados_entrada SET codigo_at = ? WHERE id = ? AND estado = 'en_curso' AND codigo_at IS ?", Math.max(ahora, Date.now()), f.id, f.codigo_at);
    if (costeCents !== 0) await anotarCoste(ws, f, costeCents, `traslado-coste:${f.id}:${ahora}`);
  } catch (err) {
    e.enviando = false;
    if (!(err instanceof RegistradorError)) throw err;
    // Sin respuesta puede haberle llegado: en la pasada siguiente se mira antes de repetirlo.
    if (err.code === 'red') await avisarFalloNuestro(ws, f, err, true);
    if (err.code !== 'proveedor') return;
    auditSystem('domain_transfer_status', `${f.dominio}: ${err.message}`, { type: 'workspace', id: ws.id });
    e.rechazos += 1;
    if (e.rechazos < ENTREGA_INTENTOS) return;
    porEntregar.delete(f.id);
    if (negocioRun("UPDATE traslados_entrada SET codigo_estado = 'no_valido' WHERE id = ? AND estado = 'en_curso' AND codigo_at IS ?", f.id, f.codigo_at) > 0) await avisarCodigoNoValido({ ...f, codigo_estado: 'no_valido' }, ws, ahora);
    return;
  }
  const actual = negocioGet<Fila>("SELECT * FROM traslados_entrada WHERE id = ? AND estado = 'en_curso'", f.id);
  if (actual) await seguirCodigo(actual, ws, ahora);
}

/**
 * Pregunta al registrador qué ha sido del código y se lo dice al cliente, una vez por código. Cada cambio de
 * estado queda en la actividad de la cuenta, con las palabras del registrador. Si no contesta, lanza.
 */
async function seguirCodigo(f: Fila, ws: WorkspaceRow, ahora: number): Promise<void> {
  const r = await buscarEnRegistradores(f.dominio);
  const dice = (r?.traslado ?? r?.estado ?? '').slice(0, 40);
  if (dice && dice !== f.registrador_estado) {
    negocioRun('UPDATE traslados_entrada SET registrador_estado = ? WHERE id = ?', dice, f.id);
    auditSystem('domain_transfer_status', `${f.dominio}: ${dice}`, { type: 'workspace', id: ws.id });
  }
  if (dice === 'pending-auth' && r?.estado !== CANCELADO && porEntregar.has(f.id)) return entregarCodigo(f, ws, ahora);
  const rechazado = dice ? await copiarHistorial(f, ws) : false;
  const esperando = ahora - codigoEnviado(f);
  // Recién enviado, el registrador puede contestar todavía con lo de antes: un código sin tramitar o un intento anterior cancelado.
  const reciente = esperando < CODIGO_DE_CAMINO_MS;
  if (!reciente && (r?.estado === CANCELADO || dice === 'cancelled')) return cancelado(f, ws);
  let estado = ESTADO_CODIGO[dice] ?? f.codigo_estado;
  // Puede estar horas pendiente con un código bueno. Si ha anotado que el entregado no vale, el cliente lo sabe en ese momento.
  if (estado === 'no_valido' && esperando < CODIGO_PENDIENTE_MS && !rechazado) estado = f.codigo_estado;
  if (estado === 'comunicado' && f.codigo_estado === 'aceptado') estado = 'aceptado';
  // Con otro código enviado mientras contestaba, la respuesta es del anterior.
  if (estado !== f.codigo_estado && negocioRun('UPDATE traslados_entrada SET codigo_estado = ? WHERE id = ? AND codigo_at IS ?', estado, f.id, f.codigo_at) === 0) return;
  if (estado !== 'comprobando') porEntregar.delete(f.id);
  const actual = { ...f, codigo_estado: estado };
  if (estado === 'no_valido') return avisarCodigoNoValido(actual, ws, ahora);
  const lento = estado === 'comprobando' && esperando > CODIGO_LENTO_MS;
  if (estado !== 'comprobando') await avisarAceptar(actual, ws, ahora);
  else if (esperando > CONFIRMAR_MS || f.aviso_intento_at !== null) await avisarEspera(actual, ws, ahora);
  const clave = `traslado-codigo:${f.id}:${codigoEnviado(f)}`;
  if (!lento || yaAvisado(clave)) return;
  await notifyAdmin({
    subject: `Código de traslado sin respuesta: ${f.dominio}`,
    label: 'Dominio',
    heading: 'No se sabe si un código de traslado es válido',
    paragraphs: ['Han pasado seis horas y Dondominio no dice si Dominios.es lo ha aceptado. Lo habitual son varias horas. Se sigue preguntando y, si a las 24 horas sigue esperando el código, se le solicita otro al cliente automáticamente. Si el historial del dominio en Dondominio no lo explica, consulta a su soporte.'],
    details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: f.dominio }, { label: 'Estado en Dondominio', value: dice || 'No consta' }],
    workspaceId: ws.id,
    dedupeKey: clave,
  });
}

/** Al registrador ya no le queda nada por hacer: el cliente lo sabe hoy, sin esperar a que venza el plazo. */
async function cancelado(f: Fila, ws: WorkspaceRow): Promise<void> {
  if (!darPorPerdido(f)) return;
  await noHaLlegado(f, ws);
  await notifyAdmin({
    subject: `Traslado de dominio cancelado: ${f.dominio}`,
    label: 'Dominio',
    heading: 'Un traslado de entrada se ha cancelado',
    paragraphs: ['Dondominio lo da por cancelado. Suele faltar que el cliente lo acepte en el correo de Dominios.es, que tiene 10 días para hacerlo. Se le ha avisado y puede volver a solicitarlo.'],
    details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: f.dominio }],
    workspaceId: ws.id,
    dedupeKey: `traslado-cancelado:${f.id}`,
  });
}

/** Tras enviar un código: si ya hay respuesta, el cliente la ve sin esperar. Si no, la da la pasada periódica. */
async function conRespuesta(id: string, ws: WorkspaceRow): Promise<TrasladoDeCuenta> {
  const fila = (): Fila => negocioGet<Fila>('SELECT * FROM traslados_entrada WHERE id = ?', id)!;
  await seguirCodigo(fila(), ws, Date.now()).catch((e) => console.error('[traslados] No se ha podido consultar un código:', (e as Error).message));
  return vista(fila(), ws);
}

/**
 * Trasladar un .es no cuesta nada, salvo que le queden 30 días o menos: Dondominio lo renueva y lo cobra (su página
 * de precios, 26-12-2026). Es quien respondió «No» sin ser así: al llegar se le factura ese año (`incorporarDominio`).
 */
async function anotarCoste(ws: WorkspaceRow, f: Fila, costeCents: number | null, dedupeKey: string): Promise<void> {
  negocioRun('UPDATE traslados_entrada SET coste_cents = coste_cents + ? WHERE id = ?', costeCents ?? 0, f.id);
  await notifyAdmin({
    subject: `Traslado con coste: ${f.dominio}`,
    label: 'Dominio',
    heading: 'Un traslado de entrada ha tenido coste',
    paragraphs: ['Dondominio solo cobra el traslado de un .es si le quedan 30 días o menos, y entonces lo renueva. Si al terminar consta un año más, se le factura al cliente en el momento. Si no, revisa en Dondominio lo que se ha cobrado.'],
    details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: f.dominio }, { label: 'Importe', value: costeCents === null ? 'Desconocido' : importe(costeCents, 'EUR') }],
    workspaceId: ws.id,
    dedupeKey,
  });
}

/** Otro código para un traslado ya solicitado: ni otro traslado, ni otro presupuesto, ni otro cobro. */
export async function cambiarCodigo(ws: WorkspaceRow, escrito: string, codigoEscrito: string, correo: string): Promise<TrasladoDeCuenta> {
  const { dominio, ext } = leerDominio(escrito);
  const codigo = codigoEscrito.trim();
  if (!codigo) throw new TrasladoError(400, 'transfer_code', 'Introduce el código de traslado que te facilite tu proveedor.');
  if (hayTrasladoCom(ws, dominio)) {
    await enviarCodigoCom(ws, dominio, codigo, correo, () => leerDelRegistro(ws, dominio));
    return vista(negocioGet<Fila>('SELECT * FROM traslados_entrada WHERE workspace_id = ? AND dominio = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', ws.id, dominio)!, ws);
  }
  exigirCuenta(ws, ext);
  const f = negocioGet<Fila>("SELECT * FROM traslados_entrada WHERE workspace_id = ? AND dominio = ? AND estado = 'en_curso' AND quote_id IS NULL", ws.id, dominio);
  if (!f) throw new TrasladoError(404, 'transfer_not_found', 'No hay ningún traslado de ese dominio en curso.');
  const ahora = Date.now();
  // Lo mismo que al solicitarlo: cerca de la caducidad, su cuota se paga antes, y eso va con presupuesto.
  if (f.caduca_ms !== null && f.caduca_ms < ahora) throw caducado();
  if (f.caduca_ms !== null && f.caduca_ms <= ahora + MARGEN_TRASLADO_DIAS * DIA) throw new TrasladoError(409, 'transfer_not_available', 'El dominio caduca pronto y su traslado no se puede continuar en línea.');
  // Se avisa una vez: si insiste, se envía, por si el fallo no era del código.
  const huella = huellaDe(f.id, codigo);
  if (f.codigo_estado === 'no_valido' && enviados.get(f.id) === huella) {
    enviados.delete(f.id);
    throw new TrasladoError(409, 'transfer_code_same', 'Es el mismo código que no se ha aceptado. Solicita uno nuevo.');
  }
  // Antes de enviarlo: dos pulsaciones no envían dos códigos.
  if (negocioRun("UPDATE traslados_entrada SET codigo_estado = 'comprobando', codigo_at = ?, avisado = NULL, aviso_intento_at = NULL WHERE id = ? AND estado = 'en_curso' AND codigo_estado = 'no_valido'", ahora, f.id) === 0) {
    throw new TrasladoError(409, 'transfer_code_sent', 'El código ya se ha enviado.');
  }
  let sinRespuesta = false;
  enviados.set(f.id, huella);
  try {
    const { costeCents, estado } = await cambiarCodigoEnDondominio(dominio, codigo);
    auditSystem('domain_transfer_code_sent', entregado(dominio, estado), { type: 'workspace', id: ws.id });
    if (costeCents !== 0) await anotarCoste(ws, f, costeCents, `traslado-coste:${f.id}:${ahora}`);
  } catch (e) {
    // Sin respuesta puede haberle llegado: si no es así, se le entrega en una pasada.
    sinRespuesta = e instanceof RegistradorError && e.code === 'en_curso';
    if (sinRespuesta) auditSystem('domain_transfer_status', `${dominio}: Dondominio no ha contestado al enviarle el código`, { type: 'workspace', id: ws.id });
    else {
      negocioRun("UPDATE traslados_entrada SET codigo_estado = 'no_valido', codigo_at = ?, avisado = ? WHERE id = ?", f.codigo_at, f.avisado, f.id);
      // Si no le ha llegado, el mismo código se puede volver a enviar.
      if (!(e instanceof RegistradorError) || e.code !== 'proveedor') enviados.delete(f.id);
      if (!(e instanceof RegistradorError)) throw e;
      if (e.code === 'red') {
        await avisarFalloNuestro(ws, { ...f, codigo_at: ahora }, e, false);
        throw new TrasladoError(502, 'transfer_unavailable', 'El registrador no responde. Vuelve a intentarlo en unos minutos.');
      }
      auditSystem('domain_transfer_status', `${dominio}: ${e.message}`, { type: 'workspace', id: ws.id });
      throw new TrasladoError(409, 'transfer_rejected', 'El registrador no ha aceptado el código. Compruébalo y que el dominio esté desbloqueado.');
    }
  }
  const t = await conRespuesta(f.id, ws);
  if (sinRespuesta && t.codigo === 'comprobando') esperarEntrega(f.id, codigo);
  return t;
}

async function automaticamente(ws: WorkspaceRow, dominio: string, codigo: string, cuotaCents: number, quien: QuienPide, caducaMs: number | null): Promise<TrasladoDeCuenta> {
  const titular = titularPara(ws, dominio, quien.correo);
  // La fila antes de pedir nada: dos pulsaciones no piden dos traslados.
  // La autorización se gasta en el mismo paso: si Skyway se detiene después, no queda una con el traslado ya pedido.
  const { fila, conAutorizacion } = transaction(() => ({ fila: apuntar(ws, dominio, 'en_curso', cuotaCents, null, caducaMs), conAutorizacion: autorizado(ws, dominio) && desautorizarTraslado(dominio) }));
  // Sin presupuesto que lo pruebe: la versión de las condiciones que ha aceptado al pedirlo.
  registrarAceptacionesLegales(ws.id, { dominios: documentoLegal('dominios') }, { via: 'client_portal', ip: quien.ip, ua: quien.ua, nombre: quien.nombre, userId: quien.id, quoteId: null });
  esperarEntrega(fila.id, codigo);
  enviados.set(fila.id, huellaDe(fila.id, codigo));
  try {
    const { costeCents, referencia } = await trasladarADondominio({ dominio, codigo, titular });
    negocioRun('UPDATE traslados_entrada SET confirmado = 1, referencia = ? WHERE id = ?', referencia, fila.id);
    if (costeCents !== 0) await anotarCoste(ws, fila, costeCents, `traslado-coste:${dominio}`);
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
      return vista(fila, ws);
    }
    porEntregar.delete(fila.id);
    negocioRun('DELETE FROM traslados_entrada WHERE id = ?', fila.id);
    if (!(e instanceof RegistradorError)) throw e;
    // Ha contestado que no, o no se le ha llegado a pedir: el cliente puede corregir el código.
    if (conAutorizacion) savePortalSettings({ transferDomains: [...getPortalSettings().transferDomains, { dominio, cuenta: ws.id }] });
    if (e.code === 'red') throw new TrasladoError(502, 'transfer_unavailable', 'El registrador no responde. Vuelve a intentarlo en unos minutos.');
    if (e.code === 'no_disponible') throw noAdmitido();
    throw new TrasladoError(409, 'transfer_rejected', 'El registrador no ha aceptado el traslado. Comprueba el código y que el dominio esté desbloqueado.');
  }
  const t = await conRespuesta(fila.id, ws);
  if (t.codigo === 'comprobando') await avisarEspera(negocioGet<Fila>('SELECT * FROM traslados_entrada WHERE id = ?', fila.id)!, ws, Date.now());
  return t;
}

export async function pedirTraslado(ws: WorkspaceRow, p: PeticionTrasladoEntrada, quien: QuienPide): Promise<TrasladoDeCuenta> {
  const { dominio, ext } = leerDominio(p.dominio);
  const producto = exigirCuenta(ws, ext);
  if (producto.price_cents !== p.cuotaCents) throw new TrasladoError(409, 'transfer_price', 'La cuota anual ha cambiado. Revísala y vuelve a confirmarlo.');
  const ahora = Date.now();
  if (p.caducaMs !== undefined && p.caducaMs < ahora) throw caducado();
  if (constaEnLaCuenta(ws, dominio)) throw yaEstaAqui();
  if (negocioGet("SELECT 1 FROM registros_dominio WHERE dominio = ? AND estado <> 'fallido' AND trasladado_at IS NULL", dominio)) throw noAdmitido();
  // Las que su presupuesto ya no puede cumplir no impiden pedirlo otra vez.
  for (const f of negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE workspace_id = ? AND dominio = ? AND estado IN ('presupuesto', 'en_curso')", ws.id, dominio)) {
    if (vista(f, ws).estado === 'cancelado') marcar(f.id, 'fallido');
  }
  // Uno que ya está en nuestras cuentas sin constar aquí (el de Nubimio, por ejemplo) no se le da a quien lo pida.
  try {
    // Un traslado cancelado sigue en la lista de Dondominio, pero el dominio no ha llegado a estar aquí.
    const nuestro = await buscarEnRegistradores(dominio);
    if (nuestro && nuestro.estado !== CANCELADO) throw noAdmitido();
  } catch (e) {
    if (e instanceof RegistradorError) throw new TrasladoError(502, 'transfer_unavailable', 'El registrador no responde. Vuelve a intentarlo en unos minutos.');
    throw e;
  }
  // Se lee ahora, y no lo que se guardó al prepararlo: puede haber cambiado sus servidores DNS.
  const datos = await leerDelRegistro(ws, dominio);
  const caducaMs = datos.caducaMs ?? p.caducaMs ?? null;
  exigirTrasladable(dominio, { ...datos, caducaMs }, ahora);
  if (p.guiado) {
    const preparado = preparadoDe(ws.id, dominio);
    if (ext !== 'com' || !preparado || !vistaPreparado(ws, preparado, quien.correo).com) throw new TrasladoError(409, 'transfer_not_prepared', 'Ese dominio todavía no está preparado para el traslado.');
    // Todo lo que impediría el traslado se comprueba antes de cobrarlo.
    titularPara(ws, dominio, quien.correo);
    exigirPreparado(ws, dominio, datos);
    await exigirEnCloudflare(ws, dominio);
    return conPresupuesto(ws, dominio, ext, true, p.cuotaCents, true, true);
  }
  const pronto = caducaMs === null ? p.caducaPronto : caducaMs <= ahora + MARGEN_TRASLADO_DIAS * DIA;
  // Un .com paga siempre el año que suma: no hay nada que preguntar aunque el registro no diga su fecha.
  if (ext === 'es' && pronto === undefined) throw new TrasladoError(400, 'transfer_expiry', `Indica si el dominio caduca en los próximos ${MARGEN_TRASLADO_DIAS} días.`);
  if (ext === 'es' && !pronto && datos.dnsAparte && automatico(ws, dominio)) {
    const codigo = (p.codigo ?? '').trim();
    if (!codigo) throw new TrasladoError(400, 'transfer_code', 'Introduce el código de traslado que te facilite tu proveedor.');
    return automaticamente(ws, dominio, codigo, p.cuotaCents, quien, caducaMs);
  }
  return conPresupuesto(ws, dominio, ext, ext === 'com' || pronto === true, p.cuotaCents, datos.dnsAparte);
}

// ---------- la pasada periódica ----------

async function terminado(f: Fila, ws: WorkspaceRow, { expiraMs, anioCargado }: DominioIncorporado, moneda: string): Promise<void> {
  const cuota = `${importe(f.cuota_cents, moneda)} + IVA`;
  const caduca = new Date(expiraMs).toLocaleDateString('es-ES', { timeZone: 'UTC', dateStyle: 'long' });
  // Ha llegado antes de que saliera ningún correo que lo diga.
  const sinConfirmar = f.quote_id === null && f.aceptado_at === null;
  const { correo } = await direccionDeAviso(ws);
  // Ya ha llegado: el aviso no puede decir que el correo saldrá solo.
  if (!correo) return sinConfirmar ? avisarSinConfirmar({ ...f, estado: 'hecho' }, ws, Date.now(), true) : undefined;
  const r = await sendBrandMail({
    to: correo,
    subject: `El dominio ${f.dominio} ya está en Nubimio`,
    label: 'Dominio',
    preheader: 'El traslado ha terminado.',
    heading: 'El traslado de tu dominio ha terminado',
    paragraphs: [
      saludoCorreo(ws.contact_name?.trim() || ws.name),
      `El dominio ya está en ${brandName()}, a tu nombre. Conserva los servidores DNS que tenía: tu web y tu correo no cambian.`,
      anioCargado
        ? `Al trasladarlo le quedaban 30 días o menos, por lo que el traslado ha incluido su renovación hasta el ${caduca}. Ese año cuesta ${cuota} y su factura se emite ahora. La factura del año siguiente se emite 30 días antes de esa fecha.`
        : `La factura de cada año se emite 30 días antes de la caducidad${expiraMs < Date.now() + 30 * DIA ? ': la de este año se emite ahora' : ''}. El dominio se renueva cuando está pagada.`,
      ...(sinConfirmar ? renovacionYCondiciones(ws) : []),
    ],
    details: [
      { label: 'Dominio', value: f.dominio },
      { label: 'Caducidad', value: caduca },
      { label: 'Cuota anual', value: cuota },
    ],
    kind: 'domain_transferred_in',
    workspaceId: ws.id,
  });
  if (r.ok && sinConfirmar) anotarConfirmacion(f);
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
      'Suele ocurrir cuando no se acepta en plazo el correo que envía Dominios.es a la dirección de contacto del dominio, o cuando el código ha caducado. Puedes volver a solicitarlo desde «Dominios», en tu Área de clientes.',
    ],
    details: [{ label: 'Dominio', value: f.dominio }],
    kind: 'domain_transfer_failed',
    workspaceId: ws.id,
  });
}

/** ¿Ha pedido otra cuenta ese dominio, por aquí o con el alta de su web? Entonces no se sabe quién lo ha traído. */
export const loPideOtraCuenta = (f: Fila): boolean =>
  !!negocioGet(
    `SELECT 1 FROM traslados_entrada WHERE dominio = ? AND workspace_id <> ? AND ${TRASLADO_VIVO}
     UNION ALL SELECT 1 FROM altas_web WHERE lower(dominio) = ? AND workspace_id <> ? AND estado NOT IN ('hecho', 'cancelada') LIMIT 1`,
    f.dominio, f.workspace_id, f.dominio, f.workspace_id,
  );

async function revisar(f: Fila, ahora: number): Promise<void> {
  const ws = getWorkspace(f.workspace_id);
  if (!ws) return;
  // Puede haberlo añadido una persona desde la ficha del cliente.
  if (negocioGet("SELECT 1 FROM registros_dominio WHERE dominio = ? AND workspace_id = ? AND estado = 'hecho' AND trasladado_at IS NULL", f.dominio, ws.id)) {
    if (f.dominio.endsWith('.com')) cerrarCom(f);
    return marcar(f.id, 'hecho');
  }
  // Lo añadió una persona a otra cuenta.
  if (negocioGet("SELECT 1 FROM registros_dominio WHERE dominio = ? AND workspace_id <> ? AND estado = 'hecho' AND trasladado_at IS NULL", f.dominio, ws.id)) return marcar(f.id, 'fallido');
  if (f.via === VIA_COM) return revisarCom(f, ws, ahora);
  const vencido = f.estado === 'en_curso' && ahora - codigoEnviado(f) > PLAZO_DIAS * DIA;
  if (!f.confirmado && !vencido) return conCodigo(f) ? seguirCodigo(f, ws, ahora) : undefined;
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
    // Al cliente se le dice que su web no cambia: se comprueba ahora.
    volverAMirarDominio(f.dominio);
    await desactivarRenovacionAutomatica(f.dominio).catch(() => undefined);
    await terminado(f, ws, r, moneda);
  } catch (e) {
    // El registrador no contesta al mirar si ha llegado: se vuelve a mirar en la pasada siguiente.
    if (e instanceof RegistradorError && !vencido) return;
    if (!(e instanceof DominioTrasladadoError)) throw e;
    const esperando = ['no_trasladado', 'traslado_en_curso'].includes(e.code) || e.status === 502;
    if (esperando && !vencido) return e.status !== 502 && conCodigo(f) ? seguirCodigo(f, ws, ahora) : undefined;
    // Ha llegado y no se puede añadir todavía: que no se renueve sin cobrar mientras lo mira una persona.
    if (!esperando) await renovacionManualDondominio(f.dominio).catch(() => undefined);
    // Si el registrador no contesta, «no está» no es seguro: no se da por perdido.
    if (vencido && e.code === 'no_trasladado') {
      if (!darPorPerdido(f)) return;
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
let ultimaDeCodigos = 0;
let enCurso = false;

/** Con su propio reloj: el planificador pasa cada diez minutos, y quien acaba de enviar su código está esperando. */
export function iniciarTrasladosEntrada(): void {
  cuandoActivo(() => trasladosEntradaTick());
  setInterval(() => void siActivo(() => trasladosEntradaTick()).catch(() => undefined), 60_000).unref();
}

/** Añade a cada cuenta los dominios que ya han llegado y, entre pasadas, pregunta por los códigos recién enviados. Nunca lanza ni se solapa. */
export async function trasladosEntradaTick(ahora = Date.now(), forzar = false): Promise<void> {
  olvidarCodigos(ahora);
  const completa = forzar || ahora - ultima >= CADA_MS;
  if (enCurso || (!completa && ahora - ultimaDeCodigos < CADA_CODIGO_MS)) return;
  enCurso = true;
  ultimaDeCodigos = ahora;
  try {
    if (completa) {
      ultima = ahora;
      negocioRun('DELETE FROM traslados_preparados WHERE updated_at < ?', ahora - PREPARADO_DIAS * DIA);
    }
    const abiertos = completa
      ? negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE estado IN ('presupuesto', 'en_curso') ORDER BY updated_at LIMIT 100")
      : [
          ...negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE estado = 'en_curso' AND quote_id IS NULL AND codigo_estado = 'comprobando' AND codigo_at > ? LIMIT 20", ahora - CODIGO_LENTO_MS - CADA_MS),
          ...negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE via = ? AND estado = 'en_curso' AND codigo_estado <> 'no_valido' AND codigo_at > ? LIMIT 20", VIA_COM, ahora - CODIGO_LENTO_MS),
          // Recién pagados: el cliente espera el correo que le solicita el código. Sin pagar no se hace nada con ellos.
          ...negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE via = ? AND estado = 'presupuesto' AND avisado IS NULL", VIA_COM).filter((f) => pagado(f.quote_id!)).slice(0, 20),
        ];
    for (const f of abiertos) {
      await revisar(f, ahora).catch((e) => console.error('[traslados] No se ha podido revisar un traslado:', (e as Error).message));
    }
    await trasladosDnsTick(ahora, completa);
    if (!completa) return;
    // Aparte y releídos: lo de arriba depende de que el registrador conteste.
    for (const f of negocioAll<Fila>("SELECT * FROM traslados_entrada WHERE quote_id IS NULL AND aceptado_at IS NULL AND estado IN ('en_curso', 'hecho') ORDER BY created_at DESC LIMIT 100")) {
      const ws = getWorkspace(f.workspace_id);
      if (ws) await asegurarConfirmacion(f, ws, ahora).catch((e) => console.error('[traslados] No se ha podido confirmar un traslado:', (e as Error).message));
    }
  } finally {
    enCurso = false;
  }
}
