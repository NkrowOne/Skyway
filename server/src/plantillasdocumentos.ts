/**
 * Tipos de documento de un cliente y sus plantillas.
 *
 * Los textos son del departamento Legal de Nubimio y no se redactan aquí: el
 * contrato de encargo es el de `src/pages/contrato-encargo.astro` y las
 * condiciones a medida, las de `docs/legal/condiciones-a-medida.md`, en el
 * repositorio de Nubimio; el anexo a medida lo entregó Legal el 22-12-2026. Si
 * Legal cambia uno, se cambia aquí con su versión en el mismo encargo. Un documento ya generado no cambia nunca: lo que se firma
 * es su PDF.
 *
 * Un tipo sin plantilla solo admite subir el PDF. Un tipo nuevo es una línea en
 * `TIPOS_DOCUMENTO`.
 */
import { TEXTO_CAMBIOS } from './condicionesrenovacion';

export interface TipoDocumento {
  id: string;
  titulo: string;
  /** Cuándo hace falta, para quien lo elige en el panel. */
  ayuda: string;
  /** Lo firman las dos partes. Un certificado o una evaluación solo se archivan. */
  seFirma: boolean;
  /** Legal aconseja certificado electrónico (nunca es obligatorio). */
  aconsejaCertificado?: boolean;
  /**
   * Qué prueba si se archiva sin firmar, y por eso se conserva al suprimir los
   * datos del cliente: el contrato (5 años) o un pago (6 años). Sin valor, se
   * borra (Legal, 22-12-2026). Lo firmado se conserva siempre.
   */
  prueba?: 'contrato' | 'pago';
  /** Sus 5 años cuentan desde que se retira o deja de usarse, no desde el fin del contrato (Legal, 22-12-2026). */
  plazoDesdeUso?: boolean;
  /** Documentación interna: es de Nubimio y no de un cliente. Nunca sale en un Área de clientes. */
  interno?: boolean;
}

export const TIPOS_DOCUMENTO: readonly TipoDocumento[] = [
  { id: 'encargo', titulo: 'Contrato de protección de datos', ayuda: 'Todos los clientes con web o correo alojados.', seFirma: true, prueba: 'contrato' },
  { id: 'medida', titulo: 'Condiciones del servicio a medida', ayuda: 'Webs y aplicaciones a medida.', seFirma: true, prueba: 'contrato' },
  { id: 'anexo_medida', titulo: 'Anexo de servicios a medida', ayuda: 'Datos de salud o asistente con IA.', seFirma: true, aconsejaCertificado: true, prueba: 'contrato' },
  { id: 'anexo_asistente', titulo: 'Anexo del asistente con inteligencia artificial', ayuda: 'Webs con un asistente que usa la cuenta de Google de Nubimio y guarda las conversaciones más de 30 días. En los demás casos, el anexo de servicios a medida.', seFirma: true, prueba: 'contrato' },
  { id: 'permiso_web', titulo: 'Autorización para mostrar su web', ayuda: 'El cliente permite que nubimio.com muestre su web como ejemplo. Es voluntaria.', seFirma: true, prueba: 'contrato', plazoDesdeUso: true },
  { id: 'evaluacion', titulo: 'Evaluación de impacto', ayuda: 'La hace el cliente con nuestra ayuda. No se firma: se archiva.', seFirma: false },
  { id: 'renuncia_copia', titulo: 'Renuncia a la copia de los datos', ayuda: 'El cliente causa baja y renuncia a la copia de sus datos.', seFirma: true, prueba: 'contrato' },
  { id: 'supresion', titulo: 'Certificado de supresión', ayuda: 'Se entrega al suprimir los datos de un cliente.', seFirma: false },
  { id: 'pago', titulo: 'Factura o justificante de pago', ayuda: 'Facturas y justificantes que no están en Facturación. Se conservan 6 años.', seFirma: false, prueba: 'pago' },
  { id: 'proveedor', titulo: 'Contrato con un proveedor', ayuda: 'Contratos de Nubimio con quien nos presta un servicio.', seFirma: false, interno: true },
  { id: 'proveedor_datos', titulo: 'Acuerdo de protección de datos con un proveedor', ayuda: 'El que exige el artículo 28 del RGPD a quien trata datos por encargo de Nubimio.', seFirma: false, interno: true },
  { id: 'tramite', titulo: 'Trámite con un organismo', ayuda: 'Altas, comunicaciones y sus justificantes de registro.', seFirma: false, interno: true },
  { id: 'empresa', titulo: 'Documento de la empresa', ayuda: 'Seguros, contrato de la oficina, análisis y otros documentos propios.', seFirma: false, interno: true },
  { id: 'otro', titulo: 'Otro documento', ayuda: 'Cualquier otro documento de la relación.', seFirma: true },
];

/** Los tipos que, archivados, prueban un contrato o un pago. */
export const tiposDePrueba = (prueba: NonNullable<TipoDocumento['prueba']>): string[] => TIPOS_DOCUMENTO.filter((t) => t.prueba === prueba).map((t) => t.id);

export const tipoDocumento = (id: string): TipoDocumento | undefined => TIPOS_DOCUMENTO.find((t) => t.id === id);

/** Lo que tiene de particular una cuenta y decide qué documentos necesita. */
export const CASOS = [
  { id: 'medida', titulo: 'Web o aplicación a medida', documentos: ['medida'] },
  { id: 'salud', titulo: 'Datos de salud', documentos: ['anexo_medida', 'evaluacion'] },
  { id: 'ia', titulo: 'Asistente con inteligencia artificial', documentos: ['anexo_medida'] },
  { id: 'juridico', titulo: 'Actividad jurídica (secreto profesional o datos penales)', documentos: ['encargo'] },
] as const satisfies readonly { id: string; titulo: string; documentos: readonly string[] }[];

export type CasoId = (typeof CASOS)[number]['id'];
export const ID_CASOS = CASOS.map((c) => c.id) as [CasoId, ...CasoId[]];

export interface CampoPlantilla {
  id: string;
  rotulo: string;
  tipo: 'texto' | 'parrafo' | 'casilla';
  ayuda?: string;
  /** Valor de partida, para no escribir siempre lo mismo. */
  valor?: string;
}

export interface Plantilla {
  tipo: string;
  version: string;
  /** Cómo se nombra en la frase de las firmas: «este contrato». */
  clase: string;
  subtitulo?: string;
  entrada: string;
  cuerpo: string;
  /** Datos que hay que dar al generar, además de los de las partes. Todos obligatorios, salvo las casillas. */
  campos: readonly CampoPlantilla[];
  /**
   * Desde qué versión hace falta que el titular vuelva a autorizar la firma
   * automática: la que aumente la responsabilidad de Nubimio, cambie precios o
   * añada un servicio (Legal, 22-12-2026). Sin valor, vale la que ya dio.
   */
  autorizarDesde?: string;
  /** Lo que tiene que saber quien lo genera. */
  aviso?: string;
}

/** Cláusula 4 ampliada para despachos y asesorías (Legal, 22-12-2026). */
export const CLAUSULA_JURIDICA =
  'El Cliente comunica que ejerce una actividad jurídica y que sus correos, formularios y bases de datos pueden contener categorías especiales de datos (artículo 9 del RGPD) y datos relativos a condenas e infracciones penales (artículo 10 del RGPD), así como información sujeta a secreto profesional. Nubimio lo tiene en cuenta al aplicar las medidas del anexo I y no utiliza esos datos para ningún otro fin.';

export const PLANTILLAS: readonly Plantilla[] = [
  {
    tipo: 'encargo',
    version: '1.3',
    clase: 'este contrato',
    subtitulo: 'Encargo del tratamiento, artículo 28 del RGPD',
    entrada: `Este contrato regula el tratamiento de datos personales que Nubimio realiza por cuenta del Cliente al prestarle el alojamiento de su sitio web y de su correo profesional, conforme al artículo 28 del Reglamento (UE) 2016/679 (en adelante, «RGPD») y a la Ley Orgánica 3/2018 (en adelante, «LOPDGDD»). Cualquier cambio se comunica por correo electrónico con treinta (30) días de antelación.{{#retroactivo}} Se aplica también a los datos tratados desde el inicio de los servicios, aunque sea anterior a la firma.{{/retroactivo}}

De una parte, como responsable del tratamiento, el «Cliente». De otra parte, Nubimio, como encargado del tratamiento.`,
    campos: [
      { id: 'subencargados', rotulo: 'Subencargados', tipo: 'parrafo', ayuda: 'Uno por línea: qué hace, su país y la garantía de la transferencia.' },
      { id: 'juridico', rotulo: 'El cliente ejerce una actividad jurídica', tipo: 'casilla', ayuda: 'Añade a la cláusula 4 el secreto profesional y los datos penales.' },
      { id: 'retroactivo', rotulo: 'Los servicios ya estaban en marcha', tipo: 'casilla', ayuda: 'El contrato cubre también los datos tratados antes de la firma.' },
    ],
    cuerpo: `## 1. Objeto

Nubimio presta al Cliente el alojamiento de su sitio web y de su correo profesional. Para ello trata, por cuenta del Cliente, los datos personales contenidos en sus buzones, en los formularios y bases de datos de su sitio web y en los textos e imágenes que entregue para publicarlos en él.

## 2. Duración

La de los servicios contratados.

## 3. Naturaleza y finalidad

Almacenamiento, transmisión, copia de seguridad y, cuando el Cliente lo solicite, exportación y supresión de los datos, con la única finalidad de prestar los servicios contratados.

Estadísticas de visitas. Por encargo del Cliente, Nubimio elabora totales diarios de las visitas a su sitio web y se los muestra en su Área de clientes. No utiliza cookies ni identificadores y no guarda la dirección IP para ese fin.

Estadísticas detalladas. Solo si el Cliente las activa, y solo de los visitantes que lo acepten en el aviso de cookies, Nubimio trata por cuenta del Cliente un identificador al azar, las páginas recorridas y los datos técnicos de la visita, y conserva la prueba de ese consentimiento. No utiliza estos datos para fines propios ni los combina con los de otros sitios web.

## 4. Datos y personas afectadas

Datos identificativos y de contacto, contenido de los correos electrónicos y de sus adjuntos, mensajes enviados a través de los formularios del sitio web y al asistente con inteligencia artificial, textos e imágenes entregados para publicarlos y datos técnicos de conexión de quienes lo visitan. Personas afectadas: empleados, clientes, proveedores y contactos del Cliente y visitantes de su sitio web. El Cliente no alojará categorías especiales de datos (artículo 9 del RGPD) sin comunicarlo antes a Nubimio.{{#juridico}}

${CLAUSULA_JURIDICA}{{/juridico}}

## 5. Instrucciones

Nubimio trata los datos únicamente siguiendo las instrucciones documentadas del Cliente, que son este contrato y las que el Cliente le dé por escrito. Le informará de inmediato si considera que una instrucción infringe la normativa de protección de datos. Si el Derecho de la Unión o de los Estados miembros le obliga a tratar los datos, se lo comunicará antes, salvo que ese Derecho lo prohíba.

## 6. Confidencialidad

Las personas autorizadas para tratar los datos están sujetas a un deber de confidencialidad. Nubimio no accede al contenido de los buzones salvo a petición del Cliente o cuando sea imprescindible para resolver una incidencia, y deja constancia de cada acceso.

## 7. Seguridad

Nubimio aplica las medidas técnicas y organizativas del anexo I, adecuadas al riesgo (artículo 32 del RGPD).

## 8. Subencargados

El Cliente autoriza a Nubimio a recurrir a los subencargados del anexo II. Nubimio le informará por correo electrónico de cualquier alta o sustitución con treinta (30) días de antelación; el Cliente podrá oponerse y, si no se encuentra una alternativa, dar de baja los servicios sin coste. Nubimio impone a cada subencargado, mediante contrato, las mismas obligaciones de protección de datos y responde ante el Cliente de su cumplimiento.

## 9. Transferencias internacionales

Solo se realizan con alguna de las garantías del capítulo V del RGPD, que se indican en el anexo II para cada subencargado.

## 10. Derechos de las personas afectadas

Nubimio comunicará al Cliente, en un plazo máximo de cinco (5) días hábiles, cualquier solicitud de ejercicio de derechos que reciba, y no la responderá por sí mismo salvo autorización del Cliente. Le ayudará a atenderla, en particular exportando o suprimiendo los datos.

## 11. Violaciones de la seguridad

Nubimio notificará al Cliente cualquier violación de la seguridad que afecte a sus datos sin dilación indebida y, en todo caso, en un plazo máximo de cuarenta y ocho (48) horas desde que tenga constancia de ella, con la información del artículo 33.3 del RGPD de que disponga.

## 12. Colaboración

Nubimio ayudará al Cliente en las evaluaciones de impacto y en las consultas previas a la autoridad de control cuando procedan (artículos 35 y 36 del RGPD).

## 13. Fin de los servicios y cambio de proveedor

El Cliente puede dejar los servicios en cualquier momento, para pasar a otro proveedor o a sus propios sistemas, sin preaviso mínimo. Nubimio le ayudará en el traslado, mantendrá los servicios y su seguridad mientras dure y lo completará en un plazo máximo de treinta (30) días naturales. No cobra nada por el traslado ni por la entrega de los datos. El Cliente puede ampliar ese plazo una vez, por el tiempo que considere necesario; durante la ampliación, los servicios se cobran a su precio normal.

Nubimio entregará al Cliente una copia de sus datos: los buzones en un formato estándar, los ficheros publicados de su sitio web, sus bases de datos y los datos de su cuenta. No se incluyen las contraseñas, las claves ni el código interno de las herramientas de Nubimio. El Cliente podrá descargarlos durante al menos treinta (30) días naturales desde que termine el traslado o, si no lo hay, desde el fin de los servicios.

Pasado ese plazo, o antes si el Cliente lo pide por escrito, Nubimio suprimirá los datos en los treinta (30) días siguientes y le enviará un certificado de supresión. En las copias de seguridad se suprimen cuando caducan, en siete (7) meses como máximo; si antes se restaura una copia, los datos se vuelven a suprimir. Nubimio podrá conservar datos bloqueados mientras puedan derivarse responsabilidades de la relación (artículo 33.4 de la LOPDGDD) y los que la ley le obligue a conservar.

El procedimiento, los formatos de entrega, el país en el que están los servidores y las medidas frente al acceso de autoridades de otros países se publican en la página «Cambio de proveedor» del sitio web de Nubimio.

## 14. Demostración del cumplimiento y auditorías

Nubimio pondrá a disposición del Cliente la información necesaria para demostrar el cumplimiento de este contrato y permitirá las auditorías que el Cliente solicite con un preaviso razonable.

## 15. Responsabilidad

Si Nubimio trata los datos para fines propios o infringe este contrato, será considerado responsable de ese tratamiento (artículo 28.10 del RGPD).

## Anexo I. Medidas de seguridad

- Cifrado en tránsito: HTTPS en el sitio web y TLS en el correo.
- Acceso de administración con autenticación fuerte (llaves de acceso).
- Contraseñas guardadas únicamente con una función de resumen (hash).
- Aislamiento de cada servicio.
- Copias de seguridad externas, cifradas antes de salir del servidor con una clave que el proveedor de almacenamiento no tiene, y comprobación mensual de que las copias pueden leerse enteras.
- Registro de los accesos de administración.
- Actualizaciones de seguridad aplicadas de forma periódica.
- Procedimiento de gestión y notificación de violaciones de la seguridad.

## Anexo II. Subencargados

{{subencargados}}`,
  },
  {
    tipo: 'medida',
    version: '1.3',
    clase: 'estas condiciones',
    entrada: 'Estas condiciones se aplican al presupuesto {{presupuesto}} y forman parte de él.',
    campos: [{ id: 'presupuesto', rotulo: 'Número del presupuesto', tipo: 'texto' }],
    cuerpo: `## 1. Objeto

Este presupuesto describe la web y las funciones que Nubimio diseña, construye, publica y mantiene para su negocio. Lo que no figure en él se presupuesta aparte.

## 2. Precios

Los importes no incluyen el IVA, que se añade al tipo vigente. El presupuesto es válido durante el plazo indicado en él.

## 3. Forma de pago

El alta se paga en dos mitades: el 50 % al aceptar este presupuesto y el 50 % al publicar la web. Las cuotas empiezan el día de la publicación. Puede pagar con tarjeta o por transferencia, con el enlace de pago que recibirá. El trabajo comienza una vez recibido el primer pago.

## 4. Fases

Primero le enseñamos una maqueta de la portada y de la pantalla principal para su visto bueno. Después construimos la web en una dirección de prueba, que usted revisa antes de publicarla. Le pediremos los textos, las fotografías y los datos que solo usted tiene; los plazos estimados cuentan desde que los recibimos.

## 5. Revisión y entrega

Durante la revisión puede pedir los ajustes que encajen con lo presupuestado. Un cambio de alcance (una función nueva, otra sección) se presupuesta aparte antes de hacerlo. La web se publica en su dominio cuando usted da el visto bueno.

## 6. Cuota y cambios

La cuota incluye el alojamiento, las copias de seguridad, las actualizaciones de seguridad, el correo del plan, el soporte y hasta 30 minutos al mes de cambios de contenido, que no se acumulan. El tiempo que los supere se cobra aparte y solo se hace si usted lo acepta. Sin permanencia: puede darse de baja en cualquier momento y la baja se hace efectiva al terminar el periodo pagado.

## 6 bis. Cambios de precio y de condiciones

${TEXTO_CAMBIOS}

## 7. Contenidos

Usted garantiza que tiene derecho a usar los textos, las fotografías, los logotipos y los datos que nos entrega, y responde de ellos frente a terceros. Las imágenes que aporte Nubimio son propias o con licencia de uso.

## 8. Propiedad

Su dominio, sus contenidos y sus datos son siempre suyos. El diseño hecho para usted es de uso exclusivo de su negocio. El código y las piezas reutilizables (plantilla, motor de reservas, asistente) son de Nubimio, y usted los usa mientras tenga el servicio contratado; la cesión del código se puede contratar aparte. Los componentes de código abierto se rigen por sus licencias.

## 9. Al darse de baja

Tiene al menos 30 días para descargar sus contenidos, sus datos y sus correos. No cobramos por entregárselos ni por ayudarle a trasladar su dominio a otro proveedor.

## 10. Protección de datos

Al alojar su web y tratar los datos de sus clientes, Nubimio actúa como encargado del tratamiento según el contrato de encargo publicado en nubimio.com/contrato-encargo, que acepta junto con este presupuesto. Si la web trata datos de salud o usa un asistente con inteligencia artificial, se firma además el anexo de servicios a medida antes de activarla. Usted, como responsable, publica su aviso legal y su política de privacidad; le entregamos un modelo para que lo revise y complete.

## 11. Asistente con inteligencia artificial

Si el presupuesto lo incluye, el asistente se presenta como tal, ofrece hablar con una persona y no da consejo médico, jurídico ni de otro tipo profesional. Puede equivocarse: responde con la información que usted nos facilita y usted revisa su configuración antes de publicarlo. Las conversaciones se guardan 30 días y no se usan para entrenar modelos.

## 12. Servicios de terceros

Las funciones que dependen de servicios ajenos (por ejemplo, Google Calendar o WhatsApp) se rigen también por las condiciones de esos servicios, y dejan de funcionar si el tercero las modifica o las retira; en ese caso le proponemos una alternativa.

## 13. Responsabilidad

Nubimio corrige sin coste los fallos de funcionamiento de lo entregado mientras el servicio esté contratado. Fuera de los casos de dolo o culpa grave, la responsabilidad de Nubimio se limita al importe pagado por el servicio en los últimos 12 meses.

## 14. Destinatarios

Esta propuesta se dirige a empresas y profesionales. Al aceptarla, usted declara que contrata para su actividad empresarial o profesional.

## 15. Facturas

Usted acepta recibir las facturas en formato electrónico, por correo y en su Área de clientes.

## 16. Contacto

Para cualquier consulta sobre este presupuesto, puede escribirnos a hola@nubimio.com.`,
  },
  {
    tipo: 'anexo_medida',
    version: '1.2',
    clase: 'este anexo',
    subtitulo: 'Anexo al contrato de protección de datos',
    entrada: '',
    aviso:
      'Antes de activar el servicio: evaluación de impacto hecha, si procede (artículo 35 del RGPD), acuerdo de tratamiento aceptado con cada proveedor de la lista y plazos de borrado puestos en el sistema.',
    campos: [
      { id: 'servicio', rotulo: 'Servicio', tipo: 'texto', ayuda: 'Por ejemplo: web con reserva de citas.' },
      { id: 'presupuesto', rotulo: 'Número del presupuesto', tipo: 'texto' },
      { id: 'personas', rotulo: 'Personas afectadas', tipo: 'texto', valor: 'clientes', ayuda: 'Pacientes, clientes o usuarios.' },
      { id: 'datos', rotulo: 'Datos que se tratan', tipo: 'parrafo', valor: 'nombre, teléfono, correo electrónico, servicio solicitado, fecha y hora' },
      { id: 'proveedores', rotulo: 'Proveedores que intervienen', tipo: 'parrafo', ayuda: 'De cada uno: nombre, país, función y garantía de la transferencia.' },
      { id: 'salud', rotulo: 'Trata datos de salud u otros datos especialmente protegidos', tipo: 'casilla', ayuda: 'Las citas se cambian con un código de un solo uso, no con un enlace.' },
      { id: 'categorias', rotulo: 'Categorías especiales', tipo: 'texto', valor: 'datos de salud, incluido el hecho de pedir una cita en un centro sanitario', ayuda: 'Solo salen en el anexo si se marca que los trata.' },
      { id: 'citas', rotulo: 'Incluye reserva de citas', tipo: 'casilla' },
      { id: 'asistente', rotulo: 'Incluye asistente con inteligencia artificial', tipo: 'casilla' },
    ],
    cuerpo: `## A. Condiciones comunes

**1. Objeto.** Este anexo completa el contrato de protección de datos firmado entre {{cliente}} (el «Cliente») y Nubimio para el servicio «{{servicio}}», del presupuesto {{presupuesto}}. En lo que no diga este anexo se aplica el contrato.

**2. Papeles.** El Cliente es el responsable del tratamiento y decide para qué se usan los datos. Nubimio los trata como encargado, solo para prestar el servicio y según las instrucciones del Cliente.

**3. Personas y datos.** Personas afectadas: {{personas}} del Cliente. Datos: {{datos}}. Categorías especiales: {{#salud}}{{categorias}}{{/salud}}{{^salud}}ninguna{{/salud}}. No se piden ni se guardan el número ni la copia del DNI.

**4. Obligaciones del Cliente.** El Cliente informa a las personas afectadas, dispone de una base jurídica para tratar sus datos y, si son de categorías especiales, de una de las excepciones del artículo 9.2 del RGPD. Realiza la evaluación de impacto cuando sea obligatoria; Nubimio le ayuda y le facilita la información del servicio.

**5. Seguridad añadida.** El acceso al panel es individual, con doble factor o llave de acceso, y queda registrado. Los datos se transmiten cifrados. Los avisos por correo o por mensaje no incluyen el motivo de la cita ni otros datos de salud.

**6. Proveedores.** Además de los indicados en el contrato, intervienen: {{proveedores}}. El Cliente los autoriza con la firma de este anexo. Cualquier cambio se comunica con treinta (30) días de antelación, y el Cliente puede oponerse.

**7. Fin del servicio.** El Cliente puede descargar sus datos durante al menos treinta (30) días naturales. Después se suprimen como indica el contrato.

{{#citas}}## B. Reserva de citas

**8.** Las citas se conservan doce (12) meses desde su fecha y después se suprimen. El sistema de citas no es una historia clínica: el Cliente conserva la suya en sus propios sistemas durante el plazo que le exija la ley.

**9.** Para consultar, cambiar o anular una cita se envía {{#salud}}un código de un solo uso al teléfono o al correo con el que se reservó.{{/salud}}{{^salud}}un enlace privado al correo con el que se reservó. El enlace abre solo esa cita y deja de funcionar cuando pasa su fecha.{{/salud}}{{/citas}}

{{#asistente}}## C. Asistente con inteligencia artificial

**10.** El asistente se identifica desde el primer mensaje con la frase «Soy un asistente con IA» y ofrece en todo momento hablar con una persona del Cliente.

**11.** El asistente informa sobre los servicios, los horarios y las citas. No da diagnósticos, no valora síntomas ni urgencias, no da consejo médico, jurídico ni de otro tipo profesional y no toma decisiones sobre las personas. Ante una urgencia, indica que se llame al 112.

**12.** El asistente pide que no se escriban datos de salud ni otros datos sensibles que no sean necesarios para la cita. Las conversaciones se conservan treinta (30) días y después se suprimen. Ni Nubimio ni el proveedor de inteligencia artificial las utilizan para entrenar modelos.

**13.** El Cliente revisa y aprueba la información que usa el asistente antes de publicarlo, y comunica a Nubimio cualquier error. El asistente puede equivocarse, por lo que sus respuestas no sustituyen la atención del Cliente.{{/asistente}}`,
  },
  {
    // Texto de Legal del 22-12-2026. El proveedor es fijo: con otro cambian las garantías, y el texto lo revisa Legal.
    tipo: 'anexo_asistente',
    version: '1.0',
    clase: 'este anexo',
    subtitulo: 'Anexo al contrato de protección de datos',
    entrada: '',
    aviso:
      'Antes de enviarlo, lo revisa Legal. Comprueba también que el contrato de protección de datos de esta cuenta incluye a Google en sus subencargados, que la cuenta de Google tiene el pago activado y que la web muestra el aviso del asistente.',
    campos: [
      { id: 'del_negocio', rotulo: 'Forma de nombrar el negocio', tipo: 'texto', valor: 'del negocio', ayuda: 'Por ejemplo: del despacho, de la clínica o del taller.' },
      { id: 'asesoramiento', rotulo: 'Asesoramiento que no ofrece', tipo: 'texto', valor: 'asesoramiento profesional', ayuda: 'Por ejemplo: asesoramiento jurídico.' },
      { id: 'excluido', rotulo: 'Información que no debe recibir', tipo: 'texto', valor: 'otra información confidencial', ayuda: 'Se añade a las categorías especiales de datos. En un despacho: información de un caso.' },
      { id: 'plazo', rotulo: 'Plazo de las conversaciones', tipo: 'texto', valor: 'doce (12) meses', ayuda: 'El que aplica de verdad la web, contado desde el último mensaje.' },
    ],
    cuerpo: `**1. Objeto.** Este anexo completa el contrato de protección de datos firmado entre el Cliente y Nubimio, y añade a su objeto el asistente con inteligencia artificial del sitio web del Cliente. En lo que no diga este anexo se aplica el contrato.

**2. Tratamiento.** Para preparar cada respuesta, Nubimio envía a Google los mensajes del visitante y la información pública del sitio web relacionada con su pregunta. Las conversaciones se guardan en la base de datos del sitio web para que el Cliente pueda consultarlas.

**3. Personas y datos.** Personas afectadas: visitantes que escriben al asistente. Datos: el contenido de sus mensajes y, si los facilitan, su nombre y sus datos de contacto. El asistente no está destinado a recibir datos de categorías especiales ni {{excluido}}. Si un visitante los escribe, se aplica la cláusula 4 del contrato.

**4. Proveedor.** Interviene Google Cloud EMEA Limited (Irlanda), que puede tratar los datos en EE. UU. y en otros países con las garantías del anexo II del contrato. El Cliente lo autoriza con la firma de este anexo.

**5. Uso de los datos.** Ni Nubimio ni Google utilizan las conversaciones para entrenar modelos de inteligencia artificial. Google puede conservarlas durante un tiempo limitado para detectar usos indebidos y cumplir obligaciones legales.

**6. Plazo.** Las conversaciones se suprimen {{plazo}} después del último mensaje, o antes si el Cliente lo pide.

**7. Funcionamiento.** El asistente informa al visitante de que es un sistema de inteligencia artificial y le ofrece los datos de contacto {{del_negocio}}. Ofrece información general, que no constituye {{asesoramiento}}, y no toma decisiones sobre las personas. Puede equivocarse.

**8. Obligaciones del Cliente.** El Cliente informa del asistente en su política de privacidad, revisa la información que utiliza y comunica a Nubimio cualquier error. Puede pedir en cualquier momento que se desactive.`,
  },
  {
    tipo: 'permiso_web',
    version: '1.1',
    clase: 'esta autorización',
    entrada: '',
    campos: [
      { id: 'del_negocio', rotulo: 'Forma de nombrar el negocio', tipo: 'texto', valor: 'del negocio', ayuda: 'Por ejemplo: del despacho, de la clínica o del taller.' },
      { id: 'imagenes', rotulo: 'Imágenes que se muestran', tipo: 'texto', valor: 'imágenes y vídeos de su web', ayuda: 'Siempre con datos de ejemplo.' },
    ],
    cuerpo: `{{firmante}}, {{papel}} de {{cliente}}, autoriza a Nubimio a mostrar en nubimio.com y en los perfiles de Nubimio en redes sociales (Instagram, TikTok y YouTube) el nombre y el logotipo {{del_negocio}}, {{imagenes}} con datos de ejemplo, un enlace a su web y una descripción del trabajo realizado, como ejemplo de cliente real.

La autorización es gratuita y voluntaria, y no afecta a los servicios contratados ni a su precio. No incluye fotografías de personas, datos de clientes {{del_negocio}}, opiniones ni recomendaciones. Cualquier otro uso requiere un permiso nuevo.

Si prefiere limitarla a nubimio.com, puede indicarlo antes de firmar y le enviaremos otra versión.

Puede retirarla en cualquier momento escribiendo a hola@nubimio.com. Nubimio dejará de mostrar estos contenidos en un plazo máximo de 5 días laborables.`,
  },
];

const seguido = (t: string): string => t.replace(/\s+/g, '');

/** El anexo II de la web, el último del contrato, dice los mismos subencargados que la lista (uno por línea). */
export function mismosSubencargados(lista: string, publicado: string): boolean {
  // La copia guardada termina con las direcciones de los enlaces (`textoDePagina`).
  const texto = publicado.split('\n\nEnlaces: ')[0];
  return seguido(texto).endsWith(seguido(`Anexo II. Subencargados ${lista.replace(/^- /gm, '')}`));
}

/**
 * Las cláusulas de la plantilla, hasta el primer dato que se rellena y sin lo
 * que añade una casilla, son las que publica la web. Se comparan sin espacios:
 * las etiquetas de la página dejan los suyos.
 */
export function coincideConPublicado(p: Plantilla, publicado: string): boolean {
  const clausulas = p.cuerpo
    .replace(/\{\{#([a-z_]+)\}\}[\s\S]*?\{\{\/\1\}\}/g, '')
    .split('{{')[0]
    .replace(/^(?:## |- )/gm, '');
  return seguido(publicado).includes(seguido(clausulas));
}

export const plantillaDe = (tipo: string): Plantilla | undefined => PLANTILLAS.find((p) => p.tipo === tipo);

/**
 * Rellena una plantilla: `{{campo}}` por su valor, `{{#casilla}}…{{/casilla}}`
 * solo si está marcada y `{{^casilla}}…{{/casilla}}` solo si no. Un campo sin
 * valor es un error: un contrato no sale con huecos.
 */
export function rellenar(texto: string, valores: Record<string, string>): string {
  // Una casilla puede llevar otra dentro.
  const casillas = (t: string): string =>
    t.replace(/\{\{([#^])([a-z_]+)\}\}([\s\S]*?)\{\{\/\2\}\}/g, (_, modo: string, casilla: string, dentro: string) =>
      (modo === '#') === (valores[casilla] === 'si') ? casillas(dentro) : '',
    );
  return casillas(texto)
    .replace(/\{\{([a-z_]+)\}\}/g, (_, campo: string) => {
      const v = valores[campo]?.trim();
      if (!v) throw new Error(`Falta el campo «${campo}» de la plantilla.`);
      return v;
    });
}

/** El texto completo para leerlo sin un cliente delante: cada dato que falta y el principio y el fin de cada parte opcional, entre corchetes. */
export function textoParaLeer(p: Plantilla): string {
  const rotulo = (id: string): string => p.campos.find((c) => c.id === id)?.rotulo ?? id.replace(/_/g, ' ');
  const abrir = (t: string): string =>
    t.replace(/\{\{([#^])([a-z_]+)\}\}([\s\S]*?)\{\{\/\2\}\}/g, (_, modo: string, id: string, dentro: string) => {
      const [, antes, resto] = /^(\s*(?:(?:## |- ))?)([\s\S]*)$/.exec(abrir(dentro))!;
      return `${antes}[${modo === '#' ? 'Solo si' : 'Salvo si'}: ${rotulo(id)}] ${resto.trimEnd()} [Fin]${/\s*$/.exec(resto)![0]}`;
    });
  return abrir(`${p.entrada}\n\n${p.cuerpo}`).replace(/\{\{([a-z_]+)\}\}/g, (_, id: string) => `[${rotulo(id)}]`);
}
