/**
 * Las direcciones que no caben en los buzones contratados de un alta con dominio propio (`altaweb.ts`).
 *
 * El cliente las escribe todas: Skyway las compara con lo contratado y le deja
 * elegir. O contrata las que faltan, con el precio del catálogo y su presupuesto
 * al momento, o sigue con las contratadas. Mientras no decida o no pague, el
 * correo del dominio no se cambia: a las demás direcciones dejaría de llegarles.
 */
import { AltaError, AltaRow, actualizarAlta, correoCliente, getAlta, registrarEventoAlta } from './altaweb';
import { motivoSinPresupuestoAutomatico } from './ampliaciones';
import { ofertaBuzonAdicional } from './buzonescontratados';
import { getBillingProfile } from './company';
import { getWorkspace, transaction } from './db';
import { AUTO_UPGRADE_ACTOR, QuoteRow, cancelQuote, createQuote, enviarPresupuestoPendiente, getQuote, getQuoteSettings, quotePublicUrl, registrarEnvio } from './quotes';
import { safeParse } from './util';

const CERRADO: readonly QuoteRow['status'][] = ['cancelled', 'rejected', 'expired'];

/** Las direcciones que esperan a que se contrate su buzón, sin el dominio. */
export function buzonesEnEspera(a: AltaRow): string[] {
  const raw = a.buzones_extra ? safeParse<unknown>(a.buzones_extra, null) : null;
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

const oferta = (a: AltaRow) => ofertaBuzonAdicional(a.workspace_id, getBillingProfile().currency);

/** El presupuesto de los que faltan, mientras se pueda aceptar o pagar. */
function presupuestoAbierto(a: AltaRow): QuoteRow | null {
  const q = a.buzones_quote_id ? getQuote(a.buzones_quote_id) : null;
  return q && !q.paid_at && q.status !== 'draft' && !CERRADO.includes(q.status) ? q : null;
}

/** ¿Ya tiene un presupuesto que sirve para estos buzones? Uno aceptado no se cambia por otro. */
function presupuestoQueSirve(a: AltaRow, productId: string, cuantos: number): QuoteRow | null {
  const q = presupuestoAbierto(a);
  if (!q || q.status !== 'sent') return q;
  const linea = safeParse<{ productId?: string; qty?: number }[]>(q.lines, [])[0];
  return linea?.productId === productId && linea.qty === cuantos ? q : null;
}

/** Las mismas condiciones que una ampliación del Área de clientes: ajuste activado, al corriente y tope al día. */
function sePuedePresupuestar(a: AltaRow, productId: string, cuantos: number): boolean {
  const ws = getWorkspace(a.workspace_id);
  return !!ws && getQuoteSettings().autoQuoteUpgrades && motivoSinPresupuestoAutomatico(ws, [{ productId, qty: cuantos }]) === null;
}

/** El precio de un buzón más, del catálogo. null: no se le puede ofrecer y lo acuerda una persona. */
export function vistaBuzonAdicional(a: AltaRow): { priceCents: number; anual: boolean; max: number } | null {
  const o = oferta(a);
  if (!o || (!presupuestoAbierto(a) && !sePuedePresupuestar(a, o.product.id, 1))) return null;
  return { priceCents: o.product.price_cents, anual: o.product.interval === 'yearly', max: o.maxQty };
}

export function vistaBuzonesEnEspera(a: AltaRow): { direcciones: string[]; presupuestoUrl: string | null } | null {
  const nombres = buzonesEnEspera(a);
  if (nombres.length === 0 || !a.dominio) return null;
  const q = presupuestoAbierto(a);
  return { direcciones: nombres.map((n) => `${n}@${a.dominio}`), presupuestoUrl: q ? quotePublicUrl(q) : null };
}

/** ¿Se pueden ofrecer estos buzones de más con su precio? */
export function sePuedenOfrecer(a: AltaRow, cuantos: number): boolean {
  const o = oferta(a);
  return !!o && o.maxQty >= cuantos && (presupuestoQueSirve(a, o.product.id, cuantos) !== null || sePuedePresupuestar(a, o.product.id, cuantos));
}

/**
 * El presupuesto anterior deja de valer: pagado después, daría unos buzones que ya no ha pedido. Uno aceptado sin
 * pagar ya no se puede retirar: devuelve `false` y el alta lo sigue recordando, para no crear otro.
 */
export function retirarPresupuestoBuzones(a: AltaRow): boolean {
  const q = presupuestoAbierto(a);
  if (!q) return true;
  if (q.status !== 'sent') return false;
  cancelQuote(q, 'sistema');
  return true;
}

/** Presupuesto de los buzones que faltan, enviado al cliente. El mismo si vuelve a pedir los mismos. */
export async function presupuestarBuzones(a: AltaRow): Promise<string | null> {
  const cuantos = buzonesEnEspera(a).length;
  const o = oferta(a);
  if (cuantos === 0 || !o || !sePuedenOfrecer(a, cuantos)) throw new AltaError(409, 'buzones_sin_oferta', 'No se pueden añadir esos buzones desde aquí. Te escribiremos para acordarlo.');
  const elMismo = presupuestoQueSirve(a, o.product.id, cuantos);
  if (elMismo) return quotePublicUrl(elMismo);
  retirarPresupuestoBuzones(a);
  const ws = getWorkspace(a.workspace_id)!;
  const q = transaction(() => {
    const nuevo = createQuote(
      {
        workspaceId: ws.id,
        customerName: a.negocio,
        contactName: getQuote(a.quote_id)?.contact_name?.trim() || ws.contact_name?.trim() || undefined,
        email: correoCliente(a) ?? undefined,
        taxId: ws.billing_tax_id ?? '',
        address: ws.billing_address ?? '',
        country: ws.billing_country || 'ES',
        title: cuantos === 1 ? 'Buzón adicional' : `${cuantos} buzones adicionales`,
        lines: [{ productId: o.product.id, label: o.product.name, qty: cuantos, unitCents: o.product.price_cents, period: 'yearly' }],
        terms: getQuoteSettings().defaultTerms,
        recurringStart: 'on_payment',
      },
      // Cuenta para el tope de presupuestos automáticos de la cuenta.
      AUTO_UPGRADE_ACTOR,
    );
    actualizarAlta(a.id, { buzones_quote_id: nuevo.id });
    registrarEventoAlta(a.id, 'buzones_presupuesto', `El cliente solicita ${cuantos === 1 ? 'un buzón más' : `${cuantos} buzones más`}: enviado su presupuesto.`);
    registrarEnvio(nuevo, { automatico: true }, 'sistema');
    return nuevo;
  });
  await enviarPresupuestoPendiente(q.id);
  return quotePublicUrl(getQuote(getAlta(a.id)!.buzones_quote_id!)!);
}
