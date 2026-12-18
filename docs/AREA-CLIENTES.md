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

- **Una clave `skp_` solo abre `/api/portal/*`.** `currentUser` únicamente
  reconoce tokens `sky_` y la cookie de sesión, así que una clave `skp_` no
  abre ninguna otra ruta (ni siquiera `/api/auth/me`). En sentido contrario, el
  gancho del portal solo acepta `Authorization: Bearer skp_<48 hex>`: ni un
  token `sky_` ni la cookie del panel abren `/api/portal/*`.
- **Sin caché de claves.** Cada petición busca el hash SHA-256 de la clave en
  `portal_keys`; revocarla corta el acceso al instante. Del secreto solo se
  guarda el hash y se muestra una sola vez, al crearla.
- **La clave identifica a la web, no a la persona.** Las rutas de una cuenta
  (`/api/portal/accounts/:ws/*`) exigen `X-Portal-User: <userId>`, y Skyway
  comprueba en CADA petición que ese usuario existe, no es administrador y es
  propietario (`role = 'owner'`) de la cuenta `:ws`. Si no, `403 forbidden`
  (sin distinguir el motivo). Quitar el acceso en Skyway corta la sesión del
  Área de clientes en la siguiente página.
- **`X-Portal-Client-Ip` y `X-Portal-Client-Ua` son evidencia**, no
  autenticación: van a la auditoría y a la evidencia de aceptación de un
  presupuesto. Una IP que no es una IP se descarta; el navegador se limpia de
  caracteres de control y se acota a 300 caracteres.
- **Nada que no deba salir:** ni borradores de factura, ni presupuestos en
  borrador o cancelados, ni notas internas, ni claves o tokens de Mailway, ni
  datos de otra cuenta. Una factura o un presupuesto de otra cuenta responde
  `404`, como si no existiera.
- **Límite de ritmo por clave** (600 peticiones por minuto, `429
  rate_limited`): acota un bucle de la web.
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
  con la misma respuesta) y **120 peticiones por clave y hora**.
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

## 2. API del portal

Autenticación: `Authorization: Bearer skp_…` en todas. Errores siempre
`{ "error": "<texto>", "code": "<código>" }` (y `errors: Record<campo,
mensaje>` en `400 validation`). Importes en céntimos; fechas en milisegundos.

| Método y ruta | Qué hace |
|---|---|
| `GET /api/portal/ping` | `{ ok, brand, features: { login, sso, mail, ai } }` |
| `POST /api/portal/requests` | Solicitud (idempotente por `externalId`) → `{ id, created }` |
| `POST /api/portal/access/request` | `{ email }` → `202 { ok: true }` |
| `POST /api/portal/access/verify` | `{ token }` → `{ user: { id, email, role }, workspace: { id, name } }` o `401 invalid_token` |
| `GET /api/portal/quotes/by-token/:token` | `{ quote }` (marca «visto») |
| `GET /api/portal/quotes/by-token/:token/pdf` | PDF |
| `POST /api/portal/quotes/by-token/:token/accept` | `QuoteAcceptInput` → `{ quote, account: { created, accessEmailSent } }` |
| `POST /api/portal/quotes/by-token/:token/reject` | `{ reason? }` → `{ quote }` |
| `POST /api/portal/quotes/by-token/:token/comment` | `{ message }` (10-2000) → `{ quote }` |
| `POST /api/portal/quotes/by-token/:token/transfer-notice` | `{ ok: true, transferNotifiedAt }` |

Rutas de una cuenta (todas con `X-Portal-User`):

| Método y ruta | Qué hace |
|---|---|
| `GET /api/portal/accounts/:ws/overview` | `PortalOverview` |
| `GET /api/portal/accounts/:ws/mail` | `PortalMail` (Mailway con plazo de 6 s y caché de 60 s) |
| `PATCH /api/portal/accounts/:ws/profile` | `{ billingEmail?, taxId?, address?, country?, contactName?, contactPhone? }` → `{ account }` |
| `GET /api/portal/accounts/:ws/invoices/:id/pdf` | PDF (404 si es borrador o de otra cuenta) |
| `POST /api/portal/accounts/:ws/invoices/:id/transfer-notice` | `{ ok: true, transferNotifiedAt }` (idempotente; avisa al administrador la primera vez) |
| `GET /api/portal/accounts/:ws/quotes/:id` | `{ quote }` |
| `GET /api/portal/accounts/:ws/quotes/:id/pdf` | PDF |
| `POST /api/portal/accounts/:ws/quotes/:id/accept` · `reject` · `comment` · `transfer-notice` | Igual que por enlace |
| `POST /api/portal/accounts/:ws/sso` | `{ target: 'skyway' \| 'mailway' }` → `{ url, expiresAt }` |

Notas del resumen (`overview`):

- `invoices`: solo emitidas, cobradas o anuladas, de la más reciente a la más
  antigua (máx. 100). `overdue` = emitida, con importe y vencimiento pasado.
  `stripeUrl` solo mientras está pendiente de cobro.
- `balance.dueCents`: emitidas sin cobrar; `overdueCents`: las vencidas.
- `services`: estado guardado, sin consultar Docker (`stopped` si se detuvo a
  propósito; si no, el del último despliegue; `unknown` si no lo hay).
  `kind` es `database` para bases de datos, `web` para webs estáticas o
  servicios con dominio, y `app` para el resto.
- `alerts`: alertas abiertas de la cuenta y de sus proyectos (máx. 20).
- `ai`: claves de IA de la cuenta y su gasto en el ciclo; `byModel` va vacío
  mientras no haya dato por modelo. `null` si la cuenta no tiene claves.
- `links`: qué saltos puede ofrecer la web (`skyway` si hay URL pública del
  panel y `ssoEnabled`; `mail` si además la cuenta tiene cliente de correo).
- Si Mailway no responde, el resumen sigue respondiendo con `links.mail = false`.

Códigos de error: `portal_key_invalid` (401), `forbidden` (403),
`validation` (400), `invalid_token` (401), `login_unavailable` (503),
`rate_limited` (429), `sso_unavailable` (409), `mail_unavailable` (502),
`invoice_not_found` (404), `invoice_not_open` (409), `quote_not_found` (404),
`quote_changed`, `quote_expired`, `quote_not_open` (409), `internal` (500).

## 3. Administración (sesión o token `sky_` de administrador)

| Método y ruta | Qué hace |
|---|---|
| `GET /api/portal-admin/settings` · `PUT` | `PortalSettings` y además `skywayUrl` y `skywayUrlFromEnv` |
| `GET /api/portal-admin/keys` | `{ keys: { id, name, prefix, status, createdAt, lastUsedAt }[] }` |
| `POST /api/portal-admin/keys` | `{ name }` → `{ key, info }` (exige sesión de navegador; el secreto, una sola vez) |
| `DELETE /api/portal-admin/keys/:id` | Revoca (exige sesión de navegador) |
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
   - `skywayUrl` solo si el servidor no tiene `SKYWAY_DOMAIN`.
4. **Clave del portal.** Desde el panel, con sesión de administrador, crea una
   clave (`POST /api/portal-admin/keys`, nombre «Nubimio»). Copia el secreto:
   no se vuelve a mostrar.
5. **Web pública.** En el servicio de la web, define `SKYWAY_URL` (la URL del
   panel, sin barra final; puede ser la interna) y `SKYWAY_PORTAL_KEY` con la
   clave. Comprueba con `GET /api/portal/ping`.
6. **Prueba de correo.** `POST /api/portal-admin/test-email` envía un correo de
   prueba con la plantilla de marca a tu correo.
7. **Correo (opcional).** Para el salto al panel de Mailway, Skyway tiene que
   estar conectado a Mailway (Ajustes → Correo) con un token de administración,
   y la cuenta del cliente debe tener su cliente de correo.
8. **Rotación.** Para cambiar la clave: crea una nueva, cámbiala en la web y
   revoca la anterior. La revocación corta al instante.
