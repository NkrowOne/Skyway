/**
 * Lo que se resuelve en el panel de Nubimio y no aquí: los mensajes de los
 * buzones y el envío de propuestas. En Skyway solo están sus ajustes, así que el
 * enlace interno llevaría a una pantalla donde no se puede contestar.
 *
 * Va aparte de `enlace`, que no cambia: la web de Nubimio lo convierte ya en su
 * propia página (`enlaceDePanel`) y sin panel de Nubimio sigue siendo el destino.
 */
import { portalPublicUrl } from './brandmail';
import { countActiveGestionKeys } from './db';

const ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Dirección del panel de Nubimio (`<web>/panel`) si ya se puede abrir: hay
 * dirección de la web y al menos una clave de gestión activa. null si falta algo.
 */
export function panelDeNubimio(): string | null {
  const base = portalPublicUrl();
  return base && countActiveGestionKeys() > 0 ? `${base}/panel` : null;
}

/** Allí, los mensajes de los clientes y los del buzón general comparten apartado. */
const apartadoDe = (uso?: string) => (uso === 'soporte' || uso === 'clientes' ? 'soporte' : 'negocios');

/** La página del panel de Nubimio donde se resuelve, sin la dirección de la web; null si se resuelve en Skyway. */
function rutaEnNubimio(tipo: string, enlace: string, clave: string | null): string | null {
  const q = new URL(enlace, 'http://skyway.invalid').searchParams;
  const mensajes = (ver: string | null, clase: string | null) => {
    const p = new URLSearchParams();
    if (ver === 'soporte') p.set('ver', 'soporte');
    if (clase === 'automaticas') p.set('clase', 'automaticas');
    return `/captacion/respuestas${p.size > 0 ? `?${p}` : ''}`;
  };
  switch (tipo) {
    case 'respuesta_por_aprobar': {
      const id = q.get('respuesta') ?? '';
      return ID.test(id) ? `/captacion/respuestas/${id}` : mensajes(null, null);
    }
    case 'respuestas_sin_atender':
      return mensajes(q.get('ver'), q.get('clase'));
    case 'captacion_respuesta': {
      // Lo que llega al buzón de envío no está en ese panel: se lee en el correo web.
      const uso = /^captacion:respuesta:([a-z]+):/.exec(clave ?? '')?.[1];
      return uso ? mensajes(apartadoDe(uso), null) : null;
    }
    case 'captacion_automaticos':
      return mensajes(apartadoDe(clave?.split(':').pop()), 'automaticas');
    case 'captacion_rebote':
    case 'envio_comercial':
      return '/captacion/envio';
    default:
      return null;
  }
}

/** Dirección completa en el panel de Nubimio. `tipo` es el de «Pendiente» o el de la alerta. */
export function enNubimio(tipo: string, enlace: string | null, clave: string | null = null): string | null {
  const ruta = enlace && rutaEnNubimio(tipo, enlace, clave);
  const panel = ruta ? panelDeNubimio() : null;
  return panel ? `${panel}${ruta}` : null;
}
