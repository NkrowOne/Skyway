/**
 * Lo que enseña el panel de Nubimio de cada respuesta de un negocio o un
 * cliente: la lista, lo que se le propuso y el texto que se le sugiere enviar.
 *
 * El texto es siempre una propuesta: lo aprueba una persona y lo envía
 * `respuestasenvio.ts`. Solo lo ve una persona con su sesión.
 */
import { contactoDe } from './captacionficha';
import { maquetas, presupuestosPorSlug, urlMaqueta } from './captacioncircuito';
import { FilaRespuesta, USOS_BUZON, VistaSegura, remitentesDe, vistaSegura, type Correo } from './captacionrespuestas';
import { getCaptacionOportunidad, negocioAll } from './db';
import { quotePublicUrl } from './quotes';
import { getRemitente } from './remitente';
import { CON_INTERES, textoInicial, type Categoria } from './respuestasia';

const DIAS_CERRADAS = 30;
const DIA_MS = 86_400_000;
const LIMITE = 400;
const LIMITE_OTRAS = 10;

/** Un negocio que sigue la conversación: con lo demás no se le escribe (norma de los correos a negocios, 22-12-2026). */
export const muestraInteres = (f: Pick<FilaRespuesta, 'uso' | 'tipo' | 'categoria'>): boolean =>
  f.uso === 'captacion' && f.tipo !== 'baja' && CON_INTERES.has(f.categoria as Categoria);

/** Las que esperan algo, de cualquier fecha, y las cerradas de los últimos 30 días. Las pendientes, primero: el tope nunca las deja fuera. */
export function respuestasDelPanel(ahora = Date.now()): FilaRespuesta[] {
  return negocioAll<FilaRespuesta>(
    'SELECT * FROM captacion_respuestas WHERE atendida_at IS NULL OR recibida_at >= ? ORDER BY atendida_at IS NOT NULL, recibida_at DESC LIMIT ?',
    ahora - DIAS_CERRADAS * DIA_MS,
    LIMITE,
  );
}

export type VistaPanel = VistaSegura & { negocio: string | null };
export const vistaDelPanel = (f: FilaRespuesta): VistaPanel => ({ ...vistaSegura(f), negocio: f.slug ? (getCaptacionOportunidad(f.slug)?.nombre ?? null) : null });

/**
 * La lista. Lo que no es de un negocio conocido lleva la dirección de quien escribe: sin ella, las
 * filas de soporte no se distinguen. No se guarda; si el buzón no responde, la lista sale sin ella.
 */
export async function listaDelPanel(filas: readonly FilaRespuesta[]): Promise<(VistaPanel & { de: string | null })[]> {
  const sinNegocio = filas.filter((f) => !f.slug);
  const leidos = await Promise.all(USOS_BUZON.map((uso) => remitentesDe(uso, sinNegocio).catch(() => new Map<string, string>())));
  return filas.map((f) => ({ ...vistaDelPanel(f), de: leidos.map((m) => m.get(f.id)).find(Boolean) ?? null }));
}

/** Las demás respuestas del mismo negocio, de la más reciente a la más antigua. */
export function otrasDelNegocio(f: Pick<FilaRespuesta, 'id' | 'slug'>): FilaRespuesta[] {
  if (!f.slug) return [];
  return negocioAll<FilaRespuesta>('SELECT * FROM captacion_respuestas WHERE slug = ? AND id <> ? ORDER BY recibida_at DESC LIMIT ?', f.slug, f.id, LIMITE_OTRAS);
}

export interface PropuestaDelNegocio {
  sector: string;
  zona: string;
  web: string;
  maquetaUrl: string | null;
  presentadaAt: number | null;
  noContactar: boolean;
  quote: { id: string; number: string; status: string } | null;
}

/** Lo que se le ofreció y su presupuesto: lo que hace falta tener delante para contestar. */
export function propuestaDe(slug: string | null): PropuestaDelNegocio | null {
  const o = slug ? getCaptacionOportunidad(slug) : undefined;
  if (!o) return null;
  const c = contactoDe(o);
  const q = presupuestosPorSlug(o.slug).get(o.slug);
  return {
    sector: c.sector,
    zona: c.zona,
    web: c.web,
    maquetaUrl: urlMaqueta(maquetas(o.slug).get(o.slug)),
    presentadaAt: o.presentada_at,
    noContactar: o.no_contactar === 1,
    quote: q ? { id: q.id, number: q.number, status: q.status } : null,
  };
}

/** El enlace público de su presupuesto, solo si el cliente ya lo puede ver. */
function enlaceDelPresupuesto(slug: string | null): string | null {
  const q = slug ? presupuestosPorSlug(slug).get(slug) : undefined;
  return q?.status === 'sent' ? quotePublicUrl(q) : null;
}

/** Nombre y primer apellido de quien firma. Una empresa o un dato incompleto no firma como una persona. */
export function firmante(): string | null {
  const partes = getRemitente().titular.trim().split(/\s+/);
  return partes.length >= 2 && partes.every((p) => /^\p{Lu}[\p{L}'’-]*$/u.test(p)) ? partes.slice(0, 2).join(' ') : null;
}

const FIRMA_EQUIPO = 'Un saludo,\nEl equipo de Nubimio';

/**
 * El texto que se propone. A quien muestra interés se le añade el enlace de su
 * presupuesto, si ya está enviado, y firma el titular (Eduardo, 22-12-2026). Sin
 * presupuesto queda el corchete, y con un corchete no se puede enviar.
 */
export function textoSugerido(f: FilaRespuesta, c?: Correo): string {
  const texto = textoInicial(f, c);
  if (!muestraInteres(f)) return texto;
  const enlace = enlaceDelPresupuesto(f.slug);
  const nombre = firmante();
  return texto
    .replace(/\[[^\]\n]*presupuesto[^\]\n]*\]/gi, (hueco) => enlace ?? hueco)
    .replace(FIRMA_EQUIPO, () => (nombre ? `¡Un saludo!\n${nombre}\nNubimio` : FIRMA_EQUIPO));
}
