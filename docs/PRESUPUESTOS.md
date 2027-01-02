# Presupuestos, solicitudes y alta de cliente

Cómo Skyway prepara, envía y cierra presupuestos; cómo recibe las solicitudes
de la web pública y del Área de clientes, y cómo da de alta un cliente en un
solo paso. Todas las rutas de este documento son de administrador
(`requireAuth` + `requireAdmin`); las del cliente (enlace público y Área de
clientes) están en [AREA-CLIENTES.md](AREA-CLIENTES.md).

Código: `server/src/quotes.ts` (modelo, totales, aceptación, PDF y tarea
programada), `server/src/requests.ts`, `server/src/clientaccounts.ts`,
`server/src/brandmail.ts` (correo de marca), `server/src/provision.ts`
(aprovisionamiento) y las rutas `server/src/routes/quotes.ts`,
`routes/requests.ts`, `routes/onboarding.ts`, `routes/launch.ts` (lanzar cliente
y trabajos) y `routes/portalservicios.ts` (ampliaciones del Área de clientes).

## Modelo

| Tabla | Para qué |
|---|---|
| `quotes` | El presupuesto vivo: cliente (o cuenta), líneas en JSON, descuento, anticipo, plan, validez, estado y los datos de cada paso (envío, vista, aceptación, facturas, cuotas). |
| `quote_versions` | Cada versión enviada, congelada (contenido + hash SHA-256). El cliente acepta una versión, nunca el borrador. |
| `quote_events` | Historial (ver «Eventos»). |
| `quote_counters` | Numeración `PRE-<año>-<nnnn>`, propia de cada año. |
| `requests` | Solicitudes (presupuesto, cambio, soporte, otra) de la web, del Área de clientes o del panel. |
| `provision_jobs` | Un trabajo por línea que activa algo en la cuenta, con su estado, intentos y próximo intento (ver «Aprovisionamiento»). |

**Recomendaciones de otros servicios** (LSSI, art. 21; `ofertas.ts`): por correo
están desactivadas y el cliente las activa en «Mis datos»
(`PUT /api/portal/accounts/:ws/offers`; decisión de Legal, 25-12-2026). Una web
anterior enseñaba una nota al aceptar y enviaba su versión en `offersNotice`,
que sigue admitido y queda en la prueba de la aceptación. La cuenta tiene tres
estados (`offers.state`): `informado` (las activó, o vio la nota: se le puede
recomendar), `sin_ofertas` (se ha opuesto: se mantiene en todos sus
presupuestos) y `sin_informar` (no las ha activado: solo si pregunta). Si un
cliente pide no recibir propuestas de otros servicios, basta con añadir la etiqueta «sin ofertas». La cuenta guarda la fecha
(`offers_rejected_at`) y la etiqueta sale de ella: no ocupa una de las diez y no
se quita al editarlas. Volver a admitirlas se anota en la cuenta, pestaña
«Datos», con la sesión del navegador (`PUT /api/workspaces/:id/offers`). No
afecta a los correos del servicio.

`workspaces` tiene además `contact_name` y `contact_phone` (`contactName` y
`contactPhone` en `PATCH /api/workspaces/:id`), y el perfil fiscal,
`accountHolder`: titular de la cuenta bancaria que se muestra en el pago por
transferencia (si está vacío, la razón social), y `tradeName`: nombre comercial.
Si lo hay (y no es la razón social), encabeza el presupuesto y la factura, en
pantalla y en el PDF, y debajo, en una línea pequeña, va «Titular: nombre · NIF
· dirección»; vacío, los encabeza la razón social, como antes. Sale en
`issuer.tradeName` del presupuesto (`/api/portal/*`) y en el `issuer_snapshot`
de las facturas emitidas desde este cambio (las anteriores siguen con la
cabecera con la que se emitieron).

Cada línea lleva `label`, `description` opcional (sin ella, se copia la del
producto del catálogo; enviada vacía, la línea se queda sin ninguna), `qty` (hasta 3 decimales),
`unitCents`, `taxRate` (el indicado, el del producto o el del perfil),
`period` (`once`, `monthly` o `yearly`) y `productId` opcional. La retención
de IRPF de la línea sale del producto o de la retención por defecto del perfil.
Si la línea viene de un producto del catálogo, guarda también `provision`: lo que
ese producto activa al contratarse (`hosting_plan`, `resources`, `mail` o `ai`).
La copia se hace al guardar, desde el catálogo (lo que llegue en la petición se
ignora), y queda congelada en la versión enviada. El cliente no la ve nunca.
La línea de alta de «Web de una página», «Tienda online», «Web Esencial» y
«Web Profesional» lleva además el plazo del primer borrador, el mismo que dice
la web de Nubimio (`DIAS_BORRADOR`, en `nombrescatalogo.ts`).
Con la misma regla, una línea `monthly` o `yearly` de un producto con la primera
cuota aplazada guarda `firstChargeMonths` (ver «Cuota con la primera aplazada»).

## Estados

```
draft ──enviar──▶ sent ◀──reenviar── changes_requested
                   │  ╲                    ▲
                   │   ╲──comentar─────────┘
                   ├──aceptar──▶ accepted
                   ├──rechazar─▶ rejected
                   ├──caducar──▶ expired   (tarea programada)
                   └──cancelar─▶ cancelled (también desde draft)
```

- `draft` solo existe antes del primer envío. Los cambios posteriores se
  guardan sin cambiar el estado (`dirty: true` en la vista) y solo llegan al
  cliente al reenviar, que crea una versión nueva si el contenido ha cambiado.
- Reenviar renueva la validez (`validDays`), quita la marca de vista y de
  recordatorio y reabre un presupuesto rechazado o caducado.
- `accepted` y `cancelled` no se editan (`409 quote_locked`). Solo se borran
  los que nunca se enviaron (`409 quote_not_deletable`).

## Totales

Se calculan siempre en el servidor, con la misma regla que las facturas
(`computeTotals` de `routes/billing.ts`): el descuento baja la base (una línea
de descuento por grupo de IVA e IRPF, como el descuento de cuenta), el IVA se
redondea una vez por tipo y el total es base + IVA − IRPF.

- **Pago único**: las líneas `once` con el descuento.
- **Cuotas**: cada línea `monthly` o `yearly` con el unitario ya descontado y
  redondeado (`discountedUnit`). Ese unitario se congela en la suscripción
  (`unit_cents`), así que la factura del ciclo cuadra al céntimo y no se
  vuelve a descontar.
- **Al aceptar** (`dueOnAccept`): el pago único entero o, con anticipo, el
  porcentaje de la base descontada de cada grupo, más las primeras anualidades
  que se pagan por adelantado (`firstYearCents`; ver «Cuota con la primera
  aplazada»).

`POST /api/quotes/preview` devuelve los totales y las líneas (con su `id` y en
el mismo orden) mientras se edita.

## Qué pasa al aceptar

En una sola transacción (si algo falla, no queda nada a medias):

1. Se comprueban el estado, la caducidad y que la versión aceptada es la
   vigente (`quote_not_open`, `quote_expired`, `quote_changed`). Dos
   aceptaciones a la vez solo aceptan una.
2. `ensureClientAccount`: la cuenta del presupuesto o, si no tiene, la del
   propietario con ese correo o una nueva con los datos fiscales de la
   aceptación. Si el correo es de un administrador o de un usuario de otra
   cuenta, se crea la cuenta sin usuario y se avisa (`warnings`).
3. Evidencia: nombre, NIF, IP, agente de usuario, versión, hash del contenido
   y fecha.
4. La factura en borrador del anticipo o del pago único (salvo
   `onAccept: 'none'`), con un periodo que no choca con el ancla de
   facturación de la cuenta.
5. Si las cuotas y los servicios empiezan al aceptar (ver «Cuándo empiezan las cuotas y los
   servicios»), las suscripciones, el plan y los trabajos de aprovisionamiento de las líneas
   que activan algo (ver «Aprovisionamiento»).

Después, sin esperar y sin deshacer nada si falla: emitir la factura si
`onAccept: 'issue'`, la confirmación al cliente, el aviso a la administración y la
solicitud de origen como hecha.

La confirmación es **un solo correo** (`correoaceptacion.ts`): el presupuesto aceptado
en PDF, la versión de cada documento legal aceptado, cómo pagar, la factura en PDF (si
se ha emitido y «Enviar al emitir» está activo) y el acceso al Área de clientes (si se
creó el propietario). Si el contrato de protección de datos se firma solo al aceptar
(firma automática), su copia y el justificante van también dentro: Skyway espera hasta
20 segundos a generarlo. La factura sale en un correo aparte solo si la cuenta la recibe en
otra dirección. Si el correo único no se puede enviar, la factura y el acceso se
intentan por separado y cada fallo queda avisado. La copia del contrato, si no ha podido ir en
la confirmación, sale en su propio correo como muy tarde una hora después.

Lo que queda por hacer se apunta en la misma transacción que la aceptación
(`aceptaciones_por_confirmar`, `confirmaciones.ts`) y se borra al terminar: un reinicio o un
servidor de correo caído no dejan al cliente sin su confirmación (LSSI art. 28, 24 horas).
La tarea periódica la repite a los 10 minutos y después cada vez más espaciada, hasta cada 2
horas. A las 6 horas sin conseguirlo avisa a la administración, y a los 3 días deja de
intentarlo.

Pasos posteriores, todos idempotentes:

- `balance-invoice`: borrador del resto (pago único menos lo facturado en el
  anticipo). Exige que exista la factura de anticipo (`quote_deposit_missing`).
- `activate-recurring`: inicia las cuotas y los servicios si el inicio es manual, o sin
  esperar al cobro si es «al cobrar» («Iniciar sin esperar al cobro» en la ficha).
  Reutiliza el producto del catálogo solo si factura exactamente igual; si no,
  crea uno a medida archivado. Sirve también para un presupuesto sin cuotas pero
  con líneas que activan algo (`409 quote_no_recurring` si no tiene ni una cosa ni
  otra).
- `paid`: marca el presupuesto como pagado y, si la factura del anticipo está
  emitida, también la factura. Con el inicio «al cobrar», aquí empiezan las cuotas
  y los servicios.

## Cuándo empiezan las cuotas y los servicios

`recurringStart` lo decide en cada presupuesto; uno nuevo toma el de los ajustes
(`defaultStart`).

| Valor | Cuándo empiezan |
|---|---|
| `on_payment` («Al cobrar», por defecto) | Cuando consta el cobro del pago al aceptar. |
| `on_accept` («Al aceptar») | En cuanto el cliente acepta, antes de cobrar. |
| `manual` («Manual») | Cuando la administración pulsa «Iniciar servicios y cuotas». |

Con «al cobrar» (`pagos.ts`, `quotes.ts`):

- **Al aceptar no se inicia nada**: ni suscripciones, ni plan, ni trabajos de
  aprovisionamiento. La cuenta, la prueba de la aceptación y la factura del pago
  al aceptar sí se crean. El presupuesto sale con `awaitingPayment: true` (en la
  administración y en el Área de clientes), y el cliente lee «Activaremos tus
  servicios en cuanto recibamos el pago» en la web y en el correo.
- **El cobro lo inicia todo**, por cualquiera de sus caminos: «Registrar cobro»
  en la ficha (`POST /api/quotes/:id/paid`), o la factura del pago al aceptar
  marcada como pagada en Contabilidad o por Stripe (todos pasan por
  `performEmission`, que avisa con `facturaCobrada`). Es una sola transacción y
  una sola vez: repetir el cobro no duplica cuotas ni servicios.
- **Sin pago al aceptar no hay cobro que esperar**: un presupuesto solo de cuotas
  (o con un anticipo del 0 %) empieza al aceptar. Para cobrar antes de activar,
  añade una línea de pago único (el alta).
- **«Activar ya»** de «Lanzar cliente» es la orden de empezar ahora: inicia en el
  momento salvo que se elija el inicio manual.
- **Recordatorio de pago**: pasados `paymentReminderDays` días de la aceptación
  sin cobro (3 por defecto; 0 = nunca), el cliente recibe un correo con el
  importe y los datos de la transferencia, y otro a los 7 días (dos como mucho).
  No se envía si ya avisó de la transferencia, si no hay IBAN o si no hay nada
  que cobrar.
- **Cancelación sin pago** (`pedidosimpagados.ts`): a los `cancelUnpaidDays` días
  de la aceptación (30 por defecto; 0 = nunca) un pedido que espera al cobro y no
  ha empezado se cancela y se avisa a la administración. No se cancela si el
  cliente avisó de la transferencia, si hay un pago con tarjeta en curso o si ha
  entrado una transferencia que nombra el pedido y no cuadra. Tampoco sin haber
  leído los cobros hace un momento y desde el último arranque (`lecturaDeCobros`):
  el pago puede haber llegado con el servidor parado. Si Qonto o Stripe llevan más
  de 24 horas sin leerse, queda la alerta `quote_unpaid_held`. Una factura ya
  emitida no se toca: la alerta pide rectificarla. Si el dinero llega después,
  salta la alerta `quote_paid_after_cancel` y no se activa nada.
- **Si el inicio falla tras el cobro**, el cobro permanece registrado y las
  cuotas y trabajos de ese intento se deshacen juntos. Un fallo interno vuelve
  a intentarse tras 1, 5, 15, 60 y 240 minutos, con la espera guardada en la
  base de datos. Un conflicto de negocio (por ejemplo, otra moneda) o seis
  intentos fallidos requieren revisión e inicio manual desde la ficha. La
  administración recibe un aviso al primer fallo y, si procede, al agotarse
  los reintentos; al conseguir el inicio, se cierra la alerta. Los fallos
  históricos, cuya causa no se distinguía, conservan la revisión manual.
- **Tras un reinicio**: la tarea periódica inicia lo que consta cobrado y sigue
  sin empezar.

### Cuota con la primera aplazada

Sirve para vender un alta que incluye el primer periodo: por ejemplo, un pago
único que cubre el primer año y una renovación anual desde el segundo.

- En el catálogo, el producto de cuota lleva «Primera cuota»: los meses que pasan
  desde que se contrata hasta que se factura por primera vez
  (`first_charge_months`, de 0 a 60; 0 = sin aplazar).
- Al guardar el presupuesto, la línea `monthly` o `yearly` de ese producto copia
  el dato en `firstChargeMonths` y el cliente lo lee junto a la línea («La
  primera cuota se factura a los 12 meses del inicio del servicio.»). Una línea
  sin producto, o de pago único, no lo lleva.
- Al iniciarse las cuotas, la suscripción nace con `started_at` en esa fecha
  (el mismo día del mes, o el último si el mes es más corto). El ciclo no la
  cobra antes: la anual vence entera en el ciclo de esa fecha y en cada
  aniversario; la mensual, prorrateada desde ese día.
- Sin el aplazamiento, **la primera anualidad se paga al aceptar**, en la misma
  factura que el pago único: la línea `yearly` lleva `firstYearOnAccept`, el
  cliente lo lee junto a ella y la suscripción nace a los 12 meses, que es
  cuando llega la siguiente. Va entera aunque el pago único lleve anticipo, y
  `dueOnAccept.firstYearCents` dice cuánto es (impuestos incluidos). Una cuota
  mensual sin aplazar se cobra desde el primer ciclo.
- Los presupuestos guardados antes de la 0.51 no llevan `firstYearOnAccept`: su
  anualidad sigue venciendo en el ciclo en que se contrata, como se aceptaron.
  Igual una suscripción anual dada de alta a mano en la cuenta.
- **La web de una página lleva siempre su renovación.** Si el catálogo tiene la
  renovación activa y aplazada, un presupuesto con la web (su producto, o una
  línea que empiece igual) no se envía sin una línea anual de renovación con la
  primera cuota aplazada: `409 falta_renovacion`. Así el cliente ve siempre lo
  que pagará desde el segundo año.
- En la ficha de la cuenta, la suscripción indica «primera cuota el…» y no suma
  al ingreso mensual recurrente hasta esa fecha. El Área de clientes recibe
  `firstChargeAt` en cada suscripción (`null` si ya se cobra).
- Si alguna cuota mensual empieza el segundo año, los totales llevan
  `monthlyFirstYear` (lo que se paga al mes durante el primero; a cero si son
  todas) y, con una anual aplazada, `yearlyFromSecondYear: true`. El resumen
  de la lista lleva `monthlyFromSecondYear` y `yearlyFromSecondYear`. Con ellos,
  la web, los correos y el PDF dicen «desde el segundo año».
- Las cuotas mensuales nacen con el cobro, después del permiso para guardar la
  tarjeta: su precio se añade entonces a `cuota_precios`
  (`anotarPreciosAutorizados`). Sin él, la primera factura no se cobraría.
- Cancelar una cuota en pausa conserva `status_changed_at`: es el día en que
  dejó de prestarse, y los días en pausa no se facturan.
- Cambiar el dato en el catálogo no toca las suscripciones ni las versiones ya
  enviadas. La edición queda en la auditoría con el antes y el después
  (`product_updated`: «precio 30,00 EUR → 0,00 EUR · primera cuota 12 → 0
  meses»), también cuando llega del panel de Nubimio.
- Pausar y reanudar antes de la primera cuota no mueve su fecha. Cancelada
  antes, no se factura nunca.
- Límite conocido, igual que en cualquier cuota anual: si la suscripción está en
  pausa durante todo el ciclo en que vence la anualidad (la primera o la de un
  aniversario), esa anualidad no se factura al reanudar; vuelve a vencer en el
  aniversario siguiente. No hay un registro de la última anualidad facturada
  por suscripción.

## Enlace público

32 bytes aleatorios en base64url (43 caracteres): `<URL pública>/presupuesto/<token>`.
La base de datos guarda el hash SHA-256 (para buscarlo) y una copia cifrada
con AES-256-GCM cuya clave está fuera de la base, en `quote-links.key` dentro
de la carpeta de datos (permisos 0600). Así la administración puede volver a
copiar el enlace (`url` en `GET /api/quotes/:id`) sin guardarlo en claro. El
token nunca va a registros ni a la auditoría. Si se pierde la clave, los
enlaces siguen funcionando, pero no se pueden volver a copiar: duplica el
presupuesto para obtener uno nuevo.

## API

| Ruta | Qué hace |
|---|---|
| `GET /api/quotes?status=&workspaceId=&q=` | Lista y recuento por estado. |
| `POST /api/quotes/preview` | Totales de unas líneas. |
| `GET/PUT /api/quotes/settings` | Ajustes (ver abajo). |
| `POST /api/quotes` | Crear (borrador). |
| `GET /api/quotes/:id` | `{ quote, events, versions, url }` (`url` es null si nunca se envió). |
| `PATCH /api/quotes/:id` | Editar. |
| `POST /api/quotes/:id/send` | `{ sendEmail?, message?, validDays? }` → `{ quote, url, emailed, emailError? }`. |
| `POST /api/quotes/:id/duplicate` | Copia en borrador. |
| `POST /api/quotes/:id/cancel` | Cancelar. |
| `DELETE /api/quotes/:id` | Borrar (solo nunca enviados). |
| `POST /api/quotes/:id/accept` | Aceptación registrada por la administración → `{ quote, account }`. |
| `POST /api/quotes/:id/balance-invoice` | `{ quote, invoiceId, created }`. |
| `POST /api/quotes/:id/activate-recurring` | `{ quote, activated }`. |
| `POST /api/quotes/:id/paid` | Marcar pagado. Con `{ paidAt }` (ms), con la fecha real del cobro: ni futura ni anterior a la aceptación (400). Sin cuerpo, hoy. Si su factura no puede recoger el cobro, no se registra: `409 invoice_void` (anulada) o `409 nothing_due` (compensada entera por su rectificativa). |
| `GET /api/quotes/:id/pdf` | PDF rotulado «Presupuesto», con el diseño de los documentos de Nubimio (`invoicepdf.ts` y `pdfbase.ts`: logotipo solo si el nombre comercial es «Nubimio») y con la advertencia de que no es una factura. Aceptado, se rotula «Presupuesto aceptado» y empieza por «Aceptación»: quién, cuándo, desde dónde y las versiones de los documentos legales, sin el NIF de quien acepta; si lo registra la administración, dice que lo registró Nubimio. |
| `GET /api/requests?status=&kind=` | Solicitudes y `counts.new`. |
| `GET/PATCH/DELETE /api/requests/:id` | Ver, cambiar estado, notas o el número de cambios de una tienda, borrar. |
| `POST /api/requests/:id/quote` | Presupuesto en borrador con sus datos; si ya tiene uno vivo, lo devuelve (`created: false`). |
| `POST /api/clients/onboard` | Alta en un paso (ver abajo). |
| `GET /api/launch/options` | Productos, planes, planes de correo y valores por defecto para «Lanzar cliente». |
| `POST /api/launch` | Crea el presupuesto de un cliente nuevo o de una cuenta (ver «Lanzar cliente»). |
| `GET /api/provision/jobs?workspaceId=&quoteId=&status=` | Trabajos de aprovisionamiento. |
| `POST /api/provision/jobs/:id/retry` · `cancel` | Reintentar o cancelar un trabajo → `{ job }`. |
| `GET /api/workspaces/:id/services` | «Qué tiene» la cuenta (administración y propietario). |

Errores: siempre `{ error, code }` y, en las validaciones, `errors` por campo
(`customerName`, `email`, `title`, `lines.0.label`…). Códigos: `validation`,
`quote_not_found`, `quote_locked`, `quote_not_deletable`, `quote_not_open`,
`quote_expired`, `quote_changed`, `quote_not_accepted`, `quote_no_account`,
`quote_no_balance`, `quote_deposit_missing`, `quote_no_recurring`,
`quote_currency_mismatch`, `quote_plan_priced`, `rate_limited`,
`request_not_found`, `session_required`, `workspace_not_found`,
`provision_job_not_found`, `provision_job_not_retryable` y `provision_job_done`.

## Eventos

`created`, `updated`, `sent`, `resent`, `emailed`, `viewed`, `comment`,
`accepted`, `rejected`, `expired`, `cancelled`, `duplicated`, `note`,
`reminder`, `transfer_notified`, `paid`, `deposit_invoice`, `invoice_issued`,
`balance_invoice`, `recurring_activated` y `provision` (activación de una línea: hecha,
aplazada, fallida o cancelada, con el sistema como autor).

## Ajustes (`quotes`)

| Campo | Por defecto | Qué hace |
|---|---|---|
| `validDays` | 30 | Validez al enviar. |
| `defaultIntro`, `defaultTerms` | vacío | Textos de un presupuesto nuevo. |
| `mailOnlyTerms` | el texto de Legal (`condicionescorreo.ts`) | Condiciones de «Solo correo», con los planes Básico y Negocio: sustituyen enteras a `defaultTerms` en el presupuesto que nace de una oportunidad con esa oferta. Vacío vuelve al texto de Legal. |
| `mailDomainTerms` | el texto de Legal | Las mismas, cuando «Solo correo» lleva un dominio nuevo. |
| `mailTransferTerms` | el texto de Legal | Las mismas, cuando el cliente traslada a Nubimio el dominio que ya tiene. |
| `domainTerms` | el texto de Legal | Condiciones de un dominio nuevo, o de su sobrecoste, para quien ya es cliente. |
| `transferTerms` | el texto de Legal | Condiciones de un presupuesto que solo lleva el traslado de un dominio. |
| `onAccept` | `draft` | Factura al aceptar: `draft` (borrador), `issue` (emitida) o `none`. |
| `reminderDays` | 3 | Días antes de caducar en que se manda un único recordatorio (0 = nunca). |
| `defaultStart` | `on_payment` | Inicio de las cuotas y los servicios de un presupuesto nuevo: `on_payment` (al cobrar), `on_accept` (al aceptar) o `manual`. |
| `paymentReminderDays` | 3 | Días tras la aceptación sin cobro en que se recuerda el pago al cliente; se repite una vez a los 7 días (0 = nunca). |
| `cancelUnpaidDays` | 30 | Días tras la aceptación sin cobro en que se cancela un pedido que espera al pago (0 = nunca). Debe coincidir con las condiciones del presupuesto. |
| `notifyEmail` | correo del perfil | Dónde llegan los avisos a la administración. |
| `autoQuoteUpgrades` | `false` | Una ampliación prudente pedida desde el Área de clientes crea y envía sola el presupuesto (ver «Ampliaciones»): cuenta activa y al corriente, `ai`, `mail` y `hosting_plan` con una unidad por tipo, el resto con 10 por producto como mucho, y no más de 3 automáticos por cuenta en 24 horas. Si no, queda la solicitud (`meta.autoQuoteSkipped` con el motivo) para la administración. |
| `acuseSolicitudes` | `false` | Quien rellena el formulario de la web recibe un correo que confirma que su solicitud ha llegado (`acusesolicitud.ts`). No lleva nada de lo que ha escrito, tampoco el nombre. Uno al día por dirección (sin contar lo que va tras un «+»), 20 por hora y 40 al día; si el correo falla, se repite durante 6 horas. |

La marca, la URL pública y el correo de soporte son los ajustes del Área de
clientes (`portal`).

## Solicitudes

**Una sola lista para todos los canales**: la web, el Área de clientes, Nubi (el asistente
del Área), WhatsApp y el panel crean la misma fila de `requests`. Cada una tiene:

- `numero`: «SOL-7K4Q», o el código «CAMBIO-…» de sus fotografías si lo lleva. El cliente
  lo ve en su Área y sirve para buscarla. No es correlativo. Las anteriores no tienen.
- `canal`: `web`, `area`, `nubi`, `whatsapp` o `panel`. Sale de `source` y de `meta.canal`;
  la web solo puede indicar `Nubi`. En WhatsApp crean solicitud los cambios de la web y las
  contrataciones; una conversación derivada a una persona sigue en su propia lista.

**Solicitud de llamada** (página «Contacto» de la web): `kind: other`, asunto «Solicitud de
llamada» y `meta.respuesta` = «Llamada». Es la única que entra sin correo, con un teléfono de
8 a 15 cifras: no recibe acuse ni se contesta por correo, y el presupuesto que se cree desde
ella pide la dirección antes de enviarlo.

**Correo al recibirla** (`acusesolicitud.ts`, `acuseDelArea`): un cambio, una consulta o una
gestión del contrato enviada desde el Área (o por Nubi) llega también al correo de quien la envía,
con el número, la fecha y el enlace a su Área, sin repetir el mensaje. Sale siempre (tipo
`request_area`). Un presupuesto no lo lleva, porque ya tiene su correo.

**El dominio, en el mismo presupuesto**: el formulario de la web pregunta «¿Tienes dominio?» y lo
manda en `meta.dominio` («Ya tiene dominio», «No, quiere un .es» o «No, quiere un .com»). El borrador
de solo correo añade la línea del dominio y usa sus condiciones. «Crear presupuesto» desde una
solicitud de «Web de una página» monta la web, el dominio si hay que comprarlo y la renovación.

**Correo al terminar** (`cierresolicitud.ts`): al marcar «Hecha» una solicitud del Área, de
Nubi o de WhatsApp, el cliente recibe un correo con el número y el enlace a su Área. Sale
a los 10 minutos, por si se marcó por error, una sola vez por solicitud. No se envía en
las de presupuesto, en las gestiones del contrato ni si ya se contestó por correo en las
últimas 24 horas. Si falla, se repite; pasadas 48 horas, no se envía.

**Soporte prioritario** (`soporteprioritario.ts`): si la cuenta tiene al corriente la
cuota «Soporte prioritario, cuota», el asunto de sus solicitudes (salvo las de
presupuesto) empieza por «Prioritario · », igual que el aviso y el correo de aviso.
Los correos que escriben desde una dirección de esa cuenta también se marcan en el
aviso. La marca la pone Skyway: la que escriba quien envía se quita.

`createRequest` (lo usa la API del portal) es idempotente por `externalId`
(8–80 caracteres `[A-Za-z0-9._:-]`) dentro de la misma cuenta; un identificador
ya usado por otra cuenta responde `409 conflict` sin datos. Límites: textos acotados (mensaje, 5000
caracteres), `meta` con 30 claves como mucho, valores de 500 caracteres y
listas de 20; lo que no cabe se rechaza con `validation`.
Una solicitud de ampliación del Área de clientes lleva en `meta.items` una lista de
JSON, uno por producto (`{"productId","name","qty"}`); al convertirla en
presupuesto (`POST /api/requests/:id/quote`) esas líneas ya vienen rellenas con
el precio del catálogo. Un cambio (`kind: change`) de una cuenta lleva su primer tramo
de 30 minutos de la hora de cambios, y al aceptarlo el cliente lo paga con tarjeta o por
transferencia; si está incluido en su contrato no lleva línea y las notas internas dicen
por qué. Sus tramos aceptados se descuentan de los que faltan por cobrar en la ficha. Lo que ya no se puede presupuestar (archivado, sin precio
fijo o en otra moneda) se omite y queda anotado en las notas internas. Cada solicitud nueva
crea una alerta en el panel; el correo a la administración sale como mucho uno
cada 2 minutos y agrupa las que lleguen mientras tanto. `requests.aviso_at` dice
cuándo salió: mientras esté vacío, falta por avisar, y ni un reinicio ni un correo
caído lo pierden (`avisoseguro.ts`). Si no sale, se avisa por los demás canales sin
datos del cliente, la alerta queda abierta y el planificador lo repite, cada vez con
más espera, hasta una hora. Un cliente puede dejar
10 comentarios por presupuesto y hora (`429 rate_limited`); el mismo texto repetido
en esa hora cuenta como uno.

Los demás avisos a la administración (`notifyAdmin`: transferencia notificada,
rechazo, cambios solicitados, un alta que necesita a una persona…) tampoco se
pierden: el correo se apunta en `avisos_por_enviar` a la vez que lo que se avisa y
se borra al salir (`avisosporenviar.ts`). Lo que quede lo envía el planificador; si
son varios, en un solo correo.

`meta.recomendacion` lleva el código de quien recomienda, si el visitante lo ha
indicado. Al crear el presupuesto se une a él; un código que no existe se ignora
sin error ([RECOMENDACIONES.md](RECOMENDACIONES.md)).

### Vista previa e imágenes

Quien solicita una web o una tienda en el formulario de Nubimio recibe siempre una vista previa
de la suya con el presupuesto (decisión del usuario, 25-12-2026). La web lo indica
con `meta.vistaPrevia` y de ahí salen dos cosas:

- **El presupuesto no se envía sin ella.** `previewUrl` (https, columna
  `quotes.preview_url`) forma parte del contenido: cambiarla crea otra versión. Sin
  ella vale la maqueta publicada de `propuestaSlug`; sin ninguna de las dos,
  `409 falta_vista_previa`. No se exige si solo se presupuesta correo o un dominio.
  La de una tienda se prepara con `scripts/previa-tienda.mjs` de `skyway-tools` (`tienda/README.md`).
  La ven el cliente (`previewUrl` en su presupuesto) y el correo de envío, y
  `previewRequired` dice al panel si hace falta.
- **Admite imágenes durante una hora** (`imagenessolicitud.ts`). La respuesta de
  `POST /api/portal/requests` lleva `imagenes.permiso`, firmado por Skyway con la
  solicitud, la finalidad y la caducidad. La web lo devuelve en
  `POST /api/portal/requests/imagenes` (`{ permiso, datos }`, una imagen en base64):
  `201 { total }`. Errores: `403 permiso_no_valido`, `413 imagen_grande`,
  `415 imagen_no_valida`, `409 imagenes_tope`, `503 imagenes_cerrado` (tope del día
  o del total) y `503 imagenes_ocupado` (`Retry-After`).

El cambio que solicita un cliente desde su Área (`kind: change`, con cuenta) recibe el
mismo permiso, con los mismos topes y plazos. Con «Gestión de tienda» en vigor
(`gestiontienda.ts`), una solicitud de productos admite 20 imágenes y 40 MB:
`imagenes.maximo` dice cuántas. La web la solicita con `meta.tienda` y Skyway solo la
acepta tras comprobar la cuota; su presupuesto nace sin líneas, como incluida.

#### Cambios de una tienda

La cuota de la tienda online incluye 5 cambios al mes (`CAMBIOS_TIENDA`) y «Gestión de tienda», 30 por cuota (`CAMBIOS_MES`; sustituyen a los 5): productos nuevos,
precios, retiradas, promociones u ofertas. Un cambio es una línea del mensaje. El precio de
cada uno de más es el del producto de pago único a la venta con el servicio «Gestión de
tienda»; sin él no se admiten de más.

**Criterio comercial de nuevas contrataciones (Eduardo, 27-12-2026):** cada tienda tiene su propio límite mensual, no una bolsa por cuenta. La tienda independiente incluye 5 cambios, el módulo de tienda ninguno y «Gestión de tienda» eleva el límite de esa tienda a 30 (no suma 5 + 30). Los cupos no se acumulan ni se transfieren entre tiendas. No se modifican los contratos existentes. La aplicación por tienda requiere la vinculación persistente entre la tienda, sus cuotas y proyecto; el cálculo actual por cuenta no acredita todavía esa separación.

- **Al enviarla.** Si supera los que quedan, la web manda `store: { extra, extraCents }` con lo
  que el cliente ha aceptado. Si no coincide con lo que cuenta Skyway, `409 store_extra`
  (con `extra` y `changes`) y no se registra; sin precio en el catálogo, `409 store_no_price`.
- **Al resolverla.** Los de más pasan a un cargo pendiente para la próxima factura, al precio
  aceptado y nunca más de los aceptados. Si se reabre antes de facturarlo, se retira.
- **El equipo** corrige el número con `PATCH /api/requests/:id` (`tiendaCambios`), con la sesión
  del panel y antes de cobrarlos. Corregir al alza no cobra más.
- Una solicitud archivada sin resolver no cuenta en el mes. El mes es el de Madrid.

Con un token de API, resolver la solicitud de un cliente responde `403 approval_required`
(`resolver_solicitud`): le envía un correo y puede cobrar, y eso lo aprueba una persona.

Cada solicitud admite 5 imágenes JPG, PNG o WebP fijas, de 5 MB cada una y 10 MB en
total; entre todas, 200 MB en 24 horas y 2 GB guardados. Se comprueban por su
contenido, se guardan sin datos ocultos y cifradas en `DATA_DIR/solicitudes`
(`solicitudes.key`), sin el nombre original y sin dirección pública. La clave de la
web solo puede subir. Se ven en `GET /api/requests/:id` (`imagenes`) y se descargan
en `GET /api/requests/:id/imagenes/:imagen`, auditado. Se eliminan con la solicitud y
a los 90 días de recibirlas o, si se contrata, de aceptar el presupuesto. Mientras el alta
de su web siga en curso se conservan, y se eliminan 90 días después de publicarla o de cancelarla.

## Lanzar cliente

«Lanzar cliente» (`/launch` en el panel) elige productos del catálogo para un cliente
nuevo o una cuenta existente y crea el presupuesto que lo recoge. Es la vía de la
administración para altas y ampliaciones: nada se activa sin presupuesto.

`POST /api/launch`: `workspaceId` (cuenta existente) o `customer` (`name`, `email`,
y opcionales `contactName`, `phone`, `taxId`, `address`, `country`), uno de los
dos; `items` (`productId`, `qty` y, si hace falta, `unitCents`, `label`,
`description`), `extraLines` para líneas a medida y los campos habituales de un
presupuesto (`title`, `intro`, `terms`, `notesInternal`, `discountPct`,
`depositPct`, `recurringStart`, `validUntil`, `planId`). Los productos tienen que ser de
precio fijo (pago único o cuota), estar activos y estar en la moneda de la cuenta
(la del emisor, si el cliente es nuevo). Hay tres salidas, según `mode`:

| `mode` | Qué hace |
|---|---|
| `draft` | Deja el presupuesto en borrador para seguir editándolo. |
| `send` | Lo envía al cliente por correo, como cualquier presupuesto. Si no hay correo configurado, queda listo y la respuesta trae el enlace para copiarlo y un aviso. |
| `activate` | «Activar ya»: congela la versión sin mandarla y la acepta en nombre del cliente (con `acceptedBy` y `note` opcionales para el registro). Es el mismo camino que si él aceptara: cuenta (creada si el cliente es nuevo), factura, cuotas y aprovisionamiento. |

Respuesta: `{ quote, url, sent, accepted, account, warnings }`. `account` es
`{ created, accessEmailSent }` si se ha activado. Para `send` y `activate`, el
cliente necesita un correo de contacto (`400 validation`). Si enviar o activar
falla, el presupuesto no se pierde: queda creado y el motivo va en `warnings`.

## Aprovisionamiento

Para una cuenta con buzones contratados por unidades, Skyway fija el límite
en la creación idempotente de su cliente de Mailway si este anuncia
`buzonesContratadosEnAlta`. Si ya existe, se comprueba su límite real y se
reconcilia con el pago; si la versión admite solo actualizarlo, se usa ese
camino y no se confirma la entrega mientras no lo confirme Mailway. Las
cuentas sin cuotas de buzones conservan la configuración de su plan.
Una cuenta gestionada por unidades no se da por entregada si Mailway no puede
aplicar el límite o su plan no admite todos los buzones pagados.
La reactivación de un cliente suspendido tampoco se anuncia como terminada
mientras Mailway indique `suspensionPending`.


Qué activa cada tipo de producto lo fija el catálogo (`provision` del producto):

| Tipo | Al activarse |
|---|---|
| `none` | Nada. Es solo una línea de factura. |
| `hosting_plan` | Asigna el plan de alojamiento a la cuenta (y deja el cambio en su historial). Si el plan es de consumo ampliable, la cuenta queda suscrita a los productos que cobran su exceso. |
| `resources` | Suma a la cuota de la cuenta `cantidad × recursos` (CPU, memoria, disco, proyectos, servicios, usuarios). |
| `ai` | Activa la IA de la cuenta y suma `cantidad × presupuesto` a su tope mensual. |
| `mail` | Crea el cliente de correo de la cuenta en Mailway y le pone el plan indicado (o el predeterminado). |
| `web` | Empieza el alta automática de la web (FUNCIONALIDAD §6.11): dominio, publicación de la maqueta del presupuesto (`propuestaSlug`) y buzón. |
| `tienda` | Empieza el alta automática de la tienda online (FUNCIONALIDAD §6.11, «Tienda online»): dominio, tienda montada, buzón y correo de acceso para el cliente. No necesita maqueta. |
| `domain` | Añade la compra de un dominio nuevo al alta de la cuenta (un producto anual por terminación; a 0 € si va incluido en un plan) o la compra con el sobrecoste cobrado. |
| `mailboxes` | Buzones contratados: la cantidad de la línea. Con una línea `web`, se suman al buzón que ya incluye. Sin ella, empieza el alta de «Solo correo» (FUNCIONALIDAD §6.11) en el dominio que ya tiene el cliente. Si la cuenta tiene un alta abierta, se añaden a ella; si ya tiene correo, falla con el motivo y los buzones se crean en su ficha. |

El presupuesto lleva `propuestaSlug` (minúsculas, cifras y guiones, hasta 63):
la maqueta de `maqueta-<slug>` que se publica como web del cliente.

Cuándo y cómo (`provision.ts`):

1. **Se encola**: al iniciarse el servicio del presupuesto, en la misma transacción
   que las cuotas. Es decir, al registrar el cobro con `recurringStart: 'on_payment'`
   (el valor por defecto), al aceptar con `on_accept` o al pulsar
   `activate-recurring`. Un trabajo por línea
   (`provision_jobs`, único por presupuesto y línea: repetir no duplica).
2. **Se ejecuta lo local ya**: plan, recursos e IA, en ese orden, justo después de
   confirmar. Cada uno lleva su marca de «hecho» en la misma transacción, así que
   no se suma dos veces. Si uno falla (la cuenta o el plan ya no existen), queda
   `failed` sin reintentos.
3. **El correo, en segundo plano**: habla con Mailway y no bloquea la aceptación.
   Si Mailway no está configurado, rechaza el token, no responde o contesta 5xx,
   408 o 429, el trabajo sigue `pending` con `nextAttemptAt` y se reintenta cuando
   toca (la tarea programada, cada 10 minutos, lo recoge): a 1 min, 5, 15 y 60 min
   del fallo anterior y después cada 6 h, con **8 intentos** como máximo (algo más
   de 19 horas). Otro tipo de error lo deja `failed` al momento. El primer fallo
   queda en el historial del presupuesto («Se reintentará»).
4. **Si se agota o falla**: la administración recibe una alerta
   (`quote_provision_failed`) y un correo. Desde `POST /api/provision/jobs/:id/retry`
   (que empieza la cuenta de intentos de cero y ejecuta ya) o `…/cancel` se
   resuelve; el resto de lo contratado sigue activo.
5. **Aviso al cliente**: cuando no queda ningún trabajo `pending` ni `failed` y al
   menos uno está hecho, sale un solo correo «Tus servicios están activos» con lo
   activado, sin nada interno. Si no hay correo configurado, queda anotado en el
   historial.

Cada paso deja un evento `provision` en el presupuesto y una entrada de auditoría
(`provision_done`, `provision_failed`) en la cuenta. La vista de administración
del presupuesto lleva `provisionPlan` (`lineId`, `kind`, `label`, `detail`) para
enseñar «qué se activará» antes de aceptar.

## Ampliaciones

Ampliar servicios es presupuestar de nuevo, nunca tocar la cuenta a mano:

- **Desde el panel**: «Lanzar cliente» con la cuenta existente (el título por
  defecto es «Ampliación de servicios»), con las tres salidas de arriba.
- **Desde el Área de clientes**: el propietario ve los productos con `portalOffer`
  (`GET /api/portal/accounts/:ws/catalog`) y pide ampliar con
  `POST /api/portal/accounts/:ws/upgrades`. Siempre queda una solicitud de cambio
  (`kind: 'change'`, idempotente por `externalId`). Con `autoQuoteUpgrades` activo,
  además se crea y se envía solo el presupuesto de la cuenta con esas líneas (autor
  «sistema»); el cliente lo acepta como cualquier otro y todo sigue el camino de
  siempre. Sin él, la administración ve la solicitud y la convierte en presupuesto
  con un clic. Si crear el presupuesto automático falla, la solicitud
  se conserva y la prepara la administración. La solicitud y su presupuesto, ya
  enviado, se guardan de una vez; su correo queda anotado (`quotes.envio_pendiente`)
  y se repite durante un día aunque Skyway se apague o el correo no responda. Lo
  mismo vale para el presupuesto de un dominio extra del alta.
- El cliente solo pide productos ofrecidos en el Área de clientes y en la moneda de
  su cuenta; el precio sale siempre del catálogo, no de lo que envíe la web.

## Alta de cliente en un paso

`POST /api/clients/onboard` con `account` (nombre, datos fiscales, contacto,
plan, día de facturación, notas y `tags`, las etiquetas internas con las que
se clasifica al cliente), `owner` opcional (`email`, `sendWelcome`),
`mail` opcional (`planId` de Mailway) y `ai` opcional (`keyName`,
`budgetCentsMonth`, `rateLimitRpm`). Respuesta: `{ workspace, owner,
welcomeSent, mail, aiKey, warnings }`. Crear la clave de IA exige sesión de
navegador (`403 session_required` con un token de API); la clave se devuelve
una sola vez y se guarda como hash. Un paso opcional que falla (bienvenida sin
SMTP, Mailway sin configurar) no deshace la cuenta: va en `warnings`.

## Correos

Todos salen con `sendBrandMail`: plantilla sobria en HTML y texto, sin
imágenes remotas, todo escapado y asunto en una línea. Sin servidor de correo
no falla nada: la respuesta lo indica (`emailed: false`, `emailError`).

1. Presupuesto enviado (con el PDF adjunto y el enlace).
2. Recordatorio antes de caducar (uno solo).
3. Presupuesto aceptado (al cliente, con los datos de pago si hay importe).
4. Acceso al Área de clientes (bienvenida del propietario nuevo).
6. Avisos a la administración: aceptado, rechazado, cambios pedidos y
   transferencia avisada.
7. Solicitudes nuevas (agrupadas).
8. «Tus servicios están activos» (al cliente, una sola vez, al terminar el aprovisionamiento).

La tarea programada (`quotesTick`, cada 10 minutos) caduca los vencidos y
manda el recordatorio. El recordatorio se marca antes de enviarse para que dos
pasadas no manden dos.

## Condición de consumo en la línea del plan de alojamiento

Una línea cuyo producto activa un plan de alojamiento (`hosting_plan`) dice en
claro la condición de consumo de ese plan. El texto se resuelve al guardar el
presupuesto (campo `condition` de la línea), queda congelado en la versión
enviada y el cliente lo ve debajo de la descripción de la línea, en el enlace
público, en el Área de clientes y en el PDF:

- Plan **cerrado**: «Consumo cerrado: el servicio no consume más de lo
  contratado (2 núcleos de CPU y 2048 MB de RAM) y no se factura uso.»
- Plan **ampliable**: «Consumo ampliable: incluye 2 núcleos de CPU y 2048 MB de
  RAM; puede llegar a 4 núcleos y 4096 MB, y el uso por encima de lo incluido se
  factura (CPU: 0,05 € por núcleo·h; RAM: 0,02 € por GB·h; impuestos no
  incluidos).» Los precios son los de los productos de exceso del plan en el
  catálogo; un producto por tramos remite a su tarifa.

El modo, el tope y los medidores de exceso están en
[CONSUMO-CUENTAS.md](CONSUMO-CUENTAS.md).
