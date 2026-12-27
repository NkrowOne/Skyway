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
 * Legal). Lo único que cambia es `{{1}}`, el código de la cuenta del cliente.
 */
export const PLANTILLAS_MENSAJE = {
  novedades: { titulo: 'Novedades de una consulta', nombre: 'nubimio_consulta', texto: 'Cuenta {{1}} de Nubimio: hemos revisado la consulta que enviaste. Responde a este mensaje y te indicamos el resultado.' },
  falta_dato: { titulo: 'Falta un dato', nombre: 'nubimio_falta_dato', texto: 'Cuenta {{1}} de Nubimio: necesitamos un dato para continuar con la solicitud que enviaste. Responde a este mensaje y te indicamos cuál es.' },
  trabajo_terminado: { titulo: 'Trabajo terminado', nombre: 'nubimio_cambio_terminado', texto: 'Cuenta {{1}} de Nubimio: hemos terminado el cambio que solicitaste. Revísalo e indícanos en este chat si todo es correcto.' },
} as const;
export type PlantillaMensaje = keyof typeof PLANTILLAS_MENSAJE;
export const CLAVES_PLANTILLA = Object.keys(PLANTILLAS_MENSAJE) as [PlantillaMensaje, ...PlantillaMensaje[]];

export const textoPlantilla = (clave: PlantillaMensaje, cuenta: string): string => PLANTILLAS_MENSAJE[clave].texto.replace('{{1}}', cuenta);

const AJUSTE = 'whatsapp_plantillas';
interface Estado {
  /** Última lectura en Meta. */
  revisado: number;
  /** Aprobadas y de servicio. */
  utiles: string[];
  /** Las que Skyway ya ha enviado a revisión, con su cuenta de Meta. */
  creadas: string[];
}
export const estadoPlantillas = (): Estado => ({ revisado: 0, utiles: [], creadas: [], ...safeParse<Partial<Estado>>(getSetting(AJUSTE), {}) });
export const guardarEstadoPlantillas = (e: Estado): void => setSetting(AJUSTE, JSON.stringify(e));
export const plantillaUtil = (nombre: string): boolean => estadoPlantillas().utiles.includes(nombre);
