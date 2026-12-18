# Presupuestos, solicitudes y alta de cliente

Cómo Skyway prepara, envía y cierra presupuestos; cómo recibe las solicitudes
de la web pública y del Área de clientes, y cómo da de alta un cliente en un
solo paso. Todas las rutas de este documento son de administrador
(`requireAuth` + `requireAdmin`); las del cliente (enlace público y Área de
clientes) están en [AREA-CLIENTES.md](AREA-CLIENTES.md).

Código: `server/src/quotes.ts` (modelo, totales, aceptación, PDF y tarea
programada), `server/src/requests.ts`, `server/src/clientaccounts.ts`,
`server/src/brandmail.ts` (correo de marca) y las rutas
`server/src/routes/quotes.ts`, `routes/requests.ts` y `routes/onboarding.ts`.

## Modelo

| Tabla | Para qué |
|---|---|
| `quotes` | El presupuesto vivo: cliente (o cuenta), líneas en JSON, descuento, anticipo, plan, validez, estado y los datos de cada paso (envío, vista, aceptación, facturas, cuotas). |
| `quote_versions` | Cada versión enviada, congelada (contenido + hash SHA-256). El cliente acepta una versión, nunca el borrador. |
| `quote_events` | Historial (ver «Eventos»). |
| `quote_counters` | Numeración `PRE-<año>-<nnnn>`, propia de cada año. |
| `requests` | Solicitudes (presupuesto, cambio, soporte, otra) de la web, del Área de clientes o del panel. |

`workspaces` tiene además `contact_name` y `contact_phone` (`contactName` y
`contactPhone` en `PATCH /api/workspaces/:id`), y el perfil fiscal,
`accountHolder`: titular de la cuenta bancaria que se muestra en el pago por
transferencia (si está vacío, la razón social).

Cada línea lleva `label`, `description` opcional, `qty` (hasta 3 decimales),
`unitCents`, `taxRate` (el indicado, el del producto o el del perfil),
`period` (`once`, `monthly` o `yearly`) y `productId` opcional. La retención
de IRPF de la línea sale del producto o de la retención por defecto del perfil.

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
  porcentaje de la base descontada de cada grupo.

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
5. Con `recurringStart: 'on_accept'`, las suscripciones y el plan.

Después, sin esperar y sin deshacer nada si falla: emitir la factura si
`onAccept: 'issue'`, el correo de acceso al Área de clientes (si se creó el
propietario), la confirmación al cliente, el aviso a la administración y la
solicitud de origen como hecha.

Pasos posteriores, todos idempotentes:

- `balance-invoice`: borrador del resto (pago único menos lo facturado en el
  anticipo). Exige que exista la factura de anticipo (`quote_deposit_missing`).
- `activate-recurring`: inicia las cuotas si el inicio es manual. Reutiliza el
  producto del catálogo solo si factura exactamente igual; si no, crea uno a
  medida archivado.
- `paid`: marca el presupuesto como pagado y, si la factura del anticipo está
  emitida, también la factura.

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
| `POST /api/quotes/:id/paid` | Marcar pagado. |
| `GET /api/quotes/:id/pdf` | PDF rotulado «PRESUPUESTO», con la advertencia de que no es una factura. |
| `GET /api/requests?status=&kind=` | Solicitudes y `counts.new`. |
| `GET/PATCH/DELETE /api/requests/:id` | Ver, cambiar estado o notas, borrar. |
| `POST /api/requests/:id/quote` | Presupuesto en borrador con sus datos; si ya tiene uno vivo, lo devuelve (`created: false`). |
| `POST /api/clients/onboard` | Alta en un paso (ver abajo). |

Errores: siempre `{ error, code }` y, en las validaciones, `errors` por campo
(`customerName`, `email`, `title`, `lines.0.label`…). Códigos: `validation`,
`quote_not_found`, `quote_locked`, `quote_not_deletable`, `quote_not_open`,
`quote_expired`, `quote_changed`, `quote_not_accepted`, `quote_no_account`,
`quote_no_balance`, `quote_deposit_missing`, `quote_no_recurring`,
`quote_currency_mismatch`, `quote_plan_priced`, `rate_limited`,
`request_not_found`, `session_required`.

## Eventos

`created`, `updated`, `sent`, `resent`, `emailed`, `viewed`, `comment`,
`accepted`, `rejected`, `expired`, `cancelled`, `duplicated`, `note`,
`reminder`, `transfer_notified`, `paid`, `deposit_invoice`, `invoice_issued`,
`balance_invoice` y `recurring_activated`.

## Ajustes (`quotes`)

| Campo | Por defecto | Qué hace |
|---|---|---|
| `validDays` | 30 | Validez al enviar. |
| `defaultIntro`, `defaultTerms` | vacío | Textos de un presupuesto nuevo. |
| `onAccept` | `draft` | Factura al aceptar: `draft` (borrador), `issue` (emitida) o `none`. |
| `reminderDays` | 3 | Días antes de caducar en que se manda un único recordatorio (0 = nunca). |
| `notifyEmail` | correo del perfil | Dónde llegan los avisos a la administración. |

La marca, la URL pública y el correo de soporte son los ajustes del Área de
clientes (`portal`).

## Solicitudes

`createRequest` (lo usa la API del portal) es idempotente por `externalId`
(8–80 caracteres `[A-Za-z0-9._:-]`). Límites: textos acotados (mensaje, 5000
caracteres), `meta` con 30 claves como mucho, valores de 500 caracteres y
listas de 20; lo que no cabe se rechaza con `validation`. Cada solicitud nueva
crea una alerta en el panel; el correo a la administración sale como mucho uno
cada 2 minutos y agrupa las que lleguen mientras tanto. Un cliente puede dejar
10 comentarios por presupuesto y hora (`429 rate_limited`).

## Alta de cliente en un paso

`POST /api/clients/onboard` con `account` (nombre, datos fiscales, contacto,
plan, día de facturación, notas), `owner` opcional (`email`, `sendWelcome`),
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

La tarea programada (`quotesTick`, cada 10 minutos) caduca los vencidos y
manda el recordatorio. El recordatorio se marca antes de enviarse para que dos
pasadas no manden dos.
