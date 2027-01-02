# Área de clientes: API del portal, acceso y saltos de un solo uso

El «Área de clientes» es la parte de la web pública (Nubimio, `/clientes` y
`/presupuesto/<token>`) donde el cliente ve sus presupuestos, facturas,
servicios, correo y consumo de IA. La web no guarda datos de negocio: los pide
a Skyway, servidor a servidor, por la **API del portal** (`/api/portal/*`) con
una clave `skp_…`. Skyway sigue siendo el sistema de registro.

Este documento cubre el modelo de seguridad, la API y la puesta en marcha. El
detalle de presupuestos y solicitudes (estados, totales, aceptación) está en el
contrato de la integración; aquí solo se describe cómo los expone el portal.

## 1. Modelo de seguridad

Skyway monta el socket de Docker: quien entra en el panel controla el host.
Por eso el portal está aislado del resto de la API.

- **Una clave `skp_` solo abre `/api/portal/*`.** `currentUser` no la
  reconoce (solo tokens `sky_`, la cookie de sesión y, para su lista cerrada,
  la clave de gestión del §5), así que una clave `skp_` no abre ninguna otra
  ruta (ni siquiera `/api/auth/me`). En sentido contrario, el gancho del portal
  solo acepta `Authorization: Bearer skp_<48 hex>`: ni un token `sky_`, ni la
  cookie del panel, ni una clave de gestión `skg_` abren `/api/portal/*`.
- **Sin caché de claves.** Cada petición busca el hash SHA-256 de la clave en
  `portal_keys`; revocarla corta el acceso al instante. Del secreto solo se
  guarda el hash y se muestra una sola vez, al crearla.
- **La clave identifica a la web, no a la persona.** Las rutas de una cuenta
  (`/api/portal/accounts/:ws/*`) exigen `X-Portal-User: <userId>`, y Skyway
  comprueba en CADA petición que ese usuario existe, no es administrador y es
  propietario (`role = 'owner'`) de la cuenta `:ws`. Si no, `403 forbidden`
  (sin distinguir el motivo). Quitar el acceso en Skyway corta la sesión del
  Área de clientes en la siguiente página.
- **Cambiar o recuperar la contraseña cierra las sesiones del Área.** `access/verify` devuelve `epoch` (el
  `session_epoch` de la persona); la web lo guarda en su sesión y lo envía en `X-Portal-Epoch`. Si ya no
  coincide, `403 forbidden` en todas las rutas de la cuenta, también en los saltos al panel y al correo y en
  `POST /api/portal/requests` con cuenta. Sin la cabecera se admite: es una web anterior.
- **`X-Portal-Client-Ip` y `X-Portal-Client-Ua` son evidencia**, no
  autenticación: van a la auditoría y a la evidencia de aceptación de un
  presupuesto. Una IP que no es una IP se descarta; el navegador se limpia de
  caracteres de control y se acota a 300 caracteres.
- **Nada que no deba salir:** ni borradores de factura, ni presupuestos en
  borrador o cancelados, ni notas internas, ni claves o tokens de Mailway, ni
  datos de otra cuenta, ni lo que activa cada producto por dentro. Una factura
  o un presupuesto de otra cuenta responde `404`, como si no existiera.
- **Límite de ritmo** (`429 rate_limited`, `portalauth.ts`): 600 peticiones por
  minuto de cada persona (la IP de `X-Portal-Client-Ip`; una IPv6, por su /64) y
  6.000 de toda la web. Todos los clientes comparten la clave: con un único tope,
  quien abría páginas muy deprisa dejaba el Área sin servicio para los demás.
- **Todas las respuestas llevan `Cache-Control: no-store`.**
- **La guarda de origen (CSRF) no cambia.** Solo actúa sobre peticiones con la
  cookie del panel y sin `Bearer`; la web habla con `Bearer` y sin cookie, así
  que no le afecta, y el navegador sigue protegido igual que antes.
- **Auditoría.** Cada acción del portal se registra con el actor
  `<correo de la persona> · portal:<nombre de la clave>` (o solo
  `portal:<nombre>` si no hay persona) y la IP que informa la web en el
  detalle. Nunca se registran claves, enlaces de acceso ni tickets.

### Acceso por enlace de correo

- `POST /api/portal/access/request` responde `202 { ok: true }` exista o no el
  correo, y el envío sale en segundo plano: ni el contenido ni el tiempo de la
  respuesta indican si la cuenta existe.
- Solo reciben enlace los **propietarios** de una cuenta (no administradores ni
  miembros).
- El enlace lleva 32 bytes aleatorios (43 caracteres base64url), se guarda solo
  su hash, caduca a los **15 minutos** y se consume **una sola vez** con un
  `UPDATE` condicionado (dos canjes simultáneos no abren dos sesiones).
- Como mucho **3 enlaces por usuario cada 15 minutos** (los de más no se crean,
  con la misma respuesta).
- **20 peticiones por origen y hora** (`429`; la IP es `X-Portal-Client-Ip`, y
  una IPv6 cuenta por su /64). Solo frena a quien las hace. Las que llegan sin
  una IP válida cuentan juntas, con 60 por hora.
- **120 enlaces enviados por clave y hora**. Agotados, cada cuenta sigue
  recibiendo uno cuando no tiene ninguno vigente. Los correos que no son de
  nadie no cuentan, así que nadie deja sin acceso a los demás. La respuesta no
  cambia y el panel recibe una alerta.
- Sin SMTP, sin dirección pública configurada o con `loginEnabled = false`:
  `503 login_unavailable` (igual para cualquier correo).

### Saltos de un solo uso (SSO)

- **Al panel de Skyway.** `POST /api/portal/accounts/:ws/sso { target:
  'skyway' }` emite un ticket de 32 bytes (hash guardado, **60 s**, un solo
  uso) y devuelve `<panel>/acceso?ticket=…`. La página `/acceso` del panel lo
  canjea con `POST /api/auth/sso` (público, 20 por minuto e IP), que pone la
  cookie de sesión igual que el login y lo audita (`login_sso`). Al canjear se
  vuelve a comprobar que el usuario sigue siendo propietario de esa cuenta.
  **Nunca para administradores**: ni se emite ni se canjea un ticket de un
  administrador (tampoco si lo ascendieron después de emitirlo).
- **Al panel de Mailway.** Skyway pide a Mailway
  `POST /api/integrations/clients/:id/sso` con el correo del propietario y el
  cliente de correo de la cuenta, y devuelve la URL de Mailway (120 s, un solo
  uso, la gestiona Mailway).
- Los dos respetan `ssoEnabled` (`409 sso_unavailable` si está desactivado).

Estos saltos los pide la web pública con su clave `skp_`. Dentro del panel de
Skyway, quien ya tiene la sesión abierta abre el correo con la **cuenta
Nubimio** (`POST /api/cuenta/mailway`, solo con la sesión del navegador; una
clave `skp_` no puede): [FUNCIONALIDAD.md](FUNCIONALIDAD.md) §6.9. Ahí sí entra
la administración, con una sesión delegada en Mailway.

## 2. API del portal

Autenticación: `Authorization: Bearer skp_…` en todas. Errores siempre
`{ "error": "<texto>", "code": "<código>" }` (y `errors: Record<campo,
mensaje>` en `400 validation`). Importes en céntimos; fechas en milisegundos.

| Método y ruta | Qué hace |
|---|---|
| `GET /api/portal/ping` | `{ ok, brand, features: { login, sso, mail, ai, selfService: { ai, mail, team } } }` |
| `GET /api/portal/tarifa` | Precios del catálogo que enseña la web → `{ items: [{ slug, name, priceCents, currency, interval }] }`: productos activos a precio fijo, sin IVA. `slug` no cambia al renombrar el producto; `interval`, `one_off`, `monthly` o `yearly`. El catálogo es el único sitio donde se cambia un precio |
| `GET /api/portal/emisor` | `{ titular, nif, domicilio }` del perfil de facturación, para el aviso legal, la privacidad y los contratos de la web. Lista cerrada; vacíos si faltan. Si cambian con los documentos legales ya configurados, aviso `legal_emisor` |
| `POST /api/portal/requests` | Solicitud (idempotente por `externalId`) → `{ id, created, numero, imagenes? }`. `numero` («SOL-7K4Q») es el que ve el cliente. `imagenes.permiso`, solo si la solicitud es de una web o es un cambio con cuenta. `meta.canal` solo se admite con el valor `Nubi` y una cuenta. `email` va vacío solo en una solicitud de llamada de la web: `kind: other`, sin cuenta y con un `phone` al que se pueda llamar |
| `POST /api/portal/requests/imagenes` | `{ permiso, datos }` → `201 { total }`: logotipo o fotografía de esa solicitud ([PRESUPUESTOS.md](PRESUPUESTOS.md), «Vista previa e imágenes») |
| `POST /api/portal/access/request` | `{ email, next? }` → `202 { ok: true }`. `next`, el nombre de la sección a la que se quería entrar (`primeros-pasos`), viaja en el enlace como `&ir=`; si no es un nombre, se ignora |
| `POST /api/portal/access/verify` | `{ token }` → `{ user: { id, email, role }, workspace: { id, name }, epoch }` o `401 invalid_token`. `epoch` se devuelve después en `X-Portal-Epoch` |
| `GET /api/portal/quotes/by-token/:token` | `{ quote }` (marca «visto») |
| `GET /api/portal/quotes/by-token/:token/pdf` | PDF |
| `POST /api/portal/quotes/by-token/:token/accept` | `QuoteAcceptInput` (con `acceptLegal: true` y `legalVersions: { uso, encargo, dominios }`, las versiones de `quote.legalDocuments` que ha visto el cliente (`uso` solo si la web ya lo publica; sin `dominios` en un presupuesto solo de correo), y `legalHashes: { uso, encargo, dominios }`, cada uno con `{ texto, partes }`, obligatorio si la web publica sus huellas; y `legalText`, opcional, el texto de la casilla tal como se enseña: sin él, el contrato no se genera al aceptar; opcional, `offersNotice`, la versión de la nota sobre recomendaciones que se ha mostrado, ver [PRESUPUESTOS.md](PRESUPUESTOS.md)) → `{ quote, account: { created, accessEmailSent } }`; `409 legal_not_configured` sin versiones en el panel, `409 legal_changed` si se publicó otra (ver «Contrato de encargo») |
| `POST /api/portal/quotes/by-token/:token/codigo` | `{ codigo }` → `{ quote, aplicado }`: el código de quien invitó, antes de aceptar («Invitaciones») |
| `POST /api/portal/quotes/by-token/:token/reject` | `{ reason?, version? }` → `{ quote }`. Con `version`, 409 `quote_changed` si ya no es la vigente |
| `POST /api/portal/quotes/by-token/:token/comment` | `{ message }` (10-2000) → `{ quote }` |
| `POST /api/portal/quotes/by-token/:token/transfer-notice` | `{ ok: true, transferNotifiedAt }` |
| `POST /api/portal/quotes/by-token/:token/stripe-link` | `{ vuelta? }` → `{ url }`: enlace de pago con tarjeta de la factura del pago al aceptar (ver «Pago con tarjeta») |

Rutas de una cuenta (todas con `X-Portal-User`):

| Método y ruta | Qué hace |
|---|---|
| `GET /api/portal/accounts/:ws/overview` | `PortalOverview`. `changes` es lo que cuesta un cambio, sin IVA: `{ blockMinutes, blockCents, currency, minutesLeft, included, billing, card }`, o `null` si el catálogo no tiene la hora de cambios o la cuenta no se factura. `included` dice por qué no se cobra: `minutes` (le quedan minutos este mes), `build` (su web a medida está en construcción y lleva una ronda de ajustes) o `null`. `billing`: `invoice` si recibe una factura cada mes (va en la siguiente) y `once` si es un pago único; `card`, si Stripe puede cobrarle. `store` es `null` si no tiene tienda o `{ managed, gestion, url, changes, offer }`: `managed` dice si puede enviar cambios (cuota de la tienda online o de «Gestión de tienda» en vigor) y `gestion`, si tiene la segunda (la cuota cuyo servicio, `service_group`, se llama así), la dirección de «Mi tienda» (`null` si no tiene dominio), los cambios de este mes (`{ included, used, left, extraCents, currency }`; `null` sin cambios incluidos o en una cuenta que no se factura) y, si no tiene la gestión, lo que cuesta (`{ priceCents, currency }`, sin IVA; `null` si no está a la venta). Ver [PRESUPUESTOS.md](PRESUPUESTOS.md), «Cambios de una tienda». `offers.receive` dice si recibe recomendaciones de otros servicios por correo. `account.contractEnd` es `null` o `{ at, ended, downloadUntil, mailClosedAt? }`: fin del contrato, con fecha (`ended: false`) o ya cumplido (`null` si terminó antes de existir el corte y sus servicios siguen en marcha). Cumplido, la web y el correo están retirados y crear buzones, alias o claves de IA responde `409 contract_ended`; `mailClosedAt` dice desde cuándo sus buzones rechazan el correo (`null`, lo siguen recibiendo) |
| `GET /api/portal/accounts/:ws/mail` | Correo de la cuenta (Mailway con plazo de 6 s y caché de 15 s; ver «Correo») |
| `PATCH /api/portal/accounts/:ws/profile` | `{ billingEmail?, taxId?, address?, country?, contactName?, contactPhone? }` → `{ account }` |
| `GET /api/portal/accounts/:ws/movil` | → `{ movil: { disponible, valido, verificado, pendiente } }` del móvil de contacto |
| `POST /api/portal/accounts/:ws/movil/codigo` | Envía un código por SMS al móvil de contacto → `{ movil }` |
| `POST /api/portal/accounts/:ws/movil/comprobar` | `{ codigo }` → `{ movil }` |
| `GET /api/portal/accounts/:ws/invoices/:id/pdf` | PDF (404 si es borrador o de otra cuenta) |
| `POST /api/portal/accounts/:ws/invoices/:id/transfer-notice` | `{ ok: true, transferNotifiedAt }` (idempotente; avisa al administrador la primera vez). 409 `invoice_not_open` si no queda nada pendiente |
| `POST /api/portal/accounts/:ws/invoices/:id/stripe-link` | `{ vuelta? }` → `{ url }`: enlace de pago con tarjeta de una factura emitida de la cuenta (404 si es borrador o de otra cuenta) |
| `POST /api/portal/accounts/:ws/tarjeta/enlace` | `{ vuelta?, guardarTarjeta }` → `{ url }`: página de Stripe para guardar una tarjeta, o cambiarla, sin pagar nada (ver «Tarjeta guardada») |
| `DELETE /api/portal/accounts/:ws/tarjeta` | Quita la tarjeta guardada → `{ ok: true }`. `404 card_not_found` si no hay |
| `PUT /api/portal/accounts/:ws/offers` | `{ receive }` → `{ offers: { receive } }`: el cliente activa o desactiva las recomendaciones por correo (desactivadas de partida). Queda la fecha en la cuenta y, en la auditoría, quién y desde qué IP |
| `GET /api/portal/accounts/:ws/quotes/:id` | `{ quote }` |
| `GET /api/portal/accounts/:ws/quotes/:id/pdf` | PDF |
| `POST /api/portal/accounts/:ws/quotes/:id/accept` · `codigo` · `reject` · `comment` · `transfer-notice` · `stripe-link` | Igual que por enlace |
| `GET /api/portal/accounts/:ws/legal` | `{ documentos: [{ documento, titulo, version, url, aceptada: { version, at } \| null, pendiente, aplica }] }`; con el contrato terminado, `pendiente` es siempre falso; `aplica` es falso en las condiciones de dominios si Nubimio no registra ni renueva ninguno de la cuenta (también en `overview.legal`) |
| `POST /api/portal/accounts/:ws/legal/accept` | `{ name, accept: true, versions, hashes }` (`versions`, solo de los documentos que acepta: `uso`, `encargo`, `dominios` o varios; `hashes`, como `legalHashes`). Con el contrato terminado, 409 `contract_ended`: un documento suelto no reanuda el contrato. Con el contrato enviado a firmar, `encargo` da 409 `contract_pending_signature` → `{ documentos }`; pone en marcha lo que esperaba al contrato |
| `GET /api/portal/accounts/:ws/documentos` | `{ documentos: [{ id, referencia, tipo, tipoTitulo, titulo, version, estado, creado, enviado, firmado }] }`; nunca los borradores |
| `GET /api/portal/accounts/:ws/documentos/:doc` | `{ documento: { …, aconsejaCertificado, declaracion, ficheros: [{ clase, sha256, bytes, creado }], firmas: [{ parte, metodo, nombre, calidad, at }] }, calidades, maxBytes }` |
| `GET /api/portal/accounts/:ws/documentos/:doc/ficheros/:clase` | el PDF (`original`, `firmado` o `justificante`), como adjunto; cada descarga queda registrada |
| `POST /api/portal/accounts/:ws/documentos/:doc/codigo` | envía el código al correo de la persona → `{ correo, expiraEn }` (correo tapado) |
| `POST /api/portal/accounts/:ws/documentos/:doc/firmar` | `{ nombre, nif, calidad, codigo, sha256, acepto: true }` → `{ documento }` |
| `POST /api/portal/accounts/:ws/documentos/:doc/rechazar` | `{ motivo? }` → `{ documento }` |
| `POST /api/portal/accounts/:ws/documentos/:doc/firmado` | `{ nombre, nif, calidad, acepto: true, pdf }` (base64, 10 MB) → queda `por_revisar` |
| `GET /api/portal/documentos/by-token/:token` | Sin `X-Portal-User`: el enlace del aviso de firma (ver [DOCUMENTOS.md](DOCUMENTOS.md)). `{ documento, calidades, correo }` (correo tapado); `404 link_invalid` si ha caducado, se ha anulado o no existe |
| `GET /api/portal/documentos/by-token/:token/original` | el PDF por firmar, como adjunto |
| `POST /api/portal/documentos/by-token/:token/codigo` | envía el código a la dirección del enlace → `{ correo, expiraEn }` |
| `POST /api/portal/documentos/by-token/:token/firmar` | `{ nombre, nif, calidad, codigo, sha256, acepto: true }` → `{ documento }` |
| `GET /api/portal/accounts/:ws/dominios` | Dominios registrados con Nubimio → `{ dominios: [{ id, dominio, externo?, caduca?, dnssec: { activado, estado } }] }`. `caduca`: la fecha del registrador, si se conoce. `externo: true`: el suyo, contratado en otra empresa y con el DNS aquí; sin código de traslado ni DNSSEC. `estado`: `activo`, `activando` (uno o dos días), `desactivando`, `desactivado` o `no_disponible` (su DNS no está en la zona de Nubimio) |
| `PUT /api/portal/accounts/:ws/dominios/:id/dnssec` | `{ activado }` → `{ dominio }`: guarda la elección del cliente; el cambio empieza en el minuto siguiente. `404 domain_not_found` si no es de la cuenta |
| `POST /api/portal/accounts/:ws/dominios/:id/codigo-traslado` | `{ confirmar }` (el nombre del dominio) → `{ estado: 'enviado', correo }` (tapado) o `{ estado: 'en_preparacion' }` si hay que obtenerlo a mano. Ver «El control del cliente» |
| `GET /api/portal/accounts/:ws/dominios/:id/dns` | `{ dominio, gestion, disponible, registros: [{ id, tipo, nombre, valor, prioridad, propio }] }`. `disponible: false` si su DNS no está en una zona de Nubimio |
| `POST /api/portal/accounts/:ws/dominios/:id/dns` · `DELETE …/dns/:registro` | `{ tipo, nombre, valor, prioridad? }` → `{ registro }`; se elimina solo lo que añadió el cliente (`propio`) |
| `GET /api/portal/accounts/:ws/traslados` | `{ gestion, automatico, moneda, margenDias, extensiones: [{ extension, cuotaCents }], traslados: [{ id, dominio, estado, presupuesto, desde, empresa, codigo, lento, hasta, com }], preparados }`. `estado`: `por_aceptar`, `por_pagar`, `en_curso`, `hecho`, `fallido` o `cancelado`. `preparados`: los que ha empezado y no ha solicitado |
| `POST /api/portal/accounts/:ws/traslados/preparar` · `DELETE …` | `{ dominio, empresa? }` → `{ preparado: { dominio, empresa, opciones, segura, caduca, bloqueado, dnsAparte, modo, faltan, desde, com } }` · `{ dominio }` → `{ ok }`. `com`: solo en un .com que se puede trasladar automáticamente. Ver «Traer un dominio» |
| `POST /api/portal/accounts/:ws/traslados/servidores` | `{ dominio, nombre?, revisada?: true }` → `{ preparado }`. En un .com con `com`: crea su zona, copia sus registros y dice si ya usa los servidores DNS de Nubimio. `nombre`: uno que falta en la copia, para buscarlo y añadirlo. `revisada`: la da por completa. Se puede repetir (30 por hora). Errores: `409 transfer_too_many`, `400 transfer_dns_name`, `409 transfer_dns_name_empty`, `transfer_dns_limit`, `transfer_dns_closed`, `502 transfer_dns_failed`, `transfer_unavailable`. Ver «Traer un .com» |
| `POST /api/portal/accounts/:ws/traslados/codigo` | `{ dominio, codigo }` → `{ traslado }`. Otro código para un traslado con `codigo: 'no_valido'`. Diez al día por cuenta. Exige lo mismo que solicitarlo: cuenta activa, sin deuda y lejos de la caducidad. Errores: `404 transfer_not_found`, `409 transfer_code_sent`, `transfer_code_same` (es el mismo que no se ha aceptado; si se repite, se envía), `transfer_rejected`, `transfer_not_available`, `transfer_expired`, `502 transfer_unavailable` |
| `POST /api/portal/accounts/:ws/traslados` | `{ dominio, caducaPronto?, codigo?, cuotaCents, titular: true, guiado? }` → `201 { traslado }`. `guiado: true`: un .com ya preparado, sin el código (ver «Traer un .com»). `caducaPronto`, obligatoria en un .es: si caduca en `margenDias` días (`400 transfer_expiry` sin ella). Se admite aún `caduca` (AAAA-MM-DD), de una web anterior. Cinco al día por cuenta. Ver «Traer un dominio» |
| `GET /api/portal/accounts/:ws/servicios` | `{ gestion, servicios: [{ id, nombre, proyecto, clase, estado, desde, dominios, ultimaPublicacion, gestionable }] }`, con el estado real del momento |
| `POST /api/portal/accounts/:ws/servicios/:id/reiniciar` · `GET …/registro` | `{ ok }` · `{ lineas: [{ at, texto }], hayMas }` |
| `GET`, `POST /api/portal/accounts/:ws/claves-alojamiento` · `POST …/:id/renovar` · `DELETE …/:id` | Claves `skl_`: `{ nombre, reiniciar, dias }` → `{ secreto, clave }`; el secreto, solo en esa respuesta |
| `POST /api/portal/accounts/:ws/sso` | `{ target: 'skyway' \| 'mailway' }` → `{ url, expiresAt }` |
| `GET /api/portal/accounts/:ws/activity?limit=&before=` | Actividad de la cuenta → `{ items, nextBefore }` (ver «Actividad») |
| `GET /api/portal/accounts/:ws/visits?days=` | Visitas de las webs de la cuenta que las miden (20 como máximo) → `{ period, recording, sites }`. Formato en [VISITAS.md](VISITAS.md) |
| `GET /api/portal/accounts/:ws/reviews`, `PUT` y `DELETE …/reviews/:id` | Negocio de Google cuyas reseñas muestra cada web. Formato en [RESENAS-GOOGLE.md](RESENAS-GOOGLE.md) |
| `GET /api/portal/accounts/:ws/encargos` | Webs a medida de la cuenta → `{ encargos: [{ id, titulo, tipo, estado, urlPrueba, version, texto, conformidad, entregado }] }`. `estado`: `preparacion`, `construccion`, `revision`, `para_ti` (espera su conformidad), `publicacion` o `entregado`. `urlPrueba`, `version` y `texto` (`{ contenido, nota, huella }`: la casilla y la nota de debajo, un párrafo por línea, que se enseñan tal cual. La nota cambia si queda un segundo pago), solo en `para_ti` |
| `POST /api/portal/accounts/:ws/encargos/:id/conformidad` | `{ commit, texto, nombre }`: la `version` que ha visto, la huella del texto leído y el nombre de quien la da → `{ ok, fecha }`. Queda como prueba 5 años desde el fin del contrato. `409 otro_texto` si el texto ha cambiado. `409 otra_version` si ya hay otra; `409 paso_no_valido` si todavía no puede darla. No publica la web: falta la aprobación de Nubimio |
| `GET /api/portal/accounts/:ws/exportaciones` | Exportaciones de los datos de la cuenta (RGPD 1) → `{ exportaciones: [{ id, estado, motivo, bytes, sha256, pedidaEn, listaEn, caduca, descargadaEn }] }`. `estado`: `preparando`, `lista`, `error` o `caducada` |
| `POST /api/portal/accounts/:ws/exportaciones` | Pide una → `202 { exportacion }` (se prepara en segundo plano). Una cada 24 h (`429 export_too_soon`); una a la vez (`409 export_in_progress`); `413 export_too_large`, `507 export_no_space` |
| `GET /api/portal/accounts/:ws/contenidos` · `DELETE …/contenidos/:id` | Los archivos que ha subido para su web, y eliminar uno: el enlace del alta caduca antes que ellos. `404 contenido_no_existe` |
| `GET /api/portal/accounts/:ws/exportaciones/:exp/descarga` | El ZIP en flujo (`application/zip`, `no-store`, hasta 2 GB); `410 export_gone` si caducó. La web lo pasa en flujo, nunca entero en memoria. Anota la entrega (`descargadaEn`) |
| `GET /api/portal/accounts/:ws/catalog` | Servicios que se pueden pedir → `{ currency, autoQuote, items }` |
| `POST /api/portal/accounts/:ws/upgrades` | `{ externalId, items: [{ productId, qty }], message? }` → `{ requestId, created, quote }` |
| `GET /api/portal/accounts/:ws/ai` | Estado de la IA, claves y consumo del ciclo |
| `GET /api/portal/accounts/:ws/asistentes` | Conversaciones del asistente con IA de cada web ([ASISTENTE.md](ASISTENTE.md)). `assistants` del resumen dice cuántas hay |
| `PUT /api/portal/accounts/:ws/asistentes/:id/tope` | Máximo de conversaciones al mes que elige el cliente |
| `POST /api/portal/accounts/:ws/ai/keys` | `{ name }` → `201 { key, apiKey }` (el secreto, una sola vez) |
| `DELETE /api/portal/accounts/:ws/ai/keys/:keyId` | Revoca una clave → `{ ok: true }` |
| `POST /api/portal/accounts/:ws/mail/mailboxes` | `{ domainId, localPart, displayName?, quotaMb? }` → `201 { mailbox, password }` |
| `POST /api/portal/accounts/:ws/mail/mailboxes/:id/password` | → `{ password }` (una sola vez) |
| `POST /api/portal/accounts/:ws/mail/mailboxes/:id/suspend` · `activate` | → `{ mailbox }` |
| `POST /api/portal/accounts/:ws/mail/mailboxes/:id/setup-link` | → `{ url, expiresAt }` |
| `DELETE /api/portal/accounts/:ws/mail/mailboxes/:id` | `{ confirm }` (la dirección completa) → `{ ok: true }` |
| `POST /api/portal/accounts/:ws/mail/aliases` | `{ domainId, localPart, destinations }` → `201 { alias }` |
| `DELETE /api/portal/accounts/:ws/mail/aliases/:id` | → `{ ok: true }` |
| `GET /api/portal/accounts/:ws/team` | Personas con acceso y proyectos de la cuenta |
| `POST /api/portal/accounts/:ws/team` | `{ email, projectIds? }` → `201 { member, inviteSent }` |
| `PATCH /api/portal/accounts/:ws/team/:userId` | `{ projectIds }` → `{ member }` |
| `DELETE /api/portal/accounts/:ws/team/:userId` | → `{ ok: true }` |
| `POST /api/portal/accounts/:ws/team/:userId/password-link` | → `{ ok, sent }` |

Notas del resumen (`overview`):

- `invoices`: solo emitidas, cobradas o anuladas, de la más reciente a la más
  antigua (máx. 100). `pendingCents` es lo que falta por pagar, con sus
  rectificativas descontadas: 0 si está cobrada, anulada, rectificada por
  completo o es un abono. Es el importe que se pide y se cobra; `totalCents`, el
  del documento. `overdue` = con importe pendiente y vencimiento pasado.
  `stripeUrl` solo mientras está pendiente de cobro (el último enlace creado,
  que puede haber caducado). `cardPayment` dice si la web puede ofrecer «Pagar
  con tarjeta» (emitida, con importe, sin un cobro de Stripe en curso y con
  Stripe configurado): el enlace se pide
  entonces con `…/invoices/:id/stripe-link`.
- `balance.dueCents`: la suma de lo pendiente (`pendingCents`); `overdueCents`,
  la de las vencidas.
- `subscriptions`: las cuotas sin cancelar: `{ id, name, serviceGroup, category,
  unit, qty, unitCents, interval, status, firstChargeAt }`. `serviceGroup` es el
  servicio al que pertenece (null = el propio producto) y `unit`, qué se cuenta
  («buzón»; vacío si es una por cliente).
- `altas`: la puesta en marcha de la web o del correo tras el pago
  (`altaportal.ts`, máx. 10, sin las canceladas): `{ id, negocio, tipo, estado,
  modo, fase, dominio, pendiente, url, createdAt, hechaAt }`. `pendiente` es lo
  que se espera del cliente, por orden, de una lista cerrada: `titular`,
  `elegir_dominio`, `indicar_dominio`, `pagar_dominio`, `indicar_buzones`,
  `registros` y `aviso`. `url` es su página `/dominio/<token>`, o null si el
  enlace ha caducado.
- `services`: estado guardado, sin consultar Docker (`stopped` si se detuvo a
  propósito; si no, el del último despliegue; `unknown` si no lo hay).
  `kind` es `database` para bases de datos, `web` para webs estáticas o
  servicios con dominio, y `app` para el resto.
- `alerts`: avisos abiertos de la cuenta escritos para el cliente (máx. 20):
  factura vencida, servicio suspendido o reactivado y cuenta cancelada. Es una
  lista cerrada (`esAvisoParaCliente`): los de operación de sus proyectos y los
  de la administración no salen. Cada uno lleva su `type`
  (`ws_invoice_overdue`, `ws_ai_suspended`, `ws_reactivated`, `ws_cancelled`):
  `title` y `message` están escritos para la administración, así que la web
  muestra su propio texto según el tipo.
- `ai`: claves de IA de la cuenta y su gasto en el ciclo; `byModel` va vacío
  mientras no haya dato por modelo. `null` si la cuenta no tiene claves.
- `links`: qué saltos puede ofrecer la web (`skyway` si hay URL pública del
  panel y `ssoEnabled`; `mail` si además la cuenta tiene cliente de correo).
- Si Mailway no responde, el resumen sigue respondiendo con `links.mail = false`
  y `mail.enabled = false`.
- `quotes[]`: además de los totales y las fechas, `dueCents` (lo que queda por
  pagar del pago al aceptar: 0 si no está aceptado, si ya está cobrado o si no
  hay pago único), `invoiceNumber` (el número de su factura cuando ya está
  emitida; entonces lo pendiente sale también en `invoices`) y
  `transferNotifiedAt`. Con la factura en borrador (`onAccept: 'draft'`), es la
  única señal de que hay un pago pendiente. `awaitingPayment` es `true` mientras
  las cuotas y los servicios de un presupuesto aceptado esperan a ese pago
  (inicio «al cobrar»); el presupuesto completo lo lleva también. `preparing`
  (solo si hay algo) son los nombres de lo pagado y todavía sin entregar de un
  presupuesto cuyas cuotas empiezan al publicar (`manual`): hasta entonces no hay
  cuota ni servicio, y con ello el Área dice «En preparación».
- `plan`: lo contratado aunque no haya nada publicado.
  `{ name, consumption: { mode, cpuCeiling, memoryCeilingMb }, quota: { cpuCores, memoryMb, diskMb, maxProjects, maxServices, maxMembers }, usage: { projects, services, members, cpuCores, memoryMb, diskMb } }`.
  `consumption.mode` es la condición contratada: `cerrado` (no consume más de la cuota y no se factura uso), `ampliable` (puede llegar al techo y lo consumido sobre la cuota se factura) o `sin_tope`; `cpuCeiling` y `memoryCeilingMb` son el tope real (`null` en `sin_tope`). `usage.cpuCores` y `usage.memoryMb` son lo reservado (la suma de límites de los servicios), no el uso del momento. Ver [CONSUMO-CUENTAS.md](CONSUMO-CUENTAS.md).
  `quota` es la cuota efectiva (el plan más las ampliaciones ya activadas) y
  `usage`, lo asignado hoy. `name` es `null` si la cuenta no tiene plan asignado.
- `mail`: `{ enabled }`, si la cuenta tiene correo en Mailway.
- `pendingJobs`: servicios aceptados que todavía se están activando.

### Identidad del dominio y su cuota (preparación de la no renovación individual)

Para los dominios nuevos, el alta acreditada conserva el identificador de la cuota
de la línea anual única del presupuesto aceptado (principal o extra). El traslado
incorporado conserva la cuota que crea en su misma transacción. Los vínculos
se guardan en `registros_dominio.cuota_id`; la procedencia de una cuota nueva de
presupuesto está en `origen_cuotas_dominio`. No se reconstruyen los vínculos
históricos ni se cambian importes o facturas. Se comprueba pertenencia, periodo
anual, cantidad unitaria, terminación e identidad vigente. Si hay varias líneas,
una cuota sin origen comprobado o una asociación incompatible, no se asigna
automáticamente. Un vínculo explícito no se desplaza aunque cambie el orden de
las cuotas; se excluye del emparejamiento histórico aun si su dominio se ha ido.

La consulta interna `cuotaVinculadaAlDominio(cuenta, registroId)` distingue
vínculo persistente de la deducción por orden, que se conserva para el
funcionamiento anterior. **No habilita todavía la no renovación individual
en el Área.** Las reglas existentes de `cuotavigente.ts` consideran una no
renovación no referida a una cuota como solicitud general de baja; reutilizarlas
sin alcance específico podría retener cobros de otros servicios. Antes de
habilitarla, integrar la conciliación registral y una intención con cuenta,
registro, cuota y caducidad verificadas, controles de factura/orden pendiente,
aprobación del operador y revisión de DNS, correo y web (sin borrarlos).
No afectar otros dominios, mantener el periodo pagado y verificar el estado
del registrador antes de confirmar. No utilizar el emparejamiento histórico para
una operación individual; requiere revisión previa con prueba de identidad.

### Intención de no renovación individual (segunda fase, aún deshabilitada)

La vista interna `vistaNoRenovacionDominio(cuenta, registroId)` devuelve
dominio, caducidad registrada, anualidad asociada, cuota e indicación de factura.
La huella incluye identidad y referencia del registrador, estado de factura y
señales de cobro/transferencia en curso, sin exponer referentes internos del
proveedor. Es una lectura local, no una confirmación reciente del registrador.
No se prepara una vista automática si falta el vínculo, la fecha, la referencia
DonDominio, la cuota individual de pago o si la cuota no está activa. Los
casos históricos o incluidos en un plan pasan a revisión manual.

La futura ruta separada de confirmación entregará al creador de solicitudes la
huella exacta vista por el propietario; por ahora **ninguna ruta HTTP la
entrega**. `/api/portal/requests` rechaza la no renovación de dominio aunque
se añada una huella en su petición. El registro interno comprueba identidad,
vista, duplicado del periodo y escritura atómica; el mismo identificador y
huella recupera su referencia anterior sin repetir efectos. La petición no
cancela el contrato ni el registro, no cambia el DNS, el correo, la web ni los
importes; no ejecuta ninguna orden registral.

Se guarda la intención v2 en la misma solicitud, con cuota, anualidad y
caducidad acreditadas. `dadaDeBaja` retiene solo esa anualidad, y la creación de
un borrador de renovación no añade esa nueva línea. Las cuotas ajenas y el año
previamente aceptado al trasladar el dominio se conservan. Si la factura ya
existe, no se modifica, divide, anula ni devuelve: el cobro automático agrupado
debe pasar a revisión humana si contiene una línea retenida. Cerrar o archivar
la solicitud no revoca la intención, y no se permite su borrado ordinario sin
resolverla. Una fecha o un estado de pago cambiado obliga a actualizar la vista
administrativa; tampoco una salida posterior del dominio libera el cargo
original ni extiende esa intención a anualidades posteriores.

**Bloqueo de publicación de la función:** falta el productor de una confirmación
explícita con vigencia, panel/Área que la presenten, conciliación de facturas
emitidas y pagos en vuelo, revisión manual de los casos sin identificación y
ejecutor registral con autorización del operador, registro de estado,
revalidación de proveedor y recuperación (incluidas las órdenes inciertas y la
retirada/revocación de la intención). La retención del borrador es un mecanismo
preparatorio, no debe exponerse sin estas piezas. No se suprimen avisos del
titular, no se modifican los métodos de pago ni se afirma que se ha desactivado
la renovación hasta la confirmación del proveedor. Revalidar la combinación
con los cambios de renovación y facturación. En una reversión no eliminar los
registros de intención: revisar y proteger sus cargos antes de retroceder.

### Gestión por el cliente

La web puede dejar que el propietario gestione cinco áreas. Cada una tiene su
interruptor en «Área de clientes» (`selfService`: `ai`, `mail`, `team`, `hosting` y
`domains`, todos activos por defecto); la web lo lee en `features.selfService` del ping y en
el propio detalle de cada área, y Skyway lo vuelve a comprobar en cada escritura:
con el área apagada responde `403 self_service_disabled`. Las lecturas no cambian.
Excepciones: revocar una clave (de IA o de alojamiento), pedir el código para
llevarse un dominio y pedir el enlace de contraseña para uno mismo funcionan siempre. Los interruptores valen también en el panel: un
propietario que entra en Skyway recibe el mismo `403 self_service_disabled` al
añadir, cambiar o quitar personas, pedir el enlace de contraseña de otra persona
o crear claves de IA. La administración no está sujeta.

#### El control del cliente

Su alojamiento, sus dominios y sus claves de alojamiento (`routes/portalcontrol.ts`).

- **Aislamiento.** La cuenta sale de `requirePortalOwner`, y todo identificador se
  busca junto con ella: el de otra cuenta contesta 404 y no cambia nada
  (`test/control-cliente.test.ts` y `test/aislamiento-rutas.test.ts`).
- **Alojamiento** (`alojamientocliente.ts`). Reinicia una web o una aplicación, como
  mucho 5 veces por hora cada una (`429`), nunca una base de datos, y no con la cuenta
  suspendida o durante una publicación. El registro son las últimas 200 líneas, sin los
  valores de sus variables y sin correos, IP, teléfonos ni NIF de sus visitantes.
- **DNS** (`dnscliente.ts`). Solo en la zona de Cloudflare que se llama exactamente como
  el dominio. A, AAAA, CNAME, TXT y MX, hasta 30 registros marcados «Añadido por el
  cliente», que son los únicos que puede eliminar. La raíz solo admite TXT, sin un
  segundo SPF; los nombres de la web y del correo están reservados, y no se crea nada
  sobre un nombre en uso. Errores: `400 dns_invalid`, `409 dns_reserved`,
  `dns_name_in_use`, `dns_limit`, `dns_not_available`, `502 dns_unavailable`.
- **Traer un dominio** (`trasladoentrada.ts`, `empresadominio.ts`). La guía de la web va en dos
  llamadas: `POST …/traslados/preparar` comprueba el dominio y recuerda en qué empresa está, y
  `POST …/traslados` lo solicita.
  - *Preparar* devuelve `empresa` (y `opciones`, si el registrador reúne varias marcas), si es
    `segura`, `caduca`, `bloqueado`, `dnsAparte` (la web y el correo no dependen de esa empresa), el `modo` (`directo` o `presupuesto`) y qué datos `faltan` del
    titular. En un .com lo dice el registro (RDAP de Verisign); un .es no tiene consulta pública, así
    que se deduce de su DNS, de su correo o de lo que se sabía antes de conectarlo a Nubimio
    (`EstadoDns.origen`), y el cliente la cambia con `{ dominio, empresa }` (`otra`, si no está en la lista). Un dominio sin
    registrar, caducado o demasiado reciente se rechaza aquí. Queda guardado 60 días en
    `traslados_preparados`, sin el código, y sale en `preparados` del `GET` hasta que se solicita;
    `DELETE …/preparar` lo quita. Límite: 30 comprobaciones por hora.
  - *Solicitar*. Al cliente no se le pide la fecha de caducidad (Eduardo, 26-12-2026): en un .es responde si
    caduca en los próximos 45 días (`MARGEN_TRASLADO_DIAS`, el mismo número que dicen las condiciones) y en
    un .com lo dice el registro. Un .es que no caduca en ese plazo, con el contrato aceptado y con el DNS fuera de la
    empresa del dominio se pide a Dondominio con el código del cliente, a su nombre y con los
    servidores DNS que ya tiene; al llegar (se comprueba cada 30 minutos) entra en su cuenta con la
    cuota que aceptó, desde su caducidad. Un .com preparado va
    con presupuesto y después automáticamente (ver «Traer un .com»). El resto (un .es que caduca pronto, sin
    contrato o con el DNS en su empresa, y un .com que no se puede preparar) va con un presupuesto que se envía
    al momento y, pagado, el traslado lo hace una persona: el DNS de la empresa puede dejar de contestar cuando
    el dominio se va, así que antes hay que copiar sus registros.
  - *Si respondió «No» sin ser así*, no tiene que hacer nada más. Con 30 días o menos, Dondominio lo renueva
    al trasladarlo y lo cobra (`coste_cents`): al llegar, la factura de ese año sale en la siguiente pasada
    (`anio_sub_id`, `borradorRenovacionDominio`) y se le dice en el correo (Legal, 26-12-2026: nunca en la del mes, que
    podría salir pasado el plazo). Con 31 a 45, llega sin renovar: se añade igual y su factura
    sale ese día. Si le quedan menos de 10 días, o llega sin renovar uno que se solicitó con menos de 31, lo mira una persona.
    Quien pagó el año con el presupuesto y llega sin renovar no se puede añadir hasta renovarlo (`sin_renovar`).
  - El interruptor «Traslado automático de dominios .es» nace apagado: sin él, todo va con
    presupuesto. Con él apagado, se puede autorizar un dominio concreto para una cuenta concreta
    (`PUT` y `DELETE /api/portal-admin/transfer-domains`; autorizar, solo con la sesión de una persona): vale una vez,
    se gasta en el mismo paso en que se anota el traslado y vuelve solo si el registrador lo rechaza.
    A las demás cuentas se les contesta como con cualquier otro dominio. El código de traslado nunca se guarda en disco, se registra ni se devuelve.
  - Un dominio que ya está en las cuentas de Nubimio no se le da a quien lo pida: *preparar*
    contesta como con cualquier otro y *solicitar*, lo mismo que con uno bloqueado, para no revelar los
    de otros clientes. Solo se añade sin una persona lo que el registrador aceptó con el código de
    esa cuenta.
  - *La entrega del código* (sin presupuesto). Va en la solicitud (`domain/transfer`), pero Dondominio puede
    dejar el traslado en `pending-auth` y esperarlo aparte (visto con nbmio.es, 26-12-2026). En ese caso
    se le entrega con `domain/transferrestart`, sin que el cliente lo escriba otra vez. Hasta entonces se
    recuerda solo en memoria, media hora como mucho. A los tres rechazos, o si Skyway se reinicia antes
    de entregarlo, se le pide otro. Si Dondominio no lo recoge por algo de nuestra cuenta (acceso, saldo
    o mantenimiento), no cuenta como rechazo y se avisa a la administración.
  - *El código* (sin presupuesto). Dondominio admite la solicitud sin decir si el código vale. Se le
    pregunta al momento, cada dos minutos mientras no contesta (seis horas y media) y después cada media
    hora. Que tarde horas es lo normal: el de nbmio.es (26-12-2026) valía y estuvo cuatro horas en
    `pending-auth`; lo rechazó con la solicitud y lo aprobó 1 h 43 min después del último envío. En el `GET`, `codigo` es `comprobando`; `comunicado` (`set-auth`: el registro lo tiene);
    `aceptado` (`queued`: el registro ya tramita el traslado) o `no_valido` (`pending-auth` un día
    después de enviarlo, o antes si su historial anota «AuthCode is invalid» después de entregarlo). `lento`: más de seis horas sin saberse. `hasta`: el último día para aceptar el
    correo de Dominios.es, diez días después de enviar el código. Cada estado de Dondominio queda en la
    actividad con su palabra (`domain_transfer_status`), igual que lo que contesta al entregarle un código
    (`domain_transfer_code_sent`) y las líneas nuevas de su historial (`domain/gethistory`), sin el código, correos
    ni cifras largas (`sinDatosReservados`). Solo lo ve la administración.
  - Si al solicitarlo no se sabe del código, sale un correo que dice que tarda horas y que no hay que hacer nada
    (`domain_transfer_waiting`). El primero que sale lleva la cuota, desde cuándo se cobra, cómo darse de baja
    y las condiciones aceptadas, con la versión que aceptó (Legal); los demás no lo repiten.
  - *Que esa confirmación llegue* (Legal, 26-12-2026: la LSSI, art. 28.1, da 24 horas). `aceptado_at` se anota cuando ha
    salido el correo que la lleva, no al intentarlo, y lo mismo `avisado` con cada aviso. Si no sale, se repite cada hora
    o va en el siguiente que salga, sea cual sea. A las dos horas sale aunque el registrador no conteste. Si a las 12
    no ha salido, o la cuenta no tiene una dirección a la que escribirle, se avisa a la administración con el texto y la
    hora límite para enviarlo a mano; si después sale, el aviso se cierra. Un traslado cancelado antes ya no la
    necesita: el correo que lo dice añade que no se ha cobrado nada.
  - Con `comunicado` o `aceptado` sale el correo para aceptar el traslado: quién lo envía, a qué dirección
    llega, la fecha límite y los pasos. Red.es exige iniciar sesión en su panel con el identificador que
    aparece en su correo y volver después al correo para pulsar «Acepte» de nuevo (correo de nbmio.es,
    26-12-2026). Lo hace el cliente: Nubimio no puede aceptarlo por él. A las seis horas sin respuesta se avisa a la administración. Con
    `no_valido`, otro correo le lleva a escribir uno nuevo (`POST …/traslados/codigo`), que va al mismo
    traslado: ni otra solicitud, ni otro presupuesto, ni otro cobro. Ese correo explica que Dominios.es
    envía el código de un .es a la dirección de contacto del dominio (guía de traslados de Red.es, 2024). El último
    código enviado se compara con una huella que solo está en memoria. Si Dondominio lo
    tiene guardado no se puede saber: con el traslado pendiente, `domain/getauthcode` responde error 300 (26-12-2026). Si Dondominio lo da por cancelado,
    se le dice ese día y puede volver a solicitarlo.
- **Traer un .com** (`trasladodns.ts` antes de cobrar y `trasladocom.ts` después; Eduardo, 27-12-2026). Cloudflare
  admite traslados de entrada por su API desde el 30-9-2026 (beta), y solo de un dominio que ya use los servidores
  DNS de su zona. Nadie paga un traslado que no se puede hacer: todo lo que se puede saber se comprueba antes.
  - *Lo que dice el registro* (`exigirTrasladable`, al escribir el dominio y otra vez al solicitarlo y con el código):
    más de 60 días desde su registro o último traslado (`transfer_recent`, con `desde`), sin caducar ni en rescate
    (`transfer_expired`), a más de 15 días de caducar (`transfer_expiring`), sin retener (`transfer_not_allowed`) y
    fuera de los 45 días siguientes a renovarse al caducar, en los que perdería ese año (`transfer_renewed`, con
    `desde`). El cambio de titular reciente no lo publica el registro: lo dice Cloudflare antes de cobrar.
  - *El DNS* (`POST …/traslados/servidores`). `com` es `{ dnssec, dnssecHasta, nameServers, copiados, revisada, cambio }`.
    Con DNSSEC (`activo`, o `quitando` hasta un día después de que salga del registro, `dnssecHasta`) no se le dan los
    servidores: quien aún lo recuerde dejaría de ver su dominio al cambiarlos. Tampoco se envía nada a Cloudflare antes
    de ese día. Si lo retiró antes de escribir aquí el dominio, se nota en que el registro ha cambiado hace menos de un día
    y sus servidores siguen firmando: el día se cuenta desde ese cambio. Sin él, se crea la zona, se copian sus registros y salen los dos `nameServers` y lo `copiados`.
  - *La copia de sus registros*. El DNS de otra empresa no se puede leer entero, solo preguntar por nombres conocidos.
    Por eso la web enseña lo `copiados` antes que los servidores y el cliente la confirma (`revisada`); si le falta
    alguno, escribe su nombre (`nombre`), se busca y se añade, y los repasos lo siguen preguntando (20 como máximo).
    Mientras se traslada, no puede eliminar un registro que después no podría volver a crear (`dns_reserved`).
    `cambio`: `pendiente`, `visto` (ya los ha cambiado y Cloudflare lo comprueba) o `activo`. Hasta que los cambia, la
    copia se repasa cada día. Si lo deja a medias se le escribe cuando ya puede continuar (y, si esperaba a DNSSEC, cuando
    ya puede cambiar los servidores); sin cambiarlos en 30 días, la
    zona se retira con un aviso una semana antes. Una zona que alguien usa nunca se elimina. Si la cuenta tiene un alta
    con ese dominio, comparten zona. Con el DNS aquí, sus registros se administran en «Dominios» (`externo: true`).
  - *Cuándo lo hace una persona*. `com` es `null` y queda el presupuesto de siempre, sin decir por qué: su empresa no deja
    cambiar los servidores DNS (Wix, Shopify), el DNS está en otra cuenta de Cloudflare, el dominio consta en otra
    cuenta de Nubimio, Cloudflare rechaza la zona o el traslado cuesta más que el máximo por dominio (`topeDominioCents`).
  - *Solicitarlo* (`guiado: true`). Exige el DNS activo (`transfer_dns_pending`), sin DNSSEC (`transfer_dnssec`),
    desbloqueado (`transfer_locked`) y los datos del titular. Cloudflare confirma sin el código que lo admite y cuánto
    cuesta; solo entonces sale el presupuesto. Una web que no envía `guiado` sigue con la persona.
  - *El pago* (`estadoDelCobro`, `cobroretirado.ts`). Se mira antes de cada envío del código, también del segundo, y
    otra vez justo antes de solicitarlo. Anulado o devuelto entero, el traslado queda `cancelado` y puede solicitar otro;
    sin cobrar, `por_pagar`; devuelto en parte, o devuelto o reclamado en Stripe, lo decide una persona (`revision`), igual que con el borrador de la factura eliminado después de pagarla a mano.
    Si Nubimio gana la reclamación, continúa.
  - *Cerrarlo* (`GET /api/portal-admin/transfers` y `POST …/transfers/close`, solo con la sesión de una persona; en
    Ajustes → Área de clientes, «Traslados de dominios .com»). Le retira la autorización y su zona, si el dominio no la
    usa. Con Cloudflare tramitándolo, `409 transfer_in_progress`: llegaría igual.
  - *Un dominio en dos cuentas*. Nadie demuestra que es suyo hasta que usa los servidores DNS de su zona, y Cloudflare da
    los mismos a las dos cuentas de Nubimio: quitárselo automáticamente a la primera dejaría que otra le administrara el
    DNS. Por eso lo ve una persona, que cierra el que no sea. La marca se quita cuando la otra cuenta lo deja, un
    presupuesto caducado o rechazado no cuenta y una zona que nadie usa se retira a los 30 días.
  - *El código* (`POST …/traslados/codigo`), con el presupuesto pagado (`transfer_unpaid`) y autorizado
    (`transfer_review`). Cloudflare lo comprueba al momento: si no vale (`transfer_code_invalid`) no se solicita nada y
    puede corregirlo. Una solicitud sin respuesta no se repite: se pregunta por ella, y si a los diez minutos no consta
    se le solicita el código otra vez. Nunca se guarda, se registra ni se devuelve, tampoco lo que Cloudflare repite de él.
  - *El seguimiento*. `traslado.com` es `{ paso, rechazado }`: `presupuesto`, `revision` (pagado, por autorizar), `codigo`,
    `solicitado` o `aceptar` (tiene que confirmarlo en un correo de Cloudflare). `rechazado`: `codigo` o `traslado`; escribe
    otro sin pagar de nuevo. Se pregunta en cada pasada, y al terminar entra en su cuenta con la cuota desde su nueva
    caducidad. A los 15 días sin terminar, o si no se puede añadir en un día, se avisa a la administración.
  - *Autorizarlo*. «Traslado automático de dominios .com» nace apagado: mientras lo esté, cada dominio lo autoriza una
    persona, como en un .es. Activarlo, y autorizar un dominio, exige la sesión del navegador: ni un token ni la clave
    de gestión, que sí pueden desactivarlo. Se avisa a la administración al solicitarlo el cliente y otra vez al pagarlo, y queda en
    «Pendientes». En cualquier punto lo puede terminar una persona: al añadirlo desde la ficha del cliente, se da por hecho.
- **Llevarse el dominio** (`codigotraslado.ts`). El código se envía por correo a su
  titular y nunca va en la respuesta. No lo retienen una deuda, el fin del contrato ni el
  interruptor. Antes retira DNSSEC. Si el registrador no lo da por su API (los .com de
  Cloudflare), avisa a la administración. Hasta 3 peticiones al día por dominio. Se
  pregunta al registrador una vez al día: tras tres días sin estar en la cuenta, el dominio
  consta como trasladado y su cuota termina, también con servicios contratados
  (`renovaciones.ts`). Si reaparece antes de 30 días y es el mismo (nadie lo ha pedido
  después y conserva su referencia y su caducidad), la cuota vuelve a estar activa; si puede
  haberlo traído otra persona, se avisa a la administración y no se toca.
- **Clave de alojamiento** (`alojamientoauth.ts`, `routes/alojamiento.ts`). Un programa
  del cliente consulta sus servicios y, si la clave lleva el permiso, los reinicia:
  `GET /api/alojamiento/servicios` y `POST /api/alojamiento/servicios/:id/reiniciar`, con
  `Authorization: Bearer skl_…`. No abre nada más. Hasta 5 por cuenta, de 30, 90 o 365
  días y 60 peticiones por minuto. Renovarla cambia el secreto y el anterior deja de
  valer en ese momento. Deja de valer también si quien la creó ya no es propietario.

Altas de personas: como mucho 10 por hora y 30 al día por cuenta, sumando el
Área de clientes y el panel (`429 rate_limited`). El enlace de contraseña se
limita por cuenta y persona, después de comprobar que la persona es de la cuenta.

Nota de seguridad: una clave `skp_` robada junto con el id de un propietario
permite, con el autoservicio activo, crear un miembro o cambiar la contraseña de
un buzón de esa cuenta; por eso quien apague los saltos de un solo uso
(`ssoEnabled`) para acotar el alcance de la clave debe apagar también el
autoservicio.

Reglas de todas estas rutas (las mismas que el resto del portal):

- Cada una exige `X-Portal-User` y que esa persona sea propietaria de `:ws`
  (`403 forbidden`). El recurso (buzón, alias, clave, persona) se busca siempre
  dentro de la cuenta: el de otra cuenta responde `404`, como si no existiera, y
  no se toca.
- Nunca costes, notas internas ni ids de Mailway fuera de los que la web necesita
  para operar. El consumo de IA es siempre precio de venta.
- Los secretos (clave de IA, contraseña de un buzón) salen solo en la respuesta
  que los crea; las URL de configuración, solo en la suya. Ninguno va a la
  auditoría, a los avisos ni a los registros.
- Errores como siempre, `{ error, code }` y `errors` en `400 validation`.

**IA** (`GET …/ai`):

```json
{
  "enabled": true,
  "selfService": true,
  "canCreate": true,
  "maxKeys": 5,
  "liveKeys": 1,
  "budgetCentsMonth": 2000,
  "spendCentsCycle": 137,
  "cycleStart": 1766012400000,
  "cycleEnd": 1768690800000,
  "currency": "EUR",
  "endpoints": {
    "gemini": "https://panel.ejemplo.com/gw",
    "openai": "https://panel.ejemplo.com/gw/openai/v1",
    "anthropic": null
  },
  "keys": [
    { "id": "wak_ab12", "name": "Chatbot", "prefix": "skai_xxxxxxxx", "status": "active", "budgetCentsMonth": 1000,
      "spendCentsCycle": 137, "lastUsedAt": 1766400000000, "createdAt": 1766012400000, "expiresAt": null }
  ],
  "byModel": [
    { "provider": "gemini", "model": "gemini-4-hydrogen", "requests": 42, "tokensIn": 51000, "tokensCached": 0, "tokensOut": 9000, "cents": 137 }
  ],
  "byKey": [{ "keyId": "wak_ab12", "name": "Chatbot", "requests": 42, "cents": 137 }],
  "byDay": [{ "day": "2026-12-17", "requests": 42, "cents": 137 }]
}
```

Si no puede crear claves, `canCreate` es `false` y llega `reason`: `disabled`
(autoservicio apagado), `not_enabled` (la cuenta no tiene IA), `suspended` (IA
suspendida por impago) o `limit` (ya tiene `maxKeys` claves vivas). `endpoints` son las
raíces que esperan los SDK y valen `null` si ese proveedor no está configurado. La de
`openai` existe con la clave de OpenAI o con la de Gemini: por Chat Completions sirve
también los modelos de Gemini. `provider` en `byModel` es `gemini`, `anthropic` u `openai`.
`POST …/ai/keys` responde `201` con la clave y su vista:

```json
{ "key": "skai_…", "apiKey": { "id": "wak_cd34", "name": "Web", "prefix": "skai_yyyyyyyy", "status": "active",
  "budgetCentsMonth": null, "spendCentsCycle": 0, "lastUsedAt": null, "createdAt": 1766400000000, "expiresAt": null } }
```

Errores: `403 ai_not_enabled`, `409 ai_suspended`, `409 ai_key_name` (ya hay una clave
sin revocar con ese nombre, sin distinguir mayúsculas: un formulario enviado dos veces no
crea dos claves), `409 ai_key_limit`, `404 ai_key_not_found`. Crear una clave avisa por correo a los propietarios de la
cuenta (sin el secreto).

**Correo** (`GET …/mail`, ahora a nivel de cuenta):

```json
{
  "enabled": true,
  "panelUrl": "https://mail.ejemplo.com",
  "webmailUrl": "https://webmail.ejemplo.com",
  "plan": "Profesional",
  "canManage": true,
  "domains": [{ "id": "dom_1", "domain": "ejemplo.com", "status": "active", "canCreate": true }],
  "mailboxes": [
    { "id": "mbx_1", "email": "ana@ejemplo.com", "displayName": "Ana", "usedBytes": 1048576, "quotaMb": 2048, "status": "active" }
  ],
  "aliases": [{ "id": "als_1", "address": "info@ejemplo.com", "destinations": ["ana@ejemplo.com"] }],
  "limits": { "maxMailboxes": 10, "maxDomains": 2, "maxAliases": 20 },
  "usage": { "mailboxes": 1, "aliases": 1, "domains": 1 }
}
```

Sin correo contratado, `{ "enabled": false }` (solo cuando Mailway responde que
no lo hay; si no responde, `502 mail_unavailable`). `canManage` es `false` si el
autoservicio del correo está apagado o el cliente está suspendido en Mailway.
`domains[].canCreate` dice si se pueden crear buzones y alias en el dominio:
basta con la propiedad comprobada, aunque `status` siga en `pending_dns`; no en
el dominio anterior de un cambio de dominio ni en el nuevo hasta que se pasa a él.
Errores propios: `404 mail_not_enabled`, `404 mailbox_not_found`,
`404 alias_not_found`, `404 domain_not_found`, `409 mail_limit`, `409 mail_exists`,
`409 mail_reserved`, `409 mail_domain_not_ready`, `409 mail_suspended`,
`409 mail_in_use`, `400 confirm_mismatch`, `503 mail_maintenance` y
`502 mail_unavailable`. La contraseña de un buzón nuevo o restablecido la genera
Skyway (20 caracteres) y se devuelve una sola vez (`{ "password": "…" }`);
dar de baja un buzón exige escribir su dirección completa en `confirm`.

`limits.maxMailboxes` son los buzones que puede tener la cuenta: los que tiene
contratados o, si admite menos, los de su plan. 0 significa ninguno. Al llegar,
`409 mail_limit`, y el buzón adicional que le corresponde está en `GET …/catalog`
(«Ampliar servicios»). Cómo se cuentan, en [FUNCIONALIDAD.md](FUNCIONALIDAD.md) §6.6.

**Equipo** (`GET …/team`):

```json
{
  "selfService": true,
  "maxMembers": 3,
  "members": [
    { "id": "usr_1", "email": "ana@ejemplo.com", "role": "owner", "createdAt": 1760000000000, "isYou": true, "projects": [] },
    { "id": "usr_2", "email": "luis@ejemplo.com", "role": "member", "createdAt": 1765000000000, "isYou": false,
      "projects": [{ "id": "prj_1", "name": "Web" }] }
  ],
  "projects": [{ "id": "prj_1", "name": "Web" }]
}
```

Un propietario accede a todos los proyectos, por eso no lleva asignaciones. Dar
acceso crea un miembro con una contraseña aleatoria que nadie conoce y le envía
una invitación por correo (`inviteSent`); la persona crea la suya con un enlace de
un solo uso (72 h; el de restablecimiento, 2 h, y se pide con
`…/password-link`). Nunca se envía a un administrador. Errores: `409 email_in_use`,
`409 member_limit`, `409 panel_url_missing`, `404 member_not_found`, `403 forbidden`
(no se cambia ni se quita a un propietario, ni a uno mismo; el enlace de uno mismo
sí se puede pedir) y `429 rate_limited` (5 enlaces por persona y hora).

### Actividad

`GET …/activity?limit=&before=` (`limit` 1 a 100, 30 por defecto; `before` es el
`nextBefore` anterior) devuelve lo que ha pasado en la cuenta, de más reciente a
más antiguo:

```json
{
  "items": [
    { "id": "aud_ab12", "ts": 1766400000000, "category": "mail", "title": "Buzón creado", "detail": "ana@ejemplo.com" },
    { "id": "job-ok:prv_9", "ts": 1766390000000, "category": "service", "title": "Servicio activado", "detail": "Plan «Pro»" }
  ],
  "nextBefore": "1766390000000.job-ok:prv_9"
}
```

`nextBefore` es `null` cuando no hay más. Solo sale lo que está en una **lista
blanca** (`ACCIONES_AUDITORIA` y las demás fuentes de `timeline.ts`, con un texto
escrito para el cliente): ni correos de la administración, ni IP, ni notas
internas, ni avisos internos, ni costes. Quien actúa va dentro del texto («Tú» o
el nombre de la marca); la respuesta no lleva `actor`, `internal` ni enlaces.

### Ampliar servicios

`GET …/catalog` devuelve los productos del catálogo marcados para ofrecer en el
Área de clientes (`portalOffer`), con precio fijo y en la moneda de la cuenta:

```json
{
  "currency": "EUR",
  "autoQuote": true,
  "items": [
    { "id": "prd_1", "name": "Buzón de correo adicional", "description": "", "category": "correo", "serviceGroup": null, "kind": "mail",
      "priceCents": 600, "interval": "yearly", "unit": "", "taxRate": 21, "extraMailbox": true, "maxQty": 3 }
  ]
}
```

`extraMailbox` marca el buzón adicional de esa cuenta y `maxQty`, cuántos puede pedir
(en los demás, `false` y `null`). Sale solo a la cuenta a la que le corresponde, aunque
el producto no se ofrezca a todas, y mientras su plan de correo admita más. Pedir más
de `maxQty` responde `400 validation` con `errors["items.N.qty"]`. Su cuota empieza al
cobrar: el buzón se puede crear cuando está pagado.

`interval` es `one_off`, `monthly` o `yearly`; `kind` es el tipo de activación
(`none`, `hosting_plan`, `resources`, `mail`, `mailboxes` o `ai`), nunca sus detalles ni costes.
`serviceGroup` es el servicio al que pertenece (une su pago único y sus cuotas), o
null si el producto es un servicio por sí mismo.
`autoQuote` dice si la petición de esta cuenta genera sola un presupuesto
(`autoQuoteUpgrades`, con la cuenta al corriente y sin agotar su cupo del día). `POST …/upgrades` guarda una solicitud de cambio
(idempotente por `externalId`, 8 a 80 caracteres) con los productos pedidos y, si
`autoQuote` está activo, crea y envía el presupuesto de la cuenta:

```json
{ "requestId": "req_ab12", "created": true, "quote": { "id": "qte_1", "number": "PRE-2026-0042", "status": "sent" } }
```

`quote` es `null` si no hay presupuesto todavía (ese caso lo prepara la
administración) y nunca refleja un borrador. Aun con `autoQuote` activo, el
presupuesto solo sale solo si la petición es prudente: la cuenta está activa y al
corriente (sin deuda vencida ni IA suspendida), los productos de tipo `ai`,
`mail` y `hosting_plan` van con una unidad por tipo, el resto con 10 unidades por
producto como mucho, y la cuenta no ha recibido 3 presupuestos automáticos en las
últimas 24 horas. Si no, la solicitud se guarda igual (`created: true`,
`quote: null`), con el motivo en `meta.autoQuoteSkipped`, y la revisa la
administración. Cada línea admite 100 unidades como mucho, y cada cuenta puede
pedir 10 ampliaciones por hora (`429 rate_limited`). Repetir el mismo `externalId` devuelve
`created: false` con la misma solicitud; si ese identificador ya lo usó otra
cuenta, `409 conflict` sin datos. Solo se admiten productos ofrecidos en el
Área de clientes y en la moneda de la cuenta; si alguno no vale, `400 validation`
con `errors["items.N.productId"]`, sin guardar nada. El cliente acepta el
presupuesto por los medios de siempre y Skyway activa lo contratado cuando toca: al
registrar el cobro si hay un pago al aceptar, o al aceptarse si solo hay cuotas
(ver [PRESUPUESTOS.md](PRESUPUESTOS.md), «Cuándo empiezan las cuotas y los servicios»).

Códigos de error: `portal_key_invalid` (401), `forbidden` (403),
`validation` (400), `invalid_token` (401), `login_unavailable` (503),
`rate_limited` (429), `sso_unavailable` (409), `mail_unavailable` (502),
`invoice_not_found` (404), `invoice_not_open` (409), `quote_not_found` (404),
`quote_changed`, `quote_expired`, `quote_not_open` (409), `internal` (500), `self_service_disabled` (403), `payload_too_large` (413), y los de cada área
(arriba).

### Tarjeta guardada para las renovaciones anuales

Apagada de fábrica (Contabilidad → Ajustes → «Cobrar las
renovaciones con la tarjeta guardada», `cardRenewal`). Cómo se avisa y se cobra,
en [FUNCIONALIDAD.md](FUNCIONALIDAD.md) §6.11.2.

- **La casilla.** `payment.autopay` del presupuesto, `autopay` de cada factura y
  `autopay.consent` del resumen llevan `{ version, title, text, yearlyBaseCents }`,
  o `null` si no procede: ajuste apagado, sin Stripe, nada que renovar cada año
  o, al pagar, la cuenta ya tiene tarjeta. `yearlyBaseCents` es lo que se renueva
  al año al precio de hoy, sin IVA. Los textos son de Legal: `title` es la
  frase entera de la casilla y `text`, las palabras de esa frase que la web enlaza a
  `/condiciones-cobro`, en otra pestaña. Sin marcar, y se puede pagar sin ella.
- **Sin casilla** (`accepted: true`): el presupuesto aceptado ya lleva la cláusula del cobro
  automático. La web no enseña nada y envía la `version` en un campo oculto. Una web anterior
  no conoce el campo y enseña la casilla sin marcar.
- **Al marcarla**, la web envía `guardarTarjeta: <version>` a `stripe-link` (o a
  `tarjeta/enlace`). Si el texto o el importe han cambiado, `409
  card_consent_changed`. Sin `guardarTarjeta`, nada se guarda.
- **El resumen** lleva `autopay: { available, card, pending, consent, removeText, next }`.
  `card` es `{ brand, last4, expMonth, expYear, since }` o `null`, y `next`, el
  próximo cargo ya avisado (`{ at, amountCents }`, con IVA). `pending`: ha guardado
  una y Stripe aún no ha dicho cuál es; ya se puede eliminar. `removeText` se
  enseña antes de eliminarla.
- **Una factura que se cobrará con la tarjeta** lleva `autoCharge: { at, brand,
  last4 }`: no cuenta como vencida ni en `balance`. El cliente puede pagarla antes.
- **Con cuota mensual** (`monthlyAutopay`; «Cobrar la cuota mensual automáticamente»),
  `autopay.consents` trae una casilla por forma de pago, con `kind` (`card` o, con
  `directDebit`, `sepa_debit`) y `monthlyBaseCents`, la cuota de hoy sin IVA. La persona
  marca una y la web envía su `version` a `tarjeta/enlace`. `consent` es la primera, para
  una web que aún no deje elegir. `card` lleva `kind` y `monthly` (autorizó también cada
  factura); de una cuenta bancaria, `brand` va vacío y no caduca. `autoCharge` lleva
  `kind` y `processing`: ya se ha pedido al banco y falta la confirmación, que en una
  domiciliación tarda varios días. Al pagar una factura solo se ofrece la tarjeta.
- El número completo nunca pasa por Skyway ni por la web.

### Pago con tarjeta

El cliente paga con Stripe sin que la administración cree el enlace. La web
pide el enlace al pulsar «Pagar con tarjeta» y lleva a la persona a la URL que
recibe; nunca guarda el enlace, porque una sesión de Checkout caduca a las 24 h.

- Rutas: `POST /api/portal/quotes/by-token/:token/stripe-link` (y la misma
  desde la cuenta, `…/accounts/:ws/quotes/:id/stripe-link`), sobre la factura
  del pago al aceptar del presupuesto aceptado; y
  `POST /api/portal/accounts/:ws/invoices/:id/stripe-link`, sobre una factura
  emitida de la cuenta (por ejemplo, la renovación anual).
- Lógica común con la administración (`enlaceStripeFactura` en
  `routes/billing.ts`): una sola petición a la vez por factura y el total
  (> 0) se comprueba antes de nada. Antes de crear otra sesión se pregunta a
  Stripe por la guardada:
  - `open`: se reutiliza.
  - `complete` y `payment_status: 'paid'`: el cobro ya está hecho. Se concilia
    en ese momento con la misma función que el webhook
    (`conciliarCobroStripe`: importe y moneda comprobados, idempotente) y se
    responde `invoice_not_open`. Un webhook perdido o sin configurar ya no
    permite cobrar dos veces; si el webhook llega después, no cambia nada.
  - `complete` sin cobrar (pago diferido en curso): no se crea otra sesión
    (`payment_processing`) y la factura queda marcada
    (`stripe_pending_session`). Si el PaymentIntent ha fallado
    (`requires_payment_method` o `canceled`), se crea otra.
  - `expired` (o Stripe ya no la conoce): se crea otra.
  - Si Stripe no responde, se devuelve el enlace guardado.
- Las sesiones que crea el Área de clientes solo admiten tarjeta
  (`allowed_payment_method_types`): el botón es «Pagar con tarjeta» y así no hay
  cobros que tarden días. Las de la administración admiten los métodos que
  tenga activos la cuenta de Stripe.
- El cliente **nunca emite** una factura: solo se cobra con tarjeta una factura
  ya emitida. Con la factura del pago al aceptar en borrador, la ruta responde
  `card_payment_not_ready` y `cardPayment` es `false`; el cliente puede pagar
  por transferencia o esperar a que la administración la emita. **Para que el
  cobro con tarjeta sea automático** al aceptar, pon en Área de
  clientes → Presupuestos «Al aceptar el cliente: Emitir factura»
  (`onAccept: 'issue'` en los ajustes de presupuestos, ver PRESUPUESTOS.md): la
  factura nace emitida y el botón sale solo. Si faltan datos fiscales, se queda
  en borrador y se avisa. La administración sí puede emitir el borrador al
  crear el enlace (`POST /api/invoices/:id/stripe-link`).
- Marca de cobro en curso (`stripe_pending_session` de la factura): se pone
  cuando, al pedir el enlace, Stripe da la sesión por cerrada sin cobrar, o
  cuando llega el webhook `checkout.session.completed` con `payment_status`
  distinto de `paid`, y también si un cobro no cuadra con la factura (importe
  o moneda; queda para la administración, con su aviso). Se quita cuando el
  cobro se concilia (`checkout.session.completed` o
  `checkout.session.async_payment_succeeded` con `paid`) o falla
  (`checkout.session.async_payment_failed`). Mientras está puesta,
  `cardPayment` es `false`: las lecturas no consultan a Stripe.
- El webhook de Stripe da la factura por cobrada y, con ella, el presupuesto.
  Si el aviso no llega, un repaso al arrancar, antes de cada ciclo de
  facturación y cada 15 minutos (`repasarPagosStripe`) pregunta por las sesiones
  de las facturas sin cobrar y concilia las pagadas.
- El importe es siempre lo pendiente. Al emitir una rectificativa se cierra la
  sesión abierta de la original, y una sesión abierta con otro importe se
  cierra y se sustituye al pedir el enlace. Si aun así se paga el importe
  anterior, la factura no se marca y queda la alerta
  `stripe_importe_descuadrado`.
- Con la factura del pago al aceptar anulada o rectificada por completo, el
  presupuesto deja de pedir el pago (`payment.amountCents` es 0).
- La sesión que crea la administración (`POST /api/invoices/:id/stripe-link`)
  también vuelve a `/clientes/facturas` de la URL pública del Área de clientes
  cuando está configurada, porque la reutiliza el cliente; solo sin URL
  configurada vuelve al panel.
- Vuelta: `vuelta` es la página de la web a la que vuelve la persona. Solo se
  admite el origen de la URL pública del Área de clientes (Área de clientes →
  Conexión con la web pública), en https (http solo en `localhost`), sin usuario ni contraseña:
  nada de redirección abierta. Stripe vuelve a ella con `?pago=ok` o
  `?pago=cancelado`. Sin `vuelta`, la del presupuesto (`/presupuesto/<token>`)
  o `/clientes/facturas`. Una sesión que se reutiliza conserva la vuelta con la
  que se creó.
- `payment.cardPayment` del presupuesto y `cardPayment` de cada factura dicen si
  conviene enseñar el botón: factura emitida, con importe, sin cobrar, sin un
  cobro de Stripe en curso y con Stripe configurado. Con la clave de pruebas
  (`sk_test_`), solo en las cuentas de prueba: en las demás es `false`,
  `stripeUrl` es `null` y la ruta responde `stripe_unavailable`.
- Si la factura se cobra por otra vía o se anula, Skyway cierra en Stripe la
  sesión que siga abierta. Si Stripe no responde, el cobro o la anulación se
  guardan igual y queda en el registro (`stripe_sesion_sin_cerrar`).
- Riesgo aceptado: la vuelta por defecto del presupuesto lleva el token público
  (`/presupuesto/<token>`) en la `success_url` y la `cancel_url`, que quedan
  guardadas en Stripe. Se acepta porque el token ya está en el correo y en el
  historial del navegador del cliente, Stripe es el encargado del cobro y, cuando
  se paga, el presupuesto ya está aceptado (el token ya no permite cambiarlo).
- Límite: 10 peticiones por minuto por presupuesto o factura (`429
  rate_limited`).
- Auditoría: `portal_invoice_stripe_link` (sesión creada) y
  `portal_invoice_stripe_link_expired` (la anterior había caducado o su cobro
  diferido falló), con la factura como objetivo. La conciliación al pedir el
  enlace deja `invoice_paid_stripe`, como el webhook.

| Código | Estado | Cuándo |
|---|---|---|
| `stripe_unavailable` | 409 | No hay clave de Stripe: queda la transferencia |
| `return_url_invalid` | 400 | `vuelta` de otro origen, sin https, o no hay URL pública configurada |
| `nothing_to_pay` | 409 | Presupuesto sin aceptar, ya cobrado o sin pago al aceptar; o factura con total ≤ 0 |
| `invoice_not_open` | 409 | Factura cobrada o anulada (también si cambió mientras se creaba la sesión) |
| `payment_link_in_progress` | 409 | Ya se está creando el enlace de esa factura |
| `card_payment_not_ready` | 409 | La factura del pago al aceptar sigue en borrador: la emite la administración (queda la transferencia) |
| `payment_processing` | 409 | Stripe tiene un cobro de esa factura en curso (o cobrado sin conciliar): no se crea otro enlace |
| `payment_unavailable` | 502 | Stripe no ha respondido o ha rechazado la sesión |
| `invoice_not_found` · `quote_not_found` | 404 | No existe o no es de la cuenta |

### Formas de pago y alta de la web

- `GET /api/portal/ping` devuelve `features.payments` con `card`,
  `bankTransfer` (la transferencia por Stripe: retirada, siempre `false`; se
  mantiene para las versiones anteriores de la web) y `transfer`
  (`{ available, automatic }`: la transferencia al IBAN de las facturas y si
  Qonto la cuadra sola).
- Elección del dominio tras el cobro (`/dominio/<token>` en la web; token de 43
  caracteres, solo su hash en la base de datos):
  - `GET /api/portal/altas/:token`: estado, opciones, registros DNS y, si hay,
    el presupuesto pendiente. Nunca ids internos. Con el contrato terminado,
    `contratoTerminado: true`, estado `cancelada` y ninguna acción; las rutas
    siguientes responden `409 alta_cerrada`. `tipo` es `web`, `correo` o `tienda`. En una
    tienda, `preparandoTienda` dice que se está montando (`registros` llega vacío) y el
    precio 0 en `preciosDominio`, que ese dominio va incluido: `…/nuevo` lo registra sin presupuesto.
  - `POST …/comprobar` (`{ nombre }`, 20/min): si está libre, precio y sobrecoste.
  - `POST …/elegir` (`{ dominio, buzones? }`), `POST …/propio` (`{ dominio }`) y
    `POST …/nuevo` (`{ extension? }`; pide «Dominio nuevo»), 10/min. Si cada
    terminación tiene su precio, la vista trae `preciosDominio` (`anual`: se paga cada año) y hay que elegirla
    (`400 falta_extension`); después solo valen nombres con ella (`otra_extension`).
    Con `{ dominio }`, el presupuesto lleva ese nombre y se registra al cobrarlo, sin volver a
    preguntar (`dominioPedido` en la vista). Si está ocupado, `409 dominio_ocupado`; si cuesta más
    que el tope, `409 dominio_caro`. Si se ocupa antes del pago, el cliente elige otro.
  - `GET …/propuestas` (20/min): mientras no ha dicho si tiene dominio, hasta seis nombres libres
    con lo que pagaría (`{ dominio, extension, priceCents, anual }`). Salen del nombre de su ficha
    de captación, si le escribimos nosotros, o del de su cuenta, y nunca llevan la marca de otro
    (`MARCAS`). No reserva nada. Skyway los guarda diez minutos.
    Con un dominio nuevo, la vista trae en `direccionesAlElegir` los nombres
    propuestos para sus buzones (`['info']`), y `elegir` admite en `buzones` los que
    quiera, hasta `buzonesMax`: se comprueban antes de reservar el nombre
    (`400 buzones_invalidos`, `demasiados_buzones`). Sin ellos (respuesta por
    correo, WhatsApp o una web anterior) se crea `info@`.
  - **Dominio propio, dos vías** (desde #498). La vista trae `proveedor` (la empresa que
    lleva su DNS, por sus servidores: `ionos`, `arsys`…, o `null`), para enseñar sus pasos;
    `maquetaUrl` (su web antes de publicarla), `enRevision` (cobrada, y en preparación hasta
    que conste su revisión completa) y `servidores`: `null` si no se ofrece, o
    `{ nameServers, copiados: [{ tipo, nombre, valor, prioridad? }], activos, puedePasarCorreo, puedeDejarCorreo }`.
    - `POST …/servidores` (`{}`) copia sus registros DNS en una zona de Cloudflare y
      devuelve los dos servidores que tiene que poner. No cambia nada en su dominio. La
      copia se repasa cada día hasta que los cambia. Con sus servidores activos,
      `registros` llega vacío: los pone Skyway (`altaservidores.ts`).
      Repetida con los servidores ya dados, comprueba el cambio en ese momento (el cliente dice que
      los ha cambiado). Los servidores se leen del registro de la terminación, sin caché
      (`dnsregistro.ts`): el resolutor puede guardar los anteriores hasta seis horas.
    - `POST …/correo` (`{}`), con `puedePasarCorreo`: recibir el correo en Nubimio. Quien
      ya recibe correo en otro sitio lo pide siempre; el MX no se cambia sin ese paso. Se
      cambia sin preguntar solo si nadie lo recibe hoy: no hay MX, o ha dicho que no tiene
      correo y el MX es el que su proveedor pone de serie (`cambiaElCorreo`).
    - `POST …/correo-fuera` (`{}`), con `puedeDejarCorreo`: prefiere seguir en su proveedor.
      La web se publica igual y la vista trae `correoFuera: true`; con `…/correo` lo cambia
      después. En «Solo correo» no se ofrece.
    - `dominioSinRegistrar`: el registro de su terminación dice que ese dominio no existe (mal
      escrito o recién comprado). Se le avisa y puede continuar; si no se ha podido saber, `false`.
    - `activarCorreo`: `null` hasta que están creados todos sus buzones (y si deja el correo en
      su proveedor), o `{ buzones: [{ email, estado }], correoWeb, recibe }`. `recibe` es `true` cuando el DNS ya
      trae aquí los mensajes, aunque la web siga sin publicarse. `estado` es `pendiente` (falta
      la contraseña), `creada` (la ha creado aquí) o `suya` (un buzón que ya utilizaba). `correoWeb`
      es la dirección de su correo web, solo sin contraseñas pendientes.
    - `POST …/contrasena` (`{ buzon, contrasena }`), una vez por buzón y también con el alta
      terminada, mientras valga el enlace. De 10 a 200 caracteres. Errores: `contrasena_invalida`,
      `contrasena_debil`, `contrasena_creada`, `buzon_no_disponible` y `correo_sin_respuesta`.
    - `POST …/dispositivos` (`{ buzon }`) devuelve `{ url }`: los pasos de Mailway para el móvil o
      el ordenador, sin la contraseña. Vale 24 horas. Sin contraseña creada, `falta_contrasena`; en
      un buzón que ya utilizaba, `buzon_en_uso`.
    - Solo se pide en los buzones que ha creado el alta (la marca `nuevo` de `buzones_creados`); sin
      ella, el buzón cuenta como en uso. El titular recibe después un correo que dice que se ha creado.
    - Una zona que nadie utiliza se retira a los 30 días (`retirarZonasSinUsar`): Cloudflare
      no admite más si hay más pendientes que activas. Se avisa al cliente una semana antes, y sin ese
      aviso no se retira; al retirarla se le dice que no utilice ya esos servidores, y a la administración. Si la rechaza, avisa a la administración.
    - Errores: `servidores_no_disponibles`, `servidores_en_curso`, `dominio_con_dnssec`,
      `dns_sin_respuesta` (no se han podido leer todos sus registros: no se prepara una
      copia a medias), `servidores_sin_respuesta` y `correo_no_disponible`. No se ofrece con
      el DNS en Cloudflare: allí se ven direcciones de su proxy. Una zona que ya existía y
      que no abrió esta alta nunca se toca. Tampoco se ofrece, ni se da por conectado, si
      otra cuenta tiene el dominio o lo ha pedido: lo decide una persona
      (`dominiodeotra.ts`). Si después entra en otra cuenta, esta deja de administrarlo.
  - `POST …/buzones` (`{ buzones: ['info', 'ana@sunegocio.es'], faltan? }`,
    10/min, desde la 0.51): las direcciones que utiliza en su dominio, hasta
    `buzonesMax`. `faltan: true` si utiliza más de las contratadas: el alta se
    para y avisa a la administración. También `correo` (`si` o `no`: si ya tenía direcciones en
    el dominio; vuelve en `correoPrevio`) y `anadir: true`: guarda la lista entera y responde
    con `presupuestoUrl`, el presupuesto de los buzones que faltan con el precio del catálogo
    (`altabuzones.ts`). La vista trae `buzonAdicional` mientras se puedan
    añadir (`null` si no) y `buzonesEnEspera` hasta que se pagan: hasta entonces el MX no se cambia, para no
    perder los mensajes de esas direcciones. Al cobrarse, el alta continúa automáticamente.
    Se presupuesta con las condiciones de una ampliación (`autoQuoteUpgrades`, al corriente y tope al día):
    si no se cumplen, `buzonAdicional` es `null` y lo lleva una persona. Uno aceptado sin pagar no se cambia por otro.
  - La vista lleva, desde la 0.51, `tipo` (`web` o `correo`), `fase` (`preparar`
    o `cambiar`), `puedeIndicarBuzones`, `puedePedirNuevo`,
    `puedeCorregirDominio` (escribió mal su dominio y puede repetir `…/propio`),
    `nombrePerdido` (el nombre que eligió y ya no se puede comprar), `retrasada`
    (tarda por algo que no depende de él), `buzones` y
    `buzonesMax`. Los registros MX y los demás del correo solo aparecen en
    `cambiar`, con los buzones ya creados. `registros[].sustituye` marca el que
    reemplaza al que ya existe (el SPF).
  - `POST …/titular` (`{ telefono?, direccion?, codigoPostal?, ciudad? }`,
    10/min): completa los datos con los que se registra el dominio. La vista los
    pide en `faltaTitular` (`telefono`, `domicilio`), y mientras falte alguno
    `elegir` responde `409 faltan_datos_titular`. Solo se guardan los que faltan:
    un dato que ya sirve no cambia (`409 titular_completo`). Si el alta se había
    detenido por eso, continúa. `400 telefono_invalido` o `domicilio_invalido`.
  - `POST …/aviso` (10/min): el cliente confirma el aviso legal de su web.
    `{ domicilio, registrales?, sinRegistro?, autorizada, autorizacion?, regulada, profesion? }`.
    Las dos preguntas (`autorizada` y `regulada`) se contestan siempre.
    `autorizacion` (`{ datos, organo }`) va solo y siempre con `autorizada: true`;
    `profesion` (`{ titulo, normas, colegiado, homologacion? }`, `normas` una URL y
    `colegiado` `{ colegio, numero }` o `null` si no se exige colegiación), con
    `regulada: true`. `registro`, en la vista, dice qué se exige por la letra
    del NIF: `obligatorio` (sociedades y cooperativas), `declarado` (asociaciones y
    fundaciones: `registrales` o `sinRegistro: true`, no los dos) u `opcional`. Si
    falta: `400 faltan_registrales`. `400 aviso_invalido`; `409 aviso_cerrado` si la
    web ya está publicada. La vista lleva `aviso` (datos, `maquetaUrl` para
    revisar la web antes, `confirmado` y el
    texto por `secciones`), o `null` si no se puede confirmar.
  - `POST …/contenidos` (6/min, 30 MB): fotografías y textos para su web.
    `{ fotos: [{ nombre, datos }], texto?, declaracion }`, con `datos` en base64
    (JPEG, PNG o WebP, 10 MB cada una, 10 por envío) y `declaracion`, la versión
    del texto de la casilla que ha marcado. Se guarda todo el envío o nada.
    `DELETE …/contenidos/:id` elimina uno. La vista lleva `contenidos`
    (`puedeSubir`, `declaracion`, `archivos`, sin huella ni dirección, y `recibidas`
    `{ imagenes, otraVia }`: cuántas envió con su presupuesto o con un cambio, y si
    constan por otra vía; nunca cuáles ni dónde están), o `null`
    si la cuenta no ha aceptado el contrato de encargo 1.2 o posterior.
    `400 contenidos_vacio`, `foto_grande` o `foto_invalida`; `409
    contenidos_cerrado`, `declaracion_cambiada` o `contenidos_tope`.
  - Códigos: `not_found`, `alta_cerrada`, `dominio_invalido`, `dominio_ocupado`,
    `ya_elegido`, `buzones_invalidos`, `demasiados_buzones`,
    `buzones_cerrados`, `registrador_no_configurado` y `demasiadas_peticiones`.

### Contrato de encargo

El cliente acepta las condiciones de uso, el contrato de encargo del tratamiento
(RGPD art. 28.9) y las condiciones de dominios al aceptar un presupuesto, con una
casilla y las versiones que ha visto (`legal.ts`). Se guarda en `aceptaciones_legales` la
versión, la URL, la fecha, la IP y el navegador (`X-Portal-Client-Ip` y
`X-Portal-Client-Ua`), por dónde llegó y el presupuesto. Falla cerrado: sin
versión y URL configuradas en el panel (Área de clientes → «Documentos que acepta
el cliente») no se acepta ningún presupuesto.

Las condiciones de uso (`uso`) son opcionales hasta que la web las publica en
`/publicado.json`: desde esa lectura, Skyway guarda la versión y la dirección y
las pide en los presupuestos nuevos. Las cuentas anteriores no las deben y no
forman parte del contrato que activa el correo, la web o el dominio. Las
condiciones de dominios no se piden en un presupuesto solo de correo (sin web,
dominio ni otros trabajos).

La aceptación manual del administrador no los da por aceptados. Mientras la
cuenta no haya aceptado alguna versión de cada documento, los trabajos que
tratan datos del cliente o registran a su nombre (`mail`, `web`, `domain` y `mailboxes`)
esperan sin gastar intentos, con el motivo en el presupuesto; el cliente los
acepta en el Área de clientes. Pasado un día en espera, la administración recibe un aviso
(uno por presupuesto), que se cierra cuando el cliente los acepta. Una versión nueva no para lo que ya funciona:
queda `pendiente` y el panel avisa por correo, una vez por versión y con 30 días
de preaviso (cláusula 8 del contrato de encargo; cláusula 5 de las condiciones de
uso, que no quedan `pendiente`: el correo dice cómo darse de baja).

El correo de aceptación lleva un PDF con la copia del texto de cada documento
aceptado (LSSI art. 27.4), con los títulos y párrafos de la página
(`textos_legales.cuerpo`). Sin esa copia (web anterior o versión puesta a mano)
lleva solo la versión y la dirección.

La versión vigente se lee de la web (`legalweb.ts`, desde la 0.50): al arrancar,
cada 15 minutos y antes de cada aceptación (como mucho una vez por minuto).
Skyway pide `/publicado.json` y la página de cada documento en la dirección que
guardó un administrador, sin seguir redirecciones (salvo la diferencia con y sin
«www», el dominio tiene que ser el de `publicUrl`). Solo adopta una versión mayor
con formato N o N.N, sin saltar más de una versión mayor, y si la página enseña
esa misma versión. Guarda el texto y su SHA-256 en `textos_legales`, y cada
aceptación apunta a esa huella. De `/publicado.json` guarda también los `subencargados`
del contrato de encargo, uno por elemento: van en el contrato que genera la firma
automática (`docs/DOCUMENTOS.md`). Si algo no cuadra, avisa a la administración y no
adopta nada. Tras la primera lectura buena, si la web no contesta la aceptación
responde `503 legal_unavailable`; antes de ella, o con la lectura apagada, vale la
versión puesta a mano. Ningún token la escribe. Con la web más de una hora sin
leer, se avisa a la administración una vez por corte, y otra cada día que siga.

Si la web publica la huella de cada texto (`huella` y `huellaPartes`; formato en
`docs/PLATAFORMA.md` de Nubimio, «Huella de los textos legales»), Skyway la
calcula otra vez desde la página (`legaltexto.ts`; la dirección de cada enlace
cuenta como texto) y además:

- La aceptación tiene que traer la huella de lo que vio el cliente
  (`legalHashes`, o `hashes` en `legal/accept`). Si falta o no es la vigente,
  `409 legal_changed`.
- Las cláusulas y los subencargados no cambian dentro de una versión: si ocurre,
  no se acepta nada (`503 legal_unavailable`) y se avisa, hasta que se publique
  una versión nueva o vuelva el texto anterior.
- Si solo cambian los datos de Nubimio (titular, NIF, domicilio), se guarda otra
  copia y la versión sigue.

Conservación (RGPD 3, `plazos.ts`): las aceptaciones se guardan mientras dure el
contrato. Al eliminar la cuenta se anota el fin en `contratos_fin` y se borran 5
años después. Si no hay fin anotado y la cuenta ya no existe, los 5 años cuentan
desde su última aceptación.

### Invitaciones

Desde la 0.64; saldo acumulado y descuento del invitado, desde #608.
`features.recomendaciones` de `GET /api/portal/ping` es `null` si el programa no se ha
activado nunca. Desde la primera activación es `{ activo, condiciones, desde,
descuentoCents, invitadoCents, premios: [{ servicio, cents }] }`, sin IVA y con
`descuentoCents` como el mayor de los premios. Con `activo: false` la web deja de
admitir códigos, pero mantiene las condiciones y las frases de privacidad.

`GET /api/portal/accounts/:ws/recomendaciones` → `{ disponible, codigo, condiciones,
desde, descuentoCents, invitadoCents, premios, saldoCents, gastadoCents, visitas,
enCurso, conseguidas, historial: [{ obtenidoEn, descuentoCents, gastadoCents }],
pendiente, utilizados }`. `disponible` es `false` si la cuenta no puede invitar; el
saldo puede venir igualmente, porque lo concedido se conserva. `pendiente` y
`utilizados` son para una web anterior. Nunca lleva el nombre, el correo ni el
presupuesto del invitado.

`POST /api/portal/quotes/by-token/:token/codigo` y el de la cuenta, `{ codigo }` →
`{ quote, aplicado }`. La `quote` de cualquier lectura lleva `invitacion: { admite,
ofertaCents, descuentoCents }`: `admite`, se puede escribir un código ahora.
`POST /api/portal/recomendaciones/visita`, `{ codigo }` → `{ ok: true }`, una visita a
`/recomendado/<código>`: la web descarta antes los robots y las vistas previas.
Reglas en [RECOMENDACIONES.md](RECOMENDACIONES.md).

## 3. Administración (sesión o token `sky_` de administrador)

| Método y ruta | Qué hace |
|---|---|
| `GET /api/portal-admin/settings` · `PUT` | `PortalSettings` (incluye `selfService: { ai, mail, team }`, que el `PUT` acepta parcial, y desde la 0.48 `activity` y `whatsapp` del pie de los correos) y además `skywayUrl`, `skywayUrlFromEnv` y `customLogo` (solo lectura) |
| `GET /api/portal-admin/logo` · `PUT` · `DELETE` | Logotipo de los correos de marca (0.48+): el `GET` devuelve el PNG que llevan (el subido o el de Nubimio); el `PUT` (`{ png: base64 }`, PNG claro de 200 KB como mucho, comprobado por su contenido) y el `DELETE` admiten la sesión o el token `sky_` de un administrador, nunca la clave `skg_` |
| `GET /api/portal-admin/keys` | `{ keys: { id, name, prefix, status, createdAt, lastUsedAt }[] }` |
| `POST /api/portal-admin/keys` | `{ name }` → `{ key, info }` (exige sesión de navegador; el secreto, una sola vez) |
| `DELETE /api/portal-admin/keys/:id` | Revoca (exige sesión de navegador) |
| `GET /api/legal/documentos` | `{ documentos: [{ id, titulo, version, url, desde, avisada }], configurado, web: { activo, enlazada, leidaAt, error } }` |
| `PUT /api/legal/documentos/:id` | `{ version, url }` (https) → `{ documento, versionNueva, configurado }` (exige sesión de navegador) |
| `PUT /api/legal/web` | `{ activo }`: leer la versión de la web o ponerla a mano (exige sesión de navegador) |
| `GET /api/legal/textos/:huella` | El texto aceptado, como `text/plain` |
| `POST /api/legal/documentos/:id/avisar` | `{ cambios, desde: 'AAAA-MM-DD' }` (30 días o más) → `{ enviados, fallidos }`; una vez por versión (`409 already_notified`; exige sesión de navegador) |
| `GET /api/workspaces/:id/legal` | `{ documentos, aceptaciones: [{ documento, version, url, huella, at, ip, ua, via, nombre, quoteId, presupuesto }] }`. De una cuenta suprimida, solo con la sesión del navegador (`404` con `skg_` o `sky_`) |
| `POST /api/portal-admin/test-email` | `{ to? }` → correo de prueba con la plantilla de marca |

`skywayUrl` es la URL pública del panel para los saltos. Si el servidor tiene
`SKYWAY_DOMAIN`, manda `https://<SKYWAY_DOMAIN>` y el campo no se edita
(`skywayUrlFromEnv = true`). Nunca se usa la dirección de la petición: la web
puede llegar a Skyway por la red interna.

## 4. Puesta en marcha

1. **Correo saliente.** En Contabilidad, configura el servidor SMTP. Sin él,
   el acceso por correo responde `503 login_unavailable` y el resto funciona.
2. **Perfil fiscal.** Rellena razón social, correo, IBAN, BIC, banco y titular
   de la cuenta: salen en el resumen (`payment`) y en los correos.
3. **Ajustes del Área de clientes** (`PUT /api/portal-admin/settings`):
   - `publicUrl`: la dirección de la web, por ejemplo `https://www.nubimio.com`
     (sin barra final). Vacía = el Área de clientes no está conectada.
   - `brandName` y `supportEmail` (opcionales; por defecto, los del perfil fiscal).
   - `loginEnabled` y `ssoEnabled` (activados por defecto).
   - `selfService` (`ai`, `mail`, `team`): qué gestiona el propio cliente. Activados
     por defecto; apaga el que no quieras dejarle.
   - `skywayUrl` solo si el servidor no tiene `SKYWAY_DOMAIN`.
4. **Clave del portal.** Desde el panel, con sesión de administrador, crea una
   clave (`POST /api/portal-admin/keys`, nombre «Nubimio»). Copia el secreto:
   no se vuelve a mostrar.
5. **Web pública.** En el servicio de la web, define `SKYWAY_URL` (la URL
   pública del panel, con https y sin barra final: el panel de Nubimio manda
   allí al navegador para acceder) y `SKYWAY_PORTAL_KEY` con la clave.
   Comprueba con `GET /api/portal/ping`.
6. **Prueba de correo.** Ajustes → Correo saliente → «Enviar correo de prueba»
   (`POST /api/portal-admin/test-email`) manda uno con la plantilla de marca a
   tu correo.
7. **Correo (opcional).** Para el salto al panel de Mailway, Skyway tiene que
   estar conectado a Mailway (Ajustes → Correo (Mailway)) con un token de administración,
   y la cuenta del cliente debe tener su cliente de correo.
8. **Rotación.** Para cambiar la clave: crea una nueva, cámbiala en la web y
   revoca la anterior. La revocación corta al instante.

## 5. Panel de Nubimio (clave de gestión)

La misma web tiene, en `/panel`, el panel de Nubimio: el panel principal del
negocio para la administración (cuentas, presupuestos, facturas, catálogo y
precios, correo y alojamiento). No usa la clave del portal: tiene la suya, una
**clave de gestión** `skg_…`, con otro alcance. El detalle está en
[FUNCIONALIDAD.md](FUNCIONALIDAD.md) §6.9.1 y §7.21.

- **Dos claves, dos mundos.** La clave `skp_` solo abre `/api/portal/*` (lo que
  ve un cliente de su cuenta). La clave `skg_` nunca abre `/api/portal/*`: solo
  una **lista cerrada** de rutas de administración del negocio, y todo lo demás
  se deniega (`403 gestion_route_forbidden`). Nunca controla el servidor
  (proyectos, servicios, despliegues, variables, archivos, bases de datos,
  dominios), no crea credenciales (tokens, llaves de acceso, claves) y no
  cambia a dónde va el dinero (cuenta bancaria, Stripe, correo saliente).
- **Quién actúa.** La clave sola no abre nada: cada petición lleva además
  `X-Gestion-Session`, la sesión del panel que Skyway entrega al entrar
  (12 h; la web la guarda en la cookie de la persona). Skyway comprueba cada
  vez que la sesión es de esa clave y que la persona sigue siendo
  administradora y no ha cambiado su contraseña. Si no,
  `401 gestion_session_expired`.
- **Cómo se entra.** Desde Skyway, con la sesión iniciada: «Panel de Nubimio»
  en el menú. Skyway entrega un acceso de un solo uso (60 s) que la web canjea
  con su clave (`POST /api/gestion/acceso`). No hay contraseña propia del panel
  de Nubimio.

| Método y ruta | Qué hace |
|---|---|
| `GET /api/gestion-admin/keys` | `{ keys: { id, name, prefix, status, createdAt, lastUsedAt }[] }` (sesión o token `sky_` de administrador) |
| `POST /api/gestion-admin/keys` | `{ name }` → `201 { key, secret }` (exige sesión de navegador; el secreto, una sola vez; 5 activas como mucho) |
| `DELETE /api/gestion-admin/keys/:id` | Revoca (exige sesión de navegador). Corta al instante |

**Puesta en marcha**

1. Indica la dirección de la web (`publicUrl`, paso 3 de §4).
2. En «Área de clientes» → «Panel de Nubimio», crea una clave de gestión
   (nombre «Panel de Nubimio») y copia el secreto: no se vuelve a mostrar.
3. En el servicio de la web, define `SKYWAY_GESTION_KEY` con la clave, junto a
   `SKYWAY_URL`. Desde ese momento el menú de Skyway ofrece «Panel de Nubimio»
   a la administración.
4. **Rotación**: crea otra clave, cámbiala en la web y revoca la anterior.

## Exportación de los datos de la cuenta (RGPD 1)

Derecho de acceso y portabilidad (RGPD art. 15 y 20) y entrega de los datos al
terminar el servicio (cláusula 13 del contrato de encargo). La lógica está en
`exportaciones.ts`; las rutas, en `routes/exportaciones.ts`.

- **Quién**: el propietario de la cuenta desde el Área de clientes, o el
  administrador con la sesión del navegador
  (`POST /api/workspaces/:id/exportaciones`, `GET …/exportaciones` y
  `GET …/exportaciones/:exp/descarga`). Ni un token `sky_` ni la clave `skg_`
  (no está en `RUTAS_GESTION`). No hay enlace público: descargar con la sesión
  del cliente es lo que prueba que es él. La descarga del administrador no
  cuenta como entrega.
- **Qué lleva el ZIP**: `LEEME.txt` (contenido, qué no va y por qué, y el enlace
  a `/privacidad`, art. 15.1), `cuenta.json` (cuenta, facturación y equipo),
  `presupuestos.json` y sus PDF, `facturas.json` y sus PDF (sin borradores),
  `aceptaciones.json`, `altas.json` (altas de web y correo, con lo que el cliente
  confirmó para el aviso legal), `documentos.json` con sus PDF, `solicitudes.json` (sin notas internas), `actividad.json`
  (la lista blanca del cliente), `whatsapp.json`, `servicios.json` (sin
  configuración), `web/…` (los ficheros de cada web subida, o el repositorio del
  que sale) y `bases/…` (una copia nueva de cada base de datos, hecha al
  exportar; si pasa de 500 MB se entrega aparte). El contenido de los buzones no
  pasa por Skyway: `correo/LEEME.txt` dice que se entrega aparte si se pide (la
  entrega desde el panel de Mailway será la fase 2).
- **Qué no lleva nunca**: contraseñas, hashes, tokens, claves, valores de
  variables, notas internas, costes, avisos de operación ni `audit_log`.
  De una web subida se omiten `.env*`, claves (`*.pem`, `*.key`, `*.p12`,
  `*.pfx`, `id_rsa` y similares) y `.git`, y de WhatsApp, los mensajes que son
  solo un código o un PIN (`[código omitido]`). La copia temporal de cada base
  se borra siempre, antes de escribirla en el ZIP.
- **Dónde y cuánto**: `DATA_DIR/exportaciones/<id>.zip`, con permisos 0600 y
  fuera de las copias externas (`scripts/copias/copias.sh`: un dato suprimido no
  debe seguir en una copia). Caduca a los 7 días: el tick borra el ZIP y la fila
  (fecha, tamaño y huella sha256) queda como prueba de la entrega. Antes de
  preparar se comprueba el espacio libre; el tope es 2 GB.
- **Aviso**: cuando está lista, un correo de tú a los propietarios
  (`access_export`) con el tamaño y la fecha en que caduca, y el enlace a
  `/clientes/datos` del Área de clientes.

## Correos de marca

Todos los correos salen por `renderBrandMail` (`server/src/brandmail.ts`), con la plantilla de Diseño:
cabecera en tinta, preencabezado (`preheader`), título, la frase que explica el correo, los datos que
importan en grande, **un botón**, el resto de los párrafos, los demás datos (`details`) en filas, la
firma y el pie, fuera de la tarjeta. En el móvil, si algún dato no cabe junto a su nombre (un buzón,
un dominio, un IBAN), los nombres van encima. Lleva estilos para el móvil y el modo oscuro, y `**negrita**` en
los párrafos. El pie de un correo a un cliente sale de los ajustes y del perfil fiscal (marca,
actividad, dirección de la oficina, web, soporte, WhatsApp, aviso legal y privacidad) y nunca lleva la
razón social ni el NIF; `brandName()` ya no cae en la razón social. Los avisos a la administración
(`internal`) llevan su pie propio. El SMTP propio manda las imágenes en un `multipart/related`;
Mailway, solo si anuncia `features.inlineImages` (1.13+); si no, el correo sale con la marca en texto.
Un correo que sale de una dirección que no admite respuestas lleva `noReply`: va sin Reply-To, con el
aviso al pie, y su texto no puede invitar a responder.

**Una sola acción principal.** El botón va detrás de la primera frase, para que se vea sin bajar, y su
texto dice lo que hace. No añadas un segundo botón: lo secundario es un enlace dentro de un párrafo.
Cuando el correo pide elegir (`choices`), cada opción lleva su botón (`boton`) y, si lo tiene, su
recargo (`detalle`), y la acción general baja a enlace. Si lo principal se hace fuera de nuestra web
(aceptar el correo de otra empresa), va en `pasos`, numerado y antes del botón. En la respuesta que escribe una persona
(`respuesta`), la dirección de un presupuesto sola en su línea sale como «Ver el presupuesto».

El botón es `#007e9c` con el texto en blanco **en todos los modos**. No lo pases a tinta ni a blanco:
Gmail para Android y Outlook solo cambian los fondos claros, y Bulwark oscurece los que ve claros, así
que uno de los dos quedaba del color de la tarjeta (26-12-2026). Lo comprueba `correo-marca.test.ts`.

Lo que va en grande lo decide `separarDestacados()` a partir de la etiqueta de cada dato: un código, un
importe con su fecha o los precios de un presupuesto, dos como mucho; una «Fecha límite» manda sobre los precios. Una etiqueta nueva que lo merezca
se apunta allí.

La cabecera es **una sola imagen opaca** de 600×176 (al doble de tamaño), con la tinta dentro
(`bandacorreo.ts`, el mismo fichero que en Mailway): el logotipo, el tipo de correo (`label`) y un
dibujo de ese tipo. Gmail en el móvil, en modo oscuro, invierte los fondos y los textos pero no las
imágenes: un logotipo blanco transparente quedaba sobre lavanda y no se leía. `dibujoDeTipo()` dice qué
dibujo lleva cada tipo; uno sin apuntar lleva la carta. Con otra marca, el dibujo va sin el cian de
Nubimio. El tipo se pinta con las letras de `letrascorreo.ts` y va también en el texto alternativo. En
el pie, el nombre es el logotipo, transparente y en un tono medio que se lee en claro y en oscuro. Son
dos imágenes y Mailway admite cinco adjuntos por mensaje: con cuatro propios, el pie lleva el nombre en
texto.

Un paso (`pasos`) puede llevar su dibujo y su enlace. Los de «Acepta el correo de Dominios.es» son los de la
pantalla del traslado de la web, sin el dominio de nadie: `dibujostraslado.ts` lo genera
`scripts/dibujos-traslado-correo.mjs` del repositorio de Nubimio. Si cambia un paso, cambia en los dos sitios.

`letrascorreo.ts` y `dibujoscorreo.ts` son ficheros generados (`scripts/letras-correo.ts` y
`scripts/dibujos-correo.ts`): se cambia el generador, no el fichero. Los tres son idénticos en Mailway
(`server/src/core/`): si cambia uno, se copia en el otro repositorio en el mismo cambio.

`npm run capturas-correos -w server -- <carpeta> --capturas` pinta todos los tipos con las muestras de
`server/scripts/correos/` a 600, 390 y 320 px, en claro, en modo oscuro, en el de Gmail para iPhone
(`-gmail`) y en el de Android (`-android`), y falla si alguno es más ancho que la pantalla.

## Verificación del móvil (`verificacionmovil.ts`)

El cliente confirma su móvil de contacto con un código por SMS de LabsMobile. Está apagada
de fábrica: se activa en Área de clientes → General → Verificación del móvil, con la sesión
del navegador, y cada SMS se paga. Solo admite móviles españoles. Topes: 3 por hora y 6 al día por número; no se envía a un móvil ya verificado ni a cuentas suspendidas o terminadas; un envío por
minuto, 3 por hora y 6 al día por cuenta, 50 al día en toda la plataforma y 5 intentos por
código, que vale 10 minutos. La prueba de Ajustes usa `test=1`: no envía ni cobra.
El remitente es un número, obligatorio para activarla; los envíos se borran a los 30 días.

Verificar el móvil no abre ni recupera nada (un SMS se puede desviar duplicando la SIM) y
no retiene el código de traslado de un dominio. Antes de activarla tiene que estar publicada la
privacidad que nombra a LabsMobile como encargado (Nubimio #531).

## Archivos de la web (panel y SFTP)

Solo webs estáticas subidas a Skyway (las que monta el alta). Las webs de un repositorio y las tiendas no: su código
sale del repositorio o de la imagen, y un cambio a mano se perdería.

| Método y ruta (`/api/portal/accounts/:ws/webs/:id/…`) | Qué hace |
|---|---|
| `GET arbol` | Todas las carpetas y archivos, textos protegidos, aviso de riesgo, copias, acceso, SFTP (con la huella del servidor) y límites. Con `?entradas=0`, sin la lista |
| `GET archivo?path=` · `GET zip?path=…&path=…&base=` | Descarga de un archivo, o de varios y carpetas en un ZIP |
| `POST aceptar` `{acepto:true}` | Aceptación del aviso (quién, cuándo, versión, texto e IP) |
| `PUT archivo?path=` · `POST lote?carpeta=` | Sube un archivo, o varios en un ZIP de hasta 30 MB que se extrae en la carpeta |
| `POST carpeta` `{path}` · `mover` · `copiar` `{items:[{from,to}], sobrescribir?}` · `eliminar` `{paths}` | Cambios (hasta 500 elementos) |
| `POST restaurar` `{copia}` | Vuelve a una copia (5 por hora y web) |
| `POST acceso` · `DELETE acceso` | Contraseña de SFTP (se enseña una vez) y revocarla |

- **Apagado de fábrica**: se activa en Ajustes → Área de clientes («Archivos de sus webs»). Apagado, tampoco entra la
  contraseña del cliente por SFTP; la clave del equipo sí.
- Sin aceptar el aviso no se cambia nada ni se crea contraseña (`409 risk_not_accepted`). El texto es de Legal.
- Todo lo que cambia un cliente (Área, panel, WebDAV, SFTP y publicación por ZIP) pasa por la misma comprobación
  (`escribirComoCliente`): cuenta suspendida, cortada por impago o contrato terminado, no se cambia nada.
- Las webs en una dirección de Nubimio (el dominio de la web pública o un subdominio) no se abren al cliente: un archivo
  suyo se serviría bajo nuestro nombre.
- Antes de cambiar se guarda una copia: las 6 últimas y una por día de 6 días anteriores, hasta 1 GiB por web. Si en el
  disco no queda reserva, no se cambia nada. Volver a una copia conserva los textos legales actuales.
- **Topes, por todas las vías** (`sitios.ts`): los cambios de una web van de uno en uno; lo que está llegando cuenta
  para el tope de espacio junto con lo ya guardado; nada se escribe si el disco del servidor baja de su reserva (1 GiB).
  20.000 entre archivos y carpetas y 20 niveles de carpetas, comprobado antes de extraer un ZIP. Dos ZIP a la vez por
  web (`429`). Dos descargas en ZIP a la vez por cuenta (`429`); se envían a trozos y se cortan si quien descarga deja de
  leer durante 60 s. `413 site_full` es «no cabe».
- En las webs del alta, el aviso legal y privacidad y las cookies no los cambia el cliente, por ninguna vía.
- La contraseña se elimina al cambiar la contraseña de quien la creó, al quitarle de la cuenta o al pasar el proyecto a
  otra cuenta; crearla o cambiarla avisa por correo. Un token no la crea. Cuando exista el código de seguridad de las
  cuentas (#576), esta ruta lo pedirá.
- `servicios` marca con `archivos: true` las webs que admiten esta pantalla.

En las dos interfaces, el gestor es el mismo (`web/src/components/archivos/gestor.ts`, copiado en Nubimio en
`src/scripts/gestor-archivos/`): árbol, lista, ruta, selección múltiple, mover, copiar, renombrar, subir carpetas
arrastrando, editor de texto y vista de imágenes. Un cambio en uno se copia al otro.

### SFTP

El servicio `sftp` del `docker-compose.yml` (puerto `SFTP_PORT`, 2222) traduce SFTP al WebDAV del panel
(`server/src/sftp.ts`): sin Docker, sin `/data`, sin secretos, sin root y en una red aparte; el panel solo le
responde en `/dav`. Solo sirve archivos: ni consola ni túneles, sin compresión, con un canal por conexión, topes de
conexiones, de memoria y de temporales por web, y corte de quien no se identifica. El puerto tiene que estar abierto en el cortafuegos del proveedor.

La administración ve y corta todos los accesos en «Sitios web» (`GET /api/sitios/accesos`,
`DELETE /api/sitios/accesos/:id?tipo=`, también en `RUTAS_GESTION`) y crea la clave del equipo, que caduca a los 30 días,
en la pestaña de la web (solo con la sesión del navegador).

### No renovación individual de dominio: revisión interna (fase 3, no habilitada)

Sobre el vínculo de cuota (#645) y la intención original (#647). La vista de
intención incorpora las facturas exactas de la anualidad, las que nombran al
dominio en la ventana de renovación, sus rectificativas y evidencias de cobro.
También las órdenes de la misma caducidad aunque haya cambiado su fecha unos
días. La huella nunca se construye a partir del documento más reciente
solamente. Una factura ilegible o un vínculo incompleto conduce a revisión.

`revisionintenciondominio.ts` prepara una vista interna para la persona
administradora (id y epoch de sesión), no una orden de baja. Conservadoramente,
cualquier documento relacionado, incluso anulado o emitido sin pagar, exige
revisión contable; no se divide, rectifica, cobra ni devuelve nada. Si la
solicitud es válida, tiene vínculo inequívoco, conserva la caducidad/anualidad
y no hay operación ambigua, el lector de registrador (inyectado, **aún no
conectado**) tiene que acreditar recurso exacto, estado activo, referencia,
fecha, modo y ausencia de órdenes pendientes en la cuenta configurada.
Una consulta fallida o no concluyente no equivale a dominio libre ni a baja.
Si modo automático y faltan 30 días o menos, se revisa manualmente. El modo
`letexpire` de DonDominio no equivale a manual.

La vista dura dos minutos y la conformidad explícita vuelve a consultar el
proveedor y la base local. Cambio de modo, caducidad, cuenta, factura,
solicitud, sesión o estado invalida la confirmación. La única escritura es
la constancia de revisión de la solicitud (actor, epoch, fecha y huellas;
sin secretos); no altera su estado ni afirma que se ha aplicado. Un replay
exacto devuelve el mismo recibo. La retención del periodo original continúa.
La sesión real deberá comprobarse con `requireAdmin` + `requirePersona`;
no aceptar las respuestas del proveedor desde el navegador.
No usar la conformidad almacenada como autorización perpetua de ejecución.

**Pendiente para habilitar**: lector real de #643 ampliado (Cloudflare GET
registro + estado de operación, DonDominio getinfo con identidad y modo
inequívocos; si no acredita órdenes, revisión manual); reconciliar pagos,
facturas agrupadas, derechos pagados y traslados antes de actuar; mecanismo
durable de orden/reserva coordinado con el planificador y revalidación
inmediatamente antes de cualquier efecto, confirmación y reconciliación
posterior por GET, revocación explícita de intención y UI. No borrar DNS ni
servicios, no cambiar contratos, no modificar facturas ni devolver/cobrar
automáticamente. Ninguna ruta utiliza estas funciones todavía; no fusionar
ni habilitar esta fase por separado. El proveedor puede cambiar después de
una lectura: la vista y su recibo no son prueba de una renovación cancelada.
