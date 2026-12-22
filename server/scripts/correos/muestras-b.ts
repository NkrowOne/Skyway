/**
 * Muestras de los correos del lote B (altas web, impago, activaciones,
 * renovaciones, resumen diario, correos de prueba y factura) para el script de
 * capturas que revisa Diseño. `msg` es el correo tal como lo monta hoy el
 * código; `antes`, como estaba en origin/main, con los mismos datos de ejemplo.
 * Todos los datos son ficticios.
 */
import type { BrandMail } from '../../src/brandmail';

type Antes = {
  heading: string;
  paragraphs: string[];
  details?: { label: string; value: string }[];
  action?: { label: string; url: string };
  footnote?: string;
};

export const MUESTRAS: { id: string; titulo: string; antes?: Antes; msg: Omit<BrandMail, 'to' | 'subject'> & { subject: string } }[] = [
  // ---------------------------------------------------------------- altaweb.ts
  {
    id: 'alta-web-atencion-aviso',
    titulo: 'Alta web detenida (aviso a la administración)',
    antes: {
      heading: 'Un alta automática necesita a una persona',
      paragraphs: [
        'El alta de la web de Clínica Dental Ejemplo se ha parado (estado anterior: registrando).',
        'Motivo: El registrador ha rechazado la compra del dominio.',
        'Revísala en el panel, en «Altas web», y pulsa «Reintentar» cuando esté resuelta.',
      ],
    },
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
    id: 'alta-web-traslado-es',
    titulo: 'Instrucciones de traslado de un .es (cliente)',
    antes: {
      heading: 'Cómo trasladar clinica-ejemplo.es',
      paragraphs: [
        'Los dominios .es no utilizan código de traslado. Para llevar clinica-ejemplo.es a otro proveedor, solicite el traslado en el proveedor nuevo.',
        'Recibirá un correo en esta dirección, que es la del titular del dominio, para confirmarlo. El traslado se completa en unos días.',
      ],
    },
    msg: {
      formal: true,
      kind: 'alta_web',
      subject: 'Traslado del dominio clinica-ejemplo.es',
      label: 'Dominio',
      preheader: 'Instrucciones para trasladar su dominio .es a otro proveedor.',
      heading: 'Cómo trasladar su dominio',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'Los dominios .es no utilizan código de traslado. Para llevar su dominio a otro proveedor, solicite el traslado en el proveedor nuevo.',
        'Recibirá un correo en esta dirección, que es la del titular del dominio, para confirmarlo. El traslado se completa en unos días.',
      ],
      details: [{ label: 'Dominio', value: 'clinica-ejemplo.es' }],
    },
  },
  {
    id: 'alta-web-codigo-traslado',
    titulo: 'Código de traslado del dominio (cliente)',
    antes: {
      heading: 'Código de traslado de clinica-ejemplo.com',
      paragraphs: [
        'Este es el código para trasladar clinica-ejemplo.com a otro proveedor. Introdúzcalo en el proveedor nuevo cuando se lo pida.',
        'No lo comparta con nadie más: con él se puede trasladar el dominio.',
      ],
      details: [{ label: 'Código', value: 'Xy7#kP2q-Lm9' }],
    },
    msg: {
      formal: true,
      kind: 'alta_web',
      subject: 'Código de traslado de clinica-ejemplo.com',
      label: 'Dominio',
      preheader: 'El código para trasladar su dominio a otro proveedor.',
      heading: 'Código de traslado de su dominio',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'Este es el código para trasladar su dominio a otro proveedor. Introdúzcalo en el proveedor nuevo cuando se lo solicite.',
        '**No lo comparta con nadie más**: permite trasladar el dominio.',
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
    antes: {
      heading: 'Elija el nombre de su web',
      paragraphs: [
        'Hemos recibido su pago. Para publicar la web de Clínica Dental Ejemplo y crear su correo profesional, elija el nombre que prefiera entre estos, que hemos comprobado que están libres.',
        'Puede pulsar el botón del nombre que prefiera o responder a este correo con su número.',
        'Si prefiere otro nombre, puede comprobarlo en la página de su alta.',
      ],
      details: [
        { label: '1', value: 'clinica-ejemplo.es' },
        { label: '2', value: 'clinicadentalejemplo.es' },
        { label: '3', value: 'clinica-ejemplo.com (5,00 € + IVA más)' },
      ],
      action: { label: 'Ver todas las opciones', url: 'https://nubimio.com/dominio/ejemplo' },
      footnote: 'El dominio se registra a su nombre. Lo compramos en cuanto lo elija.',
    },
    msg: {
      formal: true,
      kind: 'alta_web',
      subject: 'Elija el nombre de su web [ALTA-7KQ2]',
      label: 'Dominio',
      preheader: 'Elija la dirección de su web entre los nombres disponibles.',
      heading: 'Elija el nombre de su web',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'Hemos recibido su pago. Para publicar su web y crear su correo profesional, elija la dirección que prefiera entre estos nombres, cuya disponibilidad hemos comprobado.',
        'Pulse el botón del nombre que prefiera o responda a este correo con su número.',
        'Si prefiere otro nombre, puede comprobar su disponibilidad en la página de su alta.',
      ],
      details: [
        { label: 'Negocio', value: 'Clínica Dental Ejemplo' },
        { label: 'Opción 1', value: 'clinica-ejemplo.es' },
        { label: 'Opción 2', value: 'clinicadentalejemplo.es' },
        { label: 'Opción 3', value: 'clinica-ejemplo.com (+5,00 € + IVA)' },
      ],
      choices: [
        { label: '1. clinica-ejemplo.es', url: 'https://nubimio.com/dominio/ejemplo?elegir=clinica-ejemplo.es' },
        { label: '2. clinicadentalejemplo.es', url: 'https://nubimio.com/dominio/ejemplo?elegir=clinicadentalejemplo.es' },
        { label: '3. clinica-ejemplo.com', url: 'https://nubimio.com/dominio/ejemplo?elegir=clinica-ejemplo.com' },
      ],
      action: { label: 'Ver todas las opciones', url: 'https://nubimio.com/dominio/ejemplo' },
      footnote: 'El dominio se registra a su nombre en cuanto lo elija.',
    },
  },
  {
    id: 'alta-web-tiene-dominio',
    titulo: 'Pregunta por el dominio (cliente)',
    antes: {
      heading: '¿Tiene ya un dominio?',
      paragraphs: [
        'Hemos recibido su pago. Para publicar la web de Clínica Dental Ejemplo necesitamos saber en qué dirección irá.',
        'Si ya tiene un dominio (por ejemplo, sunegocio.es), indíquelo y le diremos qué registros debe añadir. Si no lo tiene, podemos registrar uno a su nombre.',
      ],
      action: { label: 'Indicar el dominio', url: 'https://nubimio.com/dominio/ejemplo' },
    },
    msg: {
      formal: true,
      kind: 'alta_web',
      subject: '¿Tiene ya un dominio para su web? [ALTA-7KQ2]',
      label: 'Dominio',
      preheader: 'Indique en qué dirección se publicará su web.',
      heading: '¿Tiene ya un dominio?',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'Hemos recibido su pago. Para publicar su web y activar su correo profesional, necesitamos saber en qué dirección se publicarán.',
        'Si ya tiene un dominio (por ejemplo, sunegocio.es), indíquelo y le enviaremos los registros que debe añadir. Si no lo tiene, podemos registrar uno a su nombre.',
      ],
      details: [{ label: 'Negocio', value: 'Clínica Dental Ejemplo' }],
      action: { label: 'Indicar el dominio', url: 'https://nubimio.com/dominio/ejemplo' },
    },
  },
  {
    id: 'alta-web-configurar-dns',
    titulo: 'Registros DNS del dominio propio (cliente)',
    antes: {
      heading: 'Configure el dominio clinica-ejemplo.es',
      paragraphs: [
        'Para publicar la web y activar el correo en clinica-ejemplo.es, añada estos registros en el panel de su proveedor de dominio (donde lo compró). Si no sabe hacerlo, reenvíe este correo a quien le gestiona el dominio.',
        'Comprobamos el dominio cada 15 minutos. Cuando esté correcto, publicaremos la web y le enviaremos los datos de su correo.',
      ],
      details: [
        { label: 'A clinica-ejemplo.es', value: '203.0.113.10' },
        { label: 'MX clinica-ejemplo.es', value: '10 mail.nubimio.com' },
        { label: 'TXT clinica-ejemplo.es', value: 'v=spf1 mx -all' },
      ],
      action: { label: 'Ver los registros y su estado', url: 'https://nubimio.com/dominio/ejemplo' },
    },
    msg: {
      formal: true,
      kind: 'alta_web',
      subject: 'Configure el dominio clinica-ejemplo.es [ALTA-7KQ2]',
      label: 'Dominio',
      preheader: 'Los registros que debe añadir para publicar su web y activar su correo.',
      heading: 'Configure su dominio',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'Para publicar su web y activar su correo profesional, añada estos registros en el panel de su proveedor de dominio (la empresa en la que lo contrató). Si lo prefiere, reenvíe este correo a la persona que gestiona su dominio.',
        'Comprobamos el dominio cada 15 minutos. Cuando esté correcto, publicaremos la web y le enviaremos los datos de su correo.',
      ],
      details: [
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'A clinica-ejemplo.es', value: '203.0.113.10' },
        { label: 'MX clinica-ejemplo.es', value: '10 mail.nubimio.com' },
        { label: 'TXT clinica-ejemplo.es', value: 'v=spf1 mx -all' },
      ],
      action: { label: 'Ver los registros y su estado', url: 'https://nubimio.com/dominio/ejemplo' },
    },
  },
  {
    id: 'alta-web-terminada',
    titulo: 'Web publicada y correo activo (cliente)',
    antes: {
      heading: 'Su web y su correo ya funcionan',
      paragraphs: [
        'La web de Clínica Dental Ejemplo ya está publicada en https://clinica-ejemplo.es.',
        'Su buzón es info@clinica-ejemplo.es. Pulse el botón para configurarlo en su móvil o en su ordenador; el enlace caduca, así que úselo pronto.',
        'Si necesita cambiar algo de la web, responda a este correo.',
      ],
      action: { label: 'Configurar su correo', url: 'https://nubimio.com/conectar/ejemplo' },
    },
    msg: {
      formal: true,
      kind: 'alta_web',
      subject: 'Su web y su correo ya están activos [ALTA-7KQ2]',
      label: 'Bienvenida',
      preheader: 'Su web está publicada y su correo profesional está activo.',
      heading: 'Su web y su correo ya están activos',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'Su web ya está publicada y su correo profesional está activo.',
        'Pulse el botón para configurar su buzón en el móvil o en el ordenador. **El enlace caduca**: le recomendamos utilizarlo cuanto antes.',
        'Si necesita cambiar algo de la web, responda a este correo.',
      ],
      details: [
        { label: 'Negocio', value: 'Clínica Dental Ejemplo' },
        { label: 'Web', value: 'https://clinica-ejemplo.es' },
        { label: 'Buzón', value: 'info@clinica-ejemplo.es' },
      ],
      action: { label: 'Configurar el correo', url: 'https://nubimio.com/conectar/ejemplo' },
      showUrl: true,
    },
  },
  {
    id: 'alta-web-respuesta-aviso',
    titulo: 'Respuesta del cliente sin interpretar (aviso a la administración)',
    antes: {
      heading: 'El cliente ha respondido sobre su dominio',
      paragraphs: [
        'No se ha podido entender automáticamente la respuesta del cliente de Clínica Dental Ejemplo.',
        'Texto: Buenos días, preferimos un nombre con «dental». Gracias. Laura Martín',
        'Contéstale y, si hace falta, elige el dominio desde su página.',
      ],
    },
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'Alta de Clínica Dental Ejemplo: respuesta del cliente',
      label: 'Alta web',
      preheader: 'La respuesta del cliente sobre su dominio necesita revisión.',
      heading: 'El cliente ha respondido sobre su dominio',
      paragraphs: [
        'No se ha podido interpretar automáticamente la respuesta del cliente. Contéstale y, si es necesario, elige el dominio desde la página de su alta.',
        '**Respuesta del cliente:**\nBuenos días, preferimos un nombre con «dental». Gracias. Laura Martín',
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
    antes: {
      heading: 'Tienes una factura pendiente de pago',
      paragraphs: [
        'Hola:',
        'La factura FAC-2026-0012 venció el 01/12/2026 y sigue pendiente de pago. El importe pendiente es de 145,20 €.',
        'Si no se recibe el pago antes del 15/12/2026, se suspenderán la web, el acceso al correo, las claves de IA y las suscripciones de la cuenta hasta regularizarlo. El correo que llegue a los buzones se seguirá recibiendo.',
      ],
      details: [
        { label: 'Importe pendiente', value: '145,20 €' },
        { label: 'Vencimiento', value: '01/12/2026' },
        { label: 'IBAN', value: 'ES91 2100 0418 4502 0005 1332' },
        { label: 'Titular', value: '[Nombre del titular de la cuenta bancaria]' },
        { label: 'Concepto', value: 'FAC-2026-0012' },
      ],
      action: { label: 'Ver mis facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Si ya has realizado el pago, no es necesario que hagas nada: lo registraremos en cuanto lo recibamos.',
    },
    msg: {
      formal: true,
      kind: 'invoice_overdue',
      subject: 'Factura pendiente de pago · Nubimio',
      label: 'Pago',
      preheader: 'Tiene una factura vencida pendiente de pago.',
      heading: 'Tiene una factura pendiente de pago',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'La factura indicada en el resumen ha vencido y sigue pendiente de pago.',
        'Si no se recibe el pago antes del **15 de diciembre de 2026**, se suspenderán la web, el acceso al correo, las claves de IA y las suscripciones de la cuenta hasta regularizarlo. El correo que llegue a los buzones se seguirá recibiendo.',
        'Puede pagar por transferencia bancaria con los datos del resumen.',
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
      footnote: 'Si ya ha realizado el pago, no es necesaria ninguna gestión: lo registraremos en cuanto lo recibamos.',
    },
  },
  {
    id: 'impago-servicio-suspendido',
    titulo: 'Servicio suspendido por impago (cliente, etapa 2)',
    antes: {
      heading: 'Servicio suspendido por falta de pago',
      paragraphs: [
        'Hola:',
        'La factura FAC-2026-0012 venció el 01/12/2026 y sigue pendiente de pago (145,20 €). Se han suspendido la web, el acceso al correo, las claves de IA y las suscripciones de la cuenta. El correo que llegue a los buzones se sigue recibiendo.',
        'Todo se reactiva automáticamente en cuanto se reciba el pago.',
        'Si no se recibe el pago antes del 14/01/2027, se cancelarán las claves de IA y las suscripciones.',
      ],
      details: [
        { label: 'Importe pendiente', value: '145,20 €' },
        { label: 'Vencimiento', value: '01/12/2026' },
        { label: 'IBAN', value: 'ES91 2100 0418 4502 0005 1332' },
        { label: 'Titular', value: '[Nombre del titular de la cuenta bancaria]' },
        { label: 'Concepto', value: 'FAC-2026-0012' },
      ],
      action: { label: 'Ver mis facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Si ya has realizado el pago, no es necesario que hagas nada: lo registraremos en cuanto lo recibamos.',
    },
    msg: {
      formal: true,
      kind: 'invoice_overdue',
      subject: 'Servicio suspendido por falta de pago · Nubimio',
      label: 'Pago',
      preheader: 'Se han suspendido los servicios de su cuenta hasta recibir el pago.',
      heading: 'Servicio suspendido por falta de pago',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'La factura indicada en el resumen ha vencido y sigue pendiente de pago. Se han suspendido la web, el acceso al correo, las claves de IA y las suscripciones de la cuenta. El correo que llegue a los buzones se sigue recibiendo.',
        'Todo se reactiva automáticamente en cuanto se reciba el pago.',
        'Si no se recibe el pago antes del **14 de enero de 2027**, se cancelarán las claves de IA y las suscripciones.',
        'Puede pagar por transferencia bancaria con los datos del resumen.',
      ],
      details: [
        { label: 'Factura', value: 'FAC-2026-0012' },
        { label: 'Vencimiento', value: '1 de diciembre de 2026' },
        { label: 'Importe pendiente', value: '145,20 €' },
        { label: 'Cancelación prevista', value: '14 de enero de 2027' },
        { label: 'IBAN', value: 'ES91 2100 0418 4502 0005 1332' },
        { label: 'Titular de la cuenta', value: '[Titular de la cuenta bancaria]' },
        { label: 'Concepto', value: 'FAC20260012' },
      ],
      action: { label: 'Ver las facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Si ya ha realizado el pago, no es necesaria ninguna gestión: lo registraremos en cuanto lo recibamos.',
    },
  },
  {
    id: 'impago-servicios-cancelados',
    titulo: 'Servicios cancelados por impago (cliente, etapa 3)',
    antes: {
      heading: 'Servicios cancelados por falta de pago',
      paragraphs: [
        'Hola:',
        'La factura FAC-2026-0012 venció el 01/12/2026 y sigue pendiente de pago (145,20 €). Se han cancelado las suscripciones y las claves de IA de la cuenta, y la web y el acceso al correo siguen suspendidos.',
        'Las facturas emitidas siguen pendientes. Al recibir el pago se reactivan la web y el correo; para recuperar el resto del servicio, responde a este correo.',
      ],
      details: [
        { label: 'Importe pendiente', value: '145,20 €' },
        { label: 'Vencimiento', value: '01/12/2026' },
        { label: 'IBAN', value: 'ES91 2100 0418 4502 0005 1332' },
        { label: 'Titular', value: '[Nombre del titular de la cuenta bancaria]' },
        { label: 'Concepto', value: 'FAC-2026-0012' },
      ],
      action: { label: 'Ver mis facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Si ya has realizado el pago, no es necesario que hagas nada: lo registraremos en cuanto lo recibamos.',
    },
    msg: {
      formal: true,
      kind: 'invoice_overdue',
      subject: 'Servicios cancelados por falta de pago · Nubimio',
      label: 'Pago',
      preheader: 'Se han cancelado las suscripciones y las claves de IA de su cuenta.',
      heading: 'Servicios cancelados por falta de pago',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'La factura indicada en el resumen ha vencido y sigue pendiente de pago. Se han cancelado las suscripciones y las claves de IA de la cuenta, y la web y el acceso al correo siguen suspendidos.',
        'Las facturas emitidas siguen pendientes. Al recibir el pago se reactivan la web y el correo; para recuperar el resto del servicio, responda a este correo.',
        'Puede pagar por transferencia bancaria con los datos del resumen.',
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
      footnote: 'Si ya ha realizado el pago, no es necesaria ninguna gestión: lo registraremos en cuanto lo recibamos.',
    },
  },

  // -------------------------------------------------------------- provision.ts
  {
    id: 'activacion-fallida-aviso',
    titulo: 'Activación de un servicio fallida (aviso a la administración)',
    antes: {
      heading: 'No se ha podido activar un servicio',
      paragraphs: [
        '«Correo profesional» de la cuenta «Clínica Dental Ejemplo» no se ha activado: Mailway ha rechazado el plan.',
        'Revísalo en el panel y reinténtalo desde la lista de activaciones de la cuenta.',
      ],
    },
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
    antes: {
      heading: 'Tus servicios están activos',
      paragraphs: [
        'Hola, Laura Martín:',
        'Los servicios que contrataste con el presupuesto PRE-2026-0001 para la cuenta «Clínica Dental Ejemplo» ya están activos.',
        'Puedes consultar tus servicios desde el Área de clientes.',
      ],
      details: [
        { label: 'Web', value: 'En curso: le escribiremos para elegir el dominio' },
        { label: 'Correo profesional', value: 'Correo profesional activo' },
      ],
      action: { label: 'Accede al Área de clientes', url: 'https://nubimio.com/clientes' },
    },
    msg: {
      formal: true,
      kind: 'services_active',
      subject: 'Sus servicios están activos · Nubimio',
      label: 'Servicios',
      preheader: 'Los servicios que contrató ya están activos.',
      heading: 'Sus servicios están activos',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'Los servicios que contrató ya están activos. En el resumen figura el estado de cada uno.',
        'Puede consultarlos en cualquier momento desde el Área de clientes.',
      ],
      details: [
        { label: 'Presupuesto', value: 'PRE-2026-0001' },
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Web', value: 'En curso: le escribiremos para elegir el dominio' },
        { label: 'Correo profesional', value: 'Correo profesional activo' },
      ],
      action: { label: 'Acceder al Área de clientes', url: 'https://nubimio.com/clientes' },
    },
  },

  // ----------------------------------------------------------- renovaciones.ts
  {
    id: 'renovacion-recordatorio',
    titulo: 'Recordatorio de la renovación anual (cliente)',
    antes: {
      heading: 'Próxima renovación anual de sus servicios',
      paragraphs: [
        'El 20/01/2027 se renueva por un año el servicio: Web y correo profesional.',
        'El importe previsto es de 30,00 € + IVA (36,30 € con IVA). Recibirá la factura en esta dirección y podrá pagarla desde el Área de clientes.',
        'La renovación incluye el dominio clinica-ejemplo.es, que caduca el 20/01/2027. El dominio se renueva una vez cobrada la factura: si no se paga, deja de funcionar al caducar, con la web y el correo que dependen de él.',
        'Si desea modificar o dar de baja algún servicio antes de la renovación, responda a este correo.',
      ],
      details: [
        { label: 'Fecha de renovación', value: '20/01/2027' },
        { label: 'Importe', value: '30,00 € + IVA' },
        { label: 'Importe con IVA', value: '36,30 €' },
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
      ],
      action: { label: 'Abrir el Área de clientes', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Este recordatorio se envía 30 y 7 días antes de cada renovación anual.',
    },
    msg: {
      formal: true,
      kind: 'renewal_reminder',
      subject: 'Próxima renovación anual · Nubimio',
      label: 'Renovación',
      preheader: 'Su servicio se renueva el 20 de enero de 2027.',
      heading: 'Próxima renovación anual de sus servicios',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'El servicio indicado en el resumen se renueva por un año en la fecha de renovación.',
        'Recibirá la factura en esta dirección y podrá pagarla desde el Área de clientes.',
        'Con esta renovación se renueva también su dominio. **El dominio se renueva una vez cobrada la factura**: si no se paga, deja de funcionar al caducar, con la web y el correo que dependen de él.',
        'Si desea modificar o dar de baja algún servicio antes de la renovación, responda a este correo.',
      ],
      details: [
        { label: 'Servicio', value: 'Web y correo profesional' },
        { label: 'Fecha de renovación', value: '20 de enero de 2027' },
        { label: 'Importe', value: '30,00 € + IVA' },
        { label: 'Importe con IVA', value: '36,30 €' },
        { label: 'Dominio', value: 'clinica-ejemplo.es' },
        { label: 'Caducidad del dominio', value: '20 de enero de 2027' },
      ],
      action: { label: 'Ver las facturas', url: 'https://nubimio.com/clientes/facturas' },
      footnote: 'Este recordatorio se envía 30 y 7 días antes de cada renovación anual.',
    },
  },
  {
    id: 'dominio-renovacion-sin-confirmar-aviso',
    titulo: 'Renovación del dominio sin confirmar (aviso a la administración)',
    antes: {
      heading: 'Renovación del dominio sin confirmar: clinica-ejemplo.es',
      paragraphs: [
        'Se pidió renovar clinica-ejemplo.es (cobrado) y el registrador no lo confirma: sigue caducando el 20/01/2027.',
        'No se vuelve a intentar sola para no pagarlo dos veces. Compruébalo en el panel del registrador y renuévalo allí si hace falta.',
      ],
    },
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
    antes: {
      heading: 'Dominio sin renovar por falta de cobro: clinica-ejemplo.es',
      paragraphs: [
        'clinica-ejemplo.es (Clínica Dental Ejemplo) caduca el 20/01/2027 y su renovación anual no consta pagada.',
        'No se renovará: la renovación automática del registrador está desactivada. Si el cliente paga antes de caducar (o en los 30 días siguientes), se renueva solo.',
        'Si prefieres renovarlo igualmente, hazlo en el panel de Dondominio.',
      ],
    },
    msg: {
      internal: true,
      kind: 'admin_notice',
      subject: 'Dominio sin renovar por falta de cobro: clinica-ejemplo.es',
      label: 'Dominio',
      preheader: 'clinica-ejemplo.es caduca el 20 de enero de 2027.',
      heading: 'Dominio sin renovar por falta de cobro',
      paragraphs: [
        'La renovación anual del dominio no consta pagada.',
        'No se renovará: la renovación automática del registrador está desactivada. Si el cliente paga antes de caducar (o en los 30 días siguientes), se renueva automáticamente.',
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
    id: 'dominio-renovacion-rechazada-aviso',
    titulo: 'Renovación del dominio rechazada (aviso a la administración)',
    antes: {
      heading: 'No se ha podido renovar el dominio: clinica-ejemplo.es',
      paragraphs: [
        'La renovación de clinica-ejemplo.es está cobrada, pero el registrador la ha rechazado: Saldo insuficiente en la cuenta del registrador.',
        'Caduca el 20/01/2027. Renuévalo en el panel del registrador; no se vuelve a intentar sola para no pagarlo dos veces.',
      ],
    },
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
    antes: {
      heading: 'Resumen de pendientes',
      paragraphs: ['Hay 2 asuntos pendientes en el panel: 1 urgente y 1 que requiere atención.'],
      details: [
        { label: 'Urgente', value: 'Activación fallida: Correo profesional · Clínica Dental Ejemplo\nMailway ha rechazado el plan.' },
        { label: 'Atención', value: 'Solicitud sin contestar: Clínica Dental Ejemplo\nRecibida hace 2 días.' },
      ],
      action: { label: 'Abrir el panel', url: 'https://panel.nubimio.com' },
      footnote: 'Este resumen se envía una vez al día y solo si hay asuntos pendientes. La hora se cambia, y el resumen se desactiva, en la página Alertas del panel.',
    },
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
    antes: {
      heading: 'Activación fallida: Correo profesional · Clínica Dental Ejemplo',
      paragraphs: ['Mailway ha rechazado el plan.'],
      action: { label: 'Revisar la activación', url: 'https://panel.nubimio.com/quotes/q_ejemplo' },
    },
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
    antes: {
      heading: 'Correo de prueba',
      paragraphs: ['Este es un correo de prueba de Skyway. Si lo recibes, el envío de correo a clientes funciona correctamente.'],
    },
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
    antes: {
      heading: 'Correo de prueba',
      paragraphs: [
        'Este es un correo de prueba del Área de clientes. Así verán tus clientes los correos que envía Skyway.',
        'El Área de clientes está en https://nubimio.com/clientes.',
      ],
      action: { label: 'Accede al Área de clientes', url: 'https://nubimio.com/clientes/entrar' },
    },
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
    antes: {
      // Antes era un correo en texto plano, sin plantilla, firmado con la razón social.
      heading: 'Factura FAC-2026-0012 · [Razón social del titular]',
      paragraphs: [
        'Hola:',
        'Adjuntamos la factura FAC-2026-0012 por 145.20 EUR.\nVencimiento: 10 días desde la fecha de expedición.',
        'Puedes pagarla por transferencia a ES91 2100 0418 4502 0005 1332 (Banco Ejemplo).',
        'También puedes pagarla con tarjeta en este enlace: https://checkout.stripe.com/c/pay/cs_ejemplo',
        'Un saludo,\n[Razón social del titular]',
      ],
    },
    msg: {
      formal: true,
      kind: 'invoice',
      subject: 'Factura FAC-2026-0012 · Nubimio',
      label: 'Factura',
      preheader: 'Factura FAC-2026-0012 por 145,20 €.',
      heading: 'Factura FAC-2026-0012',
      paragraphs: [
        'Buenos días, Laura Martín:',
        'Le adjuntamos la factura en PDF.',
        'Puede pagarla con tarjeta desde el enlace de pago o por transferencia bancaria con los datos del resumen.',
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
];
