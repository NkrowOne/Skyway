# Auditoría de seguridad y backend — Skyway

Revisión completa del backend (autenticación, cifrado, base de datos, superficie
de ataque externa) y del flujo de despliegue, con las correcciones aplicadas y
las recomendaciones pendientes. Alcance: todo `server/src/`, el `Dockerfile` y el
`docker-compose.yml`.

> El dominio de **clientes y facturación** (planes, catálogo, suscripciones,
> consumo medido, facturas, IVA/IRPF, series, rectificativas, morosidad y cobro
> por Stripe) tiene su propia auditoría, más profunda que el resumen del §2 de
> este documento: **[AUDITORIA-FACTURACION.md](AUDITORIA-FACTURACION.md)**.

**Veredicto general**: base sólida. El hashing de contraseñas, la gestión de
sesiones, el aislamiento por proyecto y el diseño de la consola/exec (sin
inyección de shell) están bien resueltos. Esta auditoría **corrigió** la falta de
cabeceras de seguridad, un vector de evasión del límite de fuerza bruta y dos
puntos de endurecimiento; el resto son riesgos aceptados por diseño o
recomendaciones a futuro.

---

## 1. Correcciones aplicadas

| # | Severidad | Área | Hallazgo | Corrección |
| --- | --- | --- | --- | --- |
| 1 | Media | Cabeceras HTTP | No se enviaba ninguna cabecera de seguridad: sin protección de *clickjacking*, sniffing ni CSP. El panel controla el Docker del host, así que enmarcarlo es peligroso. | `app.ts` añade `Content-Security-Policy` (mismo origen), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Permissions-Policy` restrictiva y `Strict-Transport-Security` sobre HTTPS. Verificado que no rompe la SPA (assets del mismo origen). |
| 2 | Media | Anti fuerza bruta | `trustProxy: true` confiaba en `X-Forwarded-For` de cualquier origen: un atacante podía rotar la IP aparente para evadir el límite de login (8/15 min) y envenenar la auditoría. | `config.trustProxy` confía por defecto **solo** en proxies de rango privado/loopback (Traefik, túnel SSH). Ajustable con `TRUST_PROXY`. Ahora un cliente en internet no puede falsear su IP. |
| 3 | Baja | Sesiones JWT | `jwt.verify` no fijaba el algoritmo (riesgo teórico de confusión de algoritmo). | Fijado `HS256` en firma (`signToken`) y verificación (`verifySession`). |
| 4 | Baja | Anti fuerza bruta / DoS | Al superar 5000 IPs/retos, `attempts.clear()` y `authChallenges.clear()` borraban de golpe **todos** los contadores: un atacante inundando desde muchas IPs reseteaba el bloqueo de las víctimas. | Expulsión de las entradas **más antiguas** en vez de `clear()` global (`auth.ts`, `routes/passkeys.ts`). |
| 5 | Media | Resiliencia de datos | Skyway hacía backups de las BBDD de los proyectos pero **no de su propia `skyway.db`** (usuarios, proyectos, variables, dominios, auditoría): una avería del disco perdía el panel entero. Tampoco se detectaba corrupción. | **Snapshot diario** del panel (~04:00, `VACUUM INTO`, consistente en caliente, retención 7, independiente de Docker) + creación manual, descarga y borrado desde Ajustes (solo admin, auditado); **`PRAGMA integrity_check` al arrancar** con alerta crítica y aviso de restauración si falla (`sysbackup.ts`, `scheduler.ts`, `index.ts`). |
| 6 | Media | CSRF | La única defensa era `SameSite=Lax`, y las aplicaciones de los clientes viven en **subdominios del mismo sitio** que el panel (`*.rootDomain`): desde una de ellas, un `fetch` mutante con la cookie del panel pasaba. | Guarda en `app.ts` para toda petición mutante con cookie de sesión y sin `Authorization`: pasa si `Sec-Fetch-Site` es `same-origin`/`none`; sin esa cabecera, `Origin` debe coincidir con el host de la petición. Los webhooks (sin cookie) y los tokens `sky_…` (Bearer) no se ven afectados. Interruptor `CSRF_ORIGIN_CHECK=false`. |
| 7 | Baja | Enumeración de usuarios | El login solo hacía scrypt si el correo existía: la diferencia de tiempo delataba qué cuentas hay. | scrypt **asíncrono** (no bloquea el bucle de eventos) y verificación contra un **hash señuelo** cuando el usuario no existe: misma respuesta y mismo coste. |
| 8 | Baja | Fuga de detalles | Un 500 devolvía `err.message` tal cual (errores de SQLite con nombres de columna, rutas del disco). Las respuestas de la API podían quedar en la caché del navegador. | Los errores que no son del propio código salen como «Error interno»; `Cache-Control: no-store` en `/api/*`. |
| 9 | Baja | WebAuthn | El origen esperado se tomaba de la cabecera `Origin` del cliente. | Se construye con protocolo y host de la petición; la cabecera solo se acepta si su host coincide. Una passkey ya registrada responde 409 en vez de 500. |
| 10 | Media | Multi-inquilino (GitHub App) | El id de instalación que GitHub devuelve al instalar la App no iba ligado al estado firmado y es un entero adivinable: un miembro podía registrar en su proyecto una instalación **ajena** y clonar con ella repos privados de otro cliente. | Una instalación ya conectada a otro proyecto o al servidor solo la reasigna un administrador (`routes/github.ts`). |
| 11 | Media | Reglas de Traefik | Los dominios llegaban como texto libre a la regla `Host(\`…\`)`, compartida por todo el servidor: una comilla invertida permitía redactar una regla que capturara el tráfico de otros clientes. | `domainSchema` (RFC 1123, minúsculas) en servicios, pilas, plantillas, `rootDomain` y el importador de Railway. |
| 12 | Media | Fichero de zona (correo) | Descargado por un administrador, la nota del webmail nombraba el proyecto y el servicio que tenía el nombre (de otro cliente) y se escribía tal cual tras `;`: un nombre de servicio con un salto de línea añadía registros DNS propios (un MX hacia otro servidor) a la zona que el cliente importa. | La nota es siempre la genérica (no nombra servicios ni proyectos) y todo texto libre de un comentario va en una sola línea (`zoneComment`). Los nombres de proyecto y de servicio ya no admiten saltos de línea ni caracteres de control (`VISIBLE_NAME_RE`). |
| 13 | Media | Plan de integraciones | La aprobación de lo privilegiado del `skyway.json` no iba ligada al plan revisado: si un push cambiaba el manifiesto entre ver el plan y pulsar «Aprobar y aplicar», se aprobaba otro recurso, p. ej. una contraseña de aplicación (acceso IMAP) del buzón personal de dirección, legible después por cualquier miembro en las variables del servicio. | El plan lleva una huella de lo privilegiado (`fingerprint`) y aprobar la exige (`expect`): si no coincide, 409 con el plan nuevo sin aplicar nada (en el alta, queda pendiente). Reutilizar en SMTP un buzón que ya existe pide además una confirmación expresa (`confirmMailboxAccess`). |
| 14 | Media | Correo de los servicios | La regla de no pisar variables puestas a mano iba variable a variable: con el servidor de otro proveedor puesto a mano (o importado del `.env.example`, que contaba como puesto a mano), «Conectar a un servicio» escribía la credencial de Mailway a su lado y la web se la enviaba a ese tercero. | Lo importado del repositorio y sin tocar es de Skyway (`service_managed_env`, origen `import`) y se sustituye; si el servidor, el puerto, el usuario o la URL de la API siguen puestos a mano con otro valor, 409 sin crear la credencial (también en el plan). |
| 15 | Alta | Dependencias | `npm audit` señalaba avisos sin parche en lo instalado: Fastify 4 (sin soporte desde junio de 2025) y `find-my-way` (entre otros, `request.protocol` y `request.host` se podían falsear con `X-Forwarded-Proto`/`-Host` desde una conexión que no llegaba de un proxy de confianza, y validaciones de cuerpo que se podían saltar), `proxy-addr` (IP falseable con subredes IPv4 mapeadas en IPv6), `@fastify/static` ≤ 10.1.1 (guardas de ruta que se saltaban con rutas no canónicas), `@simplewebauthn/server` ≤ 13.3.1 (certificados de atestación que no encadenaban con un ancla de confianza), React Router 6 (redirección abierta con `\` en `<Link>` y `navigate`) y `uuid` < 11.1.1 (vía `dockerode` 4). | Fastify 5.12, `@fastify/static` 10, `@fastify/cookie` 11, SimpleWebAuthn 14, React Router 7 y `dockerode` 5 (ya no usa `uuid`); Node 22 como mínimo. `X-Forwarded-Host` y `X-Forwarded-Proto` solo cuentan si la conexión llega de un proxy de confianza (HSTS, cookie `Secure`, guarda CSRF y URLs públicas del panel); `TRUST_PROXY` con un número de saltos conserva su criterio, que Fastify 5 ya no admite como número. La web compilada responde 403 a las rutas no canónicas (`//`, `/./`, `/../`) y `;` deja de separar la query. Las passkeys se guardan igual y las registradas antes siguen iniciando sesión (`test/passkeys.test.ts`, con filas de la versión anterior); `test/proxy.test.ts`, `test/estaticos.test.ts` y `test/http.test.ts` fijan el resto. |
| 16 | Alta | Dependencias de desarrollo | `npm audit` (sin `--omit=dev`) señalaba avisos críticos en las herramientas de pruebas y de compilación, que no llegan a la imagen: `tinypool` < 2.1.2 (contaminación de prototipo que acaba en ejecución de código, vía `vitest` 2), `vitest` < 3.2.6 (lectura y ejecución de ficheros con la interfaz de Vitest escuchando), `@vitest/mocker` < 4.1.11 (lectura de ficheros arbitrarios), `vite` ≤ 6.4.2 (saltos de `server.fs.deny` y recorrido de rutas en el servidor de desarrollo) y su `esbuild` ≤ 0.24.2 (cualquier web podía hacer peticiones al servidor de desarrollo y leer la respuesta). | `vite` 6.4.4 y `vitest` 5.0.3 en los dos espacios de trabajo, con un solo `vite` en el árbol (`server` lo declara porque `vitest` 5 lo exige como dependencia par) y `@vitejs/plugin-react` ≥ 4.7.0. `rollup` y el `esbuild` de `tsx` siguen en la misma versión y ninguna dependencia de producción cambia. Quedan los avisos de la cadena de Tailwind 3 (`braces`, `micromatch`, `fast-glob`, `chokidar`, `postcss-selector-parser`): denegación de servicio al compilar con patrones o CSS del propio repositorio, sin entrada externa; se resuelven con Tailwind 4, que es una migración aparte. |
| 17 | Media | Dominios reservados (Mailway) | Al cambiar los nombres de la instancia de Mailway, Skyway sustituía la lista de hosts reservados por los nuevos: `mail.viejo.com` y `webmail.viejo.com`, que siguen apuntando al servidor y que los titulares tienen configurados, quedaban libres y el servicio de un cliente podía asignárselos y obtener su certificado. | Los nombres que dejan de anunciarse (por la instancia, por la URL configurada, al desconectar o en las etiquetas de Traefik de los contenedores `mailway-*`) pasan a `mailway.previousHosts` y siguen reservados hasta que el administrador los libera en Ajustes → Correo (`DELETE /mailway/previous-hosts/:host`, con sesión). Prueba en `test/dominios.test.ts`. |
| 18 | Media | DNS automático (reemplazo) | Nuevo: el administrador puede sustituir en Cloudflare el registro del hosting anterior. Sin límites, permitiría reapuntar nombres de la plataforma o de otro proyecto. | Solo administrador con sesión de navegador, solo A/AAAA/CNAME del nombre exacto, confirmando los registros revisados (409 si cambiaron), en un lote atómico y con copia para restaurar (un segundo reemplazo del mismo nombre se suma a la copia, no la sustituye); nunca el panel, el `rootDomain`, los nombres de Mailway ni los reservados a otro proyecto. |
| 19 | Alta | Dependencias / DoS | zod 3.25 (congelado: zod 4 es una versión mayor que no se adopta) tiene el aviso GHSA-mrhx-c7xc-m3w5: `z.array()` valida todos los elementos aunque la lista pase de `.max()` y crea un issue por cada uno que no vale (`z.record()`, por cada clave), y varios esquemas no llevaban `.max()`. Un JSON de 1 MB con medio millón de ceros en `projectIds` costaba unos 200 MB de memoria y 0,6 s de CPU por petición, y la respuesta de error ocupaba 17 MB. | Hook `preValidation` global en `app.ts` (`superaTopeElementos`, `topecuerpo.ts`): un cuerpo con más de 20 000 elementos (elementos de lista más claves de objeto, contados sin recursión y con salida temprana) responde 400 `demasiados_elementos` antes de que corra ningún handler ni esquema, también en el login. La misma petición cuesta ahora unos 12 ms y 5 MB. Quedan fuera el proxy del gateway de IA (`/gw/…`, reenvía el cuerpo sin zod) y los webhooks (`/api/webhooks/…`, firmados y sin zod); la subida de archivos recibe un Buffer, que no se recorre. Prueba en `test/tope-elementos.test.ts`. |
| 20 | Alta | Gateway de IA (cuentas) | Un propietario podía crear claves de IA sin límite, fijarse presupuesto, ritmo y modelos, y consumir sin tope de cuenta; si la cuenta no estaba suscrita a los medidores de tokens, el consumo se reenviaba igual y no se facturaba. | La IA se activa por cuenta (`workspaces.ai_enabled`, solo la administración; se activó al actualizar en las cuentas que ya tenían claves). El propietario no fija límites (403 `ai_key_limits_admin_only`), hay un tope de claves vivas por cuenta (10 por defecto, 409 `ai_key_limit`) y un presupuesto y un ritmo de cuenta en cada petición. Falla cerrado: sin suscripción a los medidores (`catalog`) o sin precio del modelo (`cost_plus`) responde 402 sin reenviar, también con las claves ya emitidas. Prueba en `test/aigateway-cobro.test.ts`. |
| 21 | Media | Gateway de IA (medición de Gemini) | No se contaban los `toolUsePromptTokenCount` como entrada, y las herramientas que Google cobra por consulta (`googleSearch`, `googleSearchRetrieval`, `urlContext`, `codeExecution`, `googleMaps`) pasaban sin medirse ni cobrarse. | La entrada suma `toolUsePromptTokenCount`; esas herramientas se rechazan con 400 en las rutas nativas y en la compatible con OpenAI (también dentro de `extra_body`). En Anthropic, lo mismo con las herramientas del servidor, `mcp_servers`, `container`, `speed`, `fallbacks`, `inference_geo`, `service_tier` y las betas fuera de la lista. |
| 22 | Media | Gateway de IA (streaming) | En la ruta compatible con OpenAI, un flujo cortado antes del trozo final con `usage` no se registraba: bastaba con cerrar la conexión para no pagar. | Se registra con la entrada estimada de la petición y la salida estimada de lo reenviado, marcado `estimated` (igual en Anthropic, que mide la entrada real de `message_start`). |

| 20 | Alta | Anti fuerza bruta / aislamiento | La corrección 2 confiaba en `X-Forwarded-For` de cualquier dirección privada (`uniquelocal`), pero los servicios con dominio comparten la red `skyway-edge` con el panel: un contenedor de cliente llamaba a `http://skyway:4000/api/auth/login` rotando la cabecera, el límite de 8 intentos por IP no se aplicaba nunca y la auditoría quedaba falseada. | Sin `TRUST_PROXY`, solo cuentan como proxy el loopback y las IP del contenedor de Traefik (`SKYWAY_TRAEFIK_CONTAINER`, `skyway-traefik` por defecto) en todas sus redes, leídas de Docker al arrancar y cada minuto (`proxyconfianza.ts`). Un error pasajero de Docker conserva las IP conocidas (solo «no existe» las vacía); una petición con `X-Forwarded-For` desde una dirección privada no reconocida fuerza una relectura antes de que la ruta use la IP (Traefik recreado con otra IP) y, si sigue sin reconocerse, deja una línea en el registro y la alerta «Cabecera de proxy desde una dirección no reconocida» (una sola, sin repetir). Sin Traefik se registra una vez. `TRUST_PROXY` fijada por el operador se respeta tal cual. Prueba en `test/proxy.test.ts`. **Efecto**: una instalación con el proxy en otro contenedor u otra máquina (no `skyway-traefik`) pasa a ver la IP del proxy en todas las visitas, con el límite de login compartido, hasta fijar `TRUST_PROXY` o `SKYWAY_TRAEFIK_CONTAINER`; la alerta lo señala. |
| 21 | Alta | Multi-inquilino (GitHub) | El token global de GitHub y las instalaciones globales de la App los usaba cualquier servicio: un miembro creaba un servicio con la URL de un repositorio privado del operador (o de otro cliente) y Skyway lo clonaba con la credencial del operador; `/github/lookup`, el listado de repos y ramas de una instalación global y la detección de dependencias también la usaban para cualquiera. | Marca por servicio `GitConfig.origenAdmin` («repositorio fijado por un administrador»), que pone solo el servidor: al crear un servicio de repositorio (alta, plantillas de Railway, importador) si lo hace un administrador, y se quita si otra persona cambia el repositorio (auditado `service_git_origin`). Las credenciales globales solo se usan si el proyecto no es de ninguna cuenta o si el servicio lleva la marca (`credencialesGlobalesPermitidas`, `github/resolve.ts`); el operador sigue construyendo en su organización y desplegando en la cuenta del cliente. Para quien no es administrador, en un proyecto de cliente: `/github/lookup` y la detección de dependencias van como anónimo, las instalaciones globales no se listan ni se pueden fijar (403) y sus repos y ramas no se enumeran; «URL manual (token global)» deja de ofrecerse. **Migración**: los servicios de repositorio que ya existían se marcan todos como fijados por un administrador (`migrations:git_origen_admin_v1`), porque no hay forma de saber quién puso su repositorio y dejar de actualizar despliegues que funcionan sería peor; conviene revisar los servicios de repositorio de las cuentas de cliente creados antes de esta versión. Pruebas en `test/aislamiento-clientes.test.ts`. |
| 22 | Media | Puerto del host | `hostPort` lo fijaba cualquier miembro: publicaba un puerto de la IP del servidor (p. ej. el 25) saltándose Traefik y el cortafuegos. | Solo un administrador lo fija o lo cambia (`PATCH /api/services/:id`; el alta no lo admite): para los demás, un valor distinto del guardado es 403 y el mismo se ignora (Ajustes lo reenvía al guardar cualquier cosa). La web solo muestra el campo al administrador; al resto, el puerto que haya como texto. Prueba en `test/aislamiento-clientes.test.ts`. |
| 23 | Media | Disco (consumo medido) | `POST /api/usage` guardaba `metadata` sin tope en una tabla que no se poda: un propietario llenaba el disco del servidor. | `metadata` serializado ≤ 2048 bytes (400) y 300 eventos por minuto y cuenta (429; los administradores no cuentan). Prueba en `test/aislamiento-clientes.test.ts`. |
| 24 | Baja | Credenciales | Cambiar o restablecer la contraseña solo cerraba las sesiones: los tokens `sky_` y las llaves de acceso de quien hubiera robado la cuenta seguían valiendo. | Cuando otra persona restablece la contraseña (administrador desde Usuarios o desde la cuenta, propietario sobre un miembro) se revocan además los tokens y las llaves del usuario (`revocarCredencialesDeUsuario`, auditado `user_credentials_revoked`). Quien cambia la suya puede pedirlo con `revocarAccesos` (casilla sin marcar por defecto en Cuenta y Seguridad); un administrador que se restablece la suya desde Usuarios no pierde sus tokens, para no romper automatizaciones en silencio. Pruebas en `test/aislamiento-clientes.test.ts`. |
| 25 | Baja | Fuga de datos internos | El propietario veía las notas internas de su cuenta, la exención de morosidad y los borradores de factura con sus notas. | `notes` y `dunning_exempt` solo salen para administradores (`publicWorkspace(ws, esAdmin)`); los borradores no se listan ni se descargan (404) para quien no es administrador. Las facturas emitidas no cambian: sus observaciones se imprimen en el PDF del cliente. Prueba en `test/aislamiento-clientes.test.ts`. |
| 26 | Baja | Aislamiento de red | Mover un proyecto a otra cuenta vaciaba sus miembros, pero no las comparticiones de red: la red privada de un cliente seguía abierta a la del otro. | Al cambiar de cuenta se retiran las comparticiones en los dos sentidos (`quitarComparticionesDeProyecto`, auditado `service_shares_cleared`) y se desconectan de la red las copias en marcha (sin Docker, en el próximo despliegue). Prueba en `test/aislamiento-clientes.test.ts`. |
| 27 | Media | Aislamiento de red entre clientes | Todos los servicios con dominio compartían la red de Docker `skyway-edge` con el panel, Traefik y Mailway, y Docker no filtra el tráfico dentro de una red: el contenedor de un cliente abría cualquier puerto de los contenedores con dominio de otro cliente (también los que Traefik no publica, y sin su autenticación de borde), `http://skyway:4000` y la administración del motor de correo (`mailway-mail:8080`). Reproducido con Docker real. | **Una red de borde por proyecto** (`skyway_edge_<slug>`, `redesborde.ts`): dentro solo están Traefik y los servicios con dominio de ese proyecto. Cada contenedor lleva la suya en `traefik.docker.network` y Skyway conecta Traefik a ella antes de arrancarlo. `skyway-edge` queda como red de plataforma: el panel, Traefik, Mailway y los **proyectos de plataforma** (el del panel de Mailway conectado en Ajustes, los que marque un administrador con sesión y, solo sin cuenta de cliente, el que tenga una variable que apunte a un contenedor `mailway-…`). Cada red usa una subred /25 (`SKYWAY_EDGE_SUBNET_BITS`) de un trozo que Docker da por libre, para no agotar sus rangos. Un conciliador vuelve a conectar Traefik a todas (al arrancar el panel, cuando Docker avisa de que Traefik ha arrancado y cada minuto; `skyway update` lo hace también, sin depender del panel) y retira las de los proyectos borrados. Traefik lleva `net.ipv4.ip_forward=0`: está en todas las redes y no debe servir de puente entre ellas. El slug de proyecto `edge` queda reservado (su red privada se llamaría `skyway-edge`). Probadas y descartadas: `enable_icc=false` en `skyway-edge` (corta también a Traefik, al panel y a Mailway, y solo se fija al crear la red) y meter Traefik en la red privada de cada proyecto (resolvería los alias que eligen los clientes; un servicio llamado `skyway` suplantaría al panel). **Migración**: actualizar no toca ningún contenedor. Los servicios ya desplegados siguen en `skyway-edge`, funcionando igual, hasta su siguiente despliegue o hasta «Aislar ahora» (Ajustes → Aislamiento de red; `POST /api/system/red/aplicar`), que los vuelve a desplegar de uno en uno con la imagen que tienen en marcha, sin compilar y con relevo sin corte. La alerta `red_borde_sin_aislar` dice cuántos quedan. Idempotente (repetir no recrea nada) y reversible (el interruptor de la misma tarjeta y «Volver a la red compartida»; cambiar el interruptor o la lista de proyectos de plataforma exige sesión de navegador, un token no puede). Si la red de un proyecto no se puede preparar, el despliegue sale en la compartida con la alerta `red_borde`: nunca deja un dominio sin servicio. Pruebas en `test/redes-borde.test.ts` y, con Docker y Traefik reales, `scripts/prueba-real-redes.mjs` (§6). Lo que queda fuera, en §3. |
| 28 | Media | Ampliaciones del Área de clientes | Con `autoQuoteUpgrades`, cualquier petición creaba y enviaba un presupuesto (hasta 10 000 unidades por línea), también para una cuenta suspendida o con deuda, sin tope por cuenta. | `routes/portalservicios.ts`: cantidad máxima 100 por línea; solo hay presupuesto automático si la cuenta está al corriente, la petición es prudente (IA, correo y plan de alojamiento, una unidad por tipo; el resto, 10 por producto) y la cuenta no ha recibido 3 automáticos en 24 h (contados en la base). Si no, queda la solicitud con `meta.autoQuoteSkipped` y `quote: null`. |
| 29 | Media | Límites por cuenta | Las altas de personas y las ampliaciones solo tenían el límite por IP: con varias IP se podían crear cientos de usuarios o solicitudes en una cuenta. | `ratelimit.ts` (`dentroDelLimite`): altas de personas 10 por hora y 30 al día por cuenta (Área de clientes y `POST /api/workspaces/:id/members` para quien no es administrador); ampliaciones 10 por hora por cuenta. `429 rate_limited` con texto claro. |
| 30 | Media | Autoservicio en el panel | `selfService.team` y `selfService.ai` solo se aplicaban en el Área de clientes: el propietario hacía lo mismo desde el panel. | `routes/workspaces.ts` (personas y enlace de contraseña, salvo el propio) y `routes/aigateway.ts` (crear claves) responden `403 self_service_disabled` a quien no es administrador. Revocar y leer siguen abiertos. |
| 31 | Baja | Idempotencia de solicitudes | `externalId` era global: otra cuenta que repitiera el identificador recibía la solicitud ajena (`created: false` con su id). | `requests.ts` (`previaDe`): solo se devuelve la previa de la misma cuenta; de otra, `409 conflict` sin datos. |
| 32 | Baja | Enlace de contraseña | El límite por persona contaba antes de comprobar que la persona era de la cuenta y su clave no incluía la cuenta. | El límite se aplica tras la comprobación, con clave `cuenta:usuario`, en el portal y el panel. |
| 33 | Baja | Fuga de datos internos | El resumen de servicios mostraba al cliente el error de Mailway tal cual. | `routes/launch.ts`: quien no es administrador ve «El servicio de correo no responde en este momento.». |
| 34 | Media | Token de un servidor remoto | Cambiar la dirección de un servidor conservaba el token guardado y lo enviaba al origen nuevo. | `servers.ts`: cambiar de origen con token guardado exige el token en el mismo cambio (`400 token_required`); la pantalla Red lo pide. |
| 35 | Alta | Correo entre cuentas | Un proyecto que pasaba a otra cuenta conservaba su enlace de Mailway: el correo (y el salto a Mailway del Área de clientes) de la cuenta nueva podía resolver al cliente de la anterior. | `cuentacorreo.ts` (`clienteLocalComprobado`): el cliente local solo vale si Mailway confirma que es de esta cuenta (`checkOwnedSummary`); lo usan el panel y `routes/portal.ts`. |
| 36 | Baja | Cuenta reservada del correo | `configuration@<dominio>` (remitente de Mailway) podía verse, cambiarse o crearse desde Skyway si existía como buzón. | `cuentacorreo.ts`: no se lista ni cuenta, y cualquier operación sobre ella responde `409 mail_reserved`. |
| 37 | Media | Correo caído | Con Mailway sin responder, `GET …/mail` decía «no contratado» (`enabled: false`). | Responde `502 mail_unavailable` (panel y portal); «no contratado» solo cuando Mailway confirma que el cliente no existe. |
| 38 | Baja | Datos internos | La lista de cuentas daba `server_id` a todos y la actividad del correo mostraba ids internos de Mailway (`mbx_…`, `token:…`, referencias). | `server_id` solo para administradores; `detalleEnLinea` muestra solo campos conocidos y quita ids internos. |
| 39 | Baja | Textos de la actividad | Títulos con el nombre técnico de la acción, JSON crudo, roles en inglés y el prefijo `admin:` del actor. | `timeline.ts`: título en español para cada acción auditada, ajustes de IA en frase, roles traducidos y actor sin prefijo; `provision.ts` sin puntuación doble. |

Todas verificadas: `npm run typecheck` y `npm run build` en verde, y *smoke test*
del servidor confirmando las cabeceras y que las rutas nuevas exigen sesión.
La corrección 27 se comprobó además con un Docker y un Traefik reales
(`scripts/prueba-real-redes.mjs`, §6): antes del cambio, el contenedor del
proyecto A abre los puertos del de B, `http://skyway:4000` y
`mailway-mail:8080`; después no abre ninguno (ni por nombre ni por IP, en
ninguna de sus redes) y Traefik sigue sirviendo los dos dominios, el webmail de
Mailway y el panel. Última ejecución: 102 de 102 comprobaciones; con 10
peticiones por segundo a cada dominio durante todos los cambios de red y todos
los relevos, 9698 peticiones, ninguna perdida y ninguna de más de 1 s; con 50
por segundo, 50 588, ninguna perdida y ninguna de más de 1 s. El relevo de una
copia por otra ya no pierde ni retrasa peticiones: Traefik deja de mandárselas
a la copia antes de que se pare (la ruta temporal de `relevotraefik.ts`).

---

## 2. Verificaciones (correcto — no requiere cambios)

- **Contraseñas cifradas**: `scrypt` (N=16384) con salt de 16 B, 64 B de salida y
  comparación en tiempo constante (`timingSafeEqual`). Formato `s2:salt:hash`.
  Nunca se guardan ni registran en claro. (`util.ts`)
- **Credenciales de BBDD**: generadas con `crypto.randomBytes` por servicio, viven
  en su volumen; se referencian con `${{Servicio.VAR}}`. (`templates.ts`)
- **Tokens de API**: se guardan **hasheados** (sha256); el valor claro solo se
  muestra al crearlos. Revocables, caducables y auditados. Crear tokens/passkeys
  exige sesión de navegador, no un token.
- **Inyección SQL**: todo el acceso a SQLite usa sentencias parametrizadas
  (`better-sqlite3`). No hay concatenación de entrada de usuario. (`db.ts`)
- **Inyección de shell**: la consola de BBDD, el `exec` y el explorador de
  archivos pasan la entrada como **variable de entorno del exec**, nunca
  interpolada en `sh -c`. La consola aplica solo-lectura también en el motor
  (statement_timeout, transacción de solo lectura). (`dbconsole.ts`, `files.ts`)
- **Path traversal**: descargas de backups y rutas de archivos se validan (regex
  `SAFE_FILE` / `normalizePath` que colapsa `..`). (`backups.ts`, `files.ts`)
- **Webhooks**: firma **HMAC-SHA256** verificada en tiempo constante sobre el
  cuerpo crudo; sin firma válida, 401. (`routes/webhooks.ts`)
- **Aislamiento multi-empresa**: `assertProjectAccess` es consistente en las rutas
  de proyecto/servicio; alertas, monitor y búsqueda de logs se filtran por los
  workspaces del usuario. (`auth.ts` y rutas)
- **Enmascarado de secretos**: el token de GitHub (global o de conector) se
  enmascara en los logs de build; los ajustes con secretos (GitHub/Telegram) se
  exponen como booleanos y los conectores por proyecto solo devuelven metadatos
  (nombre, `@login`, quién lo conectó), nunca el token.
- **Superficie de red**: el `docker-compose` publica la UI solo en
  `127.0.0.1:4000`; el acceso público va por dominio+TLS a través de Traefik.
- **IP real detrás de Cloudflare**: Traefik confía en el `X-Forwarded-For` de
  Cloudflare solo en el 443 y solo desde sus rangos publicados
  (`--entrypoints.websecure.forwardedHeaders.trustedIPs`), nunca con
  `insecure` ni en el 80. Desde cualquier otra IP sigue borrando las
  cabeceras `X-Forwarded-*`, así que nadie puede falsear la IP conectando
  directamente al servidor (comprobado con Traefik 3.7). En el 80 no se confía
  para que el modo SSL/TLS «Flexible» siga dando el bucle que Skyway detecta,
  en lugar de servir la web sin cifrar entre Cloudflare y el servidor. El
  `trustProxy` del panel no cambia (solo rangos privados): su límite de
  intentos no se puede falsear. Las apps deben leer `X-Forwarded-For` de
  derecha a izquierda, porque su parte izquierda la escribe el visitante.
  `CF-Connecting-IP` solo vale si la conexión llega de Cloudflare.
  `server/test/traefik-cloudflare.test.ts` comprueba que la lista del compose
  coincide con la de `domains.ts` y que el 80 no confía en nadie.
- **Facturación y automatización** (control de acceso): las rutas de catálogo,
  suscripciones, cargos y automatización (`/billing/automation`, `/products`,
  `/workspaces/:id/subscriptions` y `/charges`) exigen sesión y rol **admin**
  (`requireAdmin`), validan el cuerpo con **zod** y auditan las acciones sensibles.
  La **auto-emisión** de facturas es *opt-in* (off por defecto): reutiliza la misma
  vía atómica que la emisión manual (`performEmission`: congela emisor/destinatario,
  numera por serie/ejercicio y bloquea), es idempotente y no toca facturas ya
  emitidas. Los productos de **pago único** no pueden contratarse como suscripción
  recurrente (evita cobrarlos cada ciclo). El endpoint valida
  `dunningGraceDays ≤ dunningCancelDays`. (`routes/subscriptions.ts`,
  `routes/accounting.ts`, `billingauto.ts`, `billingsettings.ts`)
  **Nota**: esto cubre la superficie de acceso, no el motor de devengo. La
  auditoría específica del cálculo (qué se cobra, cuántas veces y a quién) está en
  [AUDITORIA-FACTURACION.md](AUDITORIA-FACTURACION.md), que corrigió 34 defectos —
  dos de ellos críticos— y deja 13 puntos pendientes.

- **Integración con Mailway (correo)** (`mailway.ts`, `mailwaytraefik.ts`,
  `mailwaycuentas.ts`, `mailwayrenovacion.ts`, `routes/mailway.ts`): el token
  de gestión `mwt_…` es de **administrador** de Mailway, así que el
  aislamiento lo impone Skyway: cada
  ruta con `:domainId`/`:mailboxId`/`:appId`/`:keyId` lo busca primero en el
  resumen del cliente vinculado al proyecto, y cada `:inviteId` en la lista de
  enlaces de bienvenida de ese cliente, y si no es suyo responde **404 sin
  llamar a Mailway**; si la referencia externa del cliente no es exactamente
  una de las del proyecto —la de su cuenta (`skyway:workspace:<id>`) o la suya
  (`skyway:project:<id>`)— (también vacía), 409 en **todas** las rutas de
  proyecto, incluida el alta de dominios. Un cliente lo comparten como mucho
  los proyectos de **una misma cuenta**: vincular el de otra cuenta, otro
  proyecto u otra integración responde 409 sin tocar Mailway, y los nombres de
  las credenciales de envío llevan el slug del proyecto para que volver a
  conectar un servicio nunca revoque la credencial del servicio homónimo de
  otro proyecto de la cuenta. El interruptor del webmail automático y los
  enlaces de bienvenida (que dan un acceso al panel de Mailway con todo el
  cliente) exigen gestionar el proyecto; la URL de un enlace nunca se audita. Activar, desactivar, crear buzones, conectar
  servicios, revocar credenciales, aplicar DNS en Cloudflare, restablecer
  contraseñas, crear enlaces **con contraseña** (además con tope de 5 cada 10 min:
  Mailway la comprueba y sería un oráculo) y borrar buzones exigen gestionar el
  proyecto; vincular un cliente existente, elegir el plan y crear buzones de
  nombre reservado (postmaster, abuse, admin, hostmaster, webmaster, root…), ser
  admin. Con la cuenta suspendida (o el cliente suspendido en Mailway) no se crea
  nada. Para quien no es admin, el plan y la aplicación de DNS en Cloudflare (y
  el alta de dominios) van con `?soloCliente=1`: Mailway no usa las cuentas de Cloudflare de la instancia
  (el propietario de un proyecto podía leer y reescribir zonas del operador).
  Desactivar solo retira la referencia en Mailway si todavía es la del proyecto.
  Volver a conectar un servicio revoca la credencial anterior. El token nunca se
  devuelve ni se audita; contraseñas, claves `mw_…` y URLs de enlaces de
  configuración tampoco (la respuesta de «conectar» solo lista nombres de
  variables). Configurarlo y desconectarlo exigen sesión de navegador. Un fallo
  de Mailway nunca se traduce en 401 (cerraría la sesión). Las URLs que llegan
  de Mailway solo se devuelven —y la web solo las enlaza— si son http(s).
  **El token no viaja por un dominio ajeno**: si el dominio de la URL pública lo
  sirve un servicio de Skyway que no es del proyecto de Mailway, Skyway no la usa
  (solo la dirección interna del panel) y no deja guardarla.
  **Renovación automática de las contraseñas de aplicación** (`mailwayrenovacion.ts`):
  cuando Mailway invalida las del motor anterior al pasar a Stalwart 0.16
  (`invalidatedAt`, solo si lo anuncia `features.appPasswordInvalidation`), Skyway
  crea otra para el mismo buzón y la escribe sin pedir permiso a nadie, así que
  aplica las mismas reglas que «Conectar a un servicio» y alguna más: solo en
  servicios cuyas variables llevan, sin tocar, la credencial que escribió Skyway
  (en una conexión anterior a `service_managed_env`, además con el usuario igual
  al buzón de la invalidada); nunca sobrescribe una variable puesta a mano ni
  añade una que no estuviera, y si el servidor, el puerto o el usuario apuntan a
  otro proveedor no crea nada (la contraseña nueva viajaría a ese tercero). La
  nueva se guarda antes de revocar la invalidada, el cliente y el buzón salen del
  resumen del cliente vinculado (comprobado como en las rutas, con
  `checkOwnedSummary`) y el cambio va con el turno por servicio que comparten
  «Conectar a un servicio» y el plan de integraciones (`withMailCredentialLock`).
  No despliega un servicio detenido a mano ni encima de un despliegue en curso.
  Cada renovación queda en la auditoría como `mailway_app_password_renewed`
  (actor `sistema`, objetivo el servicio; buzón, nombres de las variables, si la
  invalidada se revocó y si se lanzó el despliegue: nunca la contraseña) y avisa
  por los canales de alertas, también sin secretos. Al abrir el correo del
  proyecto solo la dispara quien lo gestiona, que podría hacer lo mismo con
  «Conectar a un servicio».
  **Webmail con el dominio del cliente** (marca blanca, `…/domains/:domainId/webmail`):
  las rutas no aceptan identificadores de marca blanca; el nombre (`webmail.<dominio>`)
  se deriva del dominio del cliente, el dominio propio se busca entre los del
  cliente vinculado (filtrado también en Skyway) y la respuesta de Mailway tiene
  que ser de ese cliente y ese nombre. Crearlo exige gestionar el proyecto y la
  cuenta y el cliente activos; ni se crea, ni se marca como principal, ni se
  crea su registro en Cloudflare (con `soloCliente=1` para quien no es admin) si
  el nombre lo sirve cualquier servicio de Skyway, es el del panel o de la
  instancia de Mailway (`webmailHostError`). El **fichero de zona** se sirve sin
  registros A, AAAA, CNAME, HTTPS ni SVCB del dominio raíz ni de www.
  **Puente de Traefik** (`GET /api/traefik/mailway`, sin sesión): 404 si la
  petición llega reenviada por Traefik; la configuración de Mailway se reescribe
  a una forma mínima —solo `Host()` con nombres completos, sin colisión con el
  dominio del panel (`SKYWAY_DOMAIN`) ni con ningún dominio de un servicio,
  servicios `http://<contenedor>` solo hacia contenedores `mailway-…` o del
  proyecto de Mailway **comparados por nombre completo** (ni IP, ni nombres de
  una etiqueta como `localhost` o `metadata`, ni `skyway`/Traefik, ni el
  proyecto «correo-x» cuando Mailway vive en «correo»), solo middlewares de
  redirección a HTTPS, entradas `web`/`websecure` y el emisor `le`—, y la copia
  de reserva se vuelve a sanear en cada uso. Sin token se sigue sirviendo la
  última configuración buena; solo «Desconectar Mailway» la retira.
  Pruebas en `server/test/mailway*.test.ts` (las regresiones de la revisión, en
  `mailway-seguridad.test.ts`).

- **Dominios únicos entre servicios** (`domainguard.ts`, antes sin comprobar):
  Traefik es compartido y, cuando dos routers encajan con el mismo host, gana la
  regla más larga, así que un propietario podía quedarse con el dominio de otro
  cliente, con el del panel de Skyway o con los de Mailway (por el de su panel
  viaja el token de administrador de Skyway) solo con añadirlo a su servicio
  junto a otro nombre más largo. Ahora crear un servicio, editar sus dominios,
  crear una pila o una plantilla de Railway rechaza (409) un dominio nuevo que ya
  sirve otro servicio o que es el del panel (`SKYWAY_DOMAIN`), para todos; y, para
  quien no es admin y fuera del proyecto de Mailway, los hosts de Mailway (su URL
  pública, panel, webmail, servidor de correo y los dominios que publica el
  puente). La importación de Railway omite los que chocan, con una nota. Los
  dominios que un servicio ya tenía no se revisan (se puede seguir editando).
  **Nombres de marca blanca que esperan DNS** (cerrado): Mailway solo publica en
  Traefik los dominios propios que ya apuntan al servidor, así que mientras uno
  esperaba DNS otro cliente podía asignar ese nombre (`webmail.<dominio>`) a un
  servicio y quedarse con el tráfico del webmail —y con las contraseñas que se
  escribieran en él— en cuanto el DNS apuntase aquí. Ahora el puente obtiene en
  cada lectura todos los nombres de marca blanca de la instancia, en cualquier
  estado (`GET /api/whitelabel/domains` sin `clientId`, con plazo corto y en
  paralelo), conserva la última lista buena si Mailway no responde (memoria y
  `settings`) y `domainguard.ts` los reserva igual que los publicados. El
  webmail creado desde un proyecto se reserva al darlo de alta, sin esperar a la
  lectura siguiente, y «Desconectar Mailway» libera la lista.

- **Token de Cloudflare del operador solo para el administrador**
  (`cloudflaredns.ts`, `cloudflareconfig.ts`): el token da acceso a las zonas
  del operador, así que si una acción de un cliente lo usara, cualquier
  propietario o miembro podría escribir en ellas dando de alta como dominio de
  su servicio un nombre que viva en esas zonas. La regla se comprueba **dentro**
  del DNS automático con el usuario de la petición (`role === 'admin'`, cookie o
  token `sky_` de un admin), antes de leer el token o la IP: para cualquier otro
  no sale ninguna petición. Las pruebas lo verifican con un `fetch` que anota
  cualquier llamada (`server/test/cloudflare.test.ts`). Solo se procesan los
  dominios que **escribe** cada petición: al crear, los de su cuerpo (no los que
  el cliente añada al servicio mientras se consulta GitHub para el plan); al
  editar, los nuevos respecto a `domainsBase`, la lista de la que parte quien
  edita. Sin esa base, un formulario abierto antes de que el cliente quitara un
  nombre de las zonas del operador lo devolvería como «nuevo» y se crearía su
  registro; con ella, un formulario desactualizado conserva los dominios
  actuales (o recibe 409 si también los cambia) y una petición sin base no usa
  el token. En la importación de Railway solo se procesan los dominios que el
  administrador marca en la vista previa (`dnsDomains`): los demás los eligió
  quien los puso en Railway, que no exige demostrar la propiedad. Un comodín
  que resuelve el nombre hacia otro sitio cuenta como conflicto. Los nombres
  creados quedan reservados al proyecto para el que se crearon
  (`cloudflare_dns_records`, comprobado en `domainClaimError`): el
  registro sigue apuntando al servidor aunque el dominio se quite, y otro
  cliente no puede asignárselo hasta que el administrador lo borra en Ajustes →
  Cloudflare (solo si nadie lo usa y nadie lo ha cambiado en Cloudflare). Un
  A con el comentario «Skyway» cuya creación no llegó a confirmarse se anota al
  reintentarlo, y los A, AAAA y CNAME que Mailway crea para el administrador
  (autoconfiguración y webmail) quedan reservados igual en
  `mailway_dns_reservas`. En el
  correo, Skyway solo pide `autoDns` a Mailway para un administrador y solo si
  Mailway declara `features.cloudflareSoloCrear` (1.1+: el alta solo crea lo
  que falta y nunca usa con `soloCliente` la cuenta de la instancia guardada
  en un dominio); con uno anterior no se pide y se informa. Para los demás
  viaja `autoDns: false` con `?soloCliente=1`, y el registro automático del
  webmail también es solo del administrador, con la misma condición. Como
  Mailway guarda en el dominio la cuenta con la que aplicó su DNS (también la
  de la instancia), para quien no es administrador Skyway comprueba antes de
  pedir el plan o aplicarlo que esa cuenta sea del propio cliente; si no,
  responde sin llamar a Mailway, salvo que el cliente tenga cuentas propias y
  Mailway declare esa garantía (entonces Mailway ignora la de la instancia y
  prueba las del cliente). Con un Mailway anterior no se le llama nunca en ese
  caso. Un dominio que falló se reintenta solo a petición del administrador y
  nombrando ese dominio (`POST /api/services/:id/cloudflare-dns`). El cliente
  de Cloudflare solo cambia un registro existente para ponerle o quitarle el
  proxy (`proxied`, nada más), por un clic expreso del administrador con
  sesión de navegador y solo en los A de ese nombre que apuntan al servidor
  (nunca a medias); aparte, solo borra, a petición del administrador, uno que
  creó Skyway sin cambios: lo existente se respeta y un conflicto se informa.
  La comprobación de un dominio con el proxy pregunta a la API de Cloudflare
  (solo lectura) a dónde lleva el registro únicamente para el administrador:
  para cualquier otro no sale ninguna petición a Cloudflare ni a la web
  (`server/test/cloudflare-proxy-web.test.ts`). El token solo viaja en la cabecera `Authorization` a
  `api.cloudflare.com`; los mensajes de error no lo incluyen y la herramienta
  de terminal lo lee solo de la entrada estándar (un token en los argumentos se
  rechaza antes de leer nada).
- **Borrado de proyectos y servicios con sus datos, y datos sin proyecto**
  (0.36, `purge.ts`, `docs/FUNCIONALIDAD.md` §3.1). Borrar un proyecto o un
  servicio borra siempre sus volúmenes: uno que sobrevivía lo heredaba el
  siguiente proyecto con el mismo nombre (los volúmenes se nombran por slug y
  nacen sin etiquetas). La API exige `?confirm=` con el nombre o el slug (400 y
  nada borrado si falta o no coincide) y Docker disponible (503 y nada
  borrado). Nunca se borra un volumen que declare un servicio que se queda, que
  monte cualquier contenedor, que lleve etiquetas (Compose: Skyway, Traefik,
  Mailway) o que empiece por el prefijo de un servicio o proyecto de OTRO
  proyecto (`a` + `b-c` y `a-b` + `c` generan los mismos nombres: sin esto, una
  cuenta podía borrar una ruta quitada de otra), ni la red `skyway-edge`. Si un
  contenedor no se puede retirar, el borrado se interrumpe (409) sin tocar
  volúmenes ni filas, y mientras dura ningún despliegue puede volver a crear el
  contenedor. Queda pendiente, anterior a este cambio: al añadir una ruta, Docker
  adjunta un volumen existente con ese nombre sin mirar de quién es, así que el
  servicio `a` / `b-c` puede montar la ruta quitada de `a-b` / `c`; conviene
  impedir prefijos ambiguos al crear proyectos y servicios. Las reservas de dominio no se borran (el
  registro sigue en Cloudflare apuntando aquí): pasan al administrador
  (`project_id` NULL) y siguen bloqueadas para los clientes. La limpieza de
  datos sin proyecto exige administrador **con sesión** (un token de API,
  aunque sea de administrador, recibe 403 al listar y al borrar), escribir
  «eliminar», recalcula la lista en el servidor (no se fía de la que manda el
  cliente) y audita cada borrado; nunca usa `docker volume prune`. Lo prueba
  `server/test/borrado.test.ts`.
- **Actualizaciones automáticas** (`.github/dependabot.yml`,
  `.github/workflows/parches-automaticos.yml`, `scripts/skyway`): solo se
  fusionan solos los PR de Dependabot de los grupos de parches (`parches-…`,
  `seguridad-…`), con todas las comprobaciones del commit en verde y la rama al
  día con `main`, de modo que lo fusionado es exactamente lo que probó la CI;
  las versiones menores (salvo las de seguridad) y mayores las revisa una persona. El flujo con permiso
  de escritura se dispara por `workflow_run` (corre el código de `main`, no el
  del PR), solo usa `gh`, nunca descarga ni ejecuta el código del PR y recibe
  los datos del evento por variables de entorno, sin interpolarlos en el script.
  Las imágenes van con versión exacta: lo que corre es lo que pasó la CI. En el
  servidor, `skyway update --auto` solo actualiza desde un estado sano,
  comprueba el panel, Traefik y el HTTPS del panel, y si algo falla vuelve
  automáticamente a la versión anterior, sin tocar volúmenes ni restaurar
  datos; el texto de los avisos va a `docker exec` como argumento, sin shell.
  `--sistema` limita unattended-upgrades a los orígenes de seguridad de Debian
  y Ubuntu y, si un parche exige reiniciar, avisa: el servidor solo se reinicia
  cuando se pide, con una copia reciente. Lo prueban
  `server/test/actualizacion-automatica.test.ts` (el script real con dobles de
  docker, curl y systemctl) y `server/test/herramientas.test.ts`.
- **Órdenes del panel al servidor** (0.49.0, FUNCIONALIDAD §9.2): un token de
  administrador puede actualizar y reiniciar Skyway y Mailway, activar los
  parches del sistema y activar o desactivar el traslado de buzones. Se instalan
  desactivadas y solo se activan con `sudo skyway ordenes on`. La petición solo
  lleva acción, pieza y motivo; el host tiene su propia lista cerrada, descarta
  (y avisa) cualquier fichero con otra cosa, no sigue enlaces y solo actualiza a
  la punta de `main` con la CI en verde. Tope de 6 por hora y 2 minutos entre
  órdenes, aplicados también en el host. **Límite conocido**: el contenedor del
  panel corre como root y monta `docker.sock`, así que los permisos de la
  carpeta de peticiones no lo frenan; por eso el host trata su contenido como no
  fiable y guarda el estado y la activación fuera del volumen. Lo prueba
  `server/test/ordenes.test.ts`.
- **Copias externas** (0.41.0, `docs/COPIAS.md`): todo sale del servidor
  cifrado por restic (AES-256) con una contraseña que solo está en
  `/etc/skyway-copias/contrasena` (root, 600) y en los datos de recuperación
  que el operador guarda fuera; las credenciales del S3 viven en `s3.env`
  (root, 600) y llegan a los contenedores de restic y de la CLI de AWS por
  fichero, nunca como argumento. Ni los registros, ni el estado que lee el
  panel, ni los manifiestos llevan secretos (los inventarios de Skyway y de
  Mailway los excluyen y sus pruebas lo comprueban). El panel no ejecuta nada
  en el host: solo lee `DATA_DIR/copias` y deja peticiones que el host valida
  con una lista blanca (copia, comprobación y kit; nunca restaurar); la
  descarga del kit exige sesión de administrador en el navegador y el kit se
  borra a las 24 horas. Con el bloqueo de objetos del bucket, quien entrara en
  el servidor con su clave no podría borrar las copias (solo añadir marcas),
  y `skyway copias recuperar-bucket` lo deshace con la clave de
  administración, que no se guarda. Con Backblaze B2, `configurar` crea la
  clave del servidor con su API nativo, limitada al bucket y sin
  `bypassGovernance` (las que se crean en su web pueden llevarlo), y
  `recuperar-bucket` usa una clave temporal de una hora, creada con la clave
  maestra y borrada al terminar; la clave maestra nunca se guarda. La copia pausa los contenedores unos
  segundos y siempre los reanuda (también si falla o se interrumpe), con un
  tope (`PAUSA_MAXIMA`). Lo prueban `scripts/copias/prueba-real.sh` (Docker,
  restic y un S3 local con bloqueo, en `.github/workflows/copias.yml`),
  `server/test/copias-herramienta.test.ts`, `copias-externas.test.ts` y
  `copias-cobertura.test.ts`.

- **Gestión del cliente, enlaces de contraseña, claves de fichero y servidores
  remotos** (revisión del código de `cuentacorreo.ts`, `routes/portalgestion.ts`,
  `routes/cuentacorreo.ts`, `passwordlinks.ts`, `correo.ts`, `servers.ts` y
  `timeline.ts`; no se ha ejecutado una prueba de intrusión). Controles que hay:
  - *Pertenencia*: cada operación sobre un buzón, alias, dominio, clave de IA o
    persona vuelve a leer el cliente de la cuenta y busca el recurso dentro de él;
    el de otra cuenta responde 404 y no cambia nada. Las rutas del Área de clientes
    exigen además propietario en cada petición (`requirePortalOwner`), y un
    propietario no gestiona a otro ni a sí mismo en el equipo.
  - *Autoservicio*: `selfService.{ai,mail,team}` se comprueba en el servidor en
    cada escritura (`403 self_service_disabled`), no solo en la interfaz.
  - *Secretos*: la clave de IA y la contraseña de un buzón salen una sola vez en
    la respuesta que las crea; no van a la auditoría, a los avisos ni a
    `mail_log`. Del texto de los errores se tacha lo que parece una clave de envío.
    Crear un buzón o restablecer su contraseña desde el panel exige sesión de
    navegador.
  - *Enlaces de contraseña*: 32 bytes aleatorios, solo se guarda el hash, un solo
    uso con canje atómico, caducidad de 72 h (invitación) y 2 h (restablecimiento),
    el token solo viaja por correo (quien lo pide no lo recibe), nunca para
    administradores, respuesta idéntica ante cualquier enlace no válido, límite por
    IP y por persona, y el canje cierra sesiones y revoca tokens, llaves de acceso
    y códigos de recuperación.
  - *Recuperación de la cuenta* (`recoverycodes.ts`): códigos de 16 caracteres
    (unos 78 bits) generados con la sesión del navegador y la contraseña actual,
    mostrados una vez y guardados solo como hash; un solo uso con consumo atómico
    en la transacción del cambio de contraseña; respuesta idéntica para correo
    inexistente y código no válido, con una sola consulta por hash exista o no la
    cuenta; tope por IP compartido con el inicio de sesión; aviso por correo a la
    persona. El enlace por correo que pide la propia persona responde siempre lo
    mismo, no espera al envío, nunca vale para una cuenta de administración y
    lleva límite por IP y por cuenta antes de crear nada. Restablecer la
    contraseña de otra persona, canjear un enlace o «revocar accesos» borran
    también los códigos. Pruebas en `test/recuperacion.test.ts`.
  - *Claves de fichero*: `mail-secrets.key` y `servers.key` (0600, AES-256-GCM, de
    32 bytes aleatorios) cifran la clave de envío de Mailway y el token de cada
    servidor remoto; ninguno sale por la API. La clave de envío solo se manda a la
    dirección del panel de Mailway, sin seguir redirecciones y nunca a un dominio
    que sirva otro servicio de Skyway; la comprobación de servidores tampoco sigue
    redirecciones.
  - *Lo que ve el cliente*: costes fuera de las respuestas de IA, de «qué tiene» la
    cuenta y de la actividad; la actividad sale de una lista blanca con textos
    propios, sin IP, sin correos de la administración y sin notas internas.

- **Clave de gestión `skg_` (panel de Nubimio)** (`gestionauth.ts`,
  `routes/gestion.ts`; revisión del código y `test/gestion.test.ts`, sin prueba
  de intrusión). Es un tipo de credencial nuevo: la web pública lleva el
  negocio con ella en vez de guardar un token `sky_` de administrador, que
  controla el Docker del host. Controles que hay:
  - *Lista cerrada*: solo abre las rutas de `RUTAS_GESTION`, comparadas con el
    método y el patrón que resolvió Fastify, nunca con la URL. Todo lo demás se
    deniega (`403 gestion_route_forbidden`), también una ruta nueva, una
    pública, una que no existe, `/api/portal/*` y `/gw/*`. Dos capas: un gancho
    `onRequest` global de `app.ts` y las guardas de `auth.ts`.
  - *Fuera de su alcance*: proyectos, servicios, despliegues, variables,
    archivos, consola de base de datos, stacks, dominios, GitHub, WebDAV,
    monitor, sistema, servidores, altas y cambios de usuarios, tokens, llaves
    de acceso, seguridad, la conexión con Mailway, las claves del portal, las
    propias claves de gestión, `/api/cuenta/*` y `/api/auth/*`. La prueba lo
    comprueba con rutas reales.
  - *Nunca es una sesión*: `requireSession` la rechaza siempre
    (`gestion_session_required`), y una petición con `skg_` no cae a la cookie.
  - *A dónde va el dinero*: aunque guarda el perfil fiscal, no cambia la cuenta
    bancaria, Stripe ni el correo saliente; tampoco las direcciones de la web y
    del panel (a dónde van los enlaces de acceso) ni la URL de la fuente de
    tarifas de IA (una petición saliente del servidor).
  - *Persona en cada petición*: la clave sola no abre nada. Hace falta
    `X-Gestion-Session`, un secreto de 32 bytes que solo sale del canje del
    acceso de un administrador, del que se guarda el hash y que la web deja en
    la cookie de esa persona (no en su configuración). Se comprueba contra la
    base de datos en cada petición: es de esa clave, no ha caducado (12 h) y
    la persona existe, es administradora y conserva su `session_epoch`.
    Cambiar la contraseña, quitar el rol o eliminar a la persona corta su
    sesión del panel de Nubimio. Antes bastaban el id de un administrador y su
    `session_epoch`, que no son secretos: una clave robada servía ella sola.
  - *Secretos del perfil fiscal*: `smtpPass`, `stripeSecretKey` y
    `stripeWebhookSecret` no se aceptan con la clave ni con el valor guardado;
    comparar y responder distinto dejaba adivinarlos a 1200 intentos por
    minuto.
  - *La clave*: 24 bytes aleatorios, solo se guarda el hash SHA-256, se
    muestra una vez, se busca sin caché (revocar corta al instante), 5 activas
    como mucho y crear o revocar exige sesión del navegador. 1200 peticiones
    por minuto y clave.
  - *Entrar*: acceso de un solo uso de 32 bytes que solo pide la sesión del
    navegador de un administrador; se guarda su hash, vale 60 s, el canje es
    atómico y vuelve a comprobar a la persona. Ni la clave ni el acceso van a
    la auditoría; cada acción queda con el actor
    `<correo> · gestión:<nombre de la clave>`.
  - *Secretos*: revisados los manejadores de todos los `GET` de la lista;
    ninguno devuelve un secreto en claro (del perfil fiscal y de la pasarela de
    IA solo sale si hay clave, no la clave). `GET /api/gestion/alojamiento`
    solo da metadatos: sin variables, tokens, cadenas de conexión ni rutas.

---

## 3. Riesgos aceptados por diseño

Estos no son defectos, sino consecuencias del propósito de la herramienta
(paridad con Railway). Se documentan para que sean decisiones conscientes.

- **Clave `skp_` y autoservicio**: una clave `skp_` robada junto con el id de un
  propietario permite, con el autoservicio activo, crear un miembro o cambiar la
  contraseña de un buzón de esa cuenta; por eso quien apague los saltos de un
  solo uso (`ssoEnabled`) para acotar el alcance de la clave debe apagar también
  el autoservicio.

- **Clave de gestión `skg_` robada**: sola no abre nada. Quien la tenga
  junto con la sesión del panel de un administrador (su cookie de la web,
  vigente; es decir, quien controle el servidor de la web mientras alguien la
  usa) lleva el negocio: ve los datos de los clientes, emite y cambia facturas y
  presupuestos, cambia precios, da de alta clientes (con su propietario, que
  recibe su bienvenida) y suspende buzones. No controla el servidor, no crea
  credenciales y no cambia la cuenta bancaria, Stripe ni el correo saliente;
  pero los textos libres de una factura o de un presupuesto (pie, condiciones,
  líneas) admiten cualquier instrucción de pago escrita a mano. Mitigación:
  la clave solo vive en el servidor de la web, la sesión solo en la cookie de
  la persona y caduca a las 12 h, cada acción queda en la auditoría con su
  actor y revocar la clave corta al instante y borra sus sesiones. «Rotar
  sesiones» no cierra las sesiones del panel de Nubimio (no cambia el
  `session_epoch`): ante una sospecha, se revoca la clave. Dar de alta un
  cliente crea a su propietario, que accede a Skyway con lo que su plan le
  permita (desplegar incluido): es el propósito del alta y por eso queda
  detrás de la sesión de un administrador, no de la clave sola.

- **Control del Docker del host**: montar `/var/run/docker.sock` implica que quien
  entra en Skyway controla todos los contenedores del servidor. Mitigado por bind
  local + TLS/VPN, contraseña fuerte y auditoría. Es el modelo esperado de un PaaS
  auto-alojado.
- **El servidor ejecuta lo que llega a `main`**: con la actualización automática
  activada, el temporizador ejecuta `skyway update --auto` como root y aplica
  cada noche lo fusionado en la rama principal, también lo que fusiona una
  persona; la seguridad de `main` (quién puede fusionar, protección de la rama)
  es la del servidor. Mitigado: solo se fusionan solos los parches de
  Dependabot con la CI en verde, el resto exige a una persona, `auto-update on`
  avisa si el script no pertenece a root y nada se aplica sin las comprobaciones
  ni la vuelta atrás.
- **`exec` y consola de BBDD**: permiten ejecutar comandos y SQL arbitrarios en los
  contenedores del workspace del usuario. Es una función deliberada (migraciones,
  diagnóstico); autenticada, con acceso al workspace y auditada.
- **Secretos visibles para miembros**: un miembro con acceso a un workspace ve el
  `env` resuelto (con contraseñas) de sus servicios, igual que en Railway.
- **Tokens de conectores de GitHub en claro**: como el `githubToken` global, los
  tokens de los conectores por proyecto se guardan en claro en `skyway.db`
  porque `git clone` los necesita tal cual (no sirve un hash). Mitigado: solo se
  usan para listar repos y clonar, la API nunca los devuelve, el acceso está
  limitado al workspace (`assertProjectAccess`), su alta/baja queda auditada y el
  admin puede revocarlos todos desde Ajustes. Recomendación al cliente: token
  *fine-grained* de solo lectura limitado a los repos que va a desplegar.
- **Token de gestión de Mailway en claro**: se guarda en `settings` como el
  `githubToken` global, porque se envía tal cual a Mailway. Solo lo escribe un
  admin con sesión de navegador y la API nunca lo devuelve. El puente de Traefik
  responde sin autenticación a quien llegue por la red interna (una aplicación
  de la red `skyway-edge` podría leer los dominios de marca blanca publicados):
  son dominios públicos y nombres de contenedor, sin secretos. Desde la
  corrección 27 en esa red solo quedan la plataforma y los servicios que aún no
  se han pasado a la red de su proyecto.
- **Token de Cloudflare del operador** (corregido): se guarda en `settings`
  (`cloudflare.token`) cifrado con `registrador-secrets.key`, como el token de
  Mailway, las claves de Stripe y la contraseña del correo saliente
  (`ajustessecretos.ts`). Viaja cifrado en las copias de `skyway.db`, cuya
  descarga exige sesión de navegador de un admin (un token de API de admin
  puede crear la copia, pero no llevársela). Solo lo escribe un admin con
  sesión de navegador (o la terminal del servidor), se verifica antes de
  guardarlo y la API nunca lo devuelve (solo los últimos 4 caracteres y las
  zonas que ve); la auditoría no lo incluye. Recomendación:
  un token limitado a «Zone · Zone · Read» y «Zone · DNS · Edit» sobre las
  zonas necesarias, nunca la clave global (se rechaza).
- **Rutas de Mailway sin token**: quitar el token o la dirección deja publicadas
  en Traefik las últimas rutas buenas (re-saneadas con los dominios de ahora),
  para no dejar sin webmail a los clientes por un token rotado o borrado por
  error. Retirarlas es una acción explícita del admin («Desconectar Mailway»).
- **Administrador y dominios de Mailway**: el admin puede asignar a cualquier
  servicio los hosts de Mailway (lo necesita para desplegar el propio panel); la
  unicidad y el dominio del panel sí se le aplican. Los contenedores
  `mailway-…` se admiten como destino del puente sin estar en Skyway: Skyway
  nunca crea contenedores ni alias con ese prefijo en la red de Traefik.
- **Lo que el aislamiento de red (corrección 27) no cubre**:
  - *Servicios sin pasar*: los desplegados antes del cambio siguen en
    `skyway-edge` hasta su siguiente despliegue o hasta «Aislar ahora». Mientras
    tanto se alcanzan entre sí y alcanzan al panel como antes. La alerta
    `red_borde_sin_aislar` y Ajustes → Aislamiento de red los enumeran. Un
    servicio **detenido** conserva su contenedor: al iniciarlo vuelve a la red
    compartida y pasa a contarse como pendiente.
  - *Servicios de repositorio sin su imagen*: «Aislar ahora» no compila (saldría
    el código de la cabeza de la rama, que nadie ha pedido). Si la imagen en
    marcha ya no está en el servidor, el servicio se omite y cambia de red en su
    próximo despliegue.
  - *Proyectos de plataforma*: sus servicios con dominio comparten red con el
    panel y con Mailway. Lo decide solo la administración: la lista se guarda
    con sesión de navegador y la detección por variables no vale en un proyecto
    con cuenta de cliente (escribir `http://mailway-mail` en una variable no saca
    a un cliente del aislamiento).
  - *Dentro de un proyecto*: sus servicios se ven entre sí, como siempre, y un
    servicio compartido (`service_shares`) sigue entrando en la red privada del
    proyecto de destino. Las redes de borde no cambian nada de eso.
  - *Traefik recreado* (`docker compose up`, una versión nueva): nace solo en
    `skyway-edge`, y hasta que el conciliador lo reconecta los servicios aislados
    no responden. Con el panel en marcha son décimas de segundo (lo avisa Docker);
    `skyway update` lo hace por su cuenta; recrearlo a mano con el panel parado
    los deja sin servicio hasta que el panel arranca.
  - *Sin red propia*: si Docker no da una subred o no deja conectar a Traefik,
    el servicio se publica en `skyway-edge` con la alerta `red_borde`. Se prefirió
    a dejar el dominio sin servicio; el siguiente despliegue lo reintenta.
  - *Aislamiento desactivado* (`red.aislamiento = off`): los despliegues vuelven
    a `skyway-edge`. Es la vuelta atrás, queda en la auditoría
    (`network_isolation_changed`) y la tarjeta lo muestra.
  - *El host*: un contenedor sigue llegando a lo que el servidor publique en sus
    IP (los puertos 80 y 443 de Traefik, un `hostPort` que haya fijado un
    administrador). El 4000 del panel solo se publica en `127.0.0.1`.

- **Gestión del cliente y correo a clientes** (límites conocidos, no defectos):
  - El enlace de contraseña por correo hace del buzón de la persona un factor de
    acceso al panel: quien lea ese correo antes que ella puede canjearlo dentro de
    su caducidad. Se acota con un solo uso, caducidad corta y el cierre de sesiones
    y la revocación de tokens y llaves al canjear.
  - Un token `sky_` de un propietario robado puede suspender o borrar buzones y
    alias de su cuenta y pedir enlaces de configuración (esas rutas del panel no
    exigen sesión de navegador; solo crear un buzón y restablecer una contraseña lo
    exigen). No puede ver ni fijar contraseñas, ni tocar otra cuenta.
  - Las claves de fichero (`mail-secrets.key`, `servers.key`) viven en la misma
    carpeta de datos que la base de datos: una copia de la base sola no revela los
    secretos, pero una copia de toda la carpeta sí. No hay rotación automática:
    cambiarlas obliga a volver a conectar Mailway y a introducir de nuevo los
    tokens de los servidores.
  - La dirección de un servidor remoto la fija un administrador con sesión de
    navegador y admite `http://` y cualquier host, también internos: con `http://`
    el token viajaría sin cifrar. Es una decisión de quien administra, no se
    restringe.
  - Los límites de frecuencia de los enlaces de contraseña están en memoria: se
    reinician con el proceso.
  - Los códigos de recuperación no tienen bloqueo por cuenta: su entropía hace
    inútil el tanteo y un bloqueo por correo dejaría que cualquiera le cerrase
    la vía a otra persona. Quien consiga la hoja de códigos de alguien entra en
    su cuenta, igual que con su contraseña: por eso se generan con la contraseña
    actual, se ven una vez y su uso se avisa por correo.
  - Cualquiera que conozca el correo de una cuenta que no es de administración
    puede hacerle llegar hasta 3 enlaces de restablecimiento al día, y agotarle
    así el cupo de ese día. No obtiene nada (el enlace solo llega al buzón de la
    persona) y las demás vías siguen abiertas.

---

## 4. Recomendaciones (endurecimiento futuro, sin urgencia)

- **Servicios de repositorio anteriores a la corrección 21**: se marcaron todos
  como fijados por un administrador. Conviene revisar los de las cuentas de
  cliente: la marca solo la quita un cambio de repositorio hecho por quien no
  es administrador (no hay botón para quitarla); un servicio que el cliente
  creó con un repositorio ajeno se borra o se le cambia el repositorio.
- **Informe de importación de Railway**: guarda en `settings` los comandos de copia
  de datos con contraseñas locales/origen embebidas, accesibles a los miembros del
  proyecto. Recomendación: **borrar el informe tras usarlo** (ya existe
  `DELETE /api/projects/:id/import-report`) o cifrar/omitir las contraseñas en el
  comando mostrado.
- **Parámetros de scrypt**: N=16384 es correcto pero por debajo del mínimo que
  recomienda OWASP hoy (2¹⁷). No se sube ahora porque el formato `s2:` no versiona
  N y rompería los hashes existentes. Recomendación: introducir un prefijo `s3:`
  con N mayor, verificando ambos y re-hasheando al iniciar sesión.
- **SSRF de administrador**: las URLs de webhook/Discord y la verificación DNS/IP
  las controla un admin o un usuario autenticado; el riesgo es bajo. Si se quiere,
  restringir los destinos a rangos públicos.
- **Límite de login solo por IP**: un ataque distribuido contra una cuenta no se
  frena; un tope por cuenta abriría un bloqueo de la víctima a voluntad. Decisión
  de producto.
- **Cerrar sesión no revoca el JWT**: solo borra la cookie; un token robado sigue
  valiendo hasta caducar (30 días) salvo que se rote el `session_epoch` (cierra
  todos los dispositivos) o el secreto. Sin almacén de sesiones no hay revocación
  individual.
- **`audit_log` sin poda**: crece sin tope (un intento de login fallido, una
  fila). Falta una política de retención (p. ej. un año).
- **Informe de importación**: además de las contraseñas en los comandos, lo lee
  cualquier miembro con acceso al proyecto; conviene acotarlo al administrador o
  enmascararlo.

- **Gestión del cliente**: exigir sesión de navegador también a suspender, activar
  y borrar buzones y alias y a pedir enlaces de configuración desde el panel, como
  ya ocurre al crear un buzón o restablecer una contraseña; permitir `https://`
  únicamente en la dirección de los servidores remotos.

---

## 5. Flujo de backend y paridad con Railway

Revisado y **correcto**. Notas de la verificación:

- **Pipeline de despliegue** (`deploy/`): cola **serializada por servicio** +
  semáforo global de builds; build con Dockerfile o Nixpacks (como Railway); swap
  **sin corte** con validación (healthcheck HTTP 2xx o periodo de gracia) y
  **restauración automática** de la versión anterior si la nueva falla; réplicas
  con actualización rodante; recuperación de swaps interrumpidos por caída del
  servidor; purga conservando las 5 últimas imágenes para rollback. Robusto.
- **Métricas** (SSE, `routes/streams.ts`): CPU/RAM/red por servicio agregando
  réplicas (la suma de límites de RAM evita porcentajes >100 %) y carga del host.
  Correcto.
- **Consola de consultas** (`dbconsole.ts`): psql/mysql/mongosh/redis-cli dentro
  del contenedor, con timeouts y solo-lectura reforzados en el propio motor, y
  parsers CSV/TSV/EJSON. Correcto.
- **Opciones de servicio (worker/módulo/db)**: puerto interno opcional (un `image`
  con `port: null` o un `git` sin HTTP funciona como **worker** en segundo plano,
  como en Railway), recursos CPU/RAM **en caliente**, réplicas con balanceo,
  volúmenes persistentes, healthcheck, cuota de disco orientativa y backups
  programados. Paridad confirmada.
- **Consola con gestor de archivos (tipo FTP)**: **añadido** en esta iteración —
  pestaña *Archivos* por servicio para navegar, descargar, subir, crear carpeta y
  borrar dentro de cada contenedor/módulo, **sin abrir FTP ni gestionar
  credenciales** (va por el socket de Docker con la sesión del panel). Ver
  `docs/FUNCIONALIDAD.md` §7.7.

---

## 6. Cómo reproducir las verificaciones

```bash
npm install
npm run typecheck     # server + web en verde
npm run build         # build de producción en verde

# Smoke test de cabeceras y auth:
DATA_DIR=/tmp/skyway PORT=4999 node server/dist/index.js &
curl -sD - http://127.0.0.1:4999/api/health -o /dev/null   # muestra CSP, X-Frame-Options…
curl -s  http://127.0.0.1:4999/api/auth/me                 # {"needsSetup":true,...}
curl -so /dev/null -w '%{http_code}\n' \
     http://127.0.0.1:4999/api/services/x/files            # 401 (exige sesión)
```

Aislamiento de red (corrección 27), con un Docker y un Traefik reales. No la
ejecuta la CI: necesita el demonio de Docker y las imágenes `traefik:v3.7.22`,
`busybox:stable` y `redis:7-alpine` en local, y que no existan los contenedores
`skyway`, `skyway-traefik`, `mailway-mail` ni `mailway-webmail` (se niega a
arrancar si los encuentra: no es para un servidor en producción).

```bash
node scripts/prueba-real-redes.mjs            # unos 14 min; retira todo lo que crea
CONSERVAR=1 node scripts/prueba-real-redes.mjs  # deja los contenedores para mirarlos
PETICIONES_POR_SEGUNDO=50 node scripts/prueba-real-redes.mjs  # los relevos, con cinco veces más tráfico
```

Arranca un Skyway propio (datos temporales), el contenedor `skyway`, Traefik
con las opciones del `docker-compose.yml` y dos contenedores que hacen de
Mailway; crea proyectos de dos clientes y comprueba, por este orden: el agujero
antes del cambio; que activar el aislamiento no toca ningún contenedor; «Aislar
ahora» con 10 peticiones por segundo a cada dominio; que A no abre ningún
puerto de B, del panel ni de Mailway y Traefik llega a todos; los servicios
compartidos, la base de datos del proyecto, el webmail y el panel de Mailway;
las subredes; los proyectos de plataforma; un servicio detenido; que repetir no
hace nada; Traefik recreado con el panel en marcha y parado; la vuelta atrás y
otra vez adelante; el borrado de un proyecto; y el relevo sin corte con dos
réplicas, con una réplica que sobra y con un cambio de dominios. Falla si en
algún relevo se pierde una petición o tarda más de 1 s.
