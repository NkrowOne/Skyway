/**
 * Muestras de los correos de presupuestos, solicitudes, avisos legales, Área de
 * clientes y accesos (grupo A), para el script de capturas y la revisión de
 * Diseño. `msg` es el correo tal como lo arma hoy el código; `antes`, como
 * estaba en origin/main, con los mismos datos de ejemplo. Todos los datos son
 * ficticios: ningún nombre, NIF ni IBAN real.
 */
import type { BrandMail } from '../../src/brandmail';

type Muestra = {
  id: string;
  titulo: string;
  antes?: { heading: string; paragraphs: string[]; details?: { label: string; value: string }[]; action?: { label: string; url: string }; footnote?: string };
  msg: Omit<BrandMail, 'to' | 'subject'> & { subject: string };
};

const WEB = 'https://nubimio.com';
const PANEL = 'https://panel.nubimio.com';
const PRESUPUESTO = `${WEB}/presupuesto/ejemplo-token`;
const IBAN = 'ES00 0000 0000 0000 0000 0000';

const totales = [
  { label: 'Pago único', value: '145,20 € (impuestos incluidos)' },
  { label: 'Cuota anual', value: '36,30 € al año (impuestos incluidos)' },
];
const totalesAntes = [
  { label: 'Pago único', value: '145,20 € (impuestos incluidos)' },
  { label: 'Cuota anual', value: '36,30 € al año' },
];

export const MUESTRAS: Muestra[] = [
  {
    id: 'presupuesto-enviado',
    titulo: 'Presupuesto enviado al cliente (quotes.ts, emailQuoteToClient)',
    antes: {
      heading: 'Presupuesto PRE-2026-0001',
      paragraphs: ['Hola, Laura Martín:', 'Te enviamos el presupuesto «Web y correo profesional». Puedes consultarlo, aceptarlo o pedir cambios desde el enlace.'],
      details: [{ label: 'Título', value: 'Web y correo profesional' }, ...totalesAntes, { label: 'Válido hasta', value: '20/01/2027' }],
      action: { label: 'Ver presupuesto', url: PRESUPUESTO },
      footnote: 'Este presupuesto no es una factura. La factura se emite cuando se acepta.',
    },
    msg: {
      kind: 'quote',
      label: 'Presupuesto',
      preheader: 'Tu presupuesto «Web y correo profesional». Puedes revisarlo y aceptarlo en línea.',
      subject: 'Tu presupuesto PRE-2026-0001 · Nubimio',
      heading: 'Tu presupuesto PRE-2026-0001',
      paragraphs: [
        'Hola, Laura Martín:',
        'Te enviamos tu presupuesto. Puedes revisarlo y aceptarlo en línea, o solicitar cambios desde la misma página. También te lo adjuntamos en PDF.',
        'El pago se realiza con tarjeta desde un enlace de pago o por transferencia bancaria.',
      ],
      details: [{ label: 'Concepto', value: 'Web y correo profesional' }, ...totales, { label: 'Válido hasta', value: '20 de enero de 2027' }],
      action: { label: 'Revisar y aceptar el presupuesto', url: PRESUPUESTO },
      footnote: 'Este presupuesto no es una factura: la factura se emite cuando se acepta. Si tienes cualquier duda, responde a este correo y te atenderemos personalmente.',
    },
  },
  {
    id: 'presupuesto-aceptado-cliente',
    titulo: 'Presupuesto aceptado: confirmación y pago al cliente (quotes.ts, afterAccept)',
    antes: {
      heading: 'Presupuesto aceptado',
      paragraphs: [
        'Hola, Laura Martín:',
        'Se ha registrado la aceptación del presupuesto PRE-2026-0001. Gracias por tu confianza.',
        'Para empezar, realiza una transferencia de 145,20 € con estos datos:',
        'Activaremos tus servicios en cuanto recibamos el pago.',
      ],
      details: [
        { label: 'Presupuesto', value: 'PRE-2026-0001 · Web y correo profesional' },
        ...totalesAntes,
        { label: 'Importe', value: '145,20 €' },
        { label: 'IBAN', value: IBAN },
        { label: 'Titular', value: '[titular de la empresa]' },
        { label: 'Concepto', value: 'F-2026-0001' },
      ],
      action: { label: 'Ver presupuesto', url: PRESUPUESTO },
    },
    msg: {
      kind: 'quote_accepted',
      label: 'Presupuesto',
      preheader: 'Gracias por tu confianza. Te indicamos cómo realizar el pago.',
      subject: 'Presupuesto PRE-2026-0001 aceptado · Nubimio',
      heading: 'Presupuesto PRE-2026-0001 aceptado',
      paragraphs: [
        'Hola, Laura Martín:',
        'Hemos registrado la aceptación de tu presupuesto. Gracias por tu confianza.',
        'Puedes pagar con tarjeta desde un enlace de pago, en la página del presupuesto, o por transferencia bancaria con los datos del resumen.',
        'Activaremos tus servicios en cuanto recibamos el pago.',
      ],
      details: [
        { label: 'Presupuesto', value: 'PRE-2026-0001 · Web y correo profesional' },
        ...totales,
        { label: 'Importe', value: '145,20 €' },
        { label: 'IBAN', value: IBAN },
        { label: 'Titular de la cuenta', value: '[Titular de la cuenta bancaria]' },
        { label: 'Concepto de la transferencia', value: 'F20260001' },
      ],
      action: { label: 'Ver el presupuesto aceptado', url: PRESUPUESTO },
      footnote: 'Si tienes cualquier duda, responde a este correo y te atenderemos personalmente.',
    },
  },
  {
    id: 'presupuesto-aceptado-aviso',
    titulo: 'Presupuesto aceptado: aviso a la administración (quotes.ts, afterAccept)',
    antes: {
      heading: 'Presupuesto PRE-2026-0001 aceptado',
      paragraphs: [
        'Laura Martín ha aceptado el presupuesto «Web y correo profesional» (Clínica Dental Ejemplo).',
        'Pago único: 145,20 € (impuestos incluidos)',
        'Cuota anual: 36,30 € al año',
        'Se ha creado el borrador de la factura. Revísalo en la ficha de la cuenta.',
        'Los servicios y las cuotas empezarán cuando registres el cobro.',
      ],
    },
    msg: {
      kind: 'admin_notice',
      internal: true,
      subject: 'Presupuesto PRE-2026-0001 aceptado',
      heading: 'Presupuesto PRE-2026-0001 aceptado',
      preheader: 'Laura Martín ha aceptado PRE-2026-0001. Factura en borrador creada.',
      paragraphs: [
        '**Se ha creado el borrador de la factura.** Revisa el borrador antes de emitir la factura.',
        'Los servicios y las cuotas empezarán cuando registres el cobro.',
      ],
      details: [
        { label: 'Cliente', value: 'Clínica Dental Ejemplo' },
        { label: 'Aceptado por', value: 'Laura Martín' },
        { label: 'Presupuesto', value: 'Web y correo profesional' },
        ...totales,
      ],
      action: { label: 'Ver la factura en borrador', url: `${PANEL}/workspaces/ws_ejemplo?tab=facturacion` },
    },
  },
  {
    id: 'presupuesto-rechazado-aviso',
    titulo: 'Presupuesto rechazado: aviso a la administración (quotes.ts, rejectQuote)',
    antes: {
      heading: 'Presupuesto PRE-2026-0001 rechazado',
      paragraphs: ['Clínica Dental Ejemplo ha rechazado el presupuesto «Web y correo profesional».', 'Motivo: De momento preferimos esperar al año que viene.'],
    },
    msg: {
      kind: 'admin_notice',
      internal: true,
      subject: 'Presupuesto PRE-2026-0001 rechazado',
      heading: 'Presupuesto PRE-2026-0001 rechazado',
      preheader: 'Clínica Dental Ejemplo ha rechazado el presupuesto.',
      paragraphs: ['El cliente ha rechazado el presupuesto e indica este motivo:', 'De momento preferimos esperar al año que viene.'],
      details: [
        { label: 'Cliente', value: 'Clínica Dental Ejemplo' },
        { label: 'Presupuesto', value: 'Web y correo profesional' },
      ],
      action: { label: 'Abrir el presupuesto', url: `${PANEL}/quotes/quo_ejemplo` },
    },
  },
  {
    id: 'presupuesto-cambios-aviso',
    titulo: 'Cambios solicitados en un presupuesto: aviso a la administración (quotes.ts, commentQuote)',
    antes: {
      heading: 'Cambios solicitados en el presupuesto PRE-2026-0001',
      paragraphs: ['Clínica Dental Ejemplo ha solicitado cambios en el presupuesto «Web y correo profesional»:', 'Necesitamos tres buzones más para las recepcionistas.'],
    },
    msg: {
      kind: 'admin_notice',
      internal: true,
      subject: 'Cambios solicitados en el presupuesto PRE-2026-0001',
      heading: 'Cambios solicitados en el presupuesto PRE-2026-0001',
      preheader: 'Clínica Dental Ejemplo pide cambios en el presupuesto.',
      paragraphs: ['El cliente ha solicitado estos cambios:', 'Necesitamos tres buzones más para las recepcionistas.', 'Revisa el presupuesto y envíale una versión nueva.'],
      details: [
        { label: 'Cliente', value: 'Clínica Dental Ejemplo' },
        { label: 'Presupuesto', value: 'Web y correo profesional' },
      ],
      action: { label: 'Revisar el presupuesto', url: `${PANEL}/quotes/quo_ejemplo` },
    },
  },
  {
    id: 'presupuesto-transferencia-aviso',
    titulo: 'Transferencia notificada de un presupuesto: aviso a la administración (quotes.ts, notifyQuoteTransfer)',
    antes: {
      heading: 'El cliente indica que ha realizado la transferencia',
      paragraphs: [
        'Clínica Dental Ejemplo indica que ha realizado la transferencia del presupuesto PRE-2026-0001 (145,20 €, concepto F-2026-0001).',
        'Comprueba el cobro y regístralo en el presupuesto.',
      ],
    },
    msg: {
      kind: 'admin_notice',
      internal: true,
      subject: 'Transferencia notificada · presupuesto PRE-2026-0001',
      heading: 'El cliente indica que ha realizado la transferencia',
      preheader: 'Clínica Dental Ejemplo indica que ha pagado por transferencia.',
      paragraphs: ['El cliente indica que ha realizado la transferencia del presupuesto. Comprueba el ingreso en el banco y registra el cobro en el presupuesto.'],
      details: [
        { label: 'Cliente', value: 'Clínica Dental Ejemplo' },
        { label: 'Presupuesto', value: 'PRE-2026-0001' },
        { label: 'Importe', value: '145,20 €' },
        { label: 'Concepto', value: 'F20260001' },
      ],
      action: { label: 'Abrir el presupuesto', url: `${PANEL}/quotes/quo_ejemplo` },
    },
  },
  {
    id: 'presupuesto-inicio-fallido-aviso',
    titulo: 'Cobrado, pero los servicios no se han iniciado: aviso a la administración (quotes.ts, startOnPayment)',
    antes: {
      heading: 'Presupuesto PRE-2026-0001: servicios sin iniciar',
      paragraphs: [
        'El cobro está registrado, pero no se han podido iniciar las cuotas y los servicios: la cuenta factura en USD y el presupuesto está en EUR.',
        'Revisa la cuenta e inícialos desde la ficha del presupuesto.',
      ],
    },
    msg: {
      kind: 'admin_notice',
      internal: true,
      subject: 'Presupuesto PRE-2026-0001: cobrado, pero los servicios no se han iniciado',
      heading: 'Presupuesto PRE-2026-0001: servicios sin iniciar',
      preheader: 'El cobro está registrado, pero el inicio de los servicios ha fallado.',
      paragraphs: ['El cobro está registrado, pero **no se han podido iniciar las cuotas y los servicios**.', 'Revisa la cuenta e inícialos desde la ficha del presupuesto.'],
      details: [
        { label: 'Cliente', value: 'Clínica Dental Ejemplo' },
        { label: 'Presupuesto', value: 'PRE-2026-0001' },
        { label: 'Motivo', value: 'la cuenta factura en USD y el presupuesto está en EUR.' },
      ],
      action: { label: 'Abrir el presupuesto', url: `${PANEL}/quotes/quo_ejemplo` },
    },
  },
  {
    id: 'presupuesto-pago-pendiente',
    titulo: 'Recordatorio de pago de un presupuesto aceptado (quotes.ts, paymentRemindersTick)',
    antes: {
      heading: 'Pago pendiente',
      paragraphs: [
        'Hola, Laura Martín:',
        'El presupuesto PRE-2026-0001 («Web y correo profesional») está aceptado y falta el pago de 145,20 €.',
        'Activaremos tus servicios en cuanto lo recibamos.',
        'Si ya has realizado la transferencia, no es necesario que hagas nada más; también puedes notificárnoslo desde el enlace.',
      ],
      details: [
        { label: 'Importe', value: '145,20 €' },
        { label: 'IBAN', value: IBAN },
        { label: 'Titular', value: '[titular de la empresa]' },
        { label: 'Concepto', value: 'F-2026-0001' },
      ],
      action: { label: 'Ver presupuesto', url: PRESUPUESTO },
    },
    msg: {
      kind: 'quote_payment_reminder',
      label: 'Pago',
      preheader: 'Queda pendiente el pago de 145,20 €.',
      subject: 'Pago pendiente del presupuesto PRE-2026-0001 · Nubimio',
      heading: 'Pago pendiente del presupuesto PRE-2026-0001',
      paragraphs: [
        'Hola, Laura Martín:',
        'Tu presupuesto está aceptado y **queda pendiente el pago**.',
        'Puedes pagar con tarjeta desde un enlace de pago, en la página del presupuesto, o por transferencia bancaria con los datos del resumen.',
        'Activaremos tus servicios en cuanto recibamos el pago.',
        'Si ya has realizado la transferencia, no es necesaria ninguna otra gestión; también puedes notificárnoslo desde la página del presupuesto.',
      ],
      details: [
        { label: 'Presupuesto', value: 'PRE-2026-0001 · Web y correo profesional' },
        { label: 'Importe', value: '145,20 €' },
        { label: 'IBAN', value: IBAN },
        { label: 'Titular de la cuenta', value: '[Titular de la cuenta bancaria]' },
        { label: 'Concepto de la transferencia', value: 'F20260001' },
      ],
      action: { label: 'Ver el presupuesto', url: PRESUPUESTO },
    },
  },
  {
    id: 'presupuesto-caduca-pronto',
    titulo: 'Recordatorio de caducidad de un presupuesto (quotes.ts, quotesTick)',
    antes: {
      heading: 'El presupuesto PRE-2026-0001 caduca pronto',
      paragraphs: [
        'Hola, Laura Martín:',
        'El presupuesto «Web y correo profesional» es válido hasta el 20/01/2027. Si quieres seguir adelante, puedes aceptarlo o pedir cambios desde el enlace.',
      ],
      action: { label: 'Ver presupuesto', url: PRESUPUESTO },
    },
    msg: {
      kind: 'quote_reminder',
      label: 'Presupuesto',
      preheader: 'Tu presupuesto es válido hasta el 20 de enero de 2027.',
      subject: 'El presupuesto PRE-2026-0001 caduca pronto · Nubimio',
      heading: 'El presupuesto PRE-2026-0001 caduca pronto',
      paragraphs: [
        'Hola, Laura Martín:',
        'Te recordamos que tu presupuesto caduca pronto. Si quieres seguir adelante, puedes aceptarlo o solicitar cambios en línea antes de esa fecha.',
      ],
      details: [
        { label: 'Concepto', value: 'Web y correo profesional' },
        { label: 'Válido hasta', value: '20 de enero de 2027' },
      ],
      action: { label: 'Revisar y aceptar el presupuesto', url: PRESUPUESTO },
      footnote: 'Si tienes cualquier duda, responde a este correo y te atenderemos personalmente.',
    },
  },
  {
    id: 'solicitud-nueva-aviso',
    titulo: 'Solicitud nueva desde la web: aviso a la administración (requests.ts, enviarResumen con una)',
    antes: {
      heading: 'Solicitud nueva de presupuesto',
      paragraphs: ['Queremos una web para la clínica y correo para cuatro personas.'],
      details: [
        { label: 'Nombre', value: 'Laura Martín' },
        { label: 'Empresa', value: 'Clínica Dental Ejemplo' },
        { label: 'Correo electrónico', value: 'laura@clinica-ejemplo.es' },
        { label: 'Teléfono', value: '+34 600 000 000' },
        { label: 'Asunto', value: 'Web y correo profesional' },
      ],
    },
    msg: {
      kind: 'admin_notice',
      internal: true,
      label: 'Solicitud',
      preheader: 'Clínica Dental Ejemplo ha enviado una solicitud. Puedes contestar respondiendo a este correo.',
      subject: 'Solicitud nueva de presupuesto: Clínica Dental Ejemplo',
      heading: 'Solicitud nueva de presupuesto',
      paragraphs: ['Queremos una web para la clínica y correo para cuatro personas.'],
      details: [
        { label: 'Nombre', value: 'Laura Martín' },
        { label: 'Empresa', value: 'Clínica Dental Ejemplo' },
        { label: 'Correo electrónico', value: 'laura@clinica-ejemplo.es' },
        { label: 'Teléfono', value: '+34 600 000 000' },
        { label: 'Asunto', value: 'Web y correo profesional' },
      ],
      action: { label: 'Abrir la solicitud', url: `${PANEL}/requests?id=req_ejemplo` },
      footnote: 'Para contestar, responde a este correo: la respuesta le llega al cliente.',
    },
  },
  {
    id: 'solicitudes-nuevas-resumen-aviso',
    titulo: 'Varias solicitudes nuevas agrupadas: aviso a la administración (requests.ts, enviarResumen)',
    antes: {
      heading: '2 solicitudes nuevas',
      paragraphs: [
        'Se han recibido estas solicitudes:',
        '· Clínica Dental Ejemplo (presupuesto): Web y correo profesional',
        '· Laura Martín (soporte): No me llegan los correos',
      ],
    },
    msg: {
      kind: 'admin_notice',
      internal: true,
      label: 'Solicitud',
      preheader: 'Han llegado 2 solicitudes nuevas.',
      subject: '2 solicitudes nuevas',
      heading: '2 solicitudes nuevas',
      paragraphs: [
        'Han llegado estas solicitudes:',
        '· Clínica Dental Ejemplo (presupuesto): Web y correo profesional',
        '· Laura Martín (soporte): No me llegan los correos',
      ],
      action: { label: 'Ver las solicitudes', url: `${PANEL}/requests` },
    },
  },
  {
    id: 'cambio-documento-legal',
    titulo: 'Aviso de cambio en un documento legal (routes/legal.ts)',
    antes: {
      heading: 'Cambio en «Contrato de encargo»',
      paragraphs: [
        'Te informamos de que, a partir del 21-1-2027, se aplicará la versión 2026-12 de «Contrato de encargo».',
        'Se actualiza el plazo de entrega de la web.',
        'Si no estás de acuerdo, puedes oponerte respondiendo a este correo antes de esa fecha y, si no se encuentra una alternativa, dar de baja el servicio sin coste.',
      ],
      action: { label: 'Consultar el documento', url: `${WEB}/legal/contrato-de-encargo` },
    },
    msg: {
      kind: 'legal_change',
      label: 'Condiciones',
      preheader: 'A partir del 21 de enero de 2027 se aplicará una versión nueva de «Contrato de encargo».',
      subject: 'Cambio en «Contrato de encargo» · Nubimio',
      heading: 'Cambio en «Contrato de encargo»',
      paragraphs: [
        'Hola, Laura Martín:',
        'Te informamos de que, **a partir del 21 de enero de 2027**, se aplicará la versión 2026-12 de «Contrato de encargo».',
        'Se actualiza el plazo de entrega de la web.',
        'Si no estás de acuerdo, puedes oponerte respondiendo a este correo antes de esa fecha y, si no se encuentra una alternativa, dar de baja el servicio sin coste.',
      ],
      details: [
        { label: 'Documento', value: 'Contrato de encargo' },
        { label: 'Versión nueva', value: '2026-12' },
        { label: 'Se aplica desde', value: '21 de enero de 2027' },
      ],
      action: { label: 'Consultar el documento', url: `${WEB}/legal/contrato-de-encargo` },
    },
  },
  {
    id: 'factura-transferencia-aviso',
    titulo: 'Transferencia de una factura notificada desde el Área de clientes: aviso a la administración (routes/portal.ts)',
    antes: {
      heading: 'El cliente indica que ha realizado la transferencia',
      paragraphs: [
        'laura@clinica-ejemplo.es (cuenta «Clínica Dental Ejemplo») indica desde el Área de clientes que ha pagado por transferencia la factura F-2026-0002 de 36.30 EUR.',
        'Comprueba el ingreso en el banco y marca la factura como cobrada.',
      ],
    },
    msg: {
      kind: 'admin_notice',
      internal: true,
      subject: 'Transferencia notificada · factura F-2026-0002',
      heading: 'El cliente indica que ha realizado la transferencia',
      preheader: 'Clínica Dental Ejemplo indica que ha pagado la factura F-2026-0002 por transferencia.',
      paragraphs: ['El cliente indica desde el Área de clientes que ha pagado la factura por transferencia. Comprueba el ingreso en el banco y marca la factura como cobrada.'],
      details: [
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Notificado por', value: 'laura@clinica-ejemplo.es' },
        { label: 'Factura', value: 'F-2026-0002' },
        { label: 'Importe', value: '36,30 €' },
      ],
      action: { label: 'Abrir la facturación de la cuenta', url: `${PANEL}/workspaces/ws_ejemplo?tab=facturacion` },
    },
  },
  {
    id: 'clave-ia-creada',
    titulo: 'Aviso de seguridad a los propietarios: clave de IA creada (routes/portalgestion.ts)',
    antes: {
      heading: 'Se ha creado una clave de IA',
      paragraphs: [
        'Se ha creado la clave «Asistente de la web» en la cuenta «Clínica Dental Ejemplo» desde el Área de clientes.',
        'Si no la has creado tú ni nadie de tu equipo, revócala desde el Área de clientes y escríbenos.',
      ],
      details: [
        { label: 'Clave', value: 'skai_1a2b…' },
        { label: 'Creada por', value: 'laura@clinica-ejemplo.es' },
      ],
    },
    msg: {
      kind: 'ai_key',
      label: 'Seguridad',
      preheader: 'Aviso de seguridad: se ha creado una clave de IA en tu cuenta.',
      subject: 'Se ha creado una clave de IA · Nubimio',
      heading: 'Se ha creado una clave de IA',
      paragraphs: [
        'Hola, Clínica Dental Ejemplo:',
        'Se ha creado una clave de IA en tu cuenta desde el Área de clientes. Te avisamos por seguridad: el correo no incluye la clave.',
        'Si no la has creado tú ni nadie de tu equipo, **revócala desde el Área de clientes** y responde a este correo.',
      ],
      details: [
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Nombre de la clave', value: 'Asistente de la web' },
        { label: 'Clave', value: 'skai_1a2b…' },
        { label: 'Creada por', value: 'laura@clinica-ejemplo.es' },
      ],
      action: { label: 'Revisar las claves en el Área de clientes', url: `${WEB}/clientes` },
    },
  },
  {
    id: 'acceso-area-clientes',
    titulo: 'Enlace de acceso al Área de clientes (portalaccess.ts)',
    antes: {
      heading: 'Accede al Área de clientes',
      paragraphs: [
        'Se ha solicitado un enlace para acceder al Área de clientes de Nubimio con la cuenta «Clínica Dental Ejemplo».',
        'Pulsa el botón para acceder. El enlace caduca en 15 minutos y solo se puede usar una vez.',
      ],
      action: { label: 'Acceder', url: `${WEB}/clientes/acceso?t=ejemplo` },
      footnote: 'Si no has solicitado este acceso, ignora este correo: nadie podrá acceder sin el enlace.',
    },
    msg: {
      kind: 'portal_access',
      label: 'Acceso',
      preheader: 'Tu enlace de acceso caduca en 15 minutos y solo se puede usar una vez.',
      showUrl: true,
      subject: 'Tu enlace de acceso al Área de clientes de Nubimio',
      heading: 'Accede al Área de clientes',
      paragraphs: [
        'Hola, Clínica Dental Ejemplo:',
        'Se ha solicitado un enlace para acceder al Área de clientes con tu cuenta. Pulsa el botón para acceder.',
        'El enlace **caduca en 15 minutos** y solo se puede usar una vez.',
      ],
      details: [{ label: 'Cuenta', value: 'Clínica Dental Ejemplo' }],
      action: { label: 'Acceder al Área de clientes', url: `${WEB}/clientes/acceso?t=ejemplo` },
      footnote: 'Si no has solicitado este acceso, ignora este correo: nadie podrá acceder sin el enlace.',
    },
  },
  {
    id: 'invitacion-panel',
    titulo: 'Invitación al panel: crear la contraseña (passwordlinks.ts, invite)',
    antes: {
      heading: 'Crea tu contraseña',
      paragraphs: [
        'Se te ha concedido acceso al panel de la cuenta «Clínica Dental Ejemplo».',
        'Para empezar, crea tu contraseña con el botón. El enlace solo se puede usar una vez y caduca en 72 horas.',
      ],
      action: { label: 'Crear contraseña', url: `${PANEL}/crear-contrasena?t=ejemplo` },
      footnote: 'Si no esperabas este correo, puedes ignorarlo: tu acceso no cambia.',
    },
    msg: {
      kind: 'invite',
      label: 'Acceso',
      preheader: 'Te hemos dado acceso al panel. Crea tu contraseña para empezar.',
      showUrl: true,
      subject: 'Tu acceso al panel · Nubimio',
      heading: 'Crea tu contraseña',
      paragraphs: ['Hola, Clínica Dental Ejemplo:', 'Te hemos dado acceso al panel. Para empezar, crea tu contraseña con el botón.', 'El enlace solo se puede usar una vez y **caduca en 72 horas**.'],
      details: [
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Usuario', value: 'laura@clinica-ejemplo.es' },
      ],
      action: { label: 'Crear la contraseña', url: `${PANEL}/crear-contrasena?t=ejemplo` },
      footnote: 'Si no esperabas este correo, puedes ignorarlo.',
    },
  },
  {
    id: 'restablecer-contrasena',
    titulo: 'Restablecer la contraseña del panel (passwordlinks.ts, reset)',
    antes: {
      heading: 'Restablece tu contraseña',
      paragraphs: [
        'Se ha solicitado un enlace para restablecer la contraseña de tu acceso al panel.',
        'El enlace solo se puede usar una vez y caduca en 2 horas. Al usarlo se cierran las sesiones abiertas.',
      ],
      action: { label: 'Restablecer contraseña', url: `${PANEL}/crear-contrasena?t=ejemplo` },
      footnote: 'Si no esperabas este correo, puedes ignorarlo: tu acceso no cambia.',
    },
    msg: {
      kind: 'password',
      label: 'Acceso',
      preheader: 'Enlace para restablecer tu contraseña. Caduca en 2 horas.',
      showUrl: true,
      subject: 'Restablece tu contraseña · Nubimio',
      heading: 'Restablece tu contraseña',
      paragraphs: [
        'Hola, Clínica Dental Ejemplo:',
        'Se ha solicitado un enlace para restablecer la contraseña de tu acceso al panel.',
        'El enlace solo se puede usar una vez y **caduca en 2 horas**. Al usarlo se cierran las sesiones abiertas.',
      ],
      details: [
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Usuario', value: 'laura@clinica-ejemplo.es' },
      ],
      action: { label: 'Restablecer la contraseña', url: `${PANEL}/crear-contrasena?t=ejemplo` },
      footnote: 'Si no esperabas este correo, puedes ignorarlo: tu acceso no cambia.',
    },
  },
  {
    id: 'acceso-recuperado',
    titulo: 'Aviso de seguridad: acceso recuperado con un código (routes/auth.ts)',
    antes: {
      heading: 'Se ha recuperado el acceso a tu cuenta',
      paragraphs: [
        'Se ha cambiado la contraseña de tu cuenta con un código de recuperación y se han cerrado las demás sesiones.',
        'Te quedan 7 códigos de recuperación sin usar.',
        'Si no has sido tú, recupera el acceso con otro de tus códigos o avisa a quien administra el servicio. Después, genera códigos nuevos en «Mi perfil» y revisa tus passkeys y tokens de API.',
      ],
    },
    msg: {
      kind: 'password',
      label: 'Seguridad',
      preheader: 'Aviso de seguridad: se ha cambiado tu contraseña con un código de recuperación.',
      subject: 'Se ha recuperado el acceso a tu cuenta · Nubimio',
      heading: 'Se ha recuperado el acceso a tu cuenta',
      paragraphs: [
        'Hola, Clínica Dental Ejemplo:',
        'Se ha cambiado la contraseña de tu cuenta con un código de recuperación y se han cerrado las demás sesiones.',
        'Te quedan 7 códigos de recuperación sin usar.',
        '**Si no has sido tú**, recupera el acceso con otro de tus códigos o avisa a quien administra el servicio. Después, genera códigos nuevos en «Mi perfil» y revisa tus passkeys y tokens de API.',
      ],
      details: [{ label: 'Usuario', value: 'laura@clinica-ejemplo.es' }],
    },
  },
  {
    id: 'bienvenida-area-clientes',
    titulo: 'Bienvenida al Área de clientes (clientaccounts.ts, sendPortalWelcome)',
    antes: {
      heading: 'Te damos la bienvenida a Nubimio',
      paragraphs: [
        'Se ha creado la cuenta «Clínica Dental Ejemplo» con tu correo electrónico.',
        'Desde el Área de clientes puedes consultar tus presupuestos, facturas y servicios. Para acceder, introduce tu correo electrónico y recibirás un enlace de acceso. No necesitas contraseña.',
      ],
      action: { label: 'Accede al Área de clientes', url: `${WEB}/clientes/entrar` },
      footnote: 'Si tienes cualquier duda, escribe a hola@nubimio.com.',
    },
    msg: {
      kind: 'welcome',
      label: 'Bienvenida',
      preheader: 'Tu cuenta está creada. Así accedes al Área de clientes.',
      subject: 'Tu acceso al Área de clientes de Nubimio',
      heading: 'Te damos la bienvenida a Nubimio',
      paragraphs: [
        'Hola, Laura Martín:',
        'Hemos creado tu cuenta con este correo electrónico.',
        'Desde el Área de clientes puedes consultar tus presupuestos, facturas y servicios. Para acceder, introduce tu correo electrónico y recibirás un enlace de acceso: **no necesitas contraseña**.',
      ],
      details: [
        { label: 'Cuenta', value: 'Clínica Dental Ejemplo' },
        { label: 'Correo de acceso', value: 'laura@clinica-ejemplo.es' },
      ],
      action: { label: 'Acceder al Área de clientes', url: `${WEB}/clientes/entrar` },
      footnote: 'Si tienes cualquier duda, responde a este correo o escribe a hola@nubimio.com.',
    },
  },
];
