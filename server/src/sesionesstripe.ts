/**
 * Qué se sabe de las sesiones de pago con tarjeta: cuándo contestó Stripe por
 * última vez a cada una y cuáles ya no pueden cobrar su factura. Vive en memoria a
 * propósito: lo que se supo antes de arrancar no dice si el cliente pagó con el
 * servidor parado. Sin dependencias de la facturación, para que la usen el
 * repaso (`routes/billing.ts`) y la regla de impago (`cobroporconfirmar.ts`).
 */
import { getStripeSecretKey, stripeAdmiteCuenta } from './company';
import { getSetting, setSetting } from './db';
import type { InvoiceRow } from './types';

/** Lo que vale una respuesta para decidir un corte: el repaso va cada diez minutos con el planificador. */
const RECIENTE_MS = 30 * 60_000;
const DIA_MS = 86_400_000;

const consultadas = new Map<string, number>();
/** Sesiones que ya no pueden cobrar una factura (caducadas o con aviso dado): no se vuelve a preguntar. */
const cerradas = new Set<string>();

export const sesionCerrada = (id: string): boolean => cerradas.has(id);
export const ultimaConsulta = (id: string): number => consultadas.get(id) ?? 0;

export function anotarConsulta(id: string, cerrada: boolean, now = Date.now()): void {
  if (cerrada) {
    cerradas.add(id);
    consultadas.delete(id);
  } else consultadas.set(id, now);
}

/** Como recién arrancado: solo para las pruebas. */
export function olvidarSesionesParaPruebas(): void {
  consultadas.clear();
  cerradas.clear();
}

/** Un repaso terminado sin errores: desde aquí se cuenta cuánto lleva Stripe sin contestar. */
export function anotarRepasoStripe(now = Date.now()): void {
  setSetting('stripeUltimoRepaso', String(now));
}

/**
 * ¿Falta preguntar a Stripe si esta factura está pagada? `esperar` si se
 * preguntará en el próximo repaso; `parada` si Stripe lleva más de un día sin
 * contestar. Sin clave, o en una cuenta que no paga con ella, no hay a quién preguntar.
 */
export function sesionPorConsultar(f: InvoiceRow, now = Date.now()): 'esperar' | 'parada' | null {
  const id = f.stripe_session_id;
  if (!id || cerradas.has(id) || now - ultimaConsulta(id) <= RECIENTE_MS) return null;
  if (!getStripeSecretKey() || !stripeAdmiteCuenta(f.workspace_id)) return null;
  return now - Number(getSetting('stripeUltimoRepaso') ?? '') > DIA_MS ? 'parada' : 'esperar';
}
