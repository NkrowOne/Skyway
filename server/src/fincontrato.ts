/**
 * Fin del contrato de una cuenta (decisión de Dirección, 23-12-2026). Es el
 * primer paso antes de suprimir sus datos (`supresion.ts`).
 *
 * 1. **La fecha la pone una persona**: hoy o cualquier día hasta dentro de un año
 *    (`contratos_fin_previsto`); lo normal es el final de lo que el cliente ya ha
 *    pagado (`pagadoHasta`). Hasta entonces la web y el correo siguen en marcha.
 *    La anualidad que vence después de pedir la baja no se cobra: solo los días
 *    que pasen de los 30 del traslado (`ampliaciones`).
 * 2. **En la fecha, todo a la vez** (`terminarContrato`): se anota el fin, se
 *    cancelan las cuotas y se pide el corte de la web y el correo, el mismo que
 *    el del impago (`corteimpago.ts`) pero con su motivo: pagar no lo levanta.
 *    No se borra nada. Empiezan los 30 días para descargar los datos, y el
 *    cliente recibe un correo que lo explica, en una dirección que no sea uno de
 *    los buzones que se cierran.
 *    Los buzones, cerrados, siguen recibiendo esos 30 días: lo que llega se entrega
 *    al cliente. Después, o antes si lo pide por escrito, rechazan el correo y
 *    quien escribe recibe el error (`cerrarRecepciones`).
 * 3. **Se puede deshacer** (`deshacerFin`) mientras no se haya pedido la
 *    supresión: vuelven las cuotas, la web y el correo.
 *
 * Un contrato que terminó antes de existir el corte no se corta por su cuenta:
 * sale en «Pendiente» y lo revisa una persona (`contratosPorRevisar`).
 */
import { auditSystem } from './audit';
import { repetirAvisoConFecha } from './avisosimpago';
import { portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { mailReady } from './correo';
import { type EstadoRecepcion, cerrarSiRecibeFuera, levantarCorteDeContrato, programarCorte, programarRecepcion, recepcionDe } from './corteimpago';
import { corteDeCuenta } from './cortado';
import { DIAS_TRASLADO, aniversario, primeraRenovacion } from './cuotaanual';
import { facturaDeAnualidad } from './cuotadominio';
import { vistaCorreoCuenta } from './cuentacorreo';
import { cancelPendingCharge, countLiveWorkspaceApiKeys, createPendingCharge, getInvoice, getMailwayLink, getPendingCharge, getPlan, getProduct, getWorkspace, listServices, listSubscriptions, listWorkspaceProjects, negocioAll, negocioGet, negocioRun, recordPlanChange, transaction, updateWorkspace } from './db';
import { diaMadrid, inicioDiaMadrid } from './fechamadrid';
import { DIAS_DESCARGA, descargaPrevista, finDeContrato, finDeDescarga, registrarFinContrato } from './legal';
import { direccionDeAviso, seguiraAbierta } from './direccionaviso';
import { mailwayProject } from './mailway';
import { parseProvision } from './provision';
import { cutoffAfter } from './routes/billing';
import { DIAS_PARA_SUPRIMIR, ErrorSupresion, avisoDeFin, contactoDe, fechaEs, getSupresion } from './supresion';
import { dominiosDeCuenta } from './titulardominio';
import type { ProductRow, SubscriptionRow, WorkspaceRow } from './types';
import { safeParse } from './util';

const DIA_MS = 86_400_000;
/** Lo más lejos que puede estar el fin: quien ha pagado el año conserva el servicio hasta que acabe (Legal, 23-12-2026). */
export const DIAS_MAXIMO = 365;
/** Entre dos intentos de enviar un aviso que no salió. */
const REINTENTO_AVISO_MS = 60 * 60_000;

/** Lo que canceló el fin del contrato, como estaba (`contratos_fin.antes`). */
interface Antes {
  plan: { id: string; desde: number | null } | null;
  cuotas: Pick<SubscriptionRow, 'id' | 'status' | 'cancelled_at' | 'status_changed_at' | 'paused_by'>[];
  /** El correo de facturación, si era un buzón de la cuenta y al cerrarse se ha puesto otro. */
  correo?: { antes: string | null; ahora: string };
  /** Cargos de los días de traslado que se cobran. */
  cargos?: string[];
}

interface FilaPrevisto {
  workspace_id: string;
  fin_at: number;
  aviso_at: number | null;
  created_at: number;
  pedido_at: number;
  aviso_correo: string | null;
}

export const finPrevisto = (workspaceId: string): FilaPrevisto | undefined =>
  negocioGet<FilaPrevisto>('SELECT * FROM contratos_fin_previsto WHERE workspace_id = ?', workspaceId);

/** El fin del contrato para quien lo mira desde fuera (el Área de clientes): el que ya ha llegado o el que tiene fecha. */
export function finParaCliente(workspaceId: string): { at: number; ended: boolean; downloadUntil: number; mailClosedAt?: number | null } | null {
  const at = finDeContrato(workspaceId);
  // Terminado antes de existir el corte, sus servicios siguen en marcha hasta que alguien lo revise: no se le dice lo contrario.
  if (at !== null) {
    if (corteDeCuenta(workspaceId) !== 'contrato') return null;
    const recepcion = recepcionDe(workspaceId);
    return { at, ended: true, downloadUntil: finDeDescarga(workspaceId)!, mailClosedAt: recepcion?.aplicada ? recepcion.cerradaAt : null };
  }
  const previsto = finPrevisto(workspaceId)?.fin_at;
  return previsto === undefined ? null : { at: previsto, ended: false, downloadUntil: descargaPrevista(previsto) };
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

export interface Anualidad {
  nombre: string;
  venceAt: number;
  dominio: boolean;
  /** Un año de esta cuota sin IVA, con el descuento de la cuenta. */
  anualCents: number;
  /** Número de su factura, si ya está emitida y sin cobrar. */
  facturada: string | null;
}

/** La primera renovación de cada cuota anual desde que se pidió la baja (`desde`), dentro del plazo en que se puede poner el fin. */
export function anualidadesProximas(workspaceId: string, ahora = Date.now(), desde = ahora): Anualidad[] {
  const descuento = descuentoDeCuenta(workspaceId);
  return listSubscriptions(workspaceId)
    .filter((s) => s.status === 'active' && s.interval === 'yearly')
    .flatMap((s) => {
      const producto = getProduct(s.product_id);
      const venceAt = vencimientoTras(s, desde);
      if (!producto || venceAt === null || venceAt > ahora + (DIAS_MAXIMO + 1) * DIA_MS) return [];
      const factura = facturaDeAnualidad(workspaceId, s.id, venceAt);
      return [
        {
          nombre: producto.name,
          venceAt,
          dominio: parseProvision(producto.provision).kind === 'domain',
          anualCents: Math.round(anualDe(s, producto, descuento)),
          facturada: factura?.status === 'issued' ? (getInvoice(factura.id)?.number ?? factura.id) : null,
        },
      ];
    })
    .sort((a, b) => a.venceAt - b.venceAt);
}

/** Primer vencimiento de la cuota posterior a `desde` que es una renovación. */
function vencimientoTras(s: SubscriptionRow, desde: number): number | null {
  for (let k: number = primeraRenovacion(s); k < 200; k++) {
    const vence = k === 0 ? s.started_at : aniversario(s.started_at, k);
    if (vence > desde) return vence;
  }
  return null;
}

/**
 * Último día que el cliente ya tiene pagado, AAAA-MM-DD en Madrid, o null si no
 * hay nada por adelantado (una cuota mensual se cobra al cerrar el mes). El
 * dominio no cuenta: es suyo y sigue siéndolo después.
 */
export function pagadoHasta(workspaceId: string, ahora = Date.now()): string | null {
  if ((getWorkspace(workspaceId)?.dunning_stage ?? 0) > 0) return null;
  const finales = listSubscriptions(workspaceId)
    .filter((s) => s.status === 'active' && s.interval === 'yearly' && parseProvision(getProduct(s.product_id)?.provision).kind !== 'domain')
    .flatMap((s) => {
      const vence = vencimientoTras(s, ahora);
      const actual = ultimoVencimiento(s, ahora);
      if (vence === null) return [];
      const factura = actual === null ? null : (facturaDeAnualidad(workspaceId, s.id, actual)?.status ?? null);
      // El primer año suele ir en el presupuesto y no tiene factura propia; una renovación, sí.
      const renovado = actual !== null && actual >= (primeraRenovacion(s) === 0 ? s.started_at : aniversario(s.started_at, 1));
      return factura === 'paid' || (factura === null && !renovado) ? [vence] : [];
    });
  // El aniversario es la medianoche del día en que empieza el año siguiente, en la hora del servidor.
  return finales.length > 0 ? diaMadrid(Math.max(...finales) - DIA_MS / 2) : null;
}

/**
 * La fecha que se propone para el fin: el final de lo que ya ha pagado y, si
 * faltan menos de 30 días, 30 días después de la solicitud, sin cobrar otro año
 * (Legal, 23-12-2026). Con la cuenta suspendida por impago no se propone ninguna.
 */
export function fechaPropuesta(workspaceId: string, ahora = Date.now()): string | null {
  if ((getWorkspace(workspaceId)?.dunning_stage ?? 0) >= 2) return null;
  const minima = diaMadrid(ahora + DIAS_TRASLADO * DIA_MS);
  const pagado = pagadoHasta(workspaceId, ahora);
  return pagado !== null && pagado > minima ? pagado : minima;
}

function ultimoVencimiento(s: SubscriptionRow, ahora: number): number | null {
  let ultimo: number | null = null;
  for (let k = 0; k < 200; k++) {
    const vence = k === 0 ? s.started_at : aniversario(s.started_at, k);
    if (vence > ahora) break;
    ultimo = vence;
  }
  return ultimo;
}

export interface Ampliacion {
  nombre: string;
  venceAt: number;
  /** Días que pasan de los 30 del traslado. */
  dias: number;
  cents: number;
  taxRate: number;
  irpfRate: number;
}

/**
 * Cuotas anuales que vencen después de pedir la baja y antes del fin. No se cobra
 * otro año: 30 días de traslado sin coste y, si el fin es posterior, los días que
 * pasen de ahí a su precio normal (Legal, 23-12-2026).
 */
export function ampliaciones(workspaceId: string, finAt: number, pedidoAt: number): Ampliacion[] {
  const descuento = descuentoDeCuenta(workspaceId);
  return listSubscriptions(workspaceId)
    .filter((s) => s.status === 'active' && s.interval === 'yearly' && s.created_at <= pedidoAt)
    .flatMap((s) => {
      const producto = getProduct(s.product_id);
      const venceAt = vencimientoTras(s, pedidoAt);
      if (!producto || venceAt === null || venceAt > finAt || parseProvision(producto.provision).kind === 'domain') return [];
      if (facturaDeAnualidad(workspaceId, s.id, venceAt)) return []; // ya está en una factura: la revisa quien pone la fecha
      const dias = Math.max(0, Math.round((finAt - venceAt) / DIA_MS) - DIAS_TRASLADO);
      return [{ nombre: producto.name, venceAt, dias, cents: Math.round((anualDe(s, producto, descuento) * dias) / 365), ...impuestosDe(producto) }];
    });
}

/** Como en la factura ordinaria: el descuento propio, incluso 0, prevalece sobre el de su plan. */
function descuentoDeCuenta(workspaceId: string): number {
  const ws = getWorkspace(workspaceId);
  return ws?.discount_pct ?? (ws?.plan_id ? getPlan(ws.plan_id)?.discount_pct : 0) ?? 0;
}

/** Lo que paga la cuenta por un año de esa cuota, sin IVA y con su descuento. */
const anualDe = (s: SubscriptionRow, p: ProductRow, descuento: number): number => s.qty * (s.unit_cents ?? p.price_cents * (1 - descuento / 100));
const impuestosDe = (p: ProductRow): { taxRate: number; irpfRate: number } => ({ taxRate: p.tax_exempt ? 0 : p.tax_rate, irpfRate: p.irpf_rate || 0 });

function cuentaViva(workspaceId: string): WorkspaceRow {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new ErrorSupresion('La cuenta no existe.', 404, 'workspace_not_found');
  return ws;
}

const enumerar = (partes: string[]): string => (partes.length > 1 ? `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}` : (partes[0] ?? ''));

const DOMINIOS = 'Si tienes dominios registrados a través de nosotros, tú eres su titular: puedes solicitarnos el código de traslado para trasladarlos a otro proveedor. Basta con responder a este correo.';

/** Párrafos del correo del día en que termina. Pura, para probarla sin correo. */
export function textoFinDeServicios(d: { finAt: number; hasta: number; retirada: Retirada; dominios: { dominio: string; expira_at: number }[] }): string[] {
  const { web, correo, ia } = d.retirada;
  const retirado = [...(web ? ['tu web ya no está publicada'] : []), ...(correo ? ['el acceso a tus buzones está cerrado'] : []), ...(ia ? ['tus claves de IA ya no funcionan'] : [])];
  return [
    `Los servicios de tu cuenta han terminado el ${fechaEs(d.finAt)}.${retirado.length > 0 ? ` Desde entonces, ${enumerar(retirado)}. No hemos borrado nada.` : ''}`,
    `Hasta el ${fechaEs(d.hasta)} puedes descargar una copia de tus datos desde el Área de clientes, sin coste y tantas veces como necesites. Después los suprimiremos en un plazo máximo de ${DIAS_PARA_SUPRIMIR} días, o antes si lo solicitas por escrito.`,
    ...(correo
      ? [
          'La copia no incluye los mensajes de tus buzones. Para conservarlos, responde a este correo antes de esa fecha: los trasladaremos a tu nuevo proveedor o te los entregaremos en un archivo, sin coste. Los mensajes que lleguen hasta esa fecha también se guardan y te los entregaremos. Las personas que te escriban no recibirán ningún aviso: comunica tu nueva dirección a tus contactos.',
        ]
      : []),
    DOMINIOS,
    ...d.dominios.map((x) => `Tu dominio ${x.dominio} caduca el ${fechaEs(x.expira_at)} y no se renovará si no contratas su renovación.`),
  ];
}

/** Qué ocurre con una cuota anual que vence antes del fin: el cliente lo sabe antes de usar esos días. */
function textoAnualidad(a: Ampliacion): string {
  const base = `Tu cuota anual de «${a.nombre}» vence el ${fechaEs(a.venceAt)}. No te cobraremos otro año${a.dias > 0 ? ` ni los ${DIAS_TRASLADO} días siguientes` : ''}.`;
  if (a.dias === 0) return base;
  return `${base} ${a.dias === 1 ? 'El día restante hasta la fecha de fin tiene' : `Los ${a.dias} días restantes hasta la fecha de fin tienen`} un coste de ${importeEs(a.cents)} + IVA.`;
}

const importeEs = (cents: number): string => `${new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100)}\u00a0€`;

/** Párrafos del correo que comunica la fecha. */
export function textoFinPrevisto(d: { finAt: number; retirada: Retirada; dominios: number; ampliaciones?: Ampliacion[] }): string[] {
  const { web, correo } = d.retirada;
  const activos = enumerar([...(web ? ['tu web'] : []), ...(correo ? ['tu correo'] : [])]);
  const cierre = enumerar([...(web ? ['tu web dejará de estar publicada'] : []), ...(correo ? ['el acceso a tus buzones se cerrará'] : [])]);
  return [
    `Los servicios de tu cuenta terminarán el ${fechaEs(d.finAt)}.${activos ? ` Hasta ese día, ${activos} ${web && correo ? 'seguirán activos' : web ? 'seguirá activa' : 'seguirá activo'}.` : ''}`,
    `${cierre ? `Al terminar, ${cierre}. ` : ''}No borraremos nada en ese momento: tendrás hasta el ${fechaEs(descargaPrevista(d.finAt))} para descargar una copia de tus datos desde el Área de clientes.`,
    ...(correo ? ['Si vas a trasladar tus buzones a otro proveedor, responde a este correo antes de la fecha de fin: trasladaremos los mensajes sin coste y sin que pierdas el acceso.'] : []),
    ...(d.ampliaciones ?? []).map(textoAnualidad),
    ...(d.dominios > 0 ? [DOMINIOS] : []),
    'Si necesitas otra fecha, responde a este correo antes de ese día.',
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
  // Se lee otra vez: al terminar puede haber cambiado su correo de facturación.
  const contacto = fila && !fila.aviso_at ? (await direccionDeAviso(cuentaViva(ws.id))).correo : null;
  if (!fila || fila.aviso_at || !contacto || !mailReady()) return false;
  const r = await sendBrandMail({
    to: contacto,
    kind: 'legal_fin_contrato',
    workspaceId: ws.id,
    subject: 'Fin de los servicios y tus datos',
    heading: 'Fin de los servicios',
    label: 'Servicios',
    preheader: 'Tus datos se pueden descargar desde el Área de clientes durante 30 días.',
    paragraphs: [
      saludoCorreo(ws.contact_name || ws.name),
      ...textoFinDeServicios({
        finAt: fila.fin_at,
        hasta: Date.now() + DIAS_DESCARGA * DIA_MS,
        retirada: await serviciosDeCuenta(ws.id),
        dominios: dominiosDeCuenta(ws.id),
      }),
    ],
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
function aplicarFin(workspaceId: string, at: number, avisoCorreo: string | null = null): number {
  return transaction(() => {
    registrarFinContrato(workspaceId, at); // si ya estaba y no ha vuelto, se queda la primera fecha
    const ws = cuentaViva(workspaceId);
    const previsto = finPrevisto(workspaceId);
    const antes = leerAntes(negocioGet<{ antes: string | null }>('SELECT antes FROM contratos_fin WHERE workspace_id = ?', workspaceId)?.antes);
    // Sus buzones se cierran ahora: las facturas y los avisos van desde hoy a la otra dirección.
    const correo = avisoCorreo ?? previsto?.aviso_correo;
    if (correo && correo !== (ws.billing_email ?? '').trim().toLowerCase()) {
      antes.correo = { antes: antes.correo?.antes ?? ws.billing_email ?? null, ahora: correo };
      updateWorkspace(workspaceId, { billing_email: correo });
    }
    if (previsto) {
      negocioRun('UPDATE contratos_fin SET pedido_at = COALESCE(pedido_at, ?) WHERE workspace_id = ?', previsto.pedido_at, workspaceId);
      for (const a of ampliaciones(workspaceId, at, previsto.pedido_at)) {
        if (a.cents <= 0) continue;
        const cargo = createPendingCharge({
          workspace_id: workspaceId,
          product_id: null,
          label: `${a.nombre}: ${a.dias} ${a.dias === 1 ? 'día' : 'días'} hasta el fin del contrato`.slice(0, 120),
          kind: 'custom',
          qty: 1,
          unit_cents: a.cents,
          precio_final: 1,
          tax_rate: a.taxRate,
          irpf_rate: a.irpfRate,
        });
        antes.cargos = [...(antes.cargos ?? []), cargo.id];
      }
    }
    const vivas = listSubscriptions(workspaceId).filter((s) => s.status !== 'cancelled');
    if (vivas.length > 0 || ws.plan_id) {
      antes.cuotas.push(...vivas.map(({ id, status, cancelled_at, status_changed_at, paused_by }) => ({ id, status, cancelled_at, status_changed_at, paused_by })));
      if (ws.plan_id) antes.plan = { id: ws.plan_id, desde: ws.plan_since ?? null };
      negocioRun(
        "UPDATE workspace_subscriptions SET status = 'cancelled', cancelled_at = ?, status_changed_at = CASE WHEN status = 'paused' THEN COALESCE(status_changed_at, ?) ELSE ? END, paused_by = NULL WHERE workspace_id = ? AND status <> 'cancelled'",
        at,
        // Lo que ya estaba en pausa dejó de prestarse entonces: esos días no se facturan.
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
    negocioRun('UPDATE contratos_fin SET antes = ? WHERE workspace_id = ?', JSON.stringify(antes), workspaceId);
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
export async function terminarContrato(workspaceId: string, at = Date.now(), avisoCorreo: string | null = null): Promise<{ finAt: number; avisado: boolean }> {
  const ws = cuentaViva(workspaceId);
  const finAt = aplicarFin(workspaceId, at, avisoCorreo);
  return { finAt, avisado: await avisarYAnotar(ws) };
}

/** Cómo se entera el cliente si su correo es uno de los buzones que se cierran. */
export interface AvisoAlCliente {
  /** Otra dirección, que recibe también sus facturas desde el fin. */
  correo?: string | null;
  /** Ya está avisado por otra vía: cuál y cuándo. */
  via?: string | null;
}

/** Dirección del aviso, o null si va a la de siempre. Lanza si no podría leerlo y nadie le ha avisado por otra vía. */
async function resolverAviso(ws: WorkspaceRow, aviso: AvisoAlCliente): Promise<string | null> {
  const pedida = aviso.correo?.trim().toLowerCase();
  if (pedida) {
    if (!(await seguiraAbierta(ws.id, pedida))) throw new ErrorSupresion('Esa dirección es de un dominio de la cuenta y también se cerrará. Indica otra.', 400, 'notice_address_closing');
    return pedida;
  }
  const { correo, buzonPropio } = await direccionDeAviso(ws);
  if (correo === null && !aviso.via?.trim()) {
    const motivo = buzonPropio ? 'El cliente no podría leer el aviso, porque su correo se cierra con el contrato.' : 'La cuenta no tiene ningún correo para avisar al cliente.';
    throw new ErrorSupresion(`${motivo} Indica otra dirección o anota el medio y la fecha del aviso.`, 409, 'notice_address_needed');
  }
  return buzonPropio ? correo : null;
}

/** Una persona ha avisado al cliente por otra vía: consta y no se espera ningún correo. */
function anotarAvisadoPorOtraVia(workspaceId: string, tabla: 'contratos_fin' | 'contratos_fin_previsto', via: string, ahora: number): boolean {
  const anotado = negocioRun(`UPDATE ${tabla} SET aviso_at = ? WHERE workspace_id = ? AND aviso_at IS NULL`, ahora, workspaceId) > 0;
  if (anotado) auditSystem('contrato_fin_avisado_otra_via', via.trim().slice(0, 200), { type: 'workspace', id: workspaceId });
  return anotado;
}

/**
 * Pone fecha al fin del contrato: el último día con servicio, AAAA-MM-DD en
 * Madrid. Hoy termina ahora mismo. Cambiar la fecha avisa otra vez al cliente.
 */
export async function ponerFinDeContrato(workspaceId: string, dia: string | null, aviso: AvisoAlCliente = {}, ahora = Date.now()): Promise<{ finAt: number; avisado: boolean; previsto: boolean }> {
  const ws = cuentaViva(workspaceId);
  const hoy = diaMadrid(ahora);
  if (dia === null || dia === hoy) {
    // Repetir el fin con el cliente ya avisado no pide otra dirección.
    const avisoCorreo = avisoDeFin(workspaceId) === null ? await resolverAviso(ws, aviso) : null;
    const r = await terminarContrato(workspaceId, ahora, avisoCorreo);
    return { ...r, avisado: r.avisado || (!!aviso.via && anotarAvisadoPorOtraVia(workspaceId, 'contratos_fin', aviso.via, ahora)), previsto: false };
  }
  if (finDeContrato(workspaceId) !== null) throw new ErrorSupresion('El contrato de la cuenta ya ha terminado.', 409, 'contract_ended');
  const [a, m, d] = dia.split('-').map(Number);
  // Termina al acabar ese día: el inicio del siguiente, menos un milisegundo.
  const finAt = inicioDiaMadrid(a, m, d + 1) - 1;
  if (dia < hoy || dia > diaMadrid(ahora + DIAS_MAXIMO * DIA_MS) || diaMadrid(finAt) !== dia) {
    throw new ErrorSupresion('La fecha de fin tiene que estar entre hoy y el mismo día del año que viene.', 400, 'invalid_end_date');
  }
  const avisoCorreo = await resolverAviso(ws, aviso);
  const previo = finPrevisto(workspaceId);
  if (previo && previo.aviso_correo !== avisoCorreo) negocioRun('UPDATE contratos_fin_previsto SET aviso_correo = ? WHERE workspace_id = ?', avisoCorreo, workspaceId);
  if (previo?.fin_at !== finAt) {
    transaction(() => {
      negocioRun(
        // La baja se pidió la primera vez: cambiar la fecha no la convierte en posterior a un vencimiento.
        `INSERT INTO contratos_fin_previsto (workspace_id, fin_at, created_at, pedido_at, aviso_correo) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id) DO UPDATE SET fin_at = excluded.fin_at, aviso_at = NULL, created_at = excluded.created_at`,
        workspaceId,
        finAt,
        ahora,
        ahora,
        avisoCorreo,
      );
      negocioRun('DELETE FROM contratos_fin_anulado WHERE workspace_id = ?', workspaceId);
    });
    auditSystem('contrato_fin_previsto', dia, { type: 'workspace', id: workspaceId });
  }
  const avisado = (await avisarDeLaFecha(ws)) || (!!aviso.via && anotarAvisadoPorOtraVia(workspaceId, 'contratos_fin_previsto', aviso.via, ahora));
  return { finAt, avisado, previsto: true };
}

const avisarDeLaFecha = unaVez(async function previsto(ws) {
  const fila = finPrevisto(ws.id);
  const contacto = fila && !fila.aviso_at ? fila.aviso_correo ?? (await direccionDeAviso(ws)).correo : null;
  if (!fila || fila.aviso_at || !contacto || !mailReady()) return false;
  const r = await sendBrandMail({
    to: contacto,
    kind: 'legal_fin_previsto',
    workspaceId: ws.id,
    subject: 'Fecha de fin de tus servicios',
    heading: `Tus servicios terminan el ${fechaEs(fila.fin_at)}`,
    label: 'Servicios',
    preheader: 'No borraremos tus datos ese día: podrás descargar una copia.',
    paragraphs: [
      saludoCorreo(ws.contact_name || ws.name),
      ...textoFinPrevisto({ finAt: fila.fin_at, retirada: await serviciosDeCuenta(ws.id), dominios: dominiosDeCuenta(ws.id).length, ampliaciones: ampliaciones(ws.id, fila.fin_at, fila.pedido_at) }),
    ],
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
  if (getSupresion(workspaceId)) throw new ErrorSupresion('La supresión de los datos ya está solicitada: el fin del contrato no se puede deshacer.', 409, 'deletion_requested');
  const previsto = finPrevisto(workspaceId);
  const fila = finDeContrato(workspaceId) === null ? undefined : negocioGet<{ fin_at: number; aviso_at: number | null; antes: string | null; pedido_at: number | null }>('SELECT fin_at, aviso_at, antes, pedido_at FROM contratos_fin WHERE workspace_id = ?', workspaceId);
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
    reanudarAltas(workspaceId, ahora);
    if (!fila) {
      cobrarElAnio(ws, previsto!.pedido_at, ahora);
      return vueltas;
    }
    // Corregido el mismo día, es como si no hubiera pasado. Después se cobra
    // desde ahora: los días sin servicio no se facturan.
    const enseguida = ahora - fila.fin_at < DIA_MS;
    const { plan, cuotas: canceladas, correo, cargos } = leerAntes(fila.antes);
    for (const c of canceladas) {
      // La que pausó el impago vuelve en pausa solo si se sigue debiendo.
      const status = c.status === 'paused' && c.paused_by === 'dunning' && !conDeuda ? 'active' : c.status;
      // La que vuelve en pausa conserva su fecha: no ha habido servicio desde entonces. Y la
      // que estaba en pausa y vuelve activa, solo desde ahora.
      const reanudada = status === 'active' && !(enseguida && c.status === 'active');
      vueltas += negocioRun(
        "UPDATE workspace_subscriptions SET status = ?, cancelled_at = ?, status_changed_at = ?, paused_by = ? WHERE id = ? AND workspace_id = ? AND status = 'cancelled'",
        status,
        c.cancelled_at,
        reanudada ? ahora : c.status_changed_at,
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
    // El contrato sigue: se cobra el año entero, no los días. Los que ya estén en una factura se descuentan.
    for (const cargoId of cargos ?? []) {
      cancelPendingCharge(cargoId);
      const c = getPendingCharge(cargoId);
      if (c?.status !== 'invoiced') continue;
      const { id: _id, created_at: _creado, status: _estado, invoice_id: _factura, ...datos } = c;
      createPendingCharge({ ...datos, label: `Descuento: ${c.label}`.slice(0, 120), unit_cents: -c.unit_cents });
    }
    if (fila.pedido_at !== null) cobrarElAnio(ws, fila.pedido_at, ahora);
    if (correo && correo.ahora === (ws.billing_email ?? '').trim().toLowerCase()) updateWorkspace(workspaceId, { billing_email: correo.antes });
    negocioRun('DELETE FROM contratos_fin WHERE workspace_id = ?', workspaceId);
    levantarCorteDeContrato(workspaceId);
    repetirAvisoConFecha(workspaceId);
    return vueltas;
  });
  auditSystem('contrato_fin_deshecho', `fin del ${diaMadrid(fila?.fin_at ?? previsto!.fin_at)}`, { type: 'workspace', id: workspaceId });
  return { cuotas, avisado: await avisarAnulado(ws) };
}

/**
 * Con el fin deshecho, la anualidad que venció sin cobrarse se cobra en este
 * ciclo, como tras una pausa (`anualidadDelCiclo`). El ciclo solo mira un
 * vencimiento, el último: si el del año siguiente cae en el mismo, el anterior
 * se cobra con un cargo aparte.
 */
function cobrarElAnio(ws: WorkspaceRow, pedidoAt: number, ahora: number): void {
  // Al deshacer un fin ya aplicado, el plan pudo restaurarse dentro de la transacción.
  const descuento = descuentoDeCuenta(ws.id);
  const cierre = cutoffAfter(ahora, ws.billing_day);
  for (const s of listSubscriptions(ws.id)) {
    if (s.status !== 'active' || s.interval !== 'yearly' || s.created_at > pedidoAt) continue;
    const vencidas: number[] = [];
    let siguiente = vencimientoTras(s, pedidoAt);
    for (; siguiente !== null && siguiente <= ahora; siguiente = vencimientoTras(s, siguiente)) vencidas.push(siguiente);
    if (vencidas.length === 0) continue;
    const delCiclo = siguiente !== null && siguiente < cierre ? undefined : vencidas.pop();
    if (delCiclo !== undefined) negocioRun('UPDATE workspace_subscriptions SET status_changed_at = ? WHERE id = ?', ahora, s.id);
    const producto = getProduct(s.product_id);
    // La renovación de un dominio lleva su propia factura (`cuotadominio.ts`).
    if (!producto || parseProvision(producto.provision).kind === 'domain') continue;
    for (const venceAt of vencidas) {
      if (facturaDeAnualidad(ws.id, s.id, venceAt)) continue;
      const { taxRate, irpfRate } = impuestosDe(producto);
      createPendingCharge({
        workspace_id: ws.id,
        product_id: null,
        label: `${producto.name}: año desde el ${fechaEs(venceAt)}`.slice(0, 120),
        kind: 'custom',
        qty: 1,
        unit_cents: Math.round(anualDe(s, producto, descuento)),
        precio_final: 1,
        tax_rate: taxRate,
        irpf_rate: irpfRate,
      });
    }
  }
}

/** El alta que se detuvo con el contrato sigue donde estaba, y sus plazos para el cliente empiezan otra vez. */
function reanudarAltas(workspaceId: string, ahora: number): void {
  negocioRun(
    `UPDATE altas_web SET fase_at = ?, recordatorio_at = CASE WHEN recordatorio_at IS NULL THEN NULL ELSE ? END
      WHERE workspace_id = ? AND estado NOT IN ('hecho', 'cancelada')`,
    ahora,
    ahora,
    workspaceId,
  );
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
    label: 'Servicios',
    preheader: 'Hemos anulado el fin de tus servicios.',
    paragraphs: [saludoCorreo(ws.contact_name || ws.name), ...textoFinAnulado({ terminado: !!fila.terminado, conDeuda: (ws.dunning_stage ?? 0) >= 2 })],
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
    d.conDeuda ? 'Tu cuenta tiene un pago pendiente: los servicios se reactivarán automáticamente al recibirlo.' : 'Estamos reactivando tus servicios; puede tardar un tiempo si necesitamos repetir una comprobación.',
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
    cerrarRecepciones(ahora);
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
    // Si Mailway no responde, se mira otra vez dentro de una hora: nada depende de hacerlo hoy.
    for (const { workspace_id: id } of recepcionesAbiertas()) await cerrarSiRecibeFuera(id, ahora).catch(() => undefined);
  } catch (err) {
    auditSystem('contrato_fin_fallido', (err instanceof Error ? err.message : String(err)).slice(0, 200));
  }
}

/** Contratos terminados, con el cliente avisado, cuyos buzones siguen recibiendo. */
const recepcionesAbiertas = (): { workspace_id: string }[] =>
  negocioAll(
    `SELECT c.workspace_id FROM cortes_impago c JOIN contratos_fin f ON f.workspace_id = c.workspace_id
      WHERE c.objetivo = 'suspendido' AND c.motivo = 'contrato' AND c.correo_hecho = 1 AND c.recepcion_at IS NULL AND f.aviso_at IS NOT NULL`,
  );

/**
 * Acabado el último día del plazo de descarga, los buzones dejan de recibir
 * correo: nadie va a entregar ya lo que llegue (Legal, 23-12-2026). Si el
 * cliente no ha recibido el aviso del fin, su plazo no ha empezado y espera.
 */
function cerrarRecepciones(ahora: number): void {
  for (const { workspace_id: id } of recepcionesAbiertas()) {
    const hasta = finDeDescarga(id);
    if (hasta !== null && diaMadrid(ahora) > diaMadrid(hasta)) programarRecepcion(id, true, ahora);
  }
}

/** Cierra o vuelve a abrir la recepción de correo durante el plazo de descarga, porque el cliente lo ha pedido por escrito. */
export function cambiarRecepcion(workspaceId: string, cerrada: boolean, ahora = Date.now()): EstadoRecepcion {
  cuentaViva(workspaceId);
  if (getSupresion(workspaceId)) throw new ErrorSupresion('La supresión de los datos ya está solicitada.', 409, 'deletion_requested');
  if (finDeContrato(workspaceId) === null || recepcionDe(workspaceId) === null) {
    throw new ErrorSupresion('Solo se puede cambiar con el contrato terminado y el acceso al correo cerrado.', 409, 'mail_not_closed');
  }
  if (!cerrada && diaMadrid(ahora) > diaMadrid(finDeDescarga(workspaceId)!)) {
    throw new ErrorSupresion('El plazo de descarga ha terminado: los buzones ya no pueden volver a recibir correo.', 409, 'download_ended');
  }
  programarRecepcion(workspaceId, cerrada, ahora);
  return recepcionDe(workspaceId)!;
}

export interface ContratoPorRevisar {
  id: string;
  nombre: string;
  /**
   * `en_marcha`: terminó y sus servicios siguen activos. `sin_aplicar`: su fecha ha pasado y no se ha terminado.
   * `sin_avisar`: el cliente no ha recibido el aviso. `alta_a_medias`: pagó un alta que se ha detenido con el contrato.
   */
  motivo: 'en_marcha' | 'sin_aplicar' | 'sin_avisar' | 'alta_a_medias';
  /** Con un alta a medias, el dominio cuya compra quedó sin confirmar. */
  dominio?: string;
  desde: number;
}

/**
 * Contratos que decide una persona: los que terminaron antes de que el fin
 * retirara los servicios, los que han contratado algo después de tener fecha, los
 * que no tienen a dónde enviar el aviso y los que pagaron un alta sin terminar.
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
  const sinAvisar = negocioAll<{ id: string; name: string; fin_at: number }>(
    `SELECT w.id, w.name, f.fin_at FROM contratos_fin f JOIN workspaces w ON w.id = f.workspace_id
      WHERE f.aviso_at IS NULL AND f.fin_at < ? AND NOT EXISTS (SELECT 1 FROM supresiones s WHERE s.workspace_id = w.id)
     UNION ALL
     SELECT w.id, w.name, p.fin_at FROM contratos_fin_previsto p JOIN workspaces w ON w.id = p.workspace_id WHERE p.aviso_at IS NULL AND p.created_at < ? AND p.fin_at >= ?`,
    ahora - REINTENTO_AVISO_MS,
    ahora - REINTENTO_AVISO_MS,
    ahora,
  )
    // Uno terminado antes de existir el corte ya sale en la primera lista.
    .filter((w) => finPrevisto(w.id) || corteDeCuenta(w.id) === 'contrato')
    .map((w): ContratoPorRevisar => ({ id: w.id, nombre: w.name, motivo: 'sin_avisar', desde: w.fin_at }));
  const aMedias = negocioAll<{ id: string; name: string; fin_at: number }>(
    `SELECT DISTINCT w.id, w.name, f.fin_at FROM contratos_fin f JOIN workspaces w ON w.id = f.workspace_id JOIN altas_web a ON a.workspace_id = w.id
      WHERE a.estado NOT IN ('hecho', 'cancelada') AND NOT EXISTS (SELECT 1 FROM supresiones s WHERE s.workspace_id = w.id)`,
  )
    .filter((w) => finDeContrato(w.id) !== null)
    .map((w): ContratoPorRevisar => ({ id: w.id, nombre: w.name, motivo: 'alta_a_medias', desde: w.fin_at, dominio: negocioGet<{ dominio: string }>("SELECT dominio FROM registros_dominio WHERE workspace_id = ? AND estado = 'en_curso' LIMIT 1", w.id)?.dominio }));
  return [...enMarcha, ...sinAplicar, ...sinAvisar, ...aMedias];
}
