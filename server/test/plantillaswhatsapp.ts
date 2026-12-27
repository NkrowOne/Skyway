import { PLANTILLAS_MENSAJE, guardarEstadoPlantillas } from '../src/whatsappplantillas';

/** Lo que Meta tiene aprobado como de servicio; de fábrica, todo. Hay que llamarla con la base abierta. */
export function plantillasAprobadas(nombres = ['respuesta_nubimio', 'nubimio_alerta_cuenta', ...Object.values(PLANTILLAS_MENSAJE).map((p) => p.nombre as string)]): void {
  guardarEstadoPlantillas({ revisado: Date.now(), utiles: nombres, creadas: [], fallos: {} });
}
