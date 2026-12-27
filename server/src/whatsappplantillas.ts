/**
 * Lo que se envía a un cliente que no ha escrito en 24 horas. Meta solo admite
 * entonces una plantilla suya aprobada, y cobra más por las que considera publicidad:
 * Skyway solo utiliza las que hoy son de servicio (`plantillaUtil`). Si no se sabe,
 * no se envía.
 */
import { getSetting, setSetting } from './db';
import { safeParse } from './util';

/**
 * Lista cerrada: son avisos de un servicio, sin ofertas (condición de Meta y de
 * Legal). Lo único que cambia es `{{1}}`, el nombre del negocio. Nunca su código: con el
 * teléfono de la ficha basta para vincular la cuenta, y ese número puede haber cambiado de manos.
 */
export const PLANTILLAS_MENSAJE = {
  novedades: { titulo: 'Novedades de una consulta', nombre: 'nubimio_consulta', texto: 'Cuenta de {{1}} en Nubimio: hemos revisado la consulta que enviaste. Responde a este mensaje y te indicaremos el resultado.' },
  falta_dato: { titulo: 'Falta un dato', nombre: 'nubimio_falta_dato', texto: 'Cuenta de {{1}} en Nubimio: necesitamos un dato para continuar con la solicitud que enviaste. Responde a este mensaje y te indicaremos cuál es.' },
  trabajo_terminado: { titulo: 'Trabajo terminado', nombre: 'nubimio_cambio_terminado', texto: 'Cuenta de {{1}} en Nubimio: hemos terminado el cambio que solicitaste. Revísalo y confirma en este chat si todo es correcto.' },
} as const;
export type PlantillaMensaje = keyof typeof PLANTILLAS_MENSAJE;
export const CLAVES_PLANTILLA = Object.keys(PLANTILLAS_MENSAJE) as [PlantillaMensaje, ...PlantillaMensaje[]];

/** El negocio va en una línea, como lo admite Meta. */
export const textoPlantilla = (clave: PlantillaMensaje, negocio: string): string => PLANTILLAS_MENSAJE[clave].texto.replace('{{1}}', () => negocio.replace(/\s+/g, ' ').trim().slice(0, 80));

/** Qué plantilla es un texto ya guardado y con qué negocio, aunque su nombre haya cambiado después. */
export function plantillaDeTexto(texto: string): { nombre: string; negocio: string } | null {
  for (const clave of CLAVES_PLANTILLA) {
    const [antes, despues] = PLANTILLAS_MENSAJE[clave].texto.split('{{1}}');
    if (texto.length > antes.length + despues.length && texto.startsWith(antes) && texto.endsWith(despues)) {
      return { nombre: PLANTILLAS_MENSAJE[clave].nombre, negocio: texto.slice(antes.length, texto.length - despues.length) };
    }
  }
  return null;
}

const AJUSTE = 'whatsapp_plantillas';
interface Estado {
  /** Última revisión de cada hora (`vigilarPlantillas`). */
  revisado: number;
  /** Aprobadas y de servicio. */
  utiles: string[];
  /** Las que Skyway ya ha enviado a revisión, con su cuenta de Meta. */
  creadas: string[];
  /** Las que Meta no ha admitido al crearlas, con el código de su error. */
  fallos: Record<string, number | null>;
}
export const estadoPlantillas = (): Estado => ({ revisado: 0, utiles: [], creadas: [], fallos: {}, ...safeParse<Partial<Estado>>(getSetting(AJUSTE), {}) });
export const guardarEstadoPlantillas = (e: Estado): void => setSetting(AJUSTE, JSON.stringify(e));
export const plantillaUtil = (nombre: string): boolean => estadoPlantillas().utiles.includes(nombre);
/** Cómo empieza, en SQL, lo que hoy puede salir con una plantilla de cliente. */
export const patronesUtiles = (): string[] => CLAVES_PLANTILLA.filter((c) => plantillaUtil(PLANTILLAS_MENSAJE[c].nombre)).map((c) => PLANTILLAS_MENSAJE[c].texto.replace('{{1}}', '%'));
