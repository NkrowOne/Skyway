/**
 * Correo de primeros pasos: un único mensaje, siete días después de publicar,
 * con cómo configurar el buzón, cómo pedir un cambio y la guía del Área de
 * clientes. Aquí solo se escribe el texto; cuándo se envía lo decide el alta
 * automática (`altaweb.ts`), con su `enviar()`, que añade el saludo, la
 * dirección de respuesta y la clave que impide enviarlo dos veces.
 *
 * Condiciones de Legal: es un correo de servicio y solo habla de lo contratado.
 * Sin ofertas, precios de otros servicios, peticiones de reseña ni enlaces de
 * seguimiento. Quien lo envía comprueba antes que la cuenta no está suspendida,
 * no ha pedido la baja y no ha pedido dejar de recibirlo.
 */

/** Días desde la publicación hasta este correo. */
export const DIAS_PRIMEROS_PASOS = 7;

export interface DatosPrimerosPasos {
  /** Con web publicada, o solo correo profesional. */
  conWeb: boolean;
  /** Con tienda online. */
  conTienda?: boolean;
  dominio: string;
  /** Buzones que todavía no se han configurado: sin ninguno, el correo no habla de configurarlos. */
  buzonesPendientes: string[];
  /** URL pública de la web de Nubimio (`portalPublicUrl()`); sin ella, el correo va sin botón. */
  areaUrl: string | null;
}

export function correoPrimerosPasos(d: DatosPrimerosPasos) {
  const pendientes = d.buzonesPendientes.length;
  const varios = pendientes > 1;
  const servicio = d.conTienda ? 'tu tienda y tu correo' : d.conWeb ? 'tu web y tu correo' : 'tu correo';
  // Con el correo ya configurado no quedan pasos: el mensaje solo trata de cambios y ayuda.
  const titulo = pendientes > 0 ? `Primeros pasos con ${servicio}` : `Ayuda y cambios en ${servicio}`;
  const activo = d.conTienda ? 'Tu tienda y tu correo llevan una semana activos' : d.conWeb ? 'Tu web y tu correo llevan una semana activos' : 'Tu correo lleva una semana activo';
  return {
    subject: titulo,
    label: 'Bienvenida',
    preheader: pendientes > 0 ? 'Cómo configurar tu correo y solicitar un cambio.' : 'Cómo solicitar un cambio o consultar una duda.',
    heading: titulo,
    paragraphs: [
      pendientes > 0 ? `${activo}. Estos son los primeros pasos.` : d.conWeb || d.conTienda ? `${activo}, y el correo ya está configurado.` : `${activo} y ya está configurado.`,
      pendientes > 0
        ? `**Configurar ${varios ? 'los buzones' : 'el buzón'}**\nAccede al Área de clientes, abre «Correo» y crea ${varios ? 'un enlace de configuración para cada buzón' : 'el enlace de configuración'}. Abre ${varios ? 'cada enlace' : 'ese enlace'} en el móvil o en el ordenador en el que quieras utilizar el correo y sigue los pasos.`
        : '',
      d.conTienda
        ? '**Utilizar la tienda**\nLos productos, los envíos y los cobros se gestionan en «Mi tienda», con el correo y la contraseña que creaste. Si tienes una duda, responde a este correo o escribe desde «Ayuda», en el Área de clientes.'
        : d.conWeb
        ? '**Solicitar un cambio**\nResponde a este correo o escribe desde «Ayuda», en el Área de clientes. Indica la página, el texto actual y el texto nuevo. Si el cambio tiene un coste adicional, te confirmaremos el importe antes de empezar.'
        : '**Solicitar un cambio**\nResponde a este correo o escribe desde «Ayuda», en el Área de clientes. Indica el buzón y el cambio que necesitas. Si tiene un coste adicional, te confirmaremos el importe antes de empezar.',
      d.areaUrl ? 'La guía de primeros pasos está en el Área de clientes, con más detalle sobre tu correo, los cambios y las facturas.' : '',
    ],
    details: [
      d.conTienda ? { label: 'Tienda', value: d.dominio } : d.conWeb ? { label: 'Web', value: d.dominio } : { label: 'Dominio', value: d.dominio },
      ...(pendientes > 0 ? [{ label: varios ? 'Buzones sin configurar' : 'Buzón sin configurar', value: d.buzonesPendientes.join(', ') }] : []),
    ],
    action: d.areaUrl ? { label: 'Ver la guía', url: `${d.areaUrl}/clientes/primeros-pasos` } : undefined,
  };
}
