import { NOMBRES_CORREO_ALTA, NOMBRES_CORREO_BUZON, NOMBRES_RENOVACION, NOMBRES_WEB, PRODUCTOS_CORREO_NEGOCIO } from './nombrescatalogo';
import type { QuoteSettings } from './quotes';

/**
 * Un .es que caduca en este plazo se paga antes de trasladarlo (Eduardo, 26-12-2026). Dondominio cobra y renueva
 * si quedan 30 días o menos, y el traslado puede tardar 10. Lo dicen la pregunta al cliente, el cobro y las condiciones.
 */
export const MARGEN_TRASLADO_DIAS = 45;

/**
 * Condiciones por defecto de los presupuestos sin web, redactadas por Legal
 * (22-12-2026). Sustituyen enteras a las generales, que hablan de la web. Las de
 * «Solo correo» describen los dos planes, y el presupuesto dice cuál se contrata:
 * así ninguno sale con el precio del otro. Se cambian en «Área de clientes» →
 * «Presupuestos» sin tocar el código.
 */
export const CONDICIONES_SOLO_CORREO = `1. Precios. Los importes no incluyen el IVA, que se añade al tipo vigente. El presupuesto es válido durante el plazo indicado en él.

2. Correo profesional. El plan que contrata es el que figura en este presupuesto. Plan Básico: alta del servicio, por 49 € + IVA en un único pago, y buzones de 2 GB, por 15 € + IVA cada uno al año; admite un dominio y hasta 5 buzones. Plan Negocio: alta del servicio, por 79 € + IVA en un único pago, y buzones de 5 GB, por 25 € + IVA cada uno al año; admite hasta 3 dominios y 15 buzones. Los buzones se pagan también el primer año. No incluye una página web ni el registro o la renovación de dominios. El traslado de los mensajes de su correo actual solo se incluye si figura en este presupuesto.

3. Pago. Puede pagar con tarjeta o por transferencia bancaria, con el enlace de pago que recibirá al aceptar el presupuesto. El plazo es de 7 días desde la aceptación. El servicio se pone en marcha una vez recibido el pago. Si no se recibe en 30 días, el pedido se cancela sin ningún coste para usted.

4. Su dominio. El servicio utiliza el dominio o los dominios que usted indique, que ya son suyos y seguirán siéndolo. Usted se encarga de mantenerlos registrados y al corriente de pago. Para activar el correo hay que cambiar la configuración de cada dominio (DNS). Le enviaremos los datos exactos, y usted, o quien gestione su dominio, hace el cambio. Mientras no se haga, el correo de ese dominio no llegará a los buzones nuevos.

5. Renovación. Los buzones se renuevan cada año en la misma fecha, por 15 € + IVA cada uno en el plan Básico o por 25 € + IVA cada uno en el plan Negocio. Le avisaremos por correo antes de cada renovación. Puede darse de baja en cualquier momento antes de esa fecha, sin permanencia ni penalización. Si una renovación no se paga en la fecha de vencimiento de su factura, le avisaremos por correo. A los 14 días del vencimiento podremos suspender el acceso al correo, y a los 45 días terminará el contrato. Al terminar el contrato, por baja o por falta de pago, tiene al menos 30 días para descargar sus correos y sus datos, sin coste.

6. Protección de datos. Al alojar su correo, Nubimio trata datos por cuenta de usted. Ese tratamiento se rige por el contrato de encargo del tratamiento publicado en nubimio.com/contrato-encargo, que acepta junto con este presupuesto. Sus propios datos se tratan como se explica en nubimio.com/privacidad.

7. Destinatarios. Esta propuesta se dirige a empresas y profesionales. Al aceptarla, usted declara que contrata para su actividad empresarial o profesional.

8. Contacto. Para cualquier consulta sobre este presupuesto, puede escribirnos a hola@nubimio.com.

9. Facturas. Usted acepta recibir las facturas en formato electrónico, por correo y en su Área de clientes.

10. Información sobre el servicio de correo. Nubimio es una microempresa que presta un servicio de correo electrónico independiente de la numeración. Por ello se acoge a la excepción del artículo 64.2 de la Ley 11/2022, General de Telecomunicaciones, y no está obligada a respetar los derechos que esa ley reconoce a los usuarios finales en su título III, capítulo IV. Esto no afecta a sus derechos en protección de datos ni a los que le dan estas condiciones.

11. Trabajos adicionales. Corregir un fallo nuestro y responder por correo a una duda sencilla no tiene coste. Se cobran a 19,50 € + IVA por cada 30 minutos la ayuda para configurar sus dispositivos o para aprender a usar el servicio, la recuperación de contenidos que haya borrado usted y el traslado de los mensajes de su correo anterior. Antes de empezar le diremos el importe total y solo haremos el trabajo si usted lo acepta.`;

/** Los puntos que cambian cuando Nubimio registra el dominio de «Solo correo»; los demás son los mismos. */
const CON_DOMINIO: Readonly<Record<string, string>> = {
  '2': `2. Correo profesional. El plan que contrata es el que figura en este presupuesto. Plan Básico: alta del servicio, por 49 € + IVA en un único pago, y buzones de 2 GB, por 15 € + IVA cada uno al año; admite un dominio y hasta 5 buzones. Plan Negocio: alta del servicio, por 79 € + IVA en un único pago, y buzones de 5 GB, por 25 € + IVA cada uno al año; admite hasta 3 dominios y 15 buzones. Los buzones se pagan también el primer año. Cada dominio que registra Nubimio cuesta 12 € + IVA al año si es .es o 20 € + IVA al año si es .com, también el primer año. Ese precio se aplica a los dominios que cuestan a Nubimio hasta 15 € + IVA al año. Si el que elige cuesta más, la diferencia se suma cada año, y verá el importe exacto antes de pagar. No incluye una página web. El traslado de los mensajes de su correo actual solo se incluye si figura en este presupuesto.`,
  '4': `4. Su dominio. Nubimio registra cada dominio que usted elija una vez recibido el pago. Si en ese momento ya no está disponible, podrá elegir otro o pedir la devolución de su importe. Se registra a su nombre, como titular, y puede solicitar en cualquier momento su código de transferencia. Nubimio lo configura para el correo. Un dominio ya registrado no se puede cambiar por otro ni devolver. Se aplican las condiciones de dominios publicadas en nubimio.com/condiciones-dominios.`,
  '5': `5. Renovación. Los servicios se renuevan cada año: los buzones, por 15 € + IVA cada uno en el plan Básico o por 25 € + IVA cada uno en el plan Negocio, y cada dominio, por 12 € + IVA si es .es o por 20 € + IVA si es .com. Le avisaremos por correo antes de cada renovación. Puede darse de baja en cualquier momento antes de esa fecha, sin permanencia ni penalización. Si una renovación no se paga en la fecha de vencimiento de su factura, le avisaremos por correo. A los 14 días del vencimiento podremos suspender el acceso al correo, y a los 45 días terminará el contrato. Un dominio cuya renovación no se paga puede caducar. Al terminar el contrato, por baja o por falta de pago, tiene al menos 30 días para descargar sus correos y sus datos, sin coste.`,
};

/** Y los que cambian cuando el cliente traslada a Nubimio un dominio que ya tiene. La renovación es la misma. */
const CON_TRASLADO: Readonly<Record<string, string>> = {
  ...CON_DOMINIO,
  '2': `2. Correo profesional. El plan que contrata es el que figura en este presupuesto. Plan Básico: alta del servicio, por 49 € + IVA en un único pago, y buzones de 2 GB, por 15 € + IVA cada uno al año; admite un dominio y hasta 5 buzones. Plan Negocio: alta del servicio, por 79 € + IVA en un único pago, y buzones de 5 GB, por 25 € + IVA cada uno al año; admite hasta 3 dominios y 15 buzones. Los buzones se pagan también el primer año. Cada dominio que usted traslada a Nubimio cuesta 12 € + IVA al año si es .es o 20 € + IVA al año si es .com, desde la primera renovación que haga Nubimio. Ese precio se aplica a los dominios que cuestan a Nubimio hasta 15 € + IVA al año. Si el suyo cuesta más, la diferencia se suma cada año, y verá el importe exacto antes de pagar. No incluye una página web. El traslado de los mensajes de su correo actual solo se incluye si figura en este presupuesto.`,
  '4': `4. Su dominio. El dominio ya es suyo y seguirá siéndolo. Usted lo traslada a Nubimio con el código de transferencia que le da su proveedor actual. El primer pago corresponde a la primera renovación que haga Nubimio: en los .es, en la fecha de caducidad que ya tenga el dominio, o al trasladarlo si caduca en ${MARGEN_TRASLADO_DIAS} días o menos; en los .com, al trasladarlo, porque el traslado añade un año. Antes del traslado le confirmaremos el importe y la fecha. Hasta que el traslado termine, la renovación sigue a cargo de su proveedor actual. Nubimio lo configura para el correo. Puede solicitar en cualquier momento su código para llevarlo a otro proveedor. Se aplican las condiciones de dominios publicadas en nubimio.com/condiciones-dominios.`,
};

const conPuntos = (cambios: Readonly<Record<string, string>>): string =>
  CONDICIONES_SOLO_CORREO.split('\n\n')
    .map((punto) => cambios[punto.split('.', 1)[0]] ?? punto)
    .join('\n\n');

export const CONDICIONES_CORREO_CON_DOMINIO = conPuntos(CON_DOMINIO);
export const CONDICIONES_CORREO_CON_TRASLADO = conPuntos(CON_TRASLADO);

/** Un dominio nuevo, o su sobrecoste, para quien ya es cliente. */
export const CONDICIONES_DOMINIO = `1. Precio. El dominio cuesta 12 € + IVA al año si es .es o 20 € + IVA al año si es .com. El precio es el mismo el primer año y en cada renovación. Ese precio se aplica a los dominios que cuestan a Nubimio hasta 15 € + IVA al año. Si el que elige cuesta más, la diferencia se suma cada año, y verá el importe exacto antes de pagar. El presupuesto es válido durante el plazo indicado en él.

2. Pago. Puede pagar con tarjeta o por transferencia bancaria, con el enlace de pago que recibirá al aceptar el presupuesto. El plazo es de 7 días desde la aceptación. Si no se recibe en 30 días, el pedido se cancela sin ningún coste para usted.

3. Registro. Usted elige el nombre y Nubimio lo registra una vez recibido el pago. Si en ese momento ya no está disponible, podrá elegir otro o pedir la devolución del importe. Un dominio ya registrado no se puede cambiar por otro ni devolver: revise que está bien escrito antes de aceptar.

4. Titular. El dominio se registra a su nombre, como titular. Puede solicitar en cualquier momento su código de transferencia, sin coste.

5. Renovación y baja. El dominio se renueva cada año. Le avisaremos por correo antes de cada renovación. Puede darse de baja en cualquier momento antes de esa fecha, sin permanencia ni penalización. El dominio sigue siendo suyo hasta que caduque.

6. Falta de pago. Si la renovación no se paga, le avisaremos por correo y el dominio no se renovará. Al caducar dejarán de funcionar la web y el correo que lo utilicen, y otra persona podrá registrarlo. Sus demás servicios con Nubimio no cambian.

7. Condiciones aplicables. Se aplican las condiciones de dominios publicadas en nubimio.com/condiciones-dominios. Sus datos se tratan como se explica en nubimio.com/privacidad.

8. Destinatarios. Esta propuesta se dirige a empresas y profesionales. Al aceptarla, usted declara que contrata para su actividad empresarial o profesional.

9. Contacto y facturas. Para cualquier consulta puede escribirnos a hola@nubimio.com. Usted acepta recibir las facturas en formato electrónico, por correo y en su Área de clientes.`;

/**
 * Las del dominio para el .com que sustituye al .es incluido en un plan. Solo cambia
 * su precio, que sale del presupuesto. Las demás cláusulas son las de Legal, sin tocar.
 */
export function condicionesComEnLugarDeEs(condiciones: string, importe: string): string {
  const precio = `Su plan incluye un dominio .es. Si elige un .com en su lugar, cuesta ${importe} + IVA al año.`;
  const general = /^1\. Precio\. El dominio cuesta [^\n]*? si es \.com\./;
  return general.test(condiciones) ? condiciones.replace(general, () => `1. Precio. ${precio}`) : `${precio}\n\n${condiciones}`;
}

/** El traslado a Nubimio de un dominio que el cliente ya tiene, sin nada más. */
export const CONDICIONES_TRASLADO = `1. Precio. El dominio cuesta 12 € + IVA al año si es .es o 20 € + IVA al año si es .com. Ese precio se aplica a los dominios que cuestan a Nubimio hasta 15 € + IVA al año. Si el suyo cuesta más, la diferencia se suma cada año, y verá el importe exacto antes de aceptar. El presupuesto es válido durante el plazo indicado en él.

2. Primer pago. Corresponde a la primera renovación que haga Nubimio. En los .es, se paga en la fecha de caducidad que ya tenga el dominio, y el traslado no tiene coste. Si caduca en ${MARGEN_TRASLADO_DIAS} días o menos, se paga antes del traslado, con un año de renovación incluido. En los .com se paga antes del traslado, que añade un año a la fecha de caducidad. Este presupuesto indica el importe y la fecha que corresponden a su dominio.

3. Forma de pago. Puede pagar con tarjeta o por transferencia bancaria, con el enlace de pago que recibirá. Cuando el pago es anterior al traslado, el plazo es de 7 días desde la aceptación. Si no se recibe en 30 días, el pedido se cancela sin ningún coste para usted.

4. Traslado. Usted tiene que figurar como titular del dominio, desbloquearlo en su proveedor actual, facilitarnos el código de transferencia y confirmar el traslado cuando se lo soliciten por correo. Suele completarse en un máximo de 10 días. Un .com no suele poder trasladarse en los 60 días posteriores a su registro o a su último traslado. Hasta que el traslado termine, la renovación sigue a cargo de su proveedor actual. Si el traslado no se completa, le devolvemos el importe que haya pagado por él.

5. Web y correo. El traslado cambia quién gestiona el dominio y no mueve por sí mismo su web ni su correo. Mantenemos la configuración que tenga su dominio, salvo los cambios acordados con usted.

6. Titular. El dominio sigue siendo suyo y figura a su nombre. Puede solicitar en cualquier momento su código de transferencia, sin coste.

7. Renovación y baja. El dominio se renueva cada año. Le avisaremos por correo antes de cada renovación. Puede darse de baja en cualquier momento antes de esa fecha, sin permanencia ni penalización. El dominio sigue siendo suyo hasta que caduque.

8. Falta de pago. Si la renovación no se paga, le avisaremos por correo y el dominio no se renovará. Al caducar dejarán de funcionar la web y el correo que lo utilicen, y otra persona podrá registrarlo. Sus demás servicios con Nubimio no cambian.

9. Condiciones aplicables. Se aplican las condiciones de dominios publicadas en nubimio.com/condiciones-dominios. Sus datos se tratan como se explica en nubimio.com/privacidad.

10. Destinatarios. Esta propuesta se dirige a empresas y profesionales. Al aceptarla, usted declara que contrata para su actividad empresarial o profesional.

11. Contacto y facturas. Para cualquier consulta puede escribirnos a hola@nubimio.com. Usted acepta recibir las facturas en formato electrónico, por correo y en su Área de clientes.`;

/** Los ajustes guardados antes conservan el límite anterior: se leen con el vigente, y así lo dicen también los presupuestos nuevos. */
export const conMargenVigente = (texto: string): string =>
  texto
    .replace('o al trasladarlo si caduca en 30 días o menos', `o al trasladarlo si caduca en ${MARGEN_TRASLADO_DIAS} días o menos`)
    .replace('Si caduca en 30 días o menos, se paga antes del traslado, que incluye un año de renovación.', `Si caduca en ${MARGEN_TRASLADO_DIAS} días o menos, se paga antes del traslado, con un año de renovación incluido.`);

/** Un importe como lo escriben las condiciones: «12 €» o «12,50 €». */
export function comoEnElTexto(cents: number): string {
  return `${Math.floor(cents / 100)}${cents % 100 ? `,${String(cents % 100).padStart(2, '0')}` : ''} €`;
}

type Condiciones = Pick<QuoteSettings, 'defaultTerms' | 'mailOnlyTerms' | 'mailDomainTerms' | 'mailTransferTerms' | 'domainTerms' | 'transferTerms'>;

/** Qué condiciones llevan escrito el precio de cada producto. `mitad`: el texto da el de media hora. */
const PRECIOS_ESCRITOS: { nombres: readonly string[]; en: (keyof Condiciones)[]; mitad?: true }[] = [
  { nombres: NOMBRES_WEB, en: ['defaultTerms'] },
  { nombres: NOMBRES_RENOVACION, en: ['defaultTerms'] },
  { nombres: ['Espacio adicional de la web, 10 GB al mes'], en: ['defaultTerms'] },
  { nombres: ['Desarrollo a medida, hora'], en: ['defaultTerms', 'mailOnlyTerms', 'mailDomainTerms', 'mailTransferTerms'], mitad: true },
  { nombres: [...NOMBRES_CORREO_ALTA, ...NOMBRES_CORREO_BUZON, ...PRODUCTOS_CORREO_NEGOCIO], en: ['mailOnlyTerms', 'mailDomainTerms', 'mailTransferTerms'] },
];
const EN_DOMINIO: (keyof Condiciones)[] = ['domainTerms', 'transferTerms', 'mailDomainTerms', 'mailTransferTerms', 'defaultTerms'];

/**
 * Productos cuyo precio del catálogo no aparece en las condiciones que acepta el
 * cliente. Las condiciones llevan los precios escritos, porque un presupuesto
 * aceptado conserva su texto: si se cambia uno y no el otro, el presupuesto
 * cobraría un importe y prometería otro. Unas condiciones generales vacías no
 * prometen nada.
 */
export function preciosFueraDeCondiciones(productos: { name: string; price_cents: number; dominio: boolean }[], textos: Condiciones): string[] {
  const dice = (texto: string, cents: number): boolean => {
    const t = texto.replace(/\u00a0/g, ' ');
    const importe = comoEnElTexto(cents);
    for (let i = t.indexOf(importe); i >= 0; i = t.indexOf(importe, i + 1)) if (!/[\d.,]/.test(t[i - 1] ?? '')) return true;
    return false;
  };
  return productos
    .filter((p) => {
      const escrito = PRECIOS_ESCRITOS.find((x) => x.nombres.includes(p.name));
      const suyos = p.dominio ? EN_DOMINIO : (escrito?.en ?? []);
      return suyos.some((k) => textos[k].trim() && !dice(textos[k], escrito?.mitad ? p.price_cents / 2 : p.price_cents));
    })
    .map((p) => p.name);
}
