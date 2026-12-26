/**
 * Las direcciones que no caben en los buzones contratados de un alta con dominio propio (`altaweb.ts`).
 *
 * El cliente las escribe todas: Skyway las compara con lo contratado y le deja
 * elegir. O contrata las que faltan, con el precio del catálogo y su presupuesto
 * al momento, o sigue con las contratadas. Mientras no decida o no pague, el
 * correo del dominio no se cambia: a las demás direcciones dejaría de llegarles.
 */
import { AltaError, AltaRow, actualizarAlta, correoCliente, getAlta, registrarEventoAlta } from './altaweb';
import { ofertaBuzonAdicional } from './buzonescontratados';
import { getBillingProfile } from './company';
import { getWorkspace, transaction } from './db';
import { QuoteRow, cancelQuote, createQuote, enviarPresupuestoPendiente, getQuote, getQuoteSettings, quotePublicUrl, registrarEnvio } from './quotes';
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

/** El precio de un buzón más, del catálogo. null: no se le puede ofrecer y lo acuerda una persona. */
export function vistaBuzonAdicional(a: AltaRow): { priceCents: number; anual: boolean; max: number } | null {
  const o = oferta(a);
  return o && { priceCents: o.product.price_cents, anual: o.product.interval === 'yearly', max: o.maxQty };
}

export function vistaBuzonesEnEspera(a: AltaRow): { direcciones: string[]; presupuestoUrl: string | null } | null {
  const nombres = buzonesEnEspera(a);
  if (nombres.length === 0 || !a.dominio) return null;
  const q = presupuestoAbierto(a);
  return { direcciones: nombres.map((n) => `${n}@${a.dominio}`), presupuestoUrl: q ? quotePublicUrl(q) : null };
}

/** ¿Se pueden ofrecer estos buzones de más con su precio? */
export const sePuedenOfrecer = (a: AltaRow, cuantos: number): boolean => (oferta(a)?.maxQty ?? 0) >= cuantos;

/** El presupuesto anterior deja de valer: pagado después, daría unos buzones que ya no ha pedido. */
export function retirarPresupuestoBuzones(a: AltaRow): void {
  const q = presupuestoAbierto(a);
  if (q && q.status === 'sent') cancelQuote(q, 'sistema');
}

/** Presupuesto de los buzones que faltan, enviado al cliente. El mismo si vuelve a pedir los mismos. */
export async function presupuestarBuzones(a: AltaRow): Promise<string | null> {
  const cuantos = buzonesEnEspera(a).length;
  const o = oferta(a);
  if (cuantos === 0 || !o || o.maxQty < cuantos) throw new AltaError(409, 'buzones_sin_oferta', 'No se pueden añadir esos buzones desde aquí. Te escribiremos para acordarlo.');
  const abierto = presupuestoAbierto(a);
  if (abierto) {
    const linea = safeParse<{ productId?: string; qty?: number }[]>(abierto.lines, [])[0];
    if (abierto.status !== 'sent' || (linea?.productId === o.product.id && linea.qty === cuantos)) return quotePublicUrl(abierto);
    retirarPresupuestoBuzones(a);
  }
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
      'sistema',
    );
    actualizarAlta(a.id, { buzones_quote_id: nuevo.id });
    registrarEventoAlta(a.id, 'buzones_presupuesto', `El cliente solicita ${cuantos === 1 ? 'un buzón más' : `${cuantos} buzones más`}: enviado su presupuesto.`);
    registrarEnvio(nuevo, { automatico: true }, 'sistema');
    return nuevo;
  });
  await enviarPresupuestoPendiente(q.id);
  return quotePublicUrl(getQuote(getAlta(a.id)!.buzones_quote_id!)!);
}
