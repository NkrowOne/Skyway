/**
 * El buzón desde el que salen las propuestas (hola@web…): aquí vuelven los
 * correos que no se han podido entregar. Un solo rebote definitivo detiene los
 * envíos del día (norma de Ventas), y la orden de envío lo pregunta por
 * `GET /api/captacion/rebotes`.
 *
 * - Mismo buzón y mismas reglas que las respuestas (`captacionrespuestas.ts`):
 *   solo lectura, con la contraseña de aplicación que crea Skyway, y sin guardar
 *   el texto ni las direcciones. Queda de qué negocio es y si es definitivo.
 * - Va aparte de los otros dos buzones: las respuestas a una propuesta llegan a
 *   otra dirección y aquí no se contesta.
 * - Ante la duda, es un rebote definitivo: parar de más un día no perjudica;
 *   seguir enviando a direcciones que no existen, sí.
 */
import { auditSystem } from './audit';
import { normalizarCorreo } from './captacionbajas';
import { Correo, ajuste, anotarLectura, correosDesde, diceAlgoMas, oportunidadDe, pideBaja, registrarBajaDe } from './captacionrespuestas';
import { direccionesDe, tipoDeEntrega } from './correosdevueltos';
import { getCaptacionOportunidad, insertAlert, marcarCaptacionRespondio, negocioAll, negocioGet, negocioRun } from './db';
import { vigilarCorreo } from './enviocomercialparadas';
import { id as newId } from './util';

const DIA_MS = 86_400_000;
const PRIMERA_LECTURA_MS = 30 * DIA_MS;
/** Lo que se vuelve a mirar por si un correo entró mientras se leía. */
const SOLAPE_MS = 10 * 60_000;
/** Un rebote puede llegar antes de que quien envía apunte la hora del envío, y los relojes no son el mismo. */
const MARGEN_MS = 5 * 60_000;

/** El aviso de que una persona ha escrito a este buzón. Mientras sigue abierto, nadie lo ha leído. */
export const AVISO_PERSONA = 'captacion:envio:persona:';

export type TipoCorreoEnvio = 'rebote' | 'retraso' | 'baja' | 'persona' | 'automatica';

/** El negocio al que iba: el único cuya dirección aparece en el aviso. */
function negocioDelAviso(c: Pick<Correo, 'asunto' | 'texto'>, buzon: string): string | null {
  const direcciones = direccionesDe(c);
  direcciones.delete(buzon);
  const slugs = new Set([...direcciones].map(oportunidadDe).filter((s) => s !== null));
  return slugs.size === 1 ? [...slugs][0] : null;
}

function avisar(tipo: 'rebote' | 'persona', slug: string | null): void {
  const nombre = slug ? getCaptacionOportunidad(slug)?.nombre : null;
  const de = nombre ? ` (${nombre})` : '';
  // Sin el texto ni la dirección: el aviso sale por canales de fuera.
  insertAlert({
    severity: tipo === 'rebote' ? 'warning' : 'info',
    type: tipo === 'rebote' ? 'captacion_rebote' : 'captacion_respuesta',
    title: tipo === 'rebote' ? `Correo de propuesta devuelto${de}` : `Mensaje en el buzón de envío de propuestas${de}`,
    message:
      tipo === 'rebote'
        ? 'No se ha podido entregar. Hoy no sale ninguna propuesta más hasta conocer la causa y revisar las direcciones que faltan.'
        : 'Las respuestas llegan a otro buzón y este no aparece en el panel de Nubimio. Hay que leerlo en el correo web y cerrar después este aviso: hasta entonces no sale ningún correo a negocios.',
    dedupe_key: `${tipo === 'rebote' ? 'captacion:envio:rebote:' : AVISO_PERSONA}${slug ?? '-'}`,
  });
}

/** Clasifica un correo y lo apunta una sola vez. */
function tratar(c: Correo, buzon: string): void {
  if (c.de === buzon || negocioGet('SELECT 1 AS n FROM captacion_envio WHERE jmap_id = ?', c.id)) return;
  // Antes de apuntarlo: si el proceso se corta aquí, la pasada siguiente lo mira otra vez.
  vigilarCorreo('envio', c, true);
  let tipo: TipoCorreoEnvio = tipoDeEntrega(c) ?? (c.automatico ? 'automatica' : 'persona');
  const de = normalizarCorreo(c.de);
  const slug = tipo === 'rebote' || tipo === 'retraso' ? negocioDelAviso(c, buzon) : tipo === 'persona' && de ? oportunidadDe(de) : null;
  if (tipo === 'persona' && de && pideBaja(c.asunto, c.texto)) {
    tipo = 'baja';
    registrarBajaDe(slug, de);
    auditSystem('captacion_baja', `pedida por correo al buzón de envío${c.autenticado ? '' : ' (remitente sin comprobar)'}`, { type: 'captacion_baja', id: slug ?? '-' });
  } else if (tipo === 'persona' && slug && marcarCaptacionRespondio(slug, c.recibidaAt)) {
    auditSystem('captacion_respondio', 'respuesta por correo al buzón de envío', { type: 'captacion_oportunidad', id: slug });
  }
  negocioRun(
    'INSERT OR IGNORE INTO captacion_envio (id, jmap_id, tipo, slug, recibida_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    newId('cen'),
    c.id,
    tipo,
    slug,
    c.recibidaAt,
    Date.now(),
  );
  // Una baja de quien no se sabe qué negocio es: el negocio al que se escribió sigue sin estar de baja.
  // Y la que dice algo más puede ser una queja: este buzón no lo lee la IA.
  if (tipo === 'rebote' || tipo === 'persona' || (tipo === 'baja' && (!slug || diceAlgoMas(c.texto)))) avisar(tipo === 'rebote' ? 'rebote' : 'persona', slug);
}

async function leerEnvio(now: number): Promise<void> {
  const a = ajuste('envio');
  if (!a) return;
  try {
    const correos = await correosDesde(a, a.hasta ? a.hasta - SOLAPE_MS : now - PRIMERA_LECTURA_MS);
    for (const c of correos) tratar(c, a.buzon.toLowerCase());
    anotarLectura('envio', a.appPasswordId, { hasta: correos.at(-1)?.recibidaAt ?? a.hasta, leidoAt: now, error: null });
  } catch (err) {
    anotarLectura('envio', a.appPasswordId, { error: ((err as Error)?.message || 'Error desconocido.').slice(0, 300) });
  }
}

let cola: Promise<void> = Promise.resolve();

/**
 * Lee lo nuevo del buzón de envío. Nunca lanza. Una lectura pedida mientras hay
 * otra en marcha espera y lee de nuevo: quien pregunta necesita lo que ha
 * llegado hasta ahora, no hasta que empezó la anterior.
 */
export function rebotesTick(now?: number): Promise<void> {
  cola = cola.then(() => leerEnvio(now ?? Date.now()));
  return cola;
}

/** Lo que se ha devuelto desde `desde`. `leidoAt` en null, o un error: no se sabe si ha vuelto alguno. */
export function rebotesDesde(desde: number) {
  const a = ajuste('envio');
  const filas = negocioAll<{ tipo: 'rebote' | 'retraso'; slug: string | null; recibida_at: number }>(
    "SELECT tipo, slug, recibida_at FROM captacion_envio WHERE tipo IN ('rebote', 'retraso') AND recibida_at >= ? ORDER BY recibida_at ASC LIMIT 200",
    desde - MARGEN_MS,
  );
  const vista = (tipo: 'rebote' | 'retraso') => filas.filter((f) => f.tipo === tipo).map((f) => ({ slug: f.slug, recibidaAt: f.recibida_at }));
  return { buzon: { leidoAt: a?.leidoAt ?? null, error: a?.error ?? null }, rebotes: vista('rebote'), retrasos: vista('retraso') };
}
