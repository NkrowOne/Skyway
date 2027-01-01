/**
 * Quien escribe por WhatsApp sin tener cuenta: sobre todo, el negocio que
 * contesta a una propuesta. No es un cliente que tenga que dar su código: su
 * conversación la lleva una persona desde el primer mensaje y el bot no le
 * escribe nada.
 *
 * Un «no» se corta como en el correo (`captacionrespuestas.ts`): se registra la
 * baja y no se le contesta ni para confirmarlo. Aquí solo se decide; los mensajes
 * y los avisos son de `whatsapp.ts`.
 */
import { auditSystem } from './audit';
import { diceAlgoMas, esBaja, pideDerechosDeDatos, registrarBajaDe, RECLAMACION } from './captacionrespuestas';
import { getCaptacionOportunidad, listWorkspaces, marcarCaptacionRespondio, negocioAll } from './db';
import { safeParse } from './util';
import { normalizarTelefono } from './whatsappavisos';

export interface NegocioConPropuesta {
  slug: string;
  nombre: string;
}

/** Los negocios a los que se ha escrito con ese teléfono. Quien ya es cliente no está: le atiende el bot con su código. */
export function negociosDeNumero(waId: string): NegocioConPropuesta[] {
  const filas = negocioAll<{ slug: string; nombre: string; telefono: unknown; otros: unknown }>(
    `SELECT slug, nombre, json_extract(datos, '$.telefono') AS telefono, json_extract(datos, '$.auditoria.contenido.telefonos') AS otros
       FROM captacion_oportunidades
      WHERE json_valid(datos) AND estado <> 'aceptada' AND (presentada_at IS NOT NULL OR respondio_at IS NOT NULL)`,
  );
  const suyos = filas.filter((f) => {
    const otros = typeof f.otros === 'string' ? safeParse<unknown>(f.otros, []) : [];
    return [f.telefono, ...(Array.isArray(otros) ? otros : [])].some((t) => normalizarTelefono(t == null ? '' : String(t)) === waId);
  });
  if (suyos.length === 0 || listWorkspaces().some((w) => normalizarTelefono(w.contact_phone) === waId)) return [];
  return suyos.map(({ slug, nombre }) => ({ slug, nombre }));
}

export const nombreDeNegocio = (slug: string | null): string | null => (slug ? (getCaptacionOportunidad(slug)?.nombre ?? null) : null);

const llano = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ');

/** Habla de lo que se le ha enviado, aunque escriba desde un número que no consta. */
const HABLA_DE_PROPUESTA = new RegExp(
  [
    '(?:la|su|vuestra|tu|esta) (?:propuesta|maqueta)',
    '(?:he|hemos|acabo de|acabamos de) (?:recibido|recibir|visto|ver|leido|leer) (?:la|el|un|una|su|vuestr[oa]|tu) (?:propuesta|correo|e-?mail|mensaje|carta|maqueta)',
    // «He visto vuestra web» es quien llega desde nubimio.com; la de la propuesta es la que se le ha preparado o enviado.
    '(?:web|pagina) que (?:me|nos) (?:habeis|han|ha|has) (?:enviado|mandado|hecho|preparado|ensenado)',
    '(?:me|nos) (?:habeis|han|ha|has) escrito',
  ]
    .map((x) => `\\b(?:${x})\\b`)
    .join('|'),
);
/** Lo dice un cliente que todavía no ha dado su código. */
const DE_CLIENTE = /\b(?:facturas?|buzon(?:es)?|soy cliente|somos clientes|codigo)\b/;

/** Pide que no se le escriba. No es un simple «no», que puede contestar a una pregunta. */
export const pideQueNoSeLeEscriba = (texto: string): boolean => esBaja(null, { asunto: '', texto }, true);

/** Como lo dice un cliente que recibe avisos por WhatsApp, y no quien contesta a un correo. */
const NO_QUIERE_AVISOS = new RegExp(
  [
    'no (?:me|nos) (?:mande[ns]?|mandeis|envie[ns]?|envieis|pase[ns]?|paseis) (?:ningun[oa]? |mas |estos |esos |los )*(?:avisos?|mensajes|whatsapps?|notificaciones|recordatorios)',
    'no (?:quiero|queremos|deseo|deseamos) (?:recibir )?(?:ningun[oa]? |mas |estos |esos |los |vuestros )*(?:avisos?|mensajes|whatsapps?|notificaciones|recordatorios)',
    'no (?:quiero|queremos) que (?:me|nos) (?:avise[ns]?|aviseis|escriba[ns]?|escribais)',
    '(?:quita(?:d|r)?|saca(?:d|r)?|borra(?:d|r)?)(?:me|nos) de (?:los|estos|esos|vuestros) (?:avisos|mensajes|whatsapps|envios)',
    'derecho (?:de|a la) oposicion',
    '(?:me opongo|nos oponemos) a (?:que|recibir|estos|vuestros|los)',
  ]
    .map((x) => `\\b(?:${x})\\b`)
    .join('|'),
);

/** Un cliente retira su permiso para que se le escriba sin que pregunte antes. */
export const retiraElPermiso = (texto: string): boolean => pideQueNoSeLeEscriba(texto) || NO_QUIERE_AVISOS.test(llano(texto));

export type SinCuenta =
  /** Lo atiende el bot. */
  | { quien: 'bot' }
  /** Ha dicho que no: ya está de baja y no hay nada que contestar. */
  | { quien: 'nadie'; negocio: NegocioConPropuesta; nota: string }
  | { quien: 'persona'; negocio: NegocioConPropuesta | null; motivo: string; nota: string | null; /** La baja la tiene que registrar quien atiende. */ faltaBaja?: boolean };

/**
 * ¿Quién atiende un mensaje de un número sin cuenta? `respondida`: una persona ya
 * le ha escrito, y un «no» puede ser la respuesta a lo que se le preguntó.
 */
export function quienAtiende(waId: string, texto: string, o: { primeraVez: boolean; respondida: boolean; volvioAlBot: boolean }, ahora = Date.now()): SinCuenta {
  const correo = { asunto: '', texto, para: [] };
  const negocios = negociosDeNumero(waId);
  const negocio = negocios[0] ?? null;
  // Quien ha elegido volver al asistente le contesta a él: un «no» suelto no es una baja.
  const no = negocio ? negocios.some((n) => esBaja(n.slug, correo, o.respondida || o.volvioAlBot)) : esBaja(null, correo, !o.primeraVez);
  const reservado = pideDerechosDeDatos(correo) || RECLAMACION.test(llano(texto));

  if (negocio) {
    // Con el mismo teléfono en varios negocios (una gestoría, dos locales), el «no» de uno no da de baja a los demás.
    const faltaBaja = no && negocios.length > 1 && negocios.some((n) => !getCaptacionOportunidad(n.slug)?.no_contactar);
    let nota: string | null = null;
    for (const n of negocios) {
      if (marcarCaptacionRespondio(n.slug, ahora)) auditSystem('captacion_respondio', 'respuesta por WhatsApp', { type: 'captacion_oportunidad', id: n.slug });
      if (!no || faltaBaja || getCaptacionOportunidad(n.slug)?.no_contactar) continue;
      registrarBajaDe(n.slug, null);
      auditSystem('captacion_baja', 'pedida por WhatsApp', { type: 'captacion_baja', id: n.slug });
      nota = 'Baja registrada: no se le volverá a escribir.';
    }
    if (faltaBaja) {
      const motivo = `Solicita la baja y su número consta en varios negocios (${negocios.map((n) => n.nombre).join(', ')}): falta registrarla`;
      return { quien: 'persona', negocio: null, motivo, nota: null, faltaBaja };
    }
    if (no && !reservado && !texto.includes('?') && !diceAlgoMas(texto)) return { quien: 'nadie', negocio, nota: nota ?? 'Ya constaba su baja.' };
    if (o.volvioAlBot && !no && !reservado) return { quien: 'bot' };
    return { quien: 'persona', negocio, motivo: no ? 'Ha solicitado la baja y añade más información' : 'Responde a una propuesta', nota };
  }

  if (reservado) return { quien: 'persona', negocio: null, motivo: 'Consulta sobre sus datos o presenta una queja', nota: null };
  // Sin saber de qué negocio es, la baja la registra una persona.
  if (no) return { quien: 'persona', negocio: null, motivo: 'Rechaza la propuesta y no se reconoce su número: falta registrar la baja', nota: null, faltaBaja: true };
  const t = llano(texto);
  if (!o.volvioAlBot && HABLA_DE_PROPUESTA.test(t) && !DE_CLIENTE.test(t)) {
    return { quien: 'persona', negocio: null, motivo: 'Menciona una propuesta y no se reconoce su número', nota: null };
  }
  return { quien: 'bot' };
}
