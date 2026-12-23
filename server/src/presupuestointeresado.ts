/**
 * El presupuesto de un negocio que muestra interés o pregunta el precio va en la
 * primera respuesta (Eduardo, 22-12-2026). Aquí se prepara y se activa sin pasos intermedios:
 *
 * - Al leer una respuesta interesada, Skyway deja su presupuesto en borrador con
 *   el catálogo. Si falta algo en el catálogo, no hay presupuesto y lo hace una
 *   persona.
 * - La persona lo ve junto al texto sugerido y aprueba las dos cosas a la vez. Un
 *   borrador no se puede abrir con su enlace: se activa al enviar la respuesta, y
 *   solo si sigue siendo el que se ha visto (`huella`). Si el correo no sale, vuelve
 *   a borrador.
 * - Uno preparado aquí que nadie ha tocado se elimina cuando su respuesta se cierra
 *   sin enviarlo.
 */
import crypto from 'crypto';
import { auditSystem } from './audit';
import { CORREO_COMUN, contactoDe } from './captacionficha';
import { crearPresupuestoDeOportunidad, maquetas, ofertaDe, presupuestosPorSlug } from './captacioncircuito';
import { normalizarDominio } from './captacionbajas';
import { getCaptacionOportunidad, negocioAll } from './db';
import {
  QuoteError, QuoteRow, borradoresEnlazados, computeQuoteTotals, contenidoConDescuento, contentHash, deleteQuote, enlazaUnoRetirado, getQuoteSettings, linesWithAmounts, quotePublicUrl, registrarEnvio,
  totalsDetails, validezPropia,
} from './quotes';
import { EnvioRespuestaError } from './respuestamarca';

const DIA_MS = 86_400_000;
/** Quien figura en su historial. Distingue los de aquí de los que crea una persona o un agente. */
const ACTOR = 'sistema (respuesta de un interesado)';

/** El hueco que deja la IA donde va el enlace. */
const HUECO = /\[[^[\]\n]*presupuesto[^[\]\n]*\]/gi;
export const pidePresupuesto = (texto: string): boolean => texto.search(HUECO) >= 0;

/** Direcciones gratuitas y redes sociales: el negocio no tiene ahí un dominio que se pueda usar. */
const PLATAFORMAS =
  /(^|\.)(wixsite\.com|wordpress\.com|blogspot\.(com|es)|webnode\.es|jimdofree\.com|negocio\.site|business\.site|google\.com|facebook\.com|instagram\.com|linktr\.ee)$/;

/** ¿Tiene ya un dominio propio que sirva para su web y su correo? */
export function tieneDominio(web: string): boolean {
  const dominio = normalizarDominio(web);
  return dominio !== null && !PLATAFORMAS.test(dominio) && !CORREO_COMUN.test(dominio);
}

/** Deja preparado su presupuesto, si no lo tiene. Nunca lanza: sin él, la respuesta sigue esperando a una persona. */
export function prepararPresupuesto(slug: string): void {
  const o = getCaptacionOportunidad(slug);
  if (!o) return;
  const c = contactoDe(o);
  const dominio = tieneDominio(c.web) ? { dominioNuevo: false } : { dominioNuevo: true, extension: 'es' as const };
  try {
    const { quote, creado } = crearPresupuestoDeOportunidad(slug, { oferta: ofertaDe(c, maquetas(slug).has(slug)), buzones: 1, ...dominio }, ACTOR, null);
    if (creado) auditSystem('quote_created', `${quote.number} · oportunidad ${slug}`, { type: 'quote', id: quote.id });
  } catch (err) {
    console.warn(`[captación] no se ha podido preparar un presupuesto (${err instanceof QuoteError ? err.code : 'error interno'})`);
  }
}

/** Pone el enlace de su presupuesto en el hueco, esté enviado o por aprobar. En otro estado, el hueco se queda. */
export function conEnlace(texto: string, slug: string | null): string {
  if (!slug || !pidePresupuesto(texto)) return texto;
  const q = presupuestosPorSlug(slug).get(slug);
  const sirve = q?.status === 'sent' || (q?.status === 'draft' && getCaptacionOportunidad(slug)?.no_contactar !== 1);
  const enlace = q && sirve ? quotePublicUrl(q) : null;
  return texto.replace(HUECO, (hueco) => enlace ?? hueco);
}

/** Todo lo que verá el cliente: el contenido (con el descuento que le toque) y hasta cuándo vale. */
function loQueVera(q: QuoteRow) {
  const contenido = contenidoConDescuento(q);
  const { validDays } = getQuoteSettings();
  const propia = validezPropia(q, Date.now());
  const huella = crypto.createHash('sha256').update(`${contentHash(contenido)}|${propia ?? `${validDays} días`}`).digest('hex');
  return { contenido, validoHasta: propia ?? Date.now() + validDays * DIA_MS, huella };
}

/** Lo que se aprueba con la respuesta: el presupuesto en borrador que lleva su texto, sin callar nada de él. */
export function presupuestoPorAprobar(texto: string, slug: string | null) {
  const [q, otro] = borradoresEnlazados(texto);
  if (!q || otro || !slug || q.propuesta_slug !== slug) return null;
  const { contenido: c, validoHasta, huella } = loQueVera(q);
  return {
    id: q.id,
    numero: q.number,
    titulo: c.title,
    cliente: c.customerName,
    correo: c.email,
    introduccion: c.intro,
    lineas: linesWithAmounts(c.lines).map((l) => ({ concepto: l.label, detalle: l.description ?? '', cantidad: l.qty, importeCents: l.amountCents, periodo: l.period, condicion: l.condition ?? null })),
    moneda: c.currency,
    descuentoPct: c.discountPct,
    totales: totalsDetails(computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number), c.currency, c.depositPct),
    validoHasta,
    condiciones: c.terms,
    huella,
  };
}

/**
 * Activa el presupuesto que lleva la respuesta, justo antes de enviarla. Comprueba y
 * activa sin esperas en medio: nadie puede cambiarlo entre las dos cosas. Lanza si no
 * es el que se ha visto. Devuelve cómo estaba, para `anularPrimerEnvio`.
 */
export function activarPresupuesto(texto: string, slug: string | null, { huella, deBaja, actor }: { huella?: string; deBaja: boolean; actor: string }): QuoteRow | null {
  // Eliminado o cancelado en otra ventana mientras se revisaba la respuesta.
  if (enlazaUnoRetirado(texto)) {
    throw new EnvioRespuestaError('presupuesto_retirado', 'El presupuesto enlazado en el texto se ha eliminado o cancelado, y su enlace no funciona. Quita el enlace o abre la respuesta de nuevo.');
  }
  const [q, otro] = borradoresEnlazados(texto);
  if (!q) return null;
  if (deBaja) throw new EnvioRespuestaError('presupuesto_baja', 'El negocio está de baja y no se le envían presupuestos. Quita el enlace de la respuesta.');
  if (!huella || otro || !slug || q.propuesta_slug !== slug) {
    throw new EnvioRespuestaError('presupuesto_sin_aprobar', 'El texto enlaza un presupuesto en borrador, y el cliente no podría abrirlo. Revisa y envía antes ese presupuesto.');
  }
  if (huella !== loQueVera(q).huella) throw new EnvioRespuestaError('presupuesto_cambiado', 'El presupuesto ha cambiado desde que se abrió la respuesta. Revísalo de nuevo.');
  try {
    registrarEnvio(q, {}, actor);
  } catch (err) {
    if (err instanceof QuoteError) throw new EnvioRespuestaError('presupuesto', `El presupuesto no se puede enviar. ${err.message}`);
    throw err;
  }
  return q;
}

/** Los que ha creado este módulo y nadie ha cambiado ni enviado: van con su respuesta y no son un borrador olvidado. */
export const SIN_TOCAR = `status = 'draft' AND version = 0 AND updated_at = created_at
  AND EXISTS (SELECT 1 FROM quote_events e WHERE e.quote_id = quotes.id AND e.type = 'created' AND e.actor = '${ACTOR}')`;

/** Elimina los que ya no esperan ninguna respuesta. */
export function retirarPresupuestosSinUsar(): void {
  const filas = negocioAll<QuoteRow>(
    `SELECT * FROM quotes WHERE ${SIN_TOCAR}
        AND NOT EXISTS (SELECT 1 FROM captacion_respuestas r WHERE r.slug = quotes.propuesta_slug AND r.atendida_at IS NULL)`,
  );
  for (const q of filas) deleteQuote(q);
}
