/**
 * Dominio que el cliente ya tenía y ha trasladado a Nubimio (Eduardo,
 * 22-12-2026: paga la misma cuota anual que uno nuevo).
 *
 * Aquí empieza lo que viene
 * después: el dominio pasa a `registros_dominio` con la caducidad REAL y nace su
 * cuota en esa fecha. Desde ahí sigue el camino de los demás: factura 30 días
 * antes y renovación solo tras cobrar (`cuotadominio.ts`, `renovaciones.ts`).
 *
 * No se añade con el producto en un presupuesto porque su cobro compra un
 * dominio nuevo. Aquí no se compra, traslada ni renueva nada: solo se lee. El
 * año que paga Nubimio al trasladar un .com se cobra antes, aparte.
 */
import { cuotaDelDominio, vincularCuotaDominio } from './cuotadominio';
import { createSubscription, listProducts, negocioAll, negocioGet, negocioRun, transaction } from './db';
import { retirarDeOtrasCuentas } from './dominiodeotra';
import { cuentaConContrato } from './legal';
import { LINEA_TRASLADO } from './nombrescatalogo';
import { MOTIVO_SIN_CONTRATO, productoDominio } from './provision';
import { QuoteRow, acceptedContent, getQuote } from './quotes';
import { NombreRegistrador, RegistradorError, buscarEnRegistradores, extensionDe } from './registrador';
import type { ProductRow, SubscriptionRow, WorkspaceRow } from './types';
import { id as newId } from './util';

const DAY = 86_400_000;
/**
 * Con menos margen, la cuota se tomaría por una contratada hoy (`primeraRenovacion`)
 * y la factura no saldría a tiempo.
 */
export const MARGEN_CADUCIDAD_DIAS = 31;
/** Lo que hace falta para cobrar la factura y renovarlo, si se solicitó con margen y lo ha gastado el traslado. */
const MINIMO_DIAS = 10;
/** Con esto por delante desde que se solicitó, el registrador lo renovó al trasladarlo. */
const RENOVADO_DIAS = 350;
/** Con menos al llegar, no está renovado. Más bajo: un .com puede caducar mientras se paga y se traslada. */
const SIN_RENOVAR_DIAS = 300;

export class DominioTrasladadoError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface DominioIncorporado {
  dominio: string;
  registrador: NombreRegistrador;
  expiraMs: number;
  subscription: SubscriptionRow;
  product: ProductRow;
  /** El registrador lo renovó al trasladarlo, y la factura de ese año sale en la siguiente pasada (`cuotadominio.ts`). */
  anioCargado: boolean;
}

/**
 * ¿Pagó ya un año de este dominio con el presupuesto de su traslado? El del Área de clientes dice cuál es. Los
 * demás (correo y traslado) solo dicen la terminación: cada uno paga el primer dominio que se añade después de aceptarlo.
 */
function pagoUnAnio(workspaceId: string, dominio: string, ext: string): boolean {
  const lineas = (q: QuoteRow) => acceptedContent(q).lines.filter((l) => l.label.startsWith(LINEA_TRASLADO));
  const suyo = negocioGet<{ quote_id: string | null }>('SELECT quote_id FROM traslados_entrada WHERE workspace_id = ? AND dominio = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', workspaceId, dominio);
  if (suyo) {
    const q = suyo.quote_id ? getQuote(suyo.quote_id) : undefined;
    return q?.status === 'accepted' && lineas(q).some((l) => l.unitCents > 0);
  }
  const anadidos = negocioAll<{ created_at: number }>(
    `SELECT d.created_at FROM registros_dominio d
      WHERE d.workspace_id = ? AND d.alta_id IS NULL AND d.estado = 'hecho' AND d.dominio LIKE ?
        AND NOT EXISTS (SELECT 1 FROM traslados_entrada t WHERE t.workspace_id = d.workspace_id AND t.dominio = d.dominio)
      ORDER BY d.created_at`,
    workspaceId, `%.${ext}`,
  );
  const aceptados = negocioAll<QuoteRow>(
    `SELECT * FROM quotes q WHERE q.workspace_id = ? AND q.status = 'accepted'
        AND NOT EXISTS (SELECT 1 FROM traslados_entrada t WHERE t.quote_id = q.id) ORDER BY q.accepted_at`,
    workspaceId,
  );
  for (const q of aceptados) {
    for (const l of lineas(q).filter((x) => (/\.(es|com)\b/i.exec(x.label)?.[1].toLowerCase() ?? ext) === ext)) {
      for (let i = 0; i < l.qty; i++) {
        const ya = anadidos.findIndex((d) => d.created_at >= (q.accepted_at ?? 0));
        if (ya >= 0) anadidos.splice(ya, 1);
        else if (l.unitCents > 0) return true;
      }
    }
  }
  return false;
}

export async function incorporarDominio(ws: WorkspaceRow, texto: string, o: { unitCents?: number; moneda: string; referencia?: string | null }): Promise<DominioIncorporado> {
  const dominio = texto.trim().toLowerCase().replace(/\.$/, '');
  const ext = extensionDe(dominio);
  if (!ext) throw new DominioTrasladadoError(400, 'dominio_no_valido', 'Solo se admiten dominios .es y .com.');
  if (!cuentaConContrato(ws.id)) throw new DominioTrasladadoError(409, 'sin_contrato', MOTIVO_SIN_CONTRATO);
  const product = productoDominio(listProducts(), ext);
  if (!product || product.interval !== 'yearly' || product.billing_model !== 'subscription') {
    throw new DominioTrasladadoError(409, 'sin_producto', `No hay un producto anual activo para los dominios .${ext} en el catálogo.`);
  }
  if (product.currency.toUpperCase() !== o.moneda) {
    throw new DominioTrasladadoError(409, 'moneda', `El producto está en ${product.currency.toUpperCase()} y esta cuenta factura en ${o.moneda}.`);
  }
  const yaConsta = () => negocioGet<{ id: string; estado: string; trasladado_at: number | null }>('SELECT id, estado, trasladado_at FROM registros_dominio WHERE dominio = ?', dominio);
  const existente = () => {
    const f = yaConsta();
    // Uno que se fue a otro proveedor y vuelve, a esta cuenta o a otra, sustituye al que se fue.
    if (f && f.estado !== 'fallido' && f.trasladado_at === null) throw new DominioTrasladadoError(409, 'dominio_existente', `${dominio} ya consta en Skyway.`);
    return f;
  };
  existente();

  let r: Awaited<ReturnType<typeof buscarEnRegistradores>>;
  try {
    r = await buscarEnRegistradores(dominio);
  } catch (e) {
    if (e instanceof RegistradorError) throw new DominioTrasladadoError(e.code === 'no_disponible' ? 400 : 502, `registrador_${e.code}`, e.message);
    throw e;
  }
  if (!r) throw new DominioTrasladadoError(409, 'no_trasladado', `${dominio} no está en las cuentas de Nubimio en los registradores. Completa antes el traslado.`);
  // Lo ha traído otra petición, no la de esta cuenta.
  if (o.referencia !== undefined && o.referencia !== r.referencia) {
    throw new DominioTrasladadoError(409, 'otra_peticion', `${dominio} está en el registrador, pero no por el traslado de esta cuenta. Comprueba de quién es antes de añadirlo.`);
  }
  if (!r.activo || !r.expiraMs) {
    throw new DominioTrasladadoError(409, 'traslado_en_curso', `El traslado de ${dominio} no ha terminado (estado: ${r.estado.slice(0, 40) || 'desconocido'}).`);
  }
  const expiraMs = r.expiraMs;
  const ahora = Date.now();
  // Un .es con 31 a 45 días no se renueva al trasladarlo: sin renovar, se le facturaría otra vez el año que ha pagado.
  if (expiraMs < ahora + SIN_RENOVAR_DIAS * DAY && pagoUnAnio(ws.id, dominio, ext)) {
    throw new DominioTrasladadoError(409, 'sin_renovar', `El cliente ya ha pagado un año de ${dominio} con el traslado y el registrador no lo ha renovado. Renuévalo antes de añadirlo.`);
  }
  // El que ha solicitado en el Área de clientes, lo añada la pasada periódica o una persona.
  const suyo = negocioGet<{ created_at: number; coste_cents: number }>("SELECT created_at, coste_cents FROM traslados_entrada WHERE workspace_id = ? AND dominio = ? AND estado = 'en_curso'", ws.id, dominio);
  // Solicitado con margen y gastado por el traslado: contratado desde aquel día, su factura sale hoy y no el año que viene.
  const contratado = suyo && expiraMs < ahora + MARGEN_CADUCIDAD_DIAS * DAY ? suyo.created_at : ahora;
  if (expiraMs < contratado + MARGEN_CADUCIDAD_DIAS * DAY || expiraMs < ahora + MINIMO_DIAS * DAY) {
    throw new DominioTrasladadoError(409, 'caducidad_proxima', `${dominio} caduca en ${MARGEN_CADUCIDAD_DIAS} días o menos. Cobra y renueva este año antes de añadirlo.`);
  }
  // El registrador cobró por trasladarlo (le quedaban 30 días o menos) y lo ha renovado: ese año lo paga el cliente.
  const anioCargado = !!suyo && suyo.coste_cents > 0 && expiraMs >= suyo.created_at + RENOVADO_DIAS * DAY;

  const { registrador } = r;
  const subscription = transaction(() => {
    // Otra petición puede haberlo añadido mientras contestaba el registrador.
    const previa = existente();
    if (previa) {
      // Un .es conserva su caducidad al trasladarse: la renovación sin hacer de quien lo tenía pasaría por la suya.
      negocioRun("DELETE FROM renovaciones_dominio WHERE dominio = ? AND estado <> 'hecha'", dominio);
      negocioRun('DELETE FROM registros_dominio WHERE id = ?', previa.id);
    }
    const registroId = newId('dom');
    // `ns_comprobado_at` puesto: sus servidores de nombres los eligió el cliente y no se tocan.
    negocioRun(
      `INSERT INTO registros_dominio (id, dominio, workspace_id, registrador, estado, moneda, referencia, expira_at, ns_comprobado_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'hecho', 'EUR', ?, ?, ?, ?, ?)`,
      registroId, dominio, ws.id, registrador, r.referencia, expiraMs, ahora, contratado, ahora,
    );
    retirarDeOtrasCuentas(dominio, ws.id);
    const sub = createSubscription({
      workspace_id: ws.id,
      product_id: product.id,
      service_id: null,
      qty: 1,
      unit_cents: o.unitCents ?? product.price_cents,
      currency: product.currency,
      interval: 'yearly',
      status: 'active',
      anchor_day: ws.billing_day,
      started_at: expiraMs,
      cancelled_at: null,
    });
    if (contratado !== ahora) negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', contratado, sub.id);
    if (anioCargado) {
      // En su propia factura y no en la del mes: podría salir pasado el plazo legal, y un impago cortaría la web.
      negocioRun("UPDATE traslados_entrada SET anio_sub_id = ? WHERE workspace_id = ? AND dominio = ? AND estado = 'en_curso'", sub.id, ws.id, dominio);
    }
    // El vínculo se deduce contando: si no cuadra, el dominio no se renovaría al cobrar.
    if (cuotaDelDominio(ws.id, dominio)?.id !== sub.id) {
      throw new DominioTrasladadoError(409, 'cuotas_sin_cuadrar', `La cuenta tiene cuotas de dominio .${ext} sin su dominio, o al revés. Revísalas antes de añadir ${dominio}.`);
    }
    if (!vincularCuotaDominio(ws.id, registroId, sub.id)) {
      throw new DominioTrasladadoError(409, 'cuotas_sin_cuadrar', 'No se ha podido vincular la cuota del dominio al registro.');
    }
    return sub;
  });
  return { dominio, registrador, expiraMs, subscription, product, anioCargado };
}
