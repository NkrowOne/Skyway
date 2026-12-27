# Panel del propietario: qué hay que atender y quién avisa

Auditoría del panel de administración: lo que el propietario tiene que hacer **a
mano** y lo que puede pasar **sin que se entere**. Para cada cosa, dónde se veía,
si avisaba alguien y qué se ha hecho. El resultado es «Pendiente»
([FUNCIONALIDAD.md §6.10](FUNCIONALIDAD.md)): una bandeja en la página de inicio,
un contador en el menú, un resumen diario por correo y alertas que se abren y se
cierran solas.

## Resultado de la auditoría

«Antes» es el estado previo a «Pendiente». «Bandeja» quiere decir que sale en
«Pendiente» con el enlace a la pantalla donde se resuelve y cuenta en el resumen
diario.

| Qué | Dónde se veía | Aviso antes | Hueco | Ahora |
| --- | --- | --- | --- | --- |
| Solicitud nueva o ampliación solicitada desde el Área de clientes | Solicitudes, con su contador | Alerta y correo agrupado | Si no se contesta, nadie insiste | Bandeja; urgente a las 12 h (la web promete responder en menos de 24). Su alerta se cierra al atenderla |
| Presupuesto aceptado sin cobrar | Un chip en la lista de presupuestos | Alerta y correo al aceptar, una vez | Sin seguimiento: el cobro se queda esperando | Bandeja, con el importe; urgente a los 7 días |
| El cliente notifica que ha realizado la transferencia (presupuesto o factura) | Dentro del presupuesto o de la factura | Alerta y correo, una vez | Hay que acordarse de comprobar el banco | Lo primero de la bandeja, urgente. Su alerta se cierra al registrar el cobro |
| Presupuesto aceptado con los servicios sin iniciar | Solo dentro del presupuesto | Ninguno | El cliente paga y sus cuotas no empiezan | Bandeja |
| Activación de un servicio fallida | Solo dentro del presupuesto | Alerta y correo | Sin enlace desde ningún listado | Bandeja, urgente, con el motivo |
| Activación atascada (pendiente más de 30 min) | Solo dentro del presupuesto | Ninguno | Nadie se entera | Bandeja y alerta automática |
| El cliente pide cambios en un presupuesto | Lista de presupuestos | Alerta y correo | Sin seguimiento | Bandeja |
| Presupuesto enviado a punto de caducar | Lista de presupuestos | Recordatorio solo al cliente | El propietario no lo sabe | Bandeja, 3 días antes |
| Borrador de presupuesto olvidado (más de 3 días) | Lista de presupuestos | Ninguno | — | Bandeja, informativo |
| Borradores de factura por emitir | Ficha de la cuenta y Contabilidad | Ninguno | El ciclo genera el borrador y espera | Bandeja, por cuenta. Paso recomendado: emisión automática |
| El ciclo de una cuenta no se puede facturar | Registro de auditoría | Ninguno | Solo lo ve quien lee el registro | Bandeja y alerta automática |
| Facturas vencidas y cuentas suspendidas o canceladas por impago | Ficha de la cuenta y Alertas | Alertas | La alerta no enlazaba a la cuenta | Bandeja, con lo que se debe; «Abrir la cuenta» en Alertas |
| Correos que no salen | Ajustes → Últimos envíos | Solo auditoría | El cliente no recibe su presupuesto y nadie lo sabe | Bandeja y alerta por los canales (no por correo); urgente si el último envío falló |
| Una cuenta con más buzones que los contratados, o con buzones contratados que no caben en su plan de correo | En ningún sitio | Ninguno | Se utilizan sin cobrar, o el cliente ha pagado un buzón que no puede crear | Bandeja, con las cifras: atención y urgente. Nunca se elimina ningún buzón |
| Correo saliente sin configurar o sin respaldo | Ajustes | Ninguno | — | Puesta en marcha |
| Cuenta cerca de su tope de IA o en el tope | Consumo de IA de la cuenta | Ninguno | El servicio del cliente se para sin avisar | Bandeja y alerta (80 % atención, 100 % urgente), a precio de venta |
| Cuentas con IA sin tope de gasto | Ficha de la cuenta | Ninguno | — | Bandeja, informativo, se puede omitir |
| Modelos de IA permitidos sin precio | Contabilidad | Ninguno | Sus peticiones se rechazan y nadie lo sabe | Bandeja y alerta |
| Servidor remoto caído | Red de servidores | Alerta `server_down` | — | También en la bandeja |
| Disco del servidor casi lleno | Monitor | Ninguno para el disco del servidor | Las copias y los despliegues fallan después | Bandeja y alerta (85 % atención, 95 % urgente, con correo) |
| Copias fallidas, bases caídas, servicios caídos, despliegues fallidos | Alertas | Alertas | Repartidas, sin resumen | Agrupadas por familia en la bandeja |
| Let's Encrypt bloqueado | Ajustes | Ninguno | — | Bandeja, urgente |
| Un dominio deja de apuntar al servidor (el cliente cambia su DNS o lo deja caducar) | Pestaña del servicio, solo al pulsar «Comprobar DNS» | Ninguno | La web del cliente se cae y nadie lo sabe | Sondeo cada 6 horas (`vigiladominios.ts`); bandeja y alerta, urgente, tras dos comprobaciones seguidas |
| El certificado de un dominio no se renueva o deja de ser válido | En ningún sitio | Ninguno | Los visitantes ven un aviso de seguridad | Bandeja y alerta: atención a menos de 14 días de caducar, urgente a 3 o si ya no es válido |
| Configuración incompleta (datos fiscales, IBAN, correo, Área de clientes, catálogo, Mailway, canales) | Repartida en cuatro páginas | Solo el aviso del IBAN al aceptarse un presupuesto | No hay una lista de lo que falta | Puesta en marcha, dentro de «Pendiente» |
| Lo que se hace a mano y puede ir solo (emitir y enviar facturas, facturar al aceptar, presupuestar ampliaciones, autoservicio) | Cada ajuste en su página | Ninguno | El propietario no sabe que existe | Pasos «Recomendado» de la puesta en marcha |
| Avisos de negocio que se quedaban abiertos | Alertas | — | Las alertas activas seguían enseñando lo ya resuelto | Se cierran solos cuando su asunto deja de estar pendiente y pasan al historial (también «cambios pedidos», al enviar la versión nueva, y «servicios sin iniciar», al iniciarlos) |
| El cliente no paga una factura | Alertas del panel | Solo al propietario | El cliente no recibía ningún recordatorio | Aviso por correo al cliente en cada etapa (vencida, suspendida, cancelada), opt-in en Contabilidad → Ajustes → «Vencimiento e impago»; paso «Recomendado» de la puesta en marcha |

## Lo que queda fuera

| Qué | Por qué |
| --- | --- |
| Dominios de redirecciones y nombres prepublicados de un cambio de dominio | El sondeo mira los dominios de los servicios en marcha. Los de un cambio de dominio ya los comprueba su asistente |
| Caducidad del registro de un dominio (la fecha del registrador) | Hay que preguntar a WHOIS/RDAP por cada dominio. Cuando caduca, su DNS deja de responder y entonces sí avisa el sondeo |
| Aviso en origen de los borradores del ciclo y de `billing_cycle_error` | Vive en `billingauto.ts`. Hoy se detecta desde fuera (la bandeja y una alerta cada 10 minutos) |

Los pasos de la puesta en marcha y los asuntos de IA enlazan a su apartado de
Contabilidad (`/accounting?tab=ajustes#empresa`, `#banco`, `#automatizacion`,
`#impago`; `/accounting?tab=ia#gateway`, `#margen`, `#proveedores`). Con el
inicio «al cobrar» (`on_payment`, el modo por defecto), un presupuesto aceptado
y sin cobrar dice que sus servicios se inician al registrar el cobro, y no
cuenta como «servicios sin iniciar» hasta que esté cobrado.

## Cómo se mantiene

- Un asunto nuevo se añade en un recolector de `server/src/pendientes.ts`: una
  consulta con su límite, sin red, con el enlace a donde se resuelve y sin
  secretos ni costes.
- Para que además abra una alerta por los canales, su tipo se añade a
  `TIPOS_CON_ALERTA` en `server/src/resumendiario.ts`.
- Cada tipo nuevo lleva su prueba en `server/test/pendientes.test.ts`.
