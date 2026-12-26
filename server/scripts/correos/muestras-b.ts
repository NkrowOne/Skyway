/**
 * Muestras de los correos del lote B (altas web, impago, activaciones,
 * renovaciones, resumen diario, correos de prueba y factura) para el script de
 * capturas que revisa Diseño. `msg` es el correo tal como lo monta hoy el
 * código; `antes`, opcional, como estaba en origin/main, con los mismos datos de ejemplo.
 * Todos los datos son ficticios.
 */
import type { BrandMail } from '../../src/brandmail';
import { correoPrimerosPasos } from '../../src/correobienvenida';
import { respuestaDeMarca } from '../../src/respuestamarca';

type Antes = {
  heading: string;
  paragraphs: string[];
  details?: { label: string; value: string }[];
  action?: { label: string; url: string };
  footnote?: string;
};

/** El correo real con el saludo y la referencia que añade el alta al enviarlo. */
function primerosPasos(conWeb: boolean, buzonesPendientes: string[]) {
  const c = correoPrimerosPasos({ conWeb, dominio: 'clinica-ejemplo.es', buzonesPendientes, areaUrl: 'https://nubimio.com' });
  return { ...c, kind: 'alta_web', subject: `${c.subject} [ALTA-7KQ2]`, paragraphs: ['Hola, Laura Martín:', ...c.paragraphs] };
}

export const MUESTRAS: { id: string; titulo: string; antes?: Antes; msg: Omit<BrandMail, 'to' | 'subject'> & { subject: string } }[] = [
  // ---------------------------------------------------------------- altaweb.ts
  {
    id: 'alta-web-atencion-aviso',
    titulo: 'Alta web detenida (aviso a la administración)',
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'Alta de Clínica Dental Ejemplo: necesita revisión',
      label: 'Alta web',
      preheader: 'Un alta automática de web se ha detenido y necesita revisión.',
      heading: 'Un alta web necesita revisión',
      paragraphs: ['El alta automática de la web se ha detenido y no continuará automáticamente. Revisa el motivo, corrígelo y pulsa «Reintentar» en «Altas web» del panel.'],
      details: [
        { label: 'Negocio', value: 'Clínica Dental Ejemplo' },
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'Estado anterior', value: 'Registrando el dominio' },
        { label: 'Motivo', value: 'El registrador ha rechazado la compra del dominio.' },
      ],
    },
  },
  {
    id: 'traslado-comprobando',
    titulo: 'Traslado de un .es solicitado (cliente)',
    msg: {
      kind: 'domain_transfer_waiting',
      subject: 'Estamos comprobando el código de clinica-ejemplo.es',
      label: 'Dominio',
      preheader: 'Puede tardar varias horas. No tienes que hacer nada.',
      heading: 'Hemos solicitado el traslado',
      paragraphs: [
        'Hola, Laura Martín:',
        'Estamos comprobando el código de clinica-ejemplo.es. **Puede tardar varias horas y no tienes que hacer nada.** Tu web y tu correo siguen funcionando igual.',
        'Cuando se acepte, Dominios.es te enviará un correo para que confirmes el traslado. Te escribiremos también, con los pasos.',
        'Por el traslado no se paga nada. La cuota anual empieza en la fecha de caducidad y su factura se emite 30 días antes. Si el traslado no se completa, no se cobra.',
        'El dominio se renueva cada año. Puedes darte de baja antes de cada renovación, sin coste, desde «Servicios → Gestionar contrato y servicios», en tu Área de clientes.',
        'Al solicitarlo has aceptado las condiciones de dominios, versión 1.2: https://nubimio.com/condiciones-dominios',
      ],
      details: [
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'Cuota anual', value: '12,00 € + IVA' },
        { label: 'Desde', value: '25 de diciembre de 2027' },
      ],
      action: { label: 'Ver el estado del traslado', url: 'https://nubimio.com/clientes/dominios/traer?dominio=clinica-ejemplo.es&paso=aceptar' },
    },
  },
  {
    id: 'traslado-aceptar',
    titulo: 'Aceptar el traslado de un .es (cliente)',
    msg: {
      kind: 'domain_transfer_requested',
      subject: 'Falta un paso: acepta el traslado de clinica-ejemplo.es',
      label: 'Dominio',
      preheader: 'Tienes hasta el 5 de enero de 2027 para aceptar el correo de Dominios.es.',
      heading: 'Acepta el correo de Dominios.es',
      paragraphs: [
        'Hola, Laura Martín:',
        'Dominios.es ha aceptado el código de clinica-ejemplo.es. **Solo falta que aceptes el traslado.**',
        'Si no lo aceptas en plazo, el traslado se cancela y el dominio permanece en IONOS.',
        'En el correo de Dominios.es aparece «SCIP»: es el registrador con el que Nubimio gestiona los dominios .es.',
      ],
      pasos: [
        'Abre el correo de **plandedominios@red.es**. Llega a la dirección de contacto que tienes en IONOS.',
        'Crea tu contraseña de Dominios.es con el identificador que aparece en ese correo. Si ya la tienes, continúa.',
        'Pulsa «Acepte» en el correo e inicia sesión con ese identificador y tu contraseña.',
        '**Vuelve al correo y pulsa «Acepte» otra vez** para confirmarlo.',
      ],
      details: [
        { label: 'Fecha límite', value: '5 de enero de 2027' },
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
      ],
      action: { label: 'Ver los pasos', url: 'https://nubimio.com/clientes/dominios/traer?dominio=clinica-ejemplo.es&paso=aceptar' },
      enlace: { label: 'Crear la contraseña de Dominios.es', url: 'https://www.nic.es/sgnd/contacto/passRecoverInicializar.action' },
    },
  },
  {
    id: 'traslado-codigo-no-valido',
    titulo: 'Escribir otro código de traslado (cliente)',
    msg: {
      kind: 'domain_transfer_code_rejected',
      subject: 'Escribe otro código para trasladar clinica-ejemplo.es',
      label: 'Dominio',
      preheader: 'El que enviaste no se ha aceptado.',
      heading: 'Escribe otro código de traslado',
      paragraphs: [
        'Hola, Laura Martín:',
        'El código de traslado de clinica-ejemplo.es no se ha aceptado. Puede estar mal escrito o haber caducado: es válido durante 10 días.',
        'Tu web y tu correo siguen funcionando igual, y el dominio permanece en IONOS. Escribir otro código no tiene coste ni inicia otro traslado.',
      ],
      pasos: ['Solicita un código nuevo en IONOS.', 'Escríbelo en tu Área de clientes.'],
      details: [],
      action: { label: 'Escribir otro código', url: 'https://nubimio.com/clientes/dominios/traer?dominio=clinica-ejemplo.es&paso=aceptar' },
    },
  },
  {
    id: 'alta-web-codigo-traslado',
    titulo: 'Código de traslado del dominio (cliente)',
    msg: {
      kind: 'alta_web',
      subject: 'Código de traslado de clinica-ejemplo.com',
      label: 'Dominio',
      preheader: 'El código para trasladar tu dominio a otro proveedor.',
      heading: 'Código de traslado de tu dominio',
      paragraphs: [
        'Hola, Laura Martín:',
        'Este es el código para trasladar tu dominio a otro proveedor. Introdúcelo en el proveedor nuevo cuando te lo solicite.',
        '**No lo compartas con nadie más**: permite trasladar el dominio.',
      ],
      details: [
        { label: 'Dominio', value: 'clinica-ejemplo.com' },
        { label: 'Código', value: 'Xy7#kP2q-Lm9' },
      ],
    },
  },
  {
    id: 'alta-web-elegir-dominio',
    titulo: 'Elegir el nombre de la web (cliente)',
    msg: {
      kind: 'alta_web',
      subject: 'Elige el nombre de tu web [ALTA-7KQ2]',
      label: 'Dominio',
      preheader: 'Elige la dirección de tu web entre los nombres disponibles.',
      heading: 'Elige el nombre de tu web',
      paragraphs: [
        'Hola, Laura Martín:',
        'Hemos recibido tu pago. Para publicar tu web y crear tu correo profesional, elige la dirección que prefieras entre estos nombres, cuya disponibilidad hemos comprobado.',
        'Pulsa el botón del nombre que prefieras o responde a este correo con su número.',
        'Si prefieres otro nombre, puedes comprobar su disponibilidad en la página de tu alta.',
      ],
      details: [
        { label: 'Negocio', value: 'Clínica Dental Ejemplo' },
      ],
      choices: [
        { label: '1. clinica-ejemplo.es', url: 'https://nubimio.com/dominio/ejemplo?elegir=clinica-ejemplo.es', boton: 'Elegir' },
        { label: '2. clinicadentalejemplo.es', url: 'https://nubimio.com/dominio/ejemplo?elegir=clinicadentalejemplo.es', boton: 'Elegir' },
        { label: '3. clinica-ejemplo.com', url: 'https://nubimio.com/dominio/ejemplo?elegir=clinica-ejemplo.com', detalle: '+5,00 € + IVA', boton: 'Elegir' },
      ],
      action: { label: 'Gestionar dominio', url: 'https://nubimio.com/dominio/ejemplo' },
      footnote: 'El dominio se registra a tu nombre en cuanto lo elijas.',
    },
  },
  {
    id: 'alta-web-tiene-dominio',
    titulo: 'Pregunta por el dominio (cliente)',
    msg: {
      kind: 'alta_web',
      subject: '¿Tienes ya un dominio para tu web? [ALTA-7KQ2]',
      label: 'Dominio',
      preheader: 'Indica en qué dirección se publicará tu web.',
      heading: '¿Tienes ya un dominio?',
      paragraphs: [
        'Hola, Laura Martín:',
        'Hemos recibido tu pago. Falta la dirección de tu web y de tu correo.',
        'Si ya tienes un dominio, como tunegocio.es, indícalo. Si no, podemos registrar uno a tu nombre.',
      ],
      details: [{ label: 'Negocio', value: 'Clínica Dental Ejemplo' }],
      action: { label: 'Gestionar dominio', url: 'https://nubimio.com/dominio/ejemplo' },
    },
  },
  {
    id: 'alta-web-configurar-dns',
    titulo: 'Registros DNS del dominio propio (cliente)',
    msg: {
      kind: 'alta_web',
      subject: 'Configura el dominio clinica-ejemplo.es [ALTA-7KQ2]',
      label: 'Dominio',
      preheader: 'Los registros que debes añadir para publicar tu web y activar tu correo.',
      heading: 'Configura tu dominio',
      paragraphs: [
        'Hola, Laura Martín:',
        'Para publicar tu web y activar tu correo profesional, añade estos registros en el panel de tu proveedor de dominio (la empresa en la que lo contrataste). Si lo prefieres, reenvía este correo a la persona que gestiona tu dominio.',
        'Comprobamos el dominio cada 15 minutos. Cuando esté correcto, publicaremos la web y te enviaremos los datos de tu correo.',
      ],
      details: [
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'A clinica-ejemplo.es', value: '203.0.113.10' },
        { label: 'MX clinica-ejemplo.es', value: '10 mail.nubimio.com' },
        { label: 'TXT clinica-ejemplo.es', value: 'v=spf1 mx -all' },
      ],
      action: { label: 'Gestionar dominio', url: 'https://nubimio.com/dominio/ejemplo' },
    },
  },
  {
    id: 'alta-web-terminada',
    titulo: 'Web publicada y correo activo (cliente)',
    msg: {
      kind: 'alta_web',
      subject: 'Tu web y tu correo ya están activos [ALTA-7KQ2]',
      label: 'Bienvenida',
      preheader: 'Tu web está publicada y tu correo profesional está activo.',
      heading: 'Tu web y tu correo ya están activos',
      paragraphs: [
        'Hola, Laura Martín:',
        'Tu web ya está publicada y tu correo profesional está activo.',
        'Pulsa el botón para configurar tu buzón en el móvil o en el ordenador. **El enlace caduca**: te recomendamos utilizarlo cuanto antes.',
        'Si necesitas cambiar algo de la web, responde a este correo.',
      ],
      details: [
        { label: 'Negocio', value: 'Clínica Dental Ejemplo' },
        { label: 'Web', value: 'clinica-ejemplo.es' },
        { label: 'Buzón', value: 'info@clinica-ejemplo.es' },
      ],
      action: { label: 'Configurar el correo', url: 'https://nubimio.com/conectar/ejemplo' },
      showUrl: true,
      enlace: { label: 'Guía de primeros pasos', url: 'https://nubimio.com/clientes/primeros-pasos' },
    },
  },
  {
    id: 'alta-web-primeros-pasos',
    titulo: 'Primeros pasos, a los 7 días de publicar (cliente)',
    msg: primerosPasos(true, ['info@clinica-ejemplo.es']),
  },
  {
    id: 'alta-correo-primeros-pasos',
    titulo: 'Primeros pasos, solo correo y buzones configurados (cliente)',
    msg: primerosPasos(false, []),
  },
  {
    id: 'alta-web-respuesta-aviso',
    titulo: 'Respuesta del cliente sin interpretar (aviso a la administración)',
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'Alta de Clínica Dental Ejemplo: respuesta del cliente',
      label: 'Alta web',
      preheader: 'La respuesta del cliente sobre su dominio necesita revisión.',
      heading: 'El cliente ha respondido sobre su dominio',
      paragraphs: [
        'No se ha podido interpretar automáticamente la respuesta del cliente. Contéstale y, si es necesario, elige el dominio desde la página de su alta.',
        '**Respuesta del cliente:**\nHola, preferimos un nombre con «dental». Gracias. Laura Martín',
      ],
      details: [
        { label: 'Negocio', value: 'Clínica Dental Ejemplo' },
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
      ],
    },
  },

  // ----------------------------------------------------------- avisosimpago.ts
  {
    id: 'impago-factura-vencida',
    titulo: 'Factura vencida (cliente, etapa 1)',
    msg: {
      kind: 'invoice_overdue',
      subject: 'Factura pendiente de pago · Nubimio',
      label: 'Pago',
      preheader: 'Tienes una factura vencida pendiente de pago.',
      heading: 'Tienes una factura pendiente de pago',
      paragraphs: [
        'Hola, Laura Martín:',
        'La factura indicada en el resumen ha vencido y sigue pendiente de pago.',
        'Si no recibimos el pago antes del **15 de diciembre de 2026**, suspenderemos la web, el acceso al correo y los demás servicios de la cuenta hasta recibirlo. Los buzones seguirán recibiendo correo.',
        'Puedes pagar por transferencia bancaria con los datos del resumen.',
      ],
      details: [
        { label: 'Factura', value: 'FAC-2026-0012' },
        { label: 'Vencimiento', value: '1 de diciembre de 2026' },
        { label: 'Importe pendiente', value: '145,20 €' },
        { label: 'Suspensión prevista', value: '15 de diciembre de 2026' },
        { label: 'IBAN', value: 'ES91 2100 0418 4502 0005 1332' },
        { label: 'Titular de la cuenta', value: '[Titular de la cuenta bancaria]' },
        { label: 'Concepto', value: 'FAC20260012' },
      ],
      action: { label: 'Ver las facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Si ya has realizado el pago, no necesitas hacer nada más: el sistema registrará el pago al recibirlo.',
    },
  },
  {
    id: 'impago-servicio-suspendido',
    titulo: 'Servicio suspendido por impago (cliente, etapa 2)',
    msg: {
      kind: 'invoice_overdue',
      subject: 'Servicio suspendido por falta de pago · Nubimio',
      label: 'Pago',
      preheader: 'Se han suspendido los servicios de tu cuenta hasta recibir el pago.',
      heading: 'Servicio suspendido por falta de pago',
      paragraphs: [
        'Hola, Laura Martín:',
        'La factura indicada en el resumen ha vencido y sigue pendiente de pago. Hemos suspendido la web, el acceso al correo y los demás servicios de la cuenta. Los buzones siguen recibiendo correo.',
        'La reactivación es automática al recibir el pago.',
        'Si no recibimos el pago antes del **14 de enero de 2027**, el contrato terminará. Después tendrás al menos 30 días para pedir y descargar una copia de tu web, tus correos y tus datos, sin coste.',
        'Puedes pagar por transferencia bancaria con los datos del resumen.',
      ],
      details: [
        { label: 'Factura', value: 'FAC-2026-0012' },
        { label: 'Vencimiento', value: '1 de diciembre de 2026' },
        { label: 'Importe pendiente', value: '145,20 €' },
        { label: 'Fin del contrato previsto', value: '14 de enero de 2027' },
        { label: 'IBAN', value: 'ES91 2100 0418 4502 0005 1332' },
        { label: 'Titular de la cuenta', value: '[Titular de la cuenta bancaria]' },
        { label: 'Concepto', value: 'FAC20260012' },
      ],
      action: { label: 'Ver las facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Si ya has realizado el pago, no necesitas hacer nada más: el sistema registrará el pago al recibirlo.',
    },
  },
  {
    id: 'impago-servicio-reactivado',
    titulo: 'Servicio reactivado tras el pago (cliente)',
    msg: {
      kind: 'services_active',
      subject: 'Servicio reactivado · Nubimio',
      label: 'Servicios',
      preheader: 'Los servicios de tu cuenta vuelven a estar activos.',
      heading: 'Servicio reactivado',
      paragraphs: [
        'Hola, Laura Martín:',
        'Hemos reactivado la web, el acceso al correo y los demás servicios de tu cuenta.',
        'Los mensajes recibidos durante la suspensión están en tus buzones. Si una aplicación de correo te pide la contraseña, introduce la misma que utilizabas antes.',
      ],
      action: { label: 'Acceder al Área de clientes', url: 'https://nubimio.com/clientes' },
    },
  },
  {
    id: 'impago-contrato-terminado',
    titulo: 'Contrato terminado por impago, con cuotas mensuales pendientes (cliente, etapa 3)',
    msg: {
      kind: 'invoice_overdue',
      subject: 'Contrato terminado por falta de pago · Nubimio',
      label: 'Pago',
      preheader: 'Puedes pedir una copia de tu web, tus correos y tus datos, sin coste.',
      heading: 'Contrato terminado por falta de pago',
      paragraphs: [
        'Hola, Laura Martín:',
        'El contrato ha terminado porque la factura indicada sigue pendiente de pago. La web y el acceso al correo continúan suspendidos.',
        'Puedes pedir y descargar una copia de tu web, tus correos y tus datos, sin coste, al menos hasta el **14 de febrero de 2027**, respondiendo a este correo. Después eliminaremos esos datos y te enviaremos un certificado.',
        'Si quieres seguir con el servicio, responde antes de esa fecha.',
        'Las cuotas anteriores a la suspensión y los trabajos entregados siguen pendientes de pago: **145,20 €**.',
        'Puedes pagar por transferencia bancaria con los datos del resumen.',
      ],
      details: [
        { label: 'Factura', value: 'FAC-2026-0012' },
        { label: 'Vencimiento', value: '1 de diciembre de 2026' },
        { label: 'Importe pendiente', value: '145,20 €' },
        { label: 'IBAN', value: 'ES91 2100 0418 4502 0005 1332' },
        { label: 'Titular de la cuenta', value: '[Titular de la cuenta bancaria]' },
        { label: 'Concepto', value: 'FAC20260012' },
      ],
      action: { label: 'Ver las facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Si ya has realizado el pago, no necesitas hacer nada más: el sistema registrará el pago al recibirlo.',
    },
  },
  {
    id: 'impago-contrato-terminado-renovacion',
    titulo: 'Contrato terminado por impago, solo por una renovación anual (cliente, etapa 3)',
    msg: {
      kind: 'invoice_overdue',
      subject: 'Contrato terminado por falta de pago · Nubimio',
      label: 'Pago',
      preheader: 'Puedes pedir una copia de tu web, tus correos y tus datos, sin coste.',
      heading: 'Contrato terminado por falta de pago',
      paragraphs: [
        'Hola, Laura Martín:',
        'El contrato ha terminado porque la factura indicada sigue pendiente de pago. La web y el acceso al correo continúan suspendidos.',
        'Puedes pedir y descargar una copia de tu web, tus correos y tus datos, sin coste, al menos hasta el **14 de febrero de 2027**, respondiendo a este correo. Después eliminaremos esos datos y te enviaremos un certificado.',
        'Si quieres seguir con el servicio, responde antes de esa fecha.',
      ],
      details: [
        { label: 'Factura', value: 'FAC-2026-0012' },
        { label: 'Vencimiento', value: '1 de diciembre de 2026' },
      ],
      action: { label: 'Ver las facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Si pagaste la renovación antes de recibir este correo, responde a este mensaje y revisaremos tu caso.',
    },
  },

  // -------------------------------------------------------------- provision.ts
  {
    id: 'activacion-fallida-aviso',
    titulo: 'Activación de un servicio fallida (aviso a la administración)',
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'No se ha podido activar un servicio · Clínica Dental Ejemplo',
      label: 'Activación',
      preheader: '«Correo profesional» no se ha activado y necesita revisión.',
      heading: 'No se ha podido activar un servicio',
      paragraphs: ['La activación ha fallado y no se reintentará automáticamente. Revisa el motivo y reinténtala desde la lista de activaciones.'],
      details: [
        { label: 'Servicio', value: 'Correo profesional' },
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Presupuesto', value: 'PRE-2026-0001' },
        { label: 'Motivo', value: 'Mailway ha rechazado el plan.' },
      ],
      action: { label: 'Revisar la activación', url: 'https://panel.nubimio.com/quotes/q_ejemplo' },
    },
  },
  {
    id: 'servicios-activos',
    titulo: 'Servicios activos tras el pago (cliente)',
    msg: {
      kind: 'services_active',
      subject: 'Tus servicios están activos · Nubimio',
      label: 'Servicios',
      preheader: 'Los servicios que contrataste ya están activos.',
      heading: 'Tus servicios están activos',
      paragraphs: [
        'Hola, Laura Martín:',
        'Los servicios que contrataste ya están activos. En el resumen figura el estado de cada uno.',
        'Puedes consultarlos en cualquier momento desde el Área de clientes.',
      ],
      details: [
        { label: 'Presupuesto', value: 'PRE-2026-0001' },
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Web', value: 'En curso: te escribiremos para elegir el dominio' },
        { label: 'Correo profesional', value: 'Correo profesional activo' },
      ],
      action: { label: 'Acceder al Área de clientes', url: 'https://nubimio.com/clientes' },
    },
  },

  // ----------------------------------------------------------- renovaciones.ts
  {
    id: 'renovacion-recordatorio',
    titulo: 'Recordatorio de la renovación anual (cliente)',
    msg: {
      kind: 'renewal_reminder',
      subject: 'Próxima renovación anual · Nubimio',
      label: 'Renovación',
      preheader: 'Tus servicios se renuevan el 20 de enero de 2027.',
      heading: 'Próxima renovación anual de tus servicios',
      paragraphs: [
        'Hola, Laura Martín:',
        'Los servicios indicados en el resumen se renuevan por un año en la fecha de renovación.',
        'Recibirás la factura en esta dirección y podrás pagarla desde el Área de clientes.',
        '**El dominio se renueva una vez cobrada su factura**: si no se paga, al caducar dejan de funcionar la web y el correo que lo utilicen.',
        'Si quieres modificar o dar de baja algún servicio antes de la renovación, responde a este correo.',
      ],
      details: [
        { label: 'Servicios', value: 'Renovación de la web de una página y Dominio .es' },
        { label: 'Fecha de renovación', value: '20 de enero de 2027' },
        { label: 'Importe', value: '51,00 € + IVA' },
        { label: 'Importe con IVA', value: '61,71 €' },
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'Caducidad del dominio', value: '20 de enero de 2027' },
        { label: 'Web activa', value: 'www.clinica-ejemplo.es' },
        { label: 'Buzones de correo activos', value: '1' },
        { label: 'Visitas en los últimos 12 meses', value: '1.284' },
      ],
      action: { label: 'Ver las facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Este recordatorio se envía 30 y 7 días antes de cada renovación anual.',
    },
  },
  {
    id: 'dominio-renovacion-sin-confirmar-aviso',
    titulo: 'Renovación del dominio sin confirmar (aviso a la administración)',
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'Renovación del dominio sin confirmar: clinica-ejemplo.es',
      label: 'Dominio',
      preheader: 'clinica-ejemplo.es caduca el 20 de enero de 2027.',
      heading: 'Renovación del dominio sin confirmar',
      paragraphs: [
        'Se solicitó la renovación del dominio, ya cobrada, y el registrador no la confirma: la caducidad no ha cambiado.',
        'No se vuelve a intentar automáticamente para no pagarla dos veces. Compruébalo en el panel del registrador y renuévalo allí si es necesario.',
      ],
      details: [
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Registrador', value: 'Dondominio' },
        { label: 'Caducidad', value: '20 de enero de 2027' },
      ],
      action: { label: 'Ver la cuenta', url: 'https://panel.nubimio.com/workspaces/ws_ejemplo?tab=facturacion' },
    },
  },
  {
    id: 'dominio-sin-cobro-aviso',
    titulo: 'Dominio sin renovar por falta de cobro (aviso a la administración)',
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'Dominio sin renovar por falta de cobro: clinica-ejemplo.es',
      label: 'Dominio',
      preheader: 'clinica-ejemplo.es caduca el 20 de enero de 2027.',
      heading: 'Dominio sin renovar por falta de cobro',
      paragraphs: [
        'La renovación anual del dominio no consta pagada.',
        'No se renovará: la renovación automática del registrador está desactivada. Si el cliente paga antes de caducar (o en los 10 días siguientes), se renueva automáticamente. Después, el registro elimina el dominio.',
        'Si prefieres renovarlo igualmente, hazlo en el panel de Dondominio.',
      ],
      details: [
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Registrador', value: 'Dondominio' },
        { label: 'Caducidad', value: '20 de enero de 2027' },
      ],
      action: { label: 'Ver la cuenta', url: 'https://panel.nubimio.com/workspaces/ws_ejemplo?tab=facturacion' },
    },
  },
  {
    id: 'dominio-caducado-sin-pagar',
    titulo: 'Dominio caducado sin pagar (cliente)',
    msg: {
      kind: 'renewal_reminder',
      subject: 'Tu dominio clinica-ejemplo.es ha caducado · Nubimio',
      label: 'Dominio',
      preheader: 'Todavía puedes recuperar tu dominio si recibimos el pago antes del 29 de enero de 2027.',
      heading: 'Tu dominio ha caducado',
      paragraphs: [
        'Hola, Laura Martín:',
        'No hemos recibido el pago de la renovación y tu dominio ha caducado. La web y el correo de ese dominio pueden dejar de funcionar.',
        '**Todavía puedes recuperar tu dominio** si recibimos el pago antes del **29 de enero de 2027**. Una transferencia puede tardar hasta dos días laborables en llegar.',
        'Después de esa fecha no podemos garantizar la recuperación y otra persona podrá registrar el dominio. Tus demás servicios no cambian.',
        'Si no quieres conservar el dominio, no tienes que pagar esta factura. La anularemos cuando termine ese plazo.',
        'Si ya has realizado el pago, no es necesario que hagas nada.',
      ],
      details: [
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'Fecha de caducidad', value: '20 de enero de 2027' },
        { label: 'Factura', value: 'FAC-2026-0012' },
        { label: 'Importe con IVA', value: '14,52 €' },
      ],
      action: { label: 'Ver las facturas', url: 'https://nubimio.com/clientes/facturas' },
    },
  },
  {
    id: 'dominio-caducado-sin-aviso-aviso',
    titulo: 'Dominio caducado y cliente sin avisar (aviso a la administración)',
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'Cliente sin avisar de la caducidad de su dominio: clinica-ejemplo.es',
      label: 'Dominio',
      preheader: 'clinica-ejemplo.es caducó el 20 de enero de 2027.',
      heading: 'Cliente sin avisar de la caducidad de su dominio',
      paragraphs: [
        'El dominio ha caducado sin pagar. Se puede recuperar si el pago llega antes del 29 de enero de 2027.',
        'No se ha podido avisar al cliente por correo: la única dirección que consta es de este dominio. Contacta con el cliente por otra vía o indica otro correo de facturación.',
      ],
      details: [
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Registrador', value: 'Dondominio' },
        { label: 'Caducidad', value: '20 de enero de 2027' },
      ],
      action: { label: 'Ver la cuenta', url: 'https://panel.nubimio.com/workspaces/ws_ejemplo?tab=facturacion' },
    },
  },
  {
    id: 'dominio-renovacion-rechazada-aviso',
    titulo: 'Renovación del dominio rechazada (aviso a la administración)',
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'No se ha podido renovar el dominio: clinica-ejemplo.es',
      label: 'Dominio',
      preheader: 'clinica-ejemplo.es caduca el 20 de enero de 2027.',
      heading: 'No se ha podido renovar el dominio',
      paragraphs: [
        'La renovación del dominio está cobrada, pero el registrador la ha rechazado.',
        'Renuévalo en el panel del registrador: no se vuelve a intentar automáticamente para no pagarla dos veces.',
      ],
      details: [
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Registrador', value: 'Dondominio' },
        { label: 'Caducidad', value: '20 de enero de 2027' },
        { label: 'Motivo', value: 'Saldo insuficiente en la cuenta del registrador.' },
      ],
      action: { label: 'Ver la cuenta', url: 'https://panel.nubimio.com/workspaces/ws_ejemplo?tab=facturacion' },
    },
  },

  // --------------------------------------------------------- resumendiario.ts
  {
    id: 'resumen-diario',
    titulo: 'Resumen diario de pendientes (administración)',
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'Resumen diario: 2 asuntos pendientes, 1 urgente',
      label: 'Resumen diario',
      preheader: '2 asuntos pendientes: 1 urgente y 1 que requiere atención.',
      heading: 'Resumen de pendientes',
      paragraphs: ['Hay 2 asuntos pendientes en el panel: 1 urgente y 1 que requiere atención.'],
      details: [
        { label: 'Urgente', value: 'Activación fallida: Correo profesional · Clínica Dental Ejemplo\nMailway ha rechazado el plan.' },
        { label: 'Atención', value: 'Solicitud sin contestar: Clínica Dental Ejemplo\nRecibida hace 2 días.' },
      ],
      action: { label: 'Abrir el panel', url: 'https://panel.nubimio.com' },
      footnote: 'Este resumen se envía una vez al día y solo si hay asuntos pendientes. La hora se cambia, y el resumen se desactiva, en la página Alertas del panel.',
    },
  },
  {
    id: 'pendiente-urgente-aviso',
    titulo: 'Asunto urgente de «Pendiente» (aviso a la administración)',
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'Activación fallida: Correo profesional · Clínica Dental Ejemplo',
      label: 'Urgente',
      preheader: 'Mailway ha rechazado el plan.',
      heading: 'Activación fallida: Correo profesional · Clínica Dental Ejemplo',
      paragraphs: ['Mailway ha rechazado el plan.'],
      details: [{ label: 'Cuenta', value: 'Clínica Dental Ejemplo' }],
      action: { label: 'Revisar la activación', url: 'https://panel.nubimio.com/quotes/q_ejemplo' },
    },
  },

  // ------------------------------------------------- routes/correo.ts y portaladmin.ts
  {
    id: 'correo-prueba',
    titulo: 'Correo de prueba del envío (administración)',
    msg: {
      kind: 'test',
      subject: 'Correo de prueba · Nubimio',
      label: 'Prueba',
      preheader: 'Comprobación del envío de correo a clientes.',
      heading: 'Correo de prueba',
      paragraphs: ['Este es un correo de prueba de Skyway. Si lo recibes, el envío de correo a clientes funciona correctamente.'],
      details: [
        { label: 'Destinatario', value: 'administracion@nubimio.com' },
        { label: 'Transporte', value: 'Mailway' },
      ],
    },
  },
  {
    id: 'correo-prueba-area-clientes',
    titulo: 'Correo de prueba del Área de clientes (administración)',
    msg: {
      kind: 'test',
      subject: 'Correo de prueba · Nubimio',
      label: 'Prueba',
      preheader: 'Vista previa de los correos que reciben tus clientes.',
      heading: 'Correo de prueba',
      paragraphs: ['Este es un correo de prueba del Área de clientes. Así verán tus clientes los correos de tu marca, con el logotipo y el pie de los ajustes.'],
      details: [
        { label: 'Marca', value: 'Nubimio' },
        { label: 'Área de clientes', value: 'https://nubimio.com/clientes' },
      ],
      action: { label: 'Acceder al Área de clientes', url: 'https://nubimio.com/clientes/entrar' },
    },
  },

  // ---------------------------------------------- routes/billing.ts (sendInvoiceEmail)
  {
    id: 'factura',
    titulo: 'Factura emitida con el PDF adjunto (cliente)',
    msg: {
      kind: 'invoice',
      subject: 'Factura FAC-2026-0012 · Nubimio',
      label: 'Factura',
      preheader: 'Factura FAC-2026-0012 por 145,20 €.',
      heading: 'Factura FAC-2026-0012',
      paragraphs: [
        'Hola, Laura Martín:',
        'Te adjuntamos la factura en PDF.',
        'Puedes pagarla con tarjeta desde el enlace de pago o por transferencia bancaria con los datos del resumen.',
      ],
      details: [
        { label: 'Factura nº', value: 'FAC-2026-0012' },
        { label: 'Importe', value: '145,20 €' },
        { label: 'Vencimiento', value: '31 de diciembre de 2026' },
        { label: 'IBAN', value: 'ES91 2100 0418 4502 0005 1332' },
        { label: 'Titular de la cuenta', value: '[Titular de la cuenta bancaria]' },
        { label: 'Banco', value: 'Banco Ejemplo' },
        { label: 'Concepto', value: 'FAC20260012' },
      ],
      action: { label: 'Pagar con tarjeta', url: 'https://checkout.stripe.com/c/pay/cs_ejemplo' },
    },
  },

  // ---------------------------------------------- respuestamarca.ts
  {
    id: 'respuesta-panel',
    titulo: 'Respuesta escrita en el panel de Nubimio (negocio o cliente)',
    msg: respuestaDeMarca(
      'Re: Una web para Panadería Luna',
      'Hola, Laura:\n\nGracias por tu respuesta. Aquí tienes el presupuesto de tu nueva web:\nhttps://nubimio.com/presupuesto/ejemplo-57FfvooAo3DP5gXgj2_49ZRe5SEvzaKTFH20DghIqKs\n\nPodrás indicar tus datos de facturación al aceptar el presupuesto. El precio incluye una ronda de ajustes de textos, fotografías y horario.\n\n¡Un saludo!\nEduardo Rubio\nNubimio',
    ),
  },
];
