/**
 * Petición de ampliación de una cuenta: la misma desde el Área de clientes y
 * desde WhatsApp. Registra una solicitud (`kind: 'change'`), idempotente por
 * `externalId`, y, solo si la administración lo tiene activado y la petición es
 * prudente, crea y envía el presupuesto. Nunca cobra ni activa nada: eso pasa
 * al aceptar el presupuesto, en la web.
 */
import { workspaceOverdueCents } from './billingauto';
import { ofertaBuzonAdicional } from './buzonescontratados';
import { getProduct, transaction } from './db';
import { finDeContrato } from './legal';
import { ProvisionKind, parseProvision } from './provision';
import { isWorkspaceActive } from './quota';
import { AUTO_UPGRADE_ACTOR, QuoteError, countAutoUpgradeQuotes, createQuote, enviarPresupuestoPendiente, getQuote, getQuoteSettings, registrarEnvio } from './quotes';
import { createRequest, encodeRequestItems, getRequest, linkRequestQuote } from './requests';
import { accountCurrency, catalogQuoteLines, customerFromWorkspace } from './routes/launch';
import { WorkspaceRow } from './types';

/**
 * Tipos de producto cuya activación cambia la cuenta entera (plan de alojamiento,
 * correo, IA con su tope mensual): en un presupuesto automático, una sola unidad
 * en total por tipo. Pedir 999 «más tope de IA» y aceptarlo multiplicaba el tope
 * antes de pagar nada.
 */
const TIPOS_DE_UNA_UNIDAD: ReadonlySet<ProvisionKind> = new Set(['ai', 'mail', 'hosting_plan']);

/** En el resto de productos (recursos, servicios sin activación), como mucho estas unidades por producto. */
const MAX_QTY_AUTOMATICA = 10;

/** Ampliaciones presupuestadas solas por cuenta en 24 horas; las siguientes van a revisión. */
const MAX_AUTOMATICAS_24H = 3;

const DIA_MS = 24 * 60 * 60_000;

/**
 * Motivo por el que esta ampliación NO se presupuesta sola (va a revisión
 * manual), o null si se puede. Las cantidades se suman por producto y por tipo:
 * repartir 20 líneas de una unidad no sortea el tope.
 */
export function motivoSinPresupuestoAutomatico(ws: WorkspaceRow, items: { productId: string; qty: number }[]): string | null {
  const porTipo = new Map<ProvisionKind, number>();
  const porProducto = new Map<string, number>();
  for (const i of items) {
    porProducto.set(i.productId, (porProducto.get(i.productId) ?? 0) + i.qty);
    const kind = parseProvision(getProduct(i.productId)?.provision).kind;
    if (TIPOS_DE_UNA_UNIDAD.has(kind)) porTipo.set(kind, (porTipo.get(kind) ?? 0) + i.qty);
  }
  if ([...porTipo.values()].some((n) => n > 1)) {
    return 'Cantidad mayor que 1 en un plan, el correo o la IA: requiere revisión.';
  }
  if ([...porProducto.values()].some((n) => n > MAX_QTY_AUTOMATICA)) {
    return `Cantidad mayor que ${MAX_QTY_AUTOMATICA} en un mismo servicio: requiere revisión.`;
  }
  // Al corriente: la cuenta activa, sin corte por impago y sin saldo vencido (el
  // mismo cálculo que la morosidad, `workspaceOverdueCents`).
  if (!isWorkspaceActive(ws)) return 'La cuenta no está activa.';
  if (finDeContrato(ws.id) !== null) return 'El contrato de la cuenta ha terminado.';
  if (ws.ai_suspended || (ws.dunning_stage ?? 0) > 0) return 'La cuenta tiene el servicio suspendido o avisos por impago.';
  if (workspaceOverdueCents(ws.id) > 0) return 'La cuenta tiene facturas vencidas.';
  if (countAutoUpgradeQuotes(ws.id, Date.now() - DIA_MS) >= MAX_AUTOMATICAS_24H) {
    return `La cuenta ya tiene ${MAX_AUTOMATICAS_24H} ampliaciones presupuestadas automáticamente en las últimas 24 horas.`;
  }
  return null;
}

export interface PeticionAmpliacion {
  ws: WorkspaceRow;
  userEmail: string;
  externalId: string;
  items: { productId: string; qty: number }[];
  message?: string;
  /** Por dónde ha llegado, si no es el Área de clientes: se ve en la solicitud. */
  canal?: string;
  /**
   * Admite productos del catálogo que no se ofrecen en el Área de clientes. Esos
   * nunca se presupuestan de forma automática: los prepara la administración.
   */
  todoElCatalogo?: boolean;
  /** Nota interna del presupuesto automático. */
  notaInterna: string;
  /** Al registrar una solicitud nueva (para la auditoría de cada vía). */
  alCrear: (requestId: string, detalle: string) => void;
  /** Un fallo inesperado del presupuesto automático: la solicitud ya está registrada. */
  alFallar: (err: unknown) => void;
}

export interface ResultadoAmpliacion {
  requestId: string;
  created: boolean;
  quote: { id: string; number: string; status: string } | null;
}

/** Registra la petición. Lanza `QuoteError` 400 si pide algo que no se ofrece o más de lo que cabe. */
export async function pedirAmpliacion(p: PeticionAmpliacion): Promise<ResultadoAmpliacion> {
  const { ws } = p;
  const currency = accountCurrency(ws);
  const buzon = ofertaBuzonAdicional(ws.id, currency);
  const buzonesPedidos = p.items.reduce((n, i) => n + (i.productId === buzon?.product.id ? i.qty : 0), 0);
  if (buzon && buzonesPedidos > buzon.maxQty) {
    const n = p.items.findIndex((i) => i.productId === buzon.product.id);
    throw new QuoteError(400, 'validation', 'Revisa la cantidad.', { [`items.${n}.qty`]: `La cantidad máxima es ${buzon.maxQty}.` });
  }
  // Antes de guardar nada: lo que no se ofrece no se pide por aquí.
  const lines = catalogQuoteLines(
    p.items.map((i) => ({ productId: i.productId, qty: i.qty })),
    { currency, portalOnly: !p.todoElCatalogo, tambien: buzon?.product.id },
  );
  const items = p.items.map((i) => ({ productId: i.productId, name: getProduct(i.productId)?.name ?? i.productId, qty: i.qty }));
  const resumen = items.map((i) => `· ${i.qty} × ${i.name}`).join('\n');
  const fueraDelArea = p.items.some((i) => i.productId !== buzon?.product.id && !getProduct(i.productId)?.portal_offer);
  // Se decide antes de guardar la solicitud para anotar el motivo en ella; entre
  // contar y crear el presupuesto no hay ningún `await`, así que dos peticiones
  // simultáneas no pueden pasar las dos del cupo de 24 horas.
  const automatico = getQuoteSettings().autoQuoteUpgrades;
  const motivo = !automatico ? null : fueraDelArea ? 'Servicio que no se ofrece en el Área de clientes: requiere revisión.' : motivoSinPresupuestoAutomatico(ws, p.items);
  // La solicitud, su presupuesto y el correo pendiente se guardan a la vez: un corte no deja al cliente sin él.
  const { r, quoteId } = transaction(() => {
    const r = createRequest({
      externalId: p.externalId,
      kind: 'change',
      source: 'portal',
      name: (ws.contact_name || p.userEmail).slice(0, 120),
      company: ws.name,
      email: p.userEmail,
      subject: 'Ampliación de servicios',
      message: [p.message, `Servicios solicitados:\n${resumen}`].filter(Boolean).join('\n\n'),
      // El motivo lo ve la administración en «Solicitudes»: por qué esta no llegó con presupuesto.
      meta: { items: encodeRequestItems(items), ...(p.canal ? { canal: p.canal } : {}), ...(motivo ? { autoQuoteSkipped: motivo } : {}) },
      workspaceId: ws.id,
      userEmail: p.userEmail,
    });
    if (!r.created) return { r, quoteId: getRequest(r.id)?.quoteId ?? null };
    p.alCrear(r.id, `${items.map((i) => `${i.qty}×${i.productId}`).join(', ')}${motivo ? ` · a revisión: ${motivo}` : ''}`);
    if (!automatico || motivo) return { r, quoteId: null };
    let quoteId: string | null = null;
    try {
      const settings = getQuoteSettings();
      const q = transaction(() => {
        const nuevo = createQuote(
          {
            ...customerFromWorkspace(ws),
            requestId: r.id,
            title: 'Ampliación de servicios',
            intro: settings.defaultIntro,
            terms: settings.defaultTerms,
            notesInternal: p.notaInterna,
            lines,
            currency,
            ...(buzonesPedidos > 0 ? { recurringStart: 'on_payment' as const } : {}),
          },
          AUTO_UPGRADE_ACTOR,
        );
        linkRequestQuote(r.id, nuevo.id);
        return nuevo;
      });
      quoteId = q.id;
      registrarEnvio(q, { automatico: true }, 'sistema');
    } catch (err) {
      // La petición queda registrada: sin presupuesto automático, lo prepara la administración.
      if (!(err instanceof QuoteError)) p.alFallar(err);
    }
    return { r, quoteId };
  });
  // También al repetir la petición: si se cortó antes de enviar el correo, sale ahora.
  if (quoteId) await enviarPresupuestoPendiente(quoteId);
  const q = quoteId ? getQuote(quoteId) : null;
  // Un borrador no existe para el cliente: solo se le enseña lo enviado.
  const quote = q && q.version > 0 && q.status !== 'draft' && q.status !== 'cancelled' ? { id: q.id, number: q.number, status: q.status } : null;
  return { requestId: r.id, created: r.created, quote };
}
