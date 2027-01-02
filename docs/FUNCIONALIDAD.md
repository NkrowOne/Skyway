# Skyway — Referencia de funcionalidad completa

> Documento de referencia único y exhaustivo, pensado para ser **consultado por
> un LLM** (o por una persona). Describe qué hace Skyway, cómo está organizado el
> código, el modelo de datos, el modelo de seguridad y **toda la API REST**.
>
> Skyway es una plataforma de despliegue auto-alojada estilo Railway: despliega
> repos de GitHub y bases de datos sobre Docker, en un único servidor, con panel
> web, métricas en vivo, dominios con TLS, backups y alertas.
>
> Versión de este documento: 0.87.0. Si el código y este documento discrepan,
> gana el código (`server/src/`).

---

## 1. Mapa del código

```
server/src/
  index.ts              arranque: initDb, red edge, monitor, scheduler, auto-deploy, listen
  app.ts                ensamblado Fastify: cabeceras de seguridad, tope de elementos del cuerpo, rutas, SPA
  topecuerpo.ts         tope de elementos del cuerpo de las peticiones (`superaTopeElementos`, aviso de zod 3)
  config.ts             configuración por entorno (puertos, dirs, trustProxy)
  db.ts                 esquema y acceso SQLite (better-sqlite3, WAL)
  types.ts              tipos compartidos (filas, configs de servicio…)
  util.ts               id/token/slug, hashPassword (scrypt), hmac, safeEqual
  auth.ts               sesiones JWT (cookie httpOnly), tokens API, roles, rate-limit
  apitokens.ts          emisión de tokens de API `sky_…` (`emitirTokenApi`): la comparten Mi perfil y `tools/token.ts`
  audit.ts              registro de auditoría (actor, acción, IP)
  modules.ts            catálogo de módulos (capacidades que un plan/workspace activa)
  quota.ts              cuota efectiva, asignación agregada de recursos y módulos por workspace; modo de consumo y tope
  tope.ts               la cuota como tope real: reparto de límites, guardas de alta y edición de servicios (docs/CONSUMO-CUENTAS.md)
  company.ts            perfil fiscal de la empresa emisora + claves de Stripe (en settings)
  stripe.ts             cliente mínimo de Stripe (Checkout Session + verificación de firma de webhook)
  mailway.ts            cliente de la API de integraciones de Mailway (correo): configuración en settings,
                        dirección interna del panel si lo despliega Skyway, token de gestión `mwt_…` (Bearer),
                        proyecto de Mailway en Skyway, hosts reservados de la instancia (actuales y anteriores), referencias
                        externas (`clientRefFor`: la de la cuenta o la del proyecto; `acceptedClientRefs`), marca blanca
                        (webmail con el dominio del cliente), webmail automático del cliente, enlaces de
                        bienvenida, cambio de dominio del correo (API de Mailway `/api/domain-migrations`) y fichero de
                        zona (`stripWebRecords` retira los registros web del dominio raíz y de www; `appendWebRecords`
                        añade los de los servicios del proyecto y el del webmail)
  mailwaycuentas.ts     un cliente de Mailway por cuenta: migración de los vínculos de antes (perezosa al abrir
                        el correo y al arrancar, `migrarVinculosACuentas`) y nombre del cliente igual al de la
                        cuenta (`alinearNombreCliente`, `sincronizarNombreCuenta`)
  mailwayconfig.ts      probar y guardar la conexión con Mailway (`probarConexionMailway`, `guardarConfigMailway`):
                        validación de la URL, del token y del servicio del panel, y auditoría; la comparten
                        Ajustes → Correo (Mailway) y la herramienta de terminal `tools/mailway.ts`
  mailconnect.ts        correo visto desde un servicio: cliente vinculado del proyecto (`ownedSummary`), nombres
                        con los que el servicio recibe el correo (`mailConnectNames`) y alta de la credencial
                        (`connectServiceMail`); lo comparten «Conectar a un servicio» y el plan de integraciones.
                        Turno por servicio de los cambios de su credencial (`withMailCredentialLock`), que también
                        respeta la renovación automática
  mailwayrenovacion.ts  renovación automática de las contraseñas de aplicación que Mailway invalida al cambiar
                        de motor: nueva contraseña, variables, nuevo despliegue y revocación de la invalidada
                        (pasada del planificador y al abrir el correo del proyecto quien lo gestiona)
  mailenv.ts            tabla de alias de las variables de correo (`SMTP_PASSWORD`, `MAIL_PASSWORD`,
                        `EMAIL_HOST_PASSWORD`… → papel) y su valor por papel
  managedenv.ts         cuándo puede Skyway escribir una variable: nunca si alguien la ha puesto a mano
  manifest.ts           esquema estricto (zod) del manifiesto `skyway.json` (docs/MANIFIESTO.md)
  integrations.ts       plan de integraciones de una web (manifiesto o detección): construcción sin efectos,
                        aplicación con aprobación y reconciliación en cada despliegue
  mailwaytraefik.ts     puente de Traefik para Mailway: lee sus rutas, las sanea (solo Host() hacia
                        contenedores de Mailway, sin dominios de Skyway) y guarda la última buena; con la
                        misma cadencia, la lista de nombres de marca blanca de toda la instancia en
                        cualquier estado (`mailwayWhitelabelHosts`, última buena si Mailway no responde)
  domainguard.ts        qué dominios puede asignarse un servicio: únicos en el servidor, nunca el del
                        panel (`SKYWAY_DOMAIN`) ni, fuera del proyecto de Mailway, los de Mailway (también
                        los nombres de marca blanca que esperan DNS) ni los que redirigen o se prepublican
                        en un cambio de dominio de otro proyecto; y qué nombre puede ser el webmail
                        de un cliente (`webmailHostError`: ni de un servicio ni del panel)
  domainmigration.ts    asistente «Cambiar de dominio» de un proyecto (§6.1): plan, preparar, comprobar,
                        pasar, volver, cancelar, dar de baja y terminar, con el correo en Mailway
  envreplace.ts         sustitución de variables del cambio de dominio (módulo puro): mapa exacto de
                        hosts y direcciones, huella del plan y bloque de URL de WordPress
  redirecciones.ts      prepublicación y redirecciones del cambio de dominio en el proveedor HTTP de
                        Traefik (prioridad 1) y comprobación local del certificado (`comprobarTlsLocal`)
  relevotraefik.ts      relevo sin corte detrás de Traefik (§2): la ruta temporal del proveedor HTTP hacia
                        las copias que se quedan, lo que Traefik ha leído y la espera antes de parar cada copia
  paginaerror.ts        página de error de las webs alojadas (§2, «Páginas de error»): fichas por código, HTML
                        autocontenido (hoja y letra dentro) y su política de contenido; `paginaerrorletra.ts`
                        es la letra recortada (generada)
  paginaerrortraefik.ts cómo llega Traefik a esa página: el middleware `errors` de cada servicio (etiquetas),
                        las rutas de último recurso del proveedor HTTP y la versión mínima de Traefik
  pricing.ts            cálculo de precios por tramos (graduated/volume) del catálogo
  aigateway.ts          gateway de IA: config (modelos, modo de cobro), medición de tokens de Gemini, Anthropic
                        y OpenAI, validación que falla cerrada y coste/margen por modelo
  aiproviders.ts        registro de proveedores de IA (Gemini, Anthropic, OpenAI): nombre, host, ajuste de la
                        clave del operador y qué modelos son de cada uno; el resto del código lo recorre
  probarclave.ts        pregunta a un servicio si admite una clave, sin gastar nada: separa «no la admite» de «no contesta»
  conexiones.ts         «Conexiones» (§6.10.1): qué servicios de otros se usan, para qué, en qué estado y dónde se cambian
  openaiprices.ts       tarifa de OpenAI: lectura de su página de precios y catálogo interno de reserva
  aiprices.ts           autoactualización de la tarifa de todos los proveedores: lee la tarifa vigente (fuente
                        propia, página oficial de cada proveedor o catálogo interno), la convierte a la moneda
                        del operador y refresca `ai_model_prices` conservando el margen de cada modelo; también
                        la refresca antes de emitir una clave (§7.2.3)
  billingauto.ts        automatización: corte por impago (dunning), reactivación y factura automática del ciclo
  cobroporconfirmar.ts  pagos que quizá ya se han hecho y no constan: con uno no se suspende ni se cancela
  sesionesstripe.ts     cuándo contestó Stripe por última vez a cada sesión de pago; solo lo de este arranque
  avisosimpago.ts       aviso de impago al cliente por correo en cada etapa (opt-in `emailOnOverdue`); sin él no hay corte
  correobienvenida.ts   texto del correo único de primeros pasos, 7 días después de publicar; todavía no lo envía
                        nadie: lo hará el alta automática (`altaweb.ts`)
  pagorecibido.ts       qué se cuenta al llegar un pago: aviso a la administración, trabajo por hacer en «Pendiente» y
                        confirmación al cliente (opt-in `emailOnPaid`)
  pedidosimpagados.ts   cancela los pedidos aceptados sin pagar a los `cancelUnpaidDays` días y avisa a la administración
  altatienda.ts         la tienda online que se monta con el alta: proyecto, base de datos, correo y acceso del cliente (§6.11)
  corteimpago.ts        corte de la web y el correo por impago o por fin de contrato: para los servicios y suspende el
                        cliente de Mailway, y deshace solo eso al pagar o al anular el fin (en segundo plano y con reintentos)
  cuentapropia.ts       qué cuenta y qué proyectos son de la empresa y no de un cliente
  cortado.ts            «este servicio está cortado» y por qué: la comprobación única de despliegues, Iniciar y Reiniciar
  direccionaviso.ts     a qué dirección se escribe a un cliente cuyos buzones están cerrados o se van a cerrar (§3.3)
  fincontrato.ts        fin del contrato: con fecha o en el momento, qué retira, sus avisos y cómo se deshace (§3.3)
  dominioincluido.ts    cuándo se renueva el dominio que va incluido en un plan, sin factura propia (§6.11.1)
  cuotadominio.ts       cuota anual del dominio: su factura, 30 días antes y aparte, y qué cuota paga qué dominio
  cuotaanual.ts         cuándo toca cobrar cada anualidad de una cuota de catálogo (también tras una pausa, y nunca dos veces)
  catalogoesquema.ts    catálogo por servicios: añade el tipo «Correo» a una base anterior (rehace la tabla una sola vez)
                        y da a cada producto el servicio que dice su nombre (§7.2.2)
  minutoscuenta.ts      minutos de cambios y soporte incluidos, gastados y por cobrar de cada cuenta
  avisosbuzon.ts        aviso al cliente con un buzón al 80 % y al 95 % (opt-in `emailOnMailboxFull`)
  renovaciones.ts       renovaciones anuales: recordatorio al cliente 30 y 7 días antes (opt-in `emailOnRenewal`)
                        y renovación del dominio comprado solo tras cobrarla (§6.11.1)
  tarjetaguardada.ts    tarjeta que el cliente guarda para las renovaciones: permiso, qué tarjeta es y cómo se quita (§6.11.2)
  avisorenovacion.ts    correo 30 días antes de cobrar una renovación o de subir su precio (§6.11.2)
  cuotascobrables.ts    qué cuotas anuales se van a renovar, cuándo y por cuánto
  cuotavigente.ts       el precio que conoce el cliente: una subida sin avisar a tiempo no se cobra ese año
  cobroprevisto.ts      ¿se cobrará esta factura con la tarjeta guardada? La única comprobación
  cargocuota.ts         el cargo de la factura de cada mes: día, aviso y por qué no se cobraría (§6.11.2)
  cobrotarjeta.ts       el cobro, una sola vez por factura, y qué pasa si no sale
  condicionesrenovacion.ts  cláusulas de cobro automático (remite a `/condiciones-cobro`) y de cambios de precio de todos los presupuestos (Legal)
  avisosdecuenta.ts     avisos de la administración que nombran a una cuenta sin llevar su identificador: se borran al suprimirla (§3.3)
  titulardominio.ts     dominios de cuentas suprimidas: a quién avisar antes de caducar y cuándo se borra (§3.3)
  resumenservicios.ts   webs y buzones activos y visitas del año, para el recordatorio de 30 días (§6.11.1)
  billingsettings.ts    ajustes de automatización (auto-generar/auto-emitir el ciclo, umbrales de morosidad)
  security.ts           escáner de seguridad (hallazgos + nota)
  variables.ts          resolución de ${{Servicio.VAR}} y ${{shared.VAR}}; variables de sistema (INTERNAL_URL, PUBLIC_URL…)
  shares.ts             servicios compartidos entre proyectos: nombre compartido, redes a las que se conectan y
                        ${{proyecto/servicio.VAR}} con el host cambiado
  needs.ts              detección de dependencias del repo (librerías, schema.prisma, .env.example), del correo
                        (librerías y variables) y del manifiesto `skyway.json`, y propuestas de variables
  templates.ts          plantillas de BBDD (postgres/redis/mysql/mongo/minio) y qué variables de conexión exporta cada una
  stacks.ts             pilas de aplicaciones multi-servicio (Supabase, WordPress, Ghost, n8n, Metabase)
  dbconsole.ts          consola de consultas (psql/mysql/mongosh/redis-cli vía exec)
  files.ts              explorador de archivos por contenedor (tar sobre socket)
  redireccionesweb.ts   redirecciones permanentes de una web estática (§5.8)
  webestatica.ts        webs estáticas (§5.8): qué servicio lo es, configuración de nginx que se genera, contexto de
                        compilación (copia de los archivos, Dockerfile, páginas propias) y detección en repositorios
  sitios.ts             almacén en disco del contenido de las webs subidas (`<datos>/sites/<servicio>/www`): rutas
                        seguras, escritura atómica, cuota, importación y exportación en ZIP
  sitioacceso.ts        credenciales propias de una web (usuario y contraseña para subir su contenido),
                        autenticación básica con límite de fallos por IP y publicación programada
  zip.ts                lector y escritor mínimos de ZIP (deflate y almacenado), sin dependencias
  cryptsha512.ts        `crypt` SHA-512 (`$6$…`) para la contraseña de una web protegida (formato de nginx)
  backups.ts            volcado/restauración de BBDD (dump dentro del contenedor); `plantillaCopia` da las
                        mismas órdenes a las copias externas
  sysbackup.ts          snapshots del propio skyway.db (VACUUM INTO en otro hilo + retención)
  trasladoregistros.ts  registros de despliegues antiguos, a la tabla `deployment_logs` por lotes
  hilobase.ts           copia e integridad de skyway.db en un hilo propio, sin parar el panel
  copiasexternas.ts     copias externas en S3 vistas desde el panel (docs/COPIAS.md): lee el estado que deja el
                        host en `DATA_DIR/copias`, deja peticiones (copia, comprobación, kit), descarga del kit y
                        alertas de atraso o fallo (`comprobarCopiasExternas`, desde el scheduler)
  paquetefacturas.ts    paquete anual de facturas para su conservación (6 años): una vez al día, desde el
                        scheduler y desde el 1 de febrero, deja en `DATA_DIR/copias/facturas/` el del año
                        anterior si no existe y hubo facturas o gastos: `facturas-AAAA.zip` (LEEME, libro
                        registro en CSV y el PDF de cada factura expedida, también las anuladas, libro de
                        gastos en CSV con sus justificantes y los dos libros en el Excel oficial) y, el último, su descriptor `facturas-AAAA.json`
                        (`formato`, `anio`, `fichero`, `sha256`, `tamano`, `facturas`, `gastos`, `creado`). El año es el de
                        `issued_at` en Madrid, el mismo que numera la serie. Inmutable: con
                        el descriptor ya escrito no se vuelve a generar. Audita `invoice_archive_created`; un
                        fallo abre la alerta `invoice_archive_failed` y se reintenta al día siguiente. El host lo
                        sube a las copias externas con bloqueo (docs/COPIAS.md)
  libroregistro.ts      libro registro de facturas emitidas en CSV (`facturasDelLibro`, `libroRegistroCsv`),
                        común a `GET /accounting/export.csv` y al paquete anual de facturas
  recomendaciones.ts    invitaciones entre clientes: ajustes, código de cada cuenta, unión con el presupuesto, saldo
                        y descuento del invitado (`docs/RECOMENDACIONES.md`); esquema en `recomendacionesesquema.ts`
  premiosrecomendacion.ts cuándo se concede, se descarta o se anula el premio: al cobrar y en cada pasada del planificador
  librosregistro.ts     libros registro de emitidas y recibidas en el Excel oficial de la Agencia Tributaria,
                        con sus sumas y comprobaciones (§7.2.1). El fichero lo escribe `xlsx.ts`, sobre `zip.ts`
  plazosfiscales.ts     calendario fiscal con avisos en «Pendiente» (§7.2.1); fechas y tabla en
                        `plazosfiscalesesquema.ts`
  fechamadrid.ts        días, trimestres y años en `Europe/Madrid`, sea cual sea la zona del servidor
  saldofacturas.ts      lo que queda por cobrar y por devolver de cada factura, con sus rectificativas
  cuadro.ts             cuadro de mando de la portada del panel de Nubimio: reúne lo que ya calculan otros módulos
  gastos.ts             gastos y facturas recibidas con su justificante en PDF: apuntar, adjuntar, anular con
                        otra fila en negativo, buscar, CSV e importación de la hoja de Finanzas (§7.2.1; esquema
                        en `gastosesquema.ts`)
  archivocifrado.ts     PDF cifrados en `DATA_DIR` (AES-256-GCM, una clave `*.key` por archivo) y comprobación
                        de un PDF por su contenido; lo usan `documentos.ts` y `gastos.ts`
  disk.ts               uso de disco por servicio y del host
  purge.ts              borrado completo de proyectos y servicios (siempre con sus datos) y «Datos sin
                        proyecto»: regla de volúmenes huérfanos, listado y limpieza (§3.1)
  domains.ts            IP del servidor + verificación DNS de dominios (`clasificarDns`; distingue el proxy
                        de Cloudflare por sus rangos IPv4 publicados)
  dominioprincipal.ts   regla del dominio principal (`ordenarDominios`/`dominioPrincipal`): www primero,
                        el resto en su orden y el subdominio generado al final; y la pareja con o sin www
                        (`parejaWww`, `completarParejasWww`, `limpiarSinPareja`); sin dependencias (§5.5)
  cloudflare.ts         cliente mínimo de la API de Cloudflare (verificar token, zona de un nombre, leer
                        registros, crear uno, borrar uno concreto, quitar el proxy de uno y cambiar solo su
                        destino, `cambiarContenido`, para el cambio de IP tras restaurar las copias externas;
                        sin un método general para cambiar), portado del de Mailway
  cloudflareconfig.ts   token de Cloudflare del administrador en `settings` (`cloudflare.token`, nunca se
                        devuelve): probar, guardar, borrar y vista; la comparten Ajustes → Cloudflare y
                        `tools/cloudflare.ts`
  cloudflaredns.ts      DNS automático de los dominios nuevos de servicios, SOLO en peticiones de un
                        administrador: registro A hacia la IP del servidor sin pisar nada, reserva de
                        los nombres creados y su limpieza (§7.13)
  notify.ts             envío a Discord/Telegram/webhook y encargos en incidencias de GitHub
  alerts.ts             creación/resolución de alertas (con dedupe) + notificación
  alertasdestino.ts     la pantalla donde se arregla cada alerta: la usan Alertas, la campana y «Pendiente»
  alertasnombre.ts      el nombre de cada tipo de alerta, para Alertas y para el panel de Nubimio
  incidenciascorreo.ts  las incidencias abiertas de Mailway, como alertas de aquí; las lee cada dos minutos
  metrics.ts            deltas de red por réplica + agrupado del histórico de consumo
  monitor.ts            bucle 30 s: caídas, bucles de reinicio, CPU/RAM (`sostenido.ts`), uptime, disco, histórico
  scheduler.ts          bucle 10 min: backups programados de BBDD + snapshot diario del panel + renovación de
                        las contraseñas de aplicación invalidadas por Mailway (`mailwayrenovacion.ts`) + aviso
                        de copias externas atrasadas o fallidas (`copiasexternas.ts`) + paquete anual de
                        facturas (`paquetefacturas.ts`)
  espera.ts             servidor en espera: la marca y las rutas que se admiten mientras está puesta (§9.3)
  esperavigia.ts        qué servidor atiende el nombre del panel; `siActivo` y `cuandoActivo`, por donde pasa
                        todo trabajo programado que sale del servidor (§9.3)
  autodeploy.ts         bucle ~1 min: sondea la cabeza de la rama (API con ETag, o git ls-remote) y despliega si cambió;
                        línea base y última comprobación persistidas (`autodeploy_state`)
  tls.ts                TLS efectivo: ajuste del panel + correo de Let's Encrypt REAL de Traefik (docker inspect);
                        y la versión de Traefik (`traefikAlMenos`), de la misma lectura
  paneldomain.ts        dominios del panel (`SKYWAY_DOMAIN`, `SKYWAY_DOMAIN_EXTRA`) y routers de los adicionales
  redesborde.ts         redes de borde (§2): una por proyecto con solo Traefik y sus servicios con dominio,
                        proyectos de plataforma, subredes, conexión de Traefik y conciliador
  aislamientored.ts     estado del aislamiento de red, alerta de servicios sin aislar y «Aislar ahora»
                        (vuelve a desplegar cada servicio pendiente con la imagen en marcha)
  datamigrate.ts        copia de datos desde una base externa (Railway) a una gestionada, con log en vivo
  events.ts             bus en memoria: logs de despliegue y feed de despliegues del proyecto (SSE)
  sse.ts                utilidad Server-Sent Events
  docker/
    client.ts           instancia dockerode + ping cacheado
    networks.ts         red de plataforma (`skyway-edge`), red privada y nombre de la red de borde de cada proyecto
    containers.ts       crear/arrancar/parar (parada limpia: `pararConGracia`), stats, logs, exec, réplicas, labels
    resources.ts        listar volúmenes y quién los monta; borrar volumen, red e imagen informando
                        del error (409 si están en uso) en vez de callarlo
    sampler.ts          muestreador único de Docker: una foto compartida (bajo demanda, con
                        coalescencia) que consumen panel, streams, monitor y vistas de estado
  deploy/
    builder.ts          clone (git) + build (Dockerfile, Nixpacks o web estática), enmascara secretos
    deployer.ts         orquestador: build → intercambio (sin corte o una sola copia) → validación → rollback;
                        identidad por copia y limpieza de restos de intercambios
    estrategia.ts       estrategia de despliegue («Una sola copia» / «Sin corte»), gracia de parada y comando al parar
    queue.ts            cola serializada por servicio + semáforo de builds
    stackdeploy.ts      despliegue por etapas de una pila: espera de arranque + SQL de inicialización
    railwayconfig.ts    lectura de railway.json / railway.toml (config-as-code)
    diagnose.ts         diagnóstico de fallos (lee las últimas líneas del contenedor fallido) y explicación de códigos de salida
    arreglos.ts         arreglos aplicables a un despliegue fallido (contraseña de la base, volumen, puerto, versión de Node, rama)
    explicacionia.ts    explicación del fallo con IA (Gemini, por defecto gemini-4-hydrogen), con los secretos tachados
    envimport.ts        detección e importación del .env / .env.example del repo (con validación)
  help/                 ayuda para clientes: FAQ (faq.ts), reglas sobre logs de la app (runtime.ts)
                        y asistente determinista + detección de errores por servicio (assistant.ts)
  github/client.ts      API de GitHub: validar tokens, listar repos y ramas, cabeza de rama con ETag, leer un fichero del repo
  github/app.ts         GitHub App: alta por manifiesto, tokens de instalación, repos por instalación
  github/resolve.ts     con qué credencial se clona cada servicio (App → conector → token global)
  railway/client.ts     cliente GraphQL de Railway (solo en memoria)
  railway/importer.ts   análisis y ejecución de la importación desde Railway
  quotes.ts             presupuestos: numeración, versiones, totales, enlace público, aceptación, facturas y PDF (§6.2)
  confirmaciones.ts     lo que falta tras aceptar un presupuesto (factura, confirmación y aviso): se repite hasta terminar (§6.2)
  correoaceptacion.ts   confirmación de un presupuesto aceptado en un solo correo: PDF, versiones legales, pago, factura y acceso (§6.2)
  requests.ts           solicitudes de todos los canales: web, Área, Nubi, WhatsApp y panel (§6.2)
  cierresolicitud.ts    correo al cliente cuando su solicitud está hecha
  avisospropios.ts      reconoce los avisos internos de Skyway que llegan a un buzón que él mismo lee
  correoagentes.ts      lectura de los buzones propios por los agentes: avisos sin accesos y copias sin datos personales
  textocorreo.ts        texto visible de un correo, y lo que se tapa antes de entregarlo
  avisoseguro.ts        avisos a la administración que se repiten hasta que salen: solicitudes, respuestas por correo y los de `notifyAdmin`
  avisosporenviar.ts    los avisos de `notifyAdmin` cuyo correo aún no ha salido (esquema en `avisosporenviaresquema.ts`)
  brandmail.ts          correos de marca al cliente y avisos internos del negocio (`esAvisoInterno`)
  clientaccounts.ts     cuenta de cliente con su propietario y su bienvenida (alta en un paso y aceptación)
  portalauth.ts         claves `skp_` de la web pública: solo abren `/api/portal/*` (§6.3)
  portalaccess.ts       acceso del cliente al Área de clientes con enlace de un solo uso (§6.3)
  portalai.ts           consumo de IA que ve el cliente: siempre precio de venta, nunca coste
  sso.ts                salto al panel de Skyway con un ticket de un solo uso; nunca para la administración (§6.3)
  cuentanubimio.ts      cuenta Nubimio: la sesión del panel abre también el correo (Mailway) y Skyway se da a
                        conocer a Mailway (§6.9)
  gestionauth.ts        claves de gestión `skg_` del panel de Nubimio (el panel de la web pública): lista cerrada de
                        rutas, sesión del panel de una persona administradora en cada petición y acceso de un solo uso (§6.9.1)
  enviosgestion.ts      un formulario del panel de Nubimio vale una sola vez (§6.9.1; esquema en `enviosgestionesquema.ts`)
  proxyconfianza.ts     de qué proxies se acepta la IP del cliente (loopback y `skyway-traefik`)
  aiusage.ts            consumo de IA por modelo y líneas de cobro por coste más margen (§7.2.3)
  anthropicprices.ts    tarifa de Anthropic: lectura de su página de precios, catálogo interno de reserva y
                        escritura de cada fila con su tarifa de origen (§7.2.3)
  projectai.ts          IA del proyecto: la clave `skai_` del proyecto, su secreto cifrado con `ai-keys.key`,
                        las variables que reciben sus servicios y su consumo (§7.2.3, rutas en `routes/projectai.ts`)
  asistente.ts          asistente con IA de una web: conversaciones, máximo del mes, avisos y adicionales
                        (docs/ASISTENTE.md; apagado de fábrica, esquema en `asistenteesquema.ts`)
  provision.ts          aprovisionamiento (§6.4): qué activa cada producto del catálogo al iniciarse el servicio de un
                        presupuesto aceptado, tabla de trabajos `provision_jobs`, ejecución en fila, reintentos del
                        correo y aviso «Tus servicios están activos»
  mailwayplanes.ts      planes de correo de Mailway con plazo propio (`listMailPlansWithin`), cambio de plan de un
                        cliente (`setClientPlan`), para el aprovisionamiento y «Lanzar cliente», y sus buzones contratados
  buzonescontratados.ts cuántos buzones paga cada cuenta, su envío a Mailway y el buzón adicional que le corresponde
                        (§6.6; esquema en `buzonescontratadosesquema.ts`)
  respuestamarca.ts     lo que se contesta desde el panel, siempre con la plantilla de Nubimio, y su vista previa (§6.9.2)
  respuestasolicitud.ts contestar por correo una solicitud (§6.9.1)
  correospreparados.ts  correos sueltos que se revisan en el panel y se envían una sola vez (§6.5; esquema en
                        `correospreparadosesquema.ts`)
  correo.ts             punto único de envío de correo (§6.5): `deliverMail` elige SMTP o Mailway (`/v1/send`), guarda
                        la clave de envío cifrada con `mail-secrets.key`, reintenta por SMTP si Mailway falla y
                        escribe `mail_log`
  correosdevueltos.ts   correos a clientes que vuelven sin entregar: qué envío era, y a «Pendiente» (§6.10)
  cuentacorreo.ts       correo de una cuenta de cliente (§6.6): vista, buzones, alias, contraseñas, suspensión y
                        enlace de configuración, con la pertenencia comprobada en cada operación; la comparten el
                        Área de clientes y la pestaña «Correo» del panel
  passwordlinks.ts      enlaces de un solo uso para crear o restablecer la contraseña del panel (§4, §6.6)
  recoverycodes.ts      códigos de recuperación de la cuenta: 8 de un solo uso, solo se guarda su hash (§4, §6.9)
  timeline.ts           línea de tiempo de una cuenta (§6.7): fuentes, textos para el cliente y lista blanca
  trasreinicio.ts       lo que cayó con un reinicio y Docker no vuelve a encender; Traefik, siempre en marcha (§9.4)
  visitas.ts            visitas de las webs a partir del registro de accesos de Traefik ([VISITAS.md](VISITAS.md));
                        `visitasregla.ts`, qué webs y qué rutas se miden; `visitasesquema.ts`, sus dos tablas
  listarobinson.ts      consulta a la Lista Robinson antes de escribir a un negocio (§6.9.2)
  resenasgoogle.ts      reseñas de Google en las webs ([RESENAS-GOOGLE.md](RESENAS-GOOGLE.md)); `enlacegoogle.ts`, el enlace
                        que pega el cliente
  medidor.ts            proceso aparte que recibe la analítica completa ([ANALITICA.md](ANALITICA.md)); `medicion/`, lo
                        que comparte con Skyway: permisos, recorridos, topes, zonas, consultas y rutas de Traefik
  servers.ts            registro de servidores, token cifrado con `servers.key` y comprobación cada 5 minutos (§6.8)
  pendientes.ts         «Pendiente»: la bandeja del propietario, de solo lectura y sin red (§6.10)
  resumendiario.ts      resumen diario por correo, alertas que se abren y se cierran solas y cierre de los avisos
                        de negocio ya atendidos; lo llama `scheduler.ts` cada 10 minutos (§6.10)
  vigiladominios.ts     vigilancia de los dominios de los servicios en marcha: DNS y certificado de cada nombre,
                        por lotes, con el último estado en `domain_watch`; lo que se estropea sale en «Pendiente» (§6.10)
  vigilaweb.ts          pide la portada de cada dominio vigilado a Traefik cada 10 minutos (§6.10)
  routes/               una ruta por área (ver §7 API). Nuevas: `launch.ts` (lanzar cliente, «qué tiene» la cuenta y
                        trabajos de aprovisionamiento), `portalservicios.ts` (catálogo y ampliaciones del Área de
                        clientes), `correo.ts` (`/api/mail/*`), `cuentacorreo.ts` (pestaña «Correo» de la cuenta),
                        `portalgestion.ts` (IA, correo y equipo desde el Área de clientes), `timeline.ts` y
                        `portalactividad.ts` (actividad de la cuenta), `servers.ts` (red de servidores),
                        `gestion.ts` (claves de gestión y rutas propias del panel de Nubimio, §6.9.1) y
                        `paginaerror.ts` (páginas de error de las webs alojadas, §2)
  tools/                herramientas de terminal del servidor, sin red ni sesión (ver §9):
    reset-password.ts   restablecer la contraseña de un usuario (último recurso)
    token.ts            crear (con caducidad) y revocar tokens de API; la usa el instalador de Mailway
    mailway.ts          conectar Mailway como Ajustes → Correo (Mailway), con el token `mwt_…` por la entrada estándar
    cloudflare.ts       guardar el token de Cloudflare del administrador como Ajustes → Cloudflare, por la entrada estándar
    aviso.ts            enviar un texto por los canales de alertas, como «Enviar notificación de prueba»; la usa `skyway update --auto`
    copias.ts           inventario para las copias externas y cambio de IP tras restaurar en otro servidor (`repuntar`);
                        la usa `scripts/copias/copias.sh`
    mudanza.ts          traslado a otro servidor por piezas (docs/MUDANZA.md); la usa `scripts/copias/mudanza.sh`
    direcciones.ts      las direcciones del servidor anterior y del nuevo, para `copias.ts` y `mudanza.ts`
    argumentos.ts       opciones `--clave valor`, mensajes de error y E/S comunes (inyectable en las pruebas)

web/src/
  main.tsx, App.tsx     arranque React + router
  api.ts                cliente fetch (/api, cookies same-origin) + EventSource
  types.ts              tipos del cliente (espejo de server/types)
  utils.ts              formateadores, etiquetas de estado/acción
  hooks.ts              useLocalStorage, useMediaQuery…
  pages/                Dashboard, Proyecto, Monitor, Sitios, Estado, Ajustes, Ayuda…
  components/           canvas de servicios, drawer con pestañas, gráficas
  components/GithubSource.tsx    selector unificado de cuenta de GitHub (App + tokens) y de repo
  components/GithubModal.tsx     conexiones de GitHub del proyecto
  components/GithubAppPanel.tsx  alta y gestión de la GitHub App (Ajustes)
  components/DeployBadge.tsx     señales de «hay una versión saliendo» (cinta y franja)
  components/DataMigrationModal.tsx  copia de datos desde una base externa
  components/MailModal.tsx       correo del proyecto (Mailway): activación, dominios, buzones, conectar servicios
  components/correo/             cada pestaña de `MailModal.tsx`, el webmail y los registros en Cloudflare
  components/MailwaySettings.tsx conexión con Mailway (Ajustes → Correo (Mailway))
  components/CloudflareSettings.tsx  token de Cloudflare del administrador (Ajustes → Cloudflare)
  conexiones.ts, pages/Conexiones.tsx  «Conexiones» (`/connections`, §6.10.1)
  components/ajustes/            pestañas de «Ajustes» y «Área de clientes», y las secciones «Sistema», «Copias de seguridad del panel» y «Cuentas de GitHub de los clientes»
  components/useAncla.ts         lleva a la sección de un enlace (`/settings#correo`) aunque la pantalla aún se esté cargando
  components/AislamientoRed.tsx  Ajustes → Aislamiento de red: interruptor, servicios pendientes y proyectos de plataforma
  components/CopiasExternas.tsx  copias externas en S3: estado, copias, kit y órdenes para restaurar (Ajustes)
  components/DnsAutoResult.tsx   avisos y chips del DNS automático en Cloudflare (servicios, pilas, correo)
  cambioDominio.ts               tipos y llamadas del asistente «Cambiar de dominio»
  components/cambio-dominio/     asistente «Cambiar de dominio» (Qué cambia, Preparar, En transición, Terminado)
  components/tabs/      Despliegues, Consultas, Variables, Backups, Archivos,
                        Métricas, Logs, Ajustes del servicio y Web (contenido de una web estática)
  webEstatica.ts                 webs estáticas en el panel: qué servicio lo es y subida de archivos (arrastre, carpetas, ZIP)
  components/web-estatica/       alta de una web estática, zona de subida, opciones de la web y credenciales
  negocio.ts                     tipos, etiquetas y formatos de presupuestos, solicitudes y Área de clientes
  pages/Presupuestos.tsx…        presupuestos (`/quotes`), su editor y su ficha; solicitudes (`/requests`);
                                 Área de clientes (`/client-area`) y entrada con ticket (`/acceso`)
  components/negocio/            alta de cliente en un paso, totales y filas de presupuesto
  components/ai/, pages/AiUsage.tsx  consumo de IA por modelo, IA de cada cuenta y proveedores
  hosting/                       «Skyway Web» (`/web`): panel sencillo de las webs estáticas, con su marco, su entrada
                                 y sus estilos propios (`hosting.css`, clases `mw-`); ver §5.8
  pages/Lanzar.tsx, Red.tsx, CrearContrasena.tsx  «Lanzar cliente» (`/launch`), «Red» (`/network`) y la página pública
                                 `/crear-contrasena` (enlaces de contraseña); Ajustes → «Correo saliente» (`/settings#correo`)

scripts/
  skyway                CLI de la terminal (§9.1); «skyway copias …» delega en copias/copias.sh
  copias/               copias externas en S3 (docs/COPIAS.md): copias.sh (orquestador), restaurar.sh
                        (servidor nuevo), kit/ (descodificadores y LEEME del kit), prueba-real.sh y
                        prueba-servidor-nuevo.sh (restauración completa con Skyway y Mailway de verdad)
```

---

## 2. Arquitectura en ejecución

- **Servidor**: Node 22+/TypeScript/Fastify. Estado en SQLite (`/data/skyway.db`,
  modo WAL). Habla con Docker por `dockerode` + CLI (`docker build/pull`, `git`,
  `nixpacks`).
- **Web**: React + Vite + Tailwind. El servidor sirve la web compilada en
  producción (`web/dist`) con fallback SPA. Logs y métricas por SSE.
- **Docker**: Skyway monta `/var/run/docker.sock` y orquesta los contenedores de
  las apps directamente sobre el Docker del host.
- **Redes Docker**:
  - `skyway-edge`: **red de plataforma**. En ella están el panel (`skyway`),
    Traefik, los contenedores de Mailway y los servicios con dominio de los
    proyectos de plataforma. Antes entraban todos los servicios con dominio;
    los que aún no se han pasado siguen en ella (ver «Redes de borde»).
  - `skyway_edge_<proyecto>`: **red de borde del proyecto**. Dentro solo están
    Traefik y los servicios con dominio de ese proyecto: es por donde Traefik
    les enruta el tráfico. El guion bajo no cabe en un slug, así que no choca
    con la red privada de ningún proyecto.
  - `skyway-<proyecto>`: red privada por proyecto; los servicios se resuelven
    entre sí por su *slug* (`postgres:5432`, `redis:6379`…). Cada servicio
    anuncia la suya en **Ajustes → Dirección interna**, con el puerto ya puesto.
    Ese nombre solo vale dentro del proyecto: desde otro, `postgres` es SU base
    de datos. Un servicio **compartido con otro proyecto** (§5.5) se conecta
    además a la red de ese proyecto con el nombre `<servicio>.<proyecto de
    origen>` (`postgresql.ebuttons:5432`), que no puede chocar con los de allí
    porque los slugs no llevan punto. El resto del proyecto sigue aislado.
- **Traefik** (en el `docker-compose`): enruta por dominio y emite TLS con
  Let's Encrypt. Se activa por *labels* que Skyway pone en cada contenedor. Con
  TLS configurado, el puerto 80 no sirve contenido: redirige a HTTPS con un 301.
  Cada contenedor dice por qué red se le alcanza (`traefik.docker.network`:
  la red de borde de su proyecto o `skyway-edge`); los que no la llevan (los de
  Mailway) van por `skyway-edge`, que es la del proveedor
  (`--providers.docker.network`). Dos opciones del `docker-compose.yml`
  acompañan a las redes de borde: `net.ipv4.ip_forward=0` (Traefik está en
  todas y no debe servir de puente entre ellas) y
  `--serversTransport.forwardingTimeouts.dialTimeout=2s` (conectar con una copia
  recién retirada falla a los 2 s, no a los 30 de fábrica, y la petición se
  reintenta en otra).
  - **Router con huella** (`traefikRouter` en `docker/containers.ts`): el router
    de un servicio se llama `skyway-<proyecto>-<servicio>-<huella>`, donde la
    huella son 8 caracteres del sha256 de sus hosts (en minúsculas, sin
    repetidos y ordenados) y, con las páginas de error activas, del nombre de
    su middleware de errores; la regla se escribe con ese mismo orden. El
    servicio de Traefik (`skyway-<proyecto>-<servicio>`, explícito en la
    etiqueta `service` del router) y los middlewares (`…-https`, `…-retry`)
    conservan el nombre base. Así, durante un relevo, dos versiones con los
    mismos hosts generan el mismo router (Traefik los fusiona) y dos con hosts
    distintos, routers distintos que conviven: con un nombre fijo, Traefik
    borraba el router definido dos veces de forma distinta y todos los nombres
    del servicio daban 404 mientras convivían las dos versiones.
  - **Proveedor HTTP** (`GET /api/traefik/mailway`, que Traefik lee cada 2 s):
    además de las rutas saneadas de Mailway y los routers de
    `SKYWAY_DOMAIN_EXTRA`, sirve lo propio del cambio de dominio
    (`redirecciones.ts`), sin desplegar nada: la **prepublicación** (el nombre
    nuevo hacia el servicio `@docker` del contenedor en marcha, solo cuando su
    DNS ya apunta aquí, para que el certificado exista antes de pasar) y las
    **redirecciones** del nombre viejo al nuevo (`redirectRegex` que conserva la
    ruta y la consulta; temporal, 302/307, hasta `permanent_from` = pasar + 7
    días, y permanente, 301/308, después, calculado en cada lectura). Todo con
    prioridad 1 y nombres `skyway-…` que Mailway no puede usar. Un nombre lo
    publica, por este orden, **el servicio que lo tenga en sus dominios** (sus
    etiquetas tienen la prioridad por defecto, siempre mayor), **la
    prepublicación** y, solo si no lo reclama ninguno de los dos, **la
    redirección**; un ciclo de redirecciones sin servir se rompe quitando la
    más antigua. Mientras dura un relevo «sin corte» sirve además la **ruta
    temporal** del servicio (`skyway-relevo-…`, con su propio servicio y
    prioridad 1 000 000, por encima de sus etiquetas; ver «Sin corte» en el
    pipeline de despliegue): son nombres que el servicio ya tiene, así que no
    le quita nada a la prepublicación, a las redirecciones ni a Mailway. Y,
    por debajo de todo, las **rutas de último recurso** de las páginas de
    error (ver «Páginas de error de las webs alojadas»).

### Páginas de error de las webs alojadas (`paginaerror.ts`, `paginaerrortraefik.ts`)

Cuando una web alojada no carga, quien la visita ve una página de Skyway con el
código del error («502_»), un título, una frase y, según el caso, «Volver a
intentarlo» y «Volver al inicio», en lugar del texto de Traefik («Bad Gateway»,
«404 page not found»). Es la misma página en todas las webs: neutra (sin
marca), en claro y en oscuro, sin JavaScript y autocontenida (la hoja y la
letra van dentro del HTML: no pide nada más a un servidor que puede estar
caído). A quien no pide HTML se le responde el título en JSON
(`{"error": "…"}`) o en texto. El código HTTP es siempre el del error.

| Qué pasa | Qué se ve | Quién lo pone |
| --- | --- | --- |
| El contenedor no contesta (caído, arrancando, puerto equivocado) | 502 «Error de conexión» o 504 «Tiempo de espera agotado» | las etiquetas del servicio |
| El dominio es de un servicio que no está en marcha (parado, sin desplegar, despliegue fallido), o del panel o de Mailway mientras se actualizan | 503 «Servicio no disponible» | el proveedor HTTP |
| El dominio no es de ningún servicio (también la IP del servidor) | 404 «Web no encontrada» | el proveedor HTTP |
| Una web estática: dirección que no existe, contraseña, método no admitido, fallo de nginx | 404, 401, 405 y 500 | la imagen de la web (§5.8) |

- **Contenedor que no contesta** (`erroresDeServicio`): las etiquetas de cada
  servicio llevan un middleware `errors` (`…-errores-<huella>`, por fuera del
  `…-retry`: la página sale cuando se han agotado los reintentos) y su propio
  servicio de Traefik hacia Skyway (`…-errores`, con
  `loadbalancer.server.url`). Solo cubre **502 y 504**: los errores que
  responde la propia aplicación (404, 500, 503…) pasan tal cual, con su cuerpo.
  Traefik no distingue un 502 suyo de uno que devuelva la aplicación: ese
  también sale con la página. Todo va en las etiquetas del contenedor: no
  depende de otro contenedor ni de otro proveedor, así que un fallo del
  proveedor HTTP no deja a ningún servicio sin router. No retiene las
  respuestas (SSE, descargas) ni estorba a los WebSocket.
- **Rutas de último recurso** (`configuracionDeErrores`, en el proveedor
  HTTP): `skyway-error-parada-<n>` (los dominios de todos los servicios, los
  del panel y los de Mailway, en reglas de 40 nombres, prioridad −1) y
  `skyway-error-sin-web`
  (``PathPrefix(`/`)``, prioridad −2), hacia `noop@internal` (que responde 418)
  con un middleware `errors` que convierte ese 418 en 503 o en 404
  (`statusRewrites`). Quedan por debajo de todo lo demás: etiquetas,
  prepublicación, redirecciones, Mailway y el reto de Let's Encrypt. Con TLS
  van también en `websecure`, con `tls: {}` y sin `certResolver`: no piden
  certificados, y un dominio ajeno que apunte al servidor se sirve con el
  certificado por defecto de Traefik.
- **Lo que recibe Skyway**: Traefik hace una petición `GET` nueva a
  `/api/public/error/<código>`, `/sin-web` o `/parada` (§7.10) con una sola
  cabecera de la original, `Accept` (`errorRequestHeaders`). Ni el método, ni
  la ruta, ni el cuerpo, ni las cookies ni la autorización de la petición a la
  web del cliente llegan al panel. La respuesta no depende de quién pregunta;
  no lleva HSTS (se ve en el dominio del cliente) y sí su propia política de
  contenido (`CSP_PAGINA_ERROR`, con la huella de la hoja), `no-store` y
  `X-Robots-Tag: noindex`.
- **Versión de Traefik**: `errorRequestHeaders` existe desde Traefik 3.7.0, y
  una opción que Traefik no conoce le hace descartar **todas** las etiquetas
  del contenedor que la lleva (la web dejaría de servirse) o toda la
  configuración del proveedor HTTP. Por eso las páginas solo se activan si
  Skyway sabe que Traefik es 3.7.0 o posterior (`traefikAlMenos` en `tls.ts`:
  la etiqueta `org.opencontainers.image.version` del contenedor o la etiqueta
  de su imagen, leídas en el mismo `docker inspect` que el correo de Let's
  Encrypt); si no lo sabe, todo queda como antes. Si Docker deja de contestar
  un momento vale la última versión leída. `SKYWAY_ERROR_PAGES=off` las
  desactiva (§8).
- **Al actualizar Skyway**: las etiquetas se ponen al crear el contenedor, así
  que cada servicio estrena su página de 502 y 504 en su siguiente despliegue;
  las rutas de último recurso valen desde el primer momento. El nombre del
  router lleva en su huella el del middleware de errores, y este la de su
  definición: la copia anterior y la nueva de un relevo nunca definen el mismo
  router de forma distinta (Traefik lo borraría). La ruta temporal del relevo
  copia el middleware como los demás (`…@docker`).
- **Si Skyway no responde**: las webs se siguen sirviendo igual; el error sale
  con su código y el texto de Traefik.
- **Mientras se actualiza el propio Skyway** (o Mailway), su dominio responde
  503, nunca 404: la web de Nubimio, la captación y el bot de WhatsApp leen un
  404 como «eso no existe» y se lo dirían así al cliente. Por el mismo motivo,
  un 404 de Traefik en la dirección pública de Mailway cuenta para Skyway como
  «no responde» (`parseResponse`, en `mailway.ts`).
- La letra (`paginaerrorletra.ts`) es Figtree recortada a los caracteres de
  los textos, con licencia SIL OFL 1.1. Una prueba comprueba que todos los
  textos caben en el recorte: al añadir un texto con un carácter nuevo hay que
  volver a generarla.

### Redes de borde: aislamiento entre proyectos (`redesborde.ts`, `aislamientored.ts`)

Docker no filtra el tráfico dentro de una red. Con todos los servicios con
dominio en `skyway-edge`, el contenedor de un cliente abría cualquier puerto de
los de otro cliente (no solo el que publica Traefik), el 4000 del panel y la
administración del motor de correo, sin pasar por Traefik. Ahora cada proyecto
tiene su red de borde y `skyway-edge` es solo de la plataforma.

- **Al desplegar** (`deployContainer` → `prepararRedDeBorde`): si el servicio
  tiene dominios, Skyway crea la red de borde del proyecto si falta, conecta
  Traefik a ella y arranca el contenedor en su red privada y en la de borde,
  con `traefik.docker.network=<red de borde>`. Un servicio sin dominio no entra
  en ninguna red de borde. Si la red no se puede preparar (Docker sin subredes
  libres, un error al conectar a Traefik), el servicio se publica en
  `skyway-edge` con un aviso en el registro y la alerta `red_borde` («Proyecto
  sin red de borde propia»): un despliegue no deja un dominio sin servicio por
  esto, y el siguiente lo reintenta.
- **Subredes**: Docker reparte de fábrica un /16 o un /20 por red y solo tiene
  unas 30, así que Skyway pide subredes pequeñas: /25 para cada red de borde
  (`SKYWAY_EDGE_SUBNET_BITS`, de 22 a 28) y /23 para la red privada de cada
  proyecto (`SKYWAY_PROJECT_SUBNET_BITS`, de 20 a 28; 509 contenedores). El
  bloque sale de un trozo que Docker ha dado por libre: Skyway se lo pide con
  una red de un momento (`skyway_edge__sonda_…`), lo anota en la etiqueta
  `skyway.edge.pool` y reparte el resto del trozo entre las redes siguientes
  (`docker/subredes.ts`). Así no pisa otra red ni una ruta del servidor (una
  VPN, la red privada del proveedor). Si no puede, deja que Docker elija la
  subred entera. Las redes creadas antes conservan la suya.
- **Redes de ampliación**: en una red /25 caben Traefik y 124 contenedores. Con
  una red de borde llena (quedan menos de cuatro direcciones), el siguiente
  despliegue usa otra, `skyway_edge_<slug>__2`, `__3`… (hasta 16). Los
  contenedores en marcha no se mueven, Traefik se conecta a todas y al eliminar
  el proyecto se retiran todas. Las redes llevan `skyway.edge=true` y
  `skyway.project=<id>`.
- **Proyectos de plataforma** (`motivoDePlataforma`): se quedan en
  `skyway-edge`, con el panel, Traefik y el motor de correo. Lo son, por este
  orden: el proyecto donde corre el panel de Mailway conectado en Ajustes →
  Correo (`mailway`); los que un administrador marca en Ajustes → Aislamiento
  de red (`elegido`, ajuste `red.plataforma`); y, **solo si no es de una cuenta
  de cliente**, el que tiene un servicio con una variable que apunta a un
  contenedor de Mailway (`usa_mailway`: `http://mailway-mail:8080`, que es como
  el panel de Mailway llega a su motor y solo resuelve en `skyway-edge`). Lo
  último cubre un Mailway desplegado en Skyway sin conectar; un cliente que
  escriba esa dirección en una variable no sale del aislamiento. Al marcar un
  proyecto, el conciliador conecta sus copias publicadas a `skyway-edge` en
  caliente, sin recrearlas; al desmarcarlo quedan pendientes de volver a su red.
- **Conciliador** (`conciliarRedesDeBorde`): el contenedor de Traefik es de
  docker-compose, y al recrearlo (una versión nueva, `docker compose up`) nace
  solo en `skyway-edge`. El conciliador lo vuelve a conectar a todas las redes
  de borde al arrancar el panel, cuando Docker avisa de que Traefik ha
  arrancado (décimas de segundo) y cada minuto; `skyway update` hace lo mismo
  desde el servidor, sin depender del panel (§9.1). También conecta a
  `skyway-edge` las copias publicadas de los proyectos de plataforma y retira
  las redes de borde huérfanas (proyecto borrado, más de 10 minutos y solo
  Traefik dentro). `POST /api/system/red/conciliar` lo lanza a mano.
- **Servicios ya desplegados**: un contenedor en marcha no cambia de red de
  borde, porque la lleva en una etiqueta y las etiquetas no se cambian; quitarle
  la red en caliente deja a Traefik sin camino hasta él. Por eso actualizar
  Skyway no toca nada: cada servicio sigue en `skyway-edge`, respondiendo igual,
  y pasa a la red de su proyecto **en su siguiente despliegue**. Es *pendiente*
  (`copiaPendiente`) la copia en marcha que cambiaría de red al desplegar: con
  el aislamiento activo, la que sigue en `skyway-edge` sin ser de plataforma.
  Mientras quede alguna, la alerta `red_borde_sin_aislar` («N servicios siguen
  en la red compartida»; se revisa al arrancar y cada 10 minutos, y se cierra
  sola) lo avisa.
- **«Aislar ahora»** (Ajustes → Aislamiento de red; `aplicarAislamiento`):
  vuelve a desplegar cada servicio pendiente y en marcha, **de uno en uno**, con
  el disparador `red-de-borde` («cambio de red»): no compila ni descarga
  código, usa la imagen que tiene en marcha y sigue la estrategia del servicio
  (relevo sin corte en una web). Un servicio de repositorio o una web subida
  cuya imagen ya no está en el servidor se omite: no se vuelve a construir
  (saldría el código de la cabeza de la rama, que nadie ha pedido) y cambia de
  red en su próximo despliegue. También se omite el que tiene un despliegue en
  curso. Los servicios **detenidos** se cuentan aparte: conservan su contenedor
  y, al iniciarlos, vuelven a `skyway-edge` como pendientes. Repetir la acción
  sin pendientes no hace nada (200 con `total: 0`), y la tarjeta permite pasar
  un solo servicio. El avance se lee en `GET /api/system/red` (`migracion`).
- **Vuelta atrás**: el interruptor «Una sola red por proyecto» (ajuste
  `red.aislamiento`; activo salvo `off`) no toca ningún contenedor. Apagado,
  los despliegues vuelven a `skyway-edge` y los servicios aislados pasan a ser
  los pendientes: «Volver a la red compartida» los devuelve con el mismo
  mecanismo. Cambiar el interruptor o la lista de proyectos de plataforma exige
  sesión de navegador y queda en la auditoría (`network_isolation_changed`,
  `network_platform_projects_changed`, `network_isolation_applied`).
- **Nombres**: `edge` es un slug de proyecto reservado (`PROJECT_SLUGS_RESERVADOS`;
  el proyecto «Edge» nace como `edge-2`), porque su red privada se llamaría
  `skyway-edge`.
- **Descartado**, tras probarlo con Docker real: `enable_icc=false` en
  `skyway-edge` corta también a Traefik (es un contenedor más de la red), al
  panel y a Mailway, y solo se puede fijar al crear la red; conectar Traefik a
  la red privada de cada proyecto le dejaría resolver los alias que eligen los
  clientes (un servicio llamado `skyway` respondería al nombre con el que
  Traefik lee su configuración).

**Prueba real con Docker y Traefik** (`scripts/prueba-real-redes.mjs`, §9).
Arranca un Skyway propio, el contenedor `skyway`, Traefik con las opciones del
`docker-compose.yml` y dos contenedores que hacen de Mailway, y crea proyectos
de dos clientes. Comprueba el agujero antes del cambio (A abre los puertos de
B, `http://skyway:4000` y `mailway-mail:8080`); que activar el aislamiento no
toca ningún contenedor; «Aislar ahora» con 10 peticiones por segundo a cada
dominio; que después A no abre ningún puerto de B, del panel ni de Mailway (por
nombre y por IP, en todas sus redes) y Traefik sirve todos los dominios; los
servicios compartidos, la base de datos del proyecto, el webmail y el panel de
Mailway; las subredes; marcar y desmarcar un proyecto de plataforma; un
servicio detenido; que repetir no hace nada; Traefik recreado con el panel en
marcha y parado; la vuelta atrás y otra vez adelante; el borrado de un
proyecto; y el relevo sin corte con dos réplicas, con una réplica que sobra y
con un cambio de dominios. En todos los relevos, ni una petición perdida ni de
más de 1 s (`PETICIONES_POR_SEGUNDO=50` lo repite con cinco veces más tráfico).
Se niega a arrancar si ya existen los contenedores `skyway`,
`skyway-traefik`, `mailway-mail` o `mailway-webmail`: no es para un servidor en
producción.
Última ejecución: 102 de 102 comprobaciones. Con 10 peticiones por segundo a
cada dominio durante todos los cambios de red y todos los relevos: 9698
peticiones, ninguna perdida y ninguna de más de 1 s. Con 50 por segundo:
50 588, ninguna perdida y ninguna de más de 1 s (la más lenta, 28 ms). Antes
de la ruta temporal (ver «Sin corte» en el pipeline de despliegue), cada relevo
dejaba una o dos peticiones servidas en 2 o 4 s y, a veces, una perdida.

### Muestreo de Docker (docker/sampler.ts)

Todo lo que necesita saber el estado real de los contenedores —la ficha del
proyecto, la del servicio, el stream de métricas de cada pestaña, el monitor, la
vista de Monitor, la página de estado y la de webs— lee de **una sola foto
compartida**, no pregunta a Docker por su cuenta. Importa porque el socket de
Docker atiende en serie: con varios consumidores preguntando en paralelo se
convertía en el cuello de botella y el panel se movía a tirones.

- **Bajo demanda**: no hay temporizador de fondo. Cada consumidor dice cuánta
  antigüedad tolera (2 s el stream de métricas, 4 s las fichas, 5 s las vistas
  de conjunto, 15 s el monitor) y si la foto vigente sirve, se la lleva sin
  tocar Docker.
- **El consumo es opcional** (`{ stats: true }`). Solo lo piden los tres que
  lo miran: el stream de métricas, la vista de Monitor y el vigilante de fondo.
  Las fichas de proyecto y servicio, Sitios y la página de estado solo enseñan
  estados. Hay dos cachés, porque una foto con consumo vale para todo pero una
  sin consumo no vale a quien lo necesita.
- **`stats` en modo `one-shot`** (`docker/cpu.ts`). Sin él, el daemon toma dos
  muestras separadas un segundo para poder calcular la CPU, y ese segundo por
  contenedor era lo que hacía lento cada muestreo (treinta contenedores, unos
  cuatro segundos con ocho consultas a la vez). Con `one-shot` contesta al
  instante con una sola muestra y el porcentaje se calcula restando la lectura
  anterior del mismo contenedor (misma fórmula que `docker stats`, sobre el
  intervalo real entre muestreos). La primera lectura de cada contenedor —y la
  de uno recreado o con los contadores a cero— sigue pidiendo las dos muestras,
  para dar un valor correcto desde el principio.
- **Nunca bloquea con la caché caliente**: si la foto está pasada pero sirve, se
  entrega al instante y el muestreo se lanza por detrás. Solo se espera en el
  arranque en frío y justo después de una acción que invalidó la foto, que es
  cuando el usuario sí quiere el estado recién mirado.
- **Con coalescencia**: las peticiones que llegan mientras hay un muestreo en
  marcha se enganchan a él. Da igual cuántas pestañas haya abiertas.
- **Invalidación explícita**: desplegar, arrancar, parar, reiniciar o borrar
  descarta la foto para que el cambio se vea en la lectura siguiente y no al
  caducar. Con un servicio concreto solo se vuelve a mirar ese servicio y se
  parchea en la foto; un muestreo que arrancó antes de la invalidación se
  guarda igual y ese servicio se repara otra vez por si trajo el estado
  anterior (antes se tiraba la foto entera y, en una racha de despliegues, el
  panel se quedaba sin foto fresca mientras Docker muestreaba sin parar).
- **Un fallo de Docker no es un cambio de estado**: si el daemon no responde por
  una réplica, se marca inalcanzable y el monitor salta ese ciclo en vez de
  disparar una alerta de caída falsa.
- **Con tope de tiempo**: el cliente de Docker se construye sin `timeout` y una
  llamada al socket puede no volver nunca. Cada consulta tiene 8 s y el muestreo
  entero 20 s; al vencer se devuelve una foto vacía marcada como «Docker no
  disponible». Es lo que impide que un solo cuelgue —de un contenedor de un
  proyecto— deje sin panel a todos los demás de forma permanente.
- **Una foto sin datos no se guarda**: si el daemon no respondía, la foto no se
  cachea, para que la lectura siguiente vuelva a intentarlo en cuanto se
  recupere en vez de esperar a que caduque.
- **Una sola verdad por respuesta**: quien pinta varios servicios pide la foto
  una vez y saca de ella tanto los estados como el indicador de «Docker
  disponible». Preguntarlo por separado daba respuestas que se contradecían.

La foto se fecha **al empezar** a muestrear, no al terminar: un muestreo tarda
lo suyo y, fechándolo al final, se serviría como recién hecho y quien pide datos
cada 2,5 s recibiría dos veces la misma lectura.

El stream de métricas, además, **no solapa ciclos**: si uno tarda más que el
intervalo, el siguiente se descarta en lugar de apilarse encima.

### Apagado ordenado (index.ts)

`SIGTERM`/`SIGINT` cierran en orden: primero los streams SSE —que por definición
no terminan solos y dejarían a `fastify.close()` esperando—, luego las
peticiones en vuelo y por último la base de datos, cuyo cierre hace el
*checkpoint* final del WAL. Hay un margen de 10 s tras el cual se sale a la
fuerza. Un rechazo de promesa sin capturar se registra con su traza y el
servidor sigue en pie; una excepción sin capturar se registra como fatal y sale
con código 1, que es lo que permite a Docker levantarlo limpio.

### Pipeline de despliegue (deploy/deployer.ts)

1. `triggerDeploy(serviceId, trigger)` crea una fila `deployments` en estado
   `queued`, **la anuncia en el feed del proyecto** (ver más abajo) y la encola.
   La cola (`queue.ts`) **serializa por servicio** (un deploy a la vez por
   servicio) y limita los builds globales con un semáforo (`BUILD_CONCURRENCY`;
   por defecto, núcleos − 1 acotado a [2, 4]).
2. **Build/obtención de imagen**:
   - `database` → `docker pull` de la imagen de la plantilla. La **versión
     efectiva** (`cfg.version` o el default de la plantilla) decide a la vez el
     tag y la ruta de montaje del volumen: Postgres <18 monta
     `/var/lib/postgresql/data` y 18+ monta `/var/lib/postgresql` (la imagen
     oficial 18+ **se niega a arrancar** con la ruta antigua, aunque el volumen
     esté vacío). Antes de arrancar Postgres se inspecciona el volumen
     (best-effort, con busybox): si contiene datos de otra versión mayor u otro
     layout, el despliegue falla con el remedio concreto en vez de dejar el
     contenedor en bucle de reinicio. Además, en cada despliegue se completan
     las variables de conexión de la plantilla que falten (DATABASE_URL, host,
     credenciales…) sin tocar las existentes, de modo que la URL interna existe
     siempre aunque el servicio venga de una versión antigua o se borraran a
     mano.
   - `image` → `docker pull` de la imagen indicada.
   - `git` → **reutilización de imagen** primero: se consulta la cabeza de la
     rama por la API de GitHub y, si ese commit ya se construyó con éxito y con
     la misma huella de compilación (`build_key`: repo, rootDir, Dockerfile y
     build-args), se reutiliza su imagen sin clonar ni compilar. Es el caso
     normal al redesplegar por un cambio de variables. `force` en el endpoint de
     despliegue (botón «Reconstruir») lo salta.
     Si hay que construir: clone superficial (`--depth 1 --branch --no-tags`) +
     build con **Dockerfile** si existe (BuildKit, con `BUILDKIT_INLINE_CACHE` y
     `--cache-from` de la última imagen correcta; si el plugin buildx faltara,
     se degrada al builder clásico con un aviso en el log), o **Nixpacks** si no.
     La **config-as-code** del repo (`railway.json` / `railway.toml`, ver §5.3)
     manda sobre los ajustes del panel, igual que en Railway. El token para
     clonar se resuelve en `github/resolve.ts` (ver §5.4).
   - rollback → reutiliza una imagen ya construida (`image_tag`), si sigue viva,
     junto con la config-as-code del despliegue que la construyó. Si la imagen
     ya se purgó, `POST /deployments/:id/rollback` responde 409 `image_purged`
     sin crear despliegue ni alerta, y se puede **reconstruir ese commit**
     (`POST /services/:id/deploy {commit}`: clon superficial de la rama y
     `git fetch --depth 1 origin <sha>`, sin reutilizar imagen).
3. **Comando previo** (`deploy.preDeployCommand` de la config-as-code): se
   ejecuta con la imagen y las variables nuevas contra la red del proyecto,
   **antes** de tocar la versión en marcha. Es donde suelen ir las migraciones;
   si falla —o no termina en 30 minutos— el despliegue se aborta y lo que
   estaba sirviendo sigue igual. El comando viaja en una variable de entorno,
   nunca interpolado en el shell. Las variables con nombre reservado para la
   propia CLI de Docker (`PATH`, `HOME`, `LD_*`, `DOCKER_*`, `GIT_*`, `NODE_*`,
   `SSL_CERT_*`, `*_PROXY`…) se le pasan al contenedor como `--env CLAVE=VALOR`
   y nunca entran en el entorno del proceso `docker` (`deploy/predeployenv.ts`):
   con ellas en el entorno, quien edita variables elegía qué binario ejecuta
   Skyway con el socket de Docker en la mano.
4. **Despliegue del contenedor** (intercambio con validación):
   - **Estrategia** (`deploy/estrategia.ts`): antes de tocar la versión en
     marcha, el desplegador decide **una vez por despliegue** cómo sustituirla y
     lo escribe en el registro («Estrategia: una sola copia (sin dominio,
     healthcheck ni llamadas de otros servicios). Parada: SIGTERM y 30 s de
     gracia.», con «comando al parar,» delante del SIGTERM si lo hay). Hay dos:
     - **Sin corte** (`overlap`): la versión nueva arranca y se valida mientras la
       anterior sigue atendiendo; durante unos segundos hay dos copias. Es lo
       correcto para una web o una API.
     - **Una sola copia** (`recreate`): se detiene la versión anterior (con parada
       limpia) y después arranca la nueva; unos segundos sin servicio y nunca dos
       copias a la vez. Es lo que necesita un bot de polling (Telegram, Discord…:
       dos copias pidiendo actualizaciones reciben un 409) o un worker (dos copias
       procesarían el mismo trabajo).

     La elige `estrategiaDespliegue`, con estas reglas **en este orden**:
     1. base de datos → una sola copia (motivo `base_de_datos`, no elegible);
     2. volúmenes o puerto público → una sola copia (motivo `estado`, no
        elegible: dos procesos no pueden escribir el mismo volumen ni publicar el
        mismo puerto del host; gana a «sin corte» elegido);
     3. la elegida en Ajustes del servicio (`deployStrategy`, motivo `elegida`);
     4. automática: un **bot de Telegram o Discord sin dominio** (biblioteca
        detectada en el repositorio, `needs.bots`: telegraf, grammy,
        python-telegram-bot, aiogram, discord.js, discord.py…) → una sola copia
        (motivo `bot`), **aunque tenga healthcheck o lo llamen otros
        servicios**: con dos copias el bot falla él mismo durante el relevo
        (Telegram responde 409 a una de las dos y la copia nueva puede no pasar
        la validación; en Discord, las dos contestan a cada mensaje). Con dominio
        puede recibir webhooks y sigue la regla 5. Slack, Twilio, WhatsApp y
        Stripe reciben webhooks o solo envían: no cambian nada;
     5. automática: **sin dominio, sin ruta de healthcheck y sin que otro servicio
        del proyecto lo llame por la red interna** → una sola copia (motivo
        `sin_trafico`); si no, sin corte (motivo `con_trafico`). La ruta de
        healthcheck es la de Ajustes **o la del repositorio** (`railway.json` o
        `railway.toml`), que es la que valida el despliegue y manda sobre la de
        Ajustes: un healthcheck dice que el servicio atiende y que se quiere
        validar sin cortar. El desplegador usa la del commit que despliega; fuera
        de él (Ajustes, Reiniciar, el cambio de dominio) se usa la de la versión
        en marcha (`healthcheckDelRepositorio`: la del último despliegue correcto
        o la del que construyó su imagen), y la API la devuelve en
        `deploy.repoHealthcheckPath`.

     «Sin puerto» no sirve para reconocer un bot: un servicio de repositorio
     siempre tiene puerto interno (3000 por defecto). Por eso cuentan el
     healthcheck y las llamadas internas: una API interna que otro servicio llama
     con `${{api.INTERNAL_URL}}` no debe quedarse sin servicio en cada despliegue.
     Un servicio de imagen **sin puerto** no tiene router de Traefik ni sonda, así
     que un dominio o un healthcheck que conserve (los de un servicio importado
     de Railway sin puerto conocido) no cuentan.
     «Lo llama otro servicio» (`llamadoPorOtros`) mira lo que Skyway guarda: las
     variables compartidas del proyecto y, de los **demás** servicios, sus
     variables, sus build args y su comando de arranque. Cuenta una referencia
     `${{<nombre o slug>.INTERNAL_URL|INTERNAL_HOST|INTERNAL_PORT|RAILWAY_PRIVATE_DOMAIN}}`;
     la dirección escrita a mano `<slug>:<puerto>` o `<slug>.railway.internal`
     donde empieza una dirección (al principio del valor o tras `//`, `@`, `=`,
     un espacio, una coma, un punto y coma, comillas, un paréntesis o un
     corchete); la URL sin puerto `http://<slug>/…` o `http://<slug>` (un
     nombre sin puntos justo detrás de `//` solo puede ser un host interno); y
     el slug a secas en una variable cuyo nombre acaba en `HOST`,
     `HOSTNAME`, `DOMAIN`, `ADDR` o `ADDRESS` (`API_HOST=api`, que es como deja
     la importación de Railway un `${{api.RAILWAY_PRIVATE_DOMAIN}}`). Lo que solo
     se parece no cuenta: `https://api.example.com`, `scope=api:read`, un trozo
     de ruta como `https://x.com/v1/api:1234`, `http://apis/` o `${{api.PUBLIC_URL}}` (que entra
     por el dominio). Una variable compartida cuenta aunque solo la use el propio
     servicio: llega a todos y no se sabe quién la lee. **Una llamada escrita en
     el código o en un fichero de la imagen** (un `proxy_pass http://api:3000` en
     `nginx.conf`, una reescritura de Next.js) **no se detecta**: en ese caso,
     elige «Sin corte» en Ajustes del servicio. Los servicios sin dominio que ya
     existían pasan a «una sola copia» en su siguiente despliegue; Ajustes enseña
     la estrategia efectiva y su motivo, y todo se puede elegir salvo las reglas
     1 y 2. Para que ese cambio no se note solo después del corte, al arrancar
     por primera vez esta versión Skyway crea **una vez** (ajuste
     `avisoEstrategiaUnaSolaCopia`) una alerta en el panel, sin canales externos,
     por cada servicio ya desplegado al que la regla automática da «una sola
     copia» (tipo `estrategia_una_sola_copia`: ««bot» se desplegará con una sola
     copia», con cómo volver a «Sin corte» y la gracia nueva). Un despliegue
     correcto no la resuelve.

     La estrategia se aplica en `deployContainer`, por el que pasan **todos** los
     despliegues: push y sondeo, despliegue manual, volver atrás, reintento tras
     un reinicio, «Desplegar todos», la pestaña Correo, el plan de integraciones,
     la renovación de credenciales, las pilas, la importación de Railway y cada
     paso del cambio de dominio (pasar, volver, cancelar y dar de baja). El
     comando previo (punto 3) se ejecuta antes de parar nada: es una orden
     puntual, no una copia del servicio.
   - **Validación**: healthcheck HTTP 2xx si hay ruta de healthcheck; si no, y
     el servicio recibe tráfico (dominio o puerto público), una **sonda TCP** a
     su puerto interno (`nc -z` desde el contenedor auxiliar `busybox`, mismo
     plazo) más el periodo de gracia; sin tráfico (un worker), solo el periodo
     de gracia de 5 s. Antes bastaba con que el proceso siguiera vivo, y una app
     que escuchaba en otro puerto se daba por buena con el dominio en 502. Si el
     repositorio declara una política de reinicio que reintenta
     (`restartPolicyType`), una caída al arrancar no es un fallo en ninguno de
     los tres casos: se espera a que Docker la reinicie (hasta 90 s), salvo que
     sea definitiva (`on-failure` con código 0 o con los reintentos agotados).
   - **Sin corte**: se arranca la versión nueva en paralelo como copia de
     validación (`--next`, sin tráfico y con `SKYWAY_VALIDATION=1`), se
     **valida** y se detiene con parada limpia (antes se borraba con SIGKILL),
     con una gracia corta: la del servicio hasta 10 s como mucho
     (`GRACIA_VALIDACION_MAXIMA`), porque nunca ha atendido. Se retira **antes**
     del relevo, mientras la versión anterior sigue en servicio: así nunca hay
     tres copias a la vez (antes se paraba en segundo plano con la gracia
     completa, y convivía con la anterior y la nueva: el triple de memoria y
     hasta 30 s más de despliegue). Después de validar se
     intercambia réplica a réplica (rolling update). La
     versión anterior de cada réplica **no se retira hasta que la copia nueva
     atiende**: la misma sonda contra su nombre de contenedor en la red del
     proyecto o, si la imagen declara `HEALTHCHECK`, hasta que Docker la marca
     `healthy` (Traefik no le envía tráfico antes). Esa espera dura lo que
     Docker puede tardar en decidir con el `HEALTHCHECK` de la imagen
     (`start_period + (interval + timeout) × retries`) si es mayor que el plazo
     del healthcheck del servicio: el primer chequeo no llega hasta pasado el
     `interval`. Las etiquetas de Traefik llevan un middleware `retry` (3
     intentos): mientras la copia nueva arranca, una conexión rechazada se
     reintenta y el balanceo la lleva a la anterior. En un servicio con
     dominio, la copia anterior **deja de recibir peticiones antes de pararse**
     (`relevotraefik.ts`). Traefik solo quita una copia de su balanceo cuando
     Docker avisa de que ha muerto, y Docker le quita la red unos 100 ms antes
     de avisar: la petición que salía hacia ella en ese hueco agotaba el
     `dialTimeout` de Traefik (2 s) y se reintentaba. Con etiquetas no tiene
     arreglo (las de un contenedor en marcha no se cambian), así que, con la
     copia nueva ya atendiendo, Skyway publica por el proveedor HTTP una **ruta
     temporal**: un gemelo de cada router de las etiquetas (`skyway-relevo-…`:
     la misma regla, punto de entrada, TLS y middlewares `…@docker`, con
     prioridad 1 000 000) hacia un servicio con **solo las copias que se
     quedan**, por su IP en su red de borde. Espera a que Traefik la haya leído
     (lo sabe porque es Skyway quien se la sirve: cada cambio sube una
     generación y la respuesta anota la que se lleva) y aplicado (1 s de margen,
     más lo que le quede de su espera entre dos cambios de un proveedor,
     `providersThrottleDuration`), para la copia, espera 4,5 s a que Traefik la
     quite del balanceo de las etiquetas (`SKYWAY_RELEVO_TRAEFIK_MS`) y retira
     la ruta. Lo mismo con cada réplica de una actualización rodante (reparte
     entre las nuevas y las que aún no se han relevado), con una réplica
     sobrante y con la copia nueva que falla al arrancar, que también estaba en
     el balanceo. La ruta solo vive en memoria y mientras dura el despliegue: se
     retira aunque el relevo falle o se cancele, deja de servirse si su
     despliegue ya no está en marcha y, tras un reinicio de Skyway, la primera
     lectura de Traefik ya no la trae (la limpieza de intercambios cortados
     espera a esa lectura; al apagarse, Skyway la retira y espera hasta 2,5 s a
     que Traefik lo lea, porque mientras Skyway no contesta Traefik se queda con
     lo último que leyó). Como la ruta la puede pedir también un contenedor de
     la red de plataforma, solo cuenta como leída por Traefik la petición que
     llega desde una de sus direcciones (`proxyconfianza.ts`); si ninguna se
     reconoce, cuentan todas. Solo copia los nombres que el servicio tiene ahora
     (uno que ha dejado puede ser ya de otro; uno prepublicado por un cambio de
     dominio aún no es suyo y sigue por su router de prioridad 1) y solo routers
     como los que escribe Skyway, y deja fuera la réplica que Docker no da por
     sana (`HEALTHCHECK`), como hace Traefik. Si no puede (Traefik no lee el
     proveedor, como en desarrollo, o tarda más de 20 s; se avisa en el
     registro), queda la pausa de antes: 4,5 s entre que la copia nueva atiende
     y la parada de la anterior, con una o dos peticiones por relevo servidas en
     2 o 4 s. Medido con Docker y Traefik reales
     (`scripts/prueba-real-redes.mjs`): ni una petición perdida ni de más de 1 s
     en ningún relevo, a 10 y a 50 peticiones por segundo (con solo la pausa
     eran una o dos afectadas por relevo a 10, y de cuatro a siete, con una o
     dos perdidas, a 50). Traefik sondea el proveedor cada 2 s
     (`docker-compose.yml`); una instalación que aún lo lea cada 15 s funciona
     igual, pero cada relevo espera ese tiempo. Si no se pudo comprobar nada
     (sin dominio ni healthcheck), el registro lo dice en vez de anunciar «sin
     interrupción». Una réplica nueva que falla se detiene con parada limpia y
     se retira; la versión anterior de cada réplica y las réplicas sobrantes se
     detienen con parada limpia, se archiva su registro y se retiran.
   - **Una sola copia** (sustituye a la rama «con estado» de antes y la
     generaliza a N réplicas): las copias anteriores (nombres exactos
     `<servicio>` y `<servicio>-rN`) se renombran a `--prev` y se detienen
     **todas, en paralelo y con parada limpia, antes de arrancar ninguna
     nueva**; se archiva su registro. Si alguna se detuvo con SIGKILL al agotar
     la gracia, esa gracia fue tiempo sin servicio: además del aviso del
     registro, una alerta del servicio en el panel (tipo `parada_forzada`, sin
     canales externos: ««bot» no atiende SIGTERM», con cómo arreglarlo); se
     cierra sola en el primer despliegue cuya parada no necesite SIGKILL, no en
     cualquier despliegue correcto. Después arrancan las nuevas: la 1 con la
     validación completa (y la política de reinicio del repositorio), de la 2 a
     la N esperando a que estén listas. Si cualquier copia nueva falla, se añade
     al registro su salida, se detienen y retiran las nuevas y se **restauran
     todas las anteriores** (vuelven a su nombre y se arrancan): «La versión
     nueva falló (…). Se restauró la versión anterior automáticamente.» (sin
     versión anterior: «El contenedor terminó inesperadamente (…). Consulta el
     registro del servicio.»). Si van bien, se retiran las `--prev`. El
     registro lo dice al empezar («Una sola copia: se detiene la versión
     anterior antes de iniciar la nueva…») y al terminar («Versión nueva en
     marcha (una sola copia: la anterior se detuvo antes de iniciarla).»). Con
     una réplica y volúmenes se comporta exactamente como antes. Varias réplicas
     siguen exigiendo un servicio sin volúmenes ni puerto público. Una parada no
     se puede interrumpir a mitad: «Cancelar» durante la parada de la versión
     anterior surte efecto al terminarla, y la versión anterior se restaura.
   - **Parada limpia** (`pararConGracia` en `docker/containers.ts`): toda
     parada de una copia de un servicio sigue el mismo orden. Si el contenedor
     está en marcha y el servicio tiene **comando al parar** (`stopCommand`), se
     ejecuta dentro con `docker exec` y la orden fija `eval "$SKYWAY_STOP_CMD"`
     (el texto viaja en la variable `SKYWAY_STOP_CMD`, nunca interpolado en un
     shell del host ni del contenedor), con la gracia como plazo; si falla o
     vence el plazo, se registra (código y últimas 20 líneas) y se sigue. Si la
     imagen no tiene `sh` (distroless, scratch), Docker responde 126/127 con el
     error del runtime OCI: el registro lo dice así («⚠ La imagen de <nombre> no
     incluye «sh»: el comando al parar no se puede ejecutar y se continúa con
     SIGTERM…») en vez de un «código 127» que parece un fallo del comando. El comando al parar **no** se ejecuta en la copia de
     validación `--next` (ni en sus restos) ni en la réplica nueva que falla en
     «sin corte»: la versión anterior sigue en servicio, y el comando podría
     deshacer lo que ella registró (el webhook de un bot). Con «sin corte», el
     de la versión anterior se ejecuta cuando la nueva ya está en servicio: el
     registro y Ajustes lo advierten y recomiendan «Una sola copia» si el
     comando da de baja algo compartido. Después, **SIGTERM** y, si el proceso no termina en la
     **gracia**, **SIGKILL** (`docker stop -t <gracia>`). La gracia es la del
     servicio (`stopGraceSeconds`, 0–600); si no la tiene,
     `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` del entorno resuelto (solo dígitos,
     hasta 600); si no, **30 s** (antes, 10 s fijos). En una **base de datos**
     la variable de Railway no se aplica (en Skyway las variables compartidas
     también llegan a las bases, y un valor pensado para que un bot se pare
     rápido las dejaría con SIGKILL en cada parada) y la gracia nunca baja de
     **10 s**. Se fija además como `StopTimeout` del contenedor al crearlo, de
     modo que un `docker stop` ajeno a Skyway o el apagado del daemon den el
     mismo plazo. Solo un 404 cuenta como «el contenedor no existe»: si la
     consulta falla por otro motivo, el contenedor se para igualmente, sin el
     comando, y un fallo de la parada se propaga a quien la pidió. En «una sola
     copia», si alguna copia anterior no se puede detener, se restauran todas y
     el despliegue falla con «No se pudo detener la versión anterior (…): sigue
     en servicio y no se ha arrancado la nueva.»; un «Cancelar» a mitad deja el
     despliegue como **cancelado** («Despliegue cancelado: restaurando la
     versión anterior…»), no como fallido, y si la restauración falla el error
     lo dice en vez de afirmar que se restauró.
     Se usa con la versión anterior (en las dos estrategias), la copia
     `--next` (también al fallar o cancelarse; con su gracia corta), la réplica
     nueva que falla, las réplicas sobrantes, los restos de intercambios,
     «Detener» y «Reiniciar». «Detener» para todas las copias a la vez;
     «Reiniciar» sigue la estrategia: con «sin corte», réplica a réplica (cada
     una vuelve a arrancar antes de parar la siguiente, así que siempre queda
     una en servicio, como antes de la parada limpia); con «una sola copia»,
     para todas a la vez y no arranca ninguna hasta que se han parado todas. Si la parada
     termina con el código 137, sin `OOMKilled` y tras agotar la gracia, el
     registro avisa («⚠ <nombre> no terminó con SIGTERM en <N> s y se detuvo con
     SIGKILL.») y añade la causa según la copia.
     **Init**: las copias de las aplicaciones (repositorio e imagen, también la
     `--next`) se crean con `Init` (`runServiceContainer`): el PID 1 es el init
     de Docker (tini), que entrega las señales a la aplicación. Sin él, la
     aplicación es el PID 1 y el kernel descarta las señales para las que no
     tiene manejador; Node, además, atiende SIGTERM solo para restaurar el
     terminal y la relanza sin manejador, así que tampoco termina. «Detener»,
     «Reiniciar» y cada despliegue esperaban la gracia entera (30 s por
     defecto) con la aplicación en marcha, como si el botón no hiciera nada, y
     acababan en SIGKILL; con el init, la aplicación termina al momento o cierra
     con su manejador. No llevan init las bases de datos ni las imágenes con su
     propio proceso de inicio (`initPropioDeLaImagen`: `/init` de s6-overlay o
     variables `S6_*`, systemd, `my_init`, tini, dumb-init, catatonit), que no
     arrancan fuera del PID 1 o ya entregan las señales; el registro del
     despliegue lo dice («ℹ La imagen usa su propio proceso de
     inicio…»). Si el daemon no tiene el binario del init, el contenedor se crea
     otra vez sin él y el registro lo avisa. La causa que añade el aviso: con
     init, la aplicación recibe SIGTERM y su manejador tiene que cerrar y salir;
     en una copia creada antes del init (`sinInit`), basta con volver a
     desplegar una vez, y esa parada no abre la alerta «no atiende SIGTERM»; sin
     init (bases de datos, imágenes con init propio), un manejador de SIGTERM y
     `exec` delante de una orden única en `sh -c`. Subir la gracia solo sirve si
     el proceso atiende SIGTERM y necesita más tiempo: con «una sola copia», la
     gracia se suma al tiempo sin servicio. El borrado de servicios y
     proyectos (`purge.ts`) no cambia: 10 s de cortesía antes de borrar.
   - **Configuración del repositorio al volver a desplegar una imagen**: un
     despliegue que reutiliza una imagen sin compilar (vuelta atrás, pestaña
     Correo, cambio de dominio, su reintento) lee la config-as-code del
     despliegue que la construyó y ahora la **copia a su fila**
     (`deployments.repo_config`); `deploymentForImage` prefiere los despliegues
     con configuración guardada. Antes, la fila sin configuración del despliegue
     más reciente de esa imagen tapaba a la que la construyó: la siguiente vuelta
     a esa imagen arrancaba sin el comando de arranque ni el healthcheck del
     repositorio, y el build siguiente la tomaba por un despliegue de antes de
     railway.json (`previousBuilder`, que ahora también busca el que construyó
     la imagen) y podía cambiar de constructor.
   - **Registro de la versión anterior**: se archiva **después** de pararla, de
     modo que conserva lo que escribe al recibir SIGTERM (antes se archivaba
     antes de parar y se perdía el cierre).
   - **Monitor**: justo antes de parar la versión anterior (y antes de cada
     parada de réplicas) el desplegador llama a `markManualAction`: el monitor
     solo perdona caídas durante 3 minutos tras una acción manual, y un build
     largo seguido de «parar y arrancar» abría una alerta de caída falsa.
   - **Identidad por copia**: cada contenedor recibe `SKYWAY_INSTANCE_ID` (un
     UUID nuevo por contenedor creado: distinto en cada réplica, en `--next` y
     en cada despliegue), `SKYWAY_REPLICA` (1…N; `--next` lleva 1),
     `SKYWAY_REPLICAS` (réplicas configuradas), `SKYWAY_VALIDATION=1` solo en
     `--next` y `RAILWAY_REPLICA_ID` igual a la instancia salvo que la defina el
     usuario (§5.5). Las etiquetas `skyway.instance` y `skyway.replica` lo
     repiten en el contenedor. `SKYWAY_DEPLOYMENT` y `RAILWAY_DEPLOYMENT_ID`
     siguen siendo el id del despliegue, iguales en todas sus copias. Un
     «Reiniciar» conserva el contenedor y, con él, su identidad.
   - **Restos de intercambios** (`--next`/`--prev` que deja un intercambio
     cortado por una caída o un apagado de Skyway; Docker termina por su cuenta
     una parada a medias). `limpiarRestosIntercambio` los trata con parada
     limpia: un `--next` se detiene y se retira. Un `--prev` cuya copia base
     existe se decide por la etiqueta `skyway.deployment` de las dos: si la base
     es de un despliegue que no terminó bien y el de la `--prev` está en
     `success` (Skyway cayó mientras validaba la versión nueva), se detiene y se
     retira la base y la `--prev` vuelve a su nombre, porque es la versión que
     funcionaba; en otro caso se detiene y se retira la `--prev`. Un `--prev`
     sin base vuelve a su nombre. La copia que vuelve a su nombre se arranca,
     salvo que el servicio esté detenido a propósito (`stopped_at`) o que la
     limpieza la pida «Detener». Se ejecuta:
     al **arrancar Skyway** (con Docker disponible, `limpiarIntercambiosAlArrancar`
     busca los contenedores `skyway.managed=true` cuyo nombre acaba en `--next`
     o `--prev` y encola la limpieza en la cola de cada servicio, `deploy:<id>`,
     **antes** que el reintento automático del despliegue cortado, sin esperar a
     las paradas; los restos de servicios que ya no existen se dejan y se
     registra un aviso; si hubo restos, queda en la auditoría como
     `swap_leftovers_cleaned`); al principio de cada despliegue (sustituye a
     `recoverStaleSwap`); y en **Detener, Iniciar y Reiniciar** si el servicio
     no tiene un despliegue en cola o en marcha (con uno en marcha, sus
     `--next`/`--prev` son suyos y no se tocan). La de estas acciones también
     pasa por la cola `deploy:<id>` y la acción espera a que termine: así nunca
     coincide con la del arranque sobre los mismos restos.
   - Antes de arrancar se inyectan las **variables de compatibilidad Railway**
     (§5.5) sin pisar ninguna definida por el usuario. Si el entorno define
     `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS`, el registro indica (ℹ) que Skyway no
     la aplica y remite a Ajustes del servicio → Despliegue y parada; si hay
     varias réplicas y el servicio no recibe tráfico (motivo `sin_trafico`),
     también avisa de que hay N copias en marcha a la vez de forma permanente
     (y, con el motivo `bot`, de que un bot de polling o del gateway de Discord
     solo admite una). Otros avisos (ℹ) de la estrategia: un bot de Telegram o
     Discord que pasa solo a «una sola copia» (y, si tiene healthcheck o lo
     llaman, que no responderán durante el relevo y que, si recibe webhooks a
     través de otro servicio, conviene «Sin corte»); uno con dominio que queda
     «sin corte» (si pide actualizaciones en vez de recibir webhooks, recibe un
     409: conviene «Una sola copia»); un servicio con puerto interno que pasa
     solo a «una sola copia» (una llamada escrita en el código o en un
     `proxy_pass` de otro servicio no se detecta; en ese caso, «Sin corte»); y
     «sin corte» con comando al parar (el de la versión anterior se ejecuta con
     la nueva ya en servicio).
   - Rutas que la imagen declara con `VOLUME` y que el servicio no monta: aviso
     en el registro (su contenido se reinicia en cada despliegue y el anterior
     queda en un volumen anónimo huérfano) y se anotan en `config.imageVolumes`
     para que Ajustes ofrezca «Añadir volumen». Nunca se crea el volumen solo:
     con volúmenes el intercambio deja de ser sin corte.
5. **Post**: un deploy correcto resuelve las alertas del servicio (salvo la del
   sondeo del auto-deploy, `autodeploy_failing`) y purga imágenes antiguas (se
   conservan las de las **5 últimas** versiones correctas por servicio para
   rollback; ajuste `keepImages`, de 1 a 50). Un
   fallo genera una alerta con diagnóstico (`diagnose.ts`). Ver «Diagnóstico y
   arreglos de un despliegue fallido» más abajo. Cada despliegue
   anota la **revisión de configuración** del servicio que aplica
   (`deployments.config_rev`, ver «Cambios sin desplegar» en §6).
6. **Reinicios**: un apagado de Skyway corta los despliegues en marcha (y un
   arranque marca como fallidos los que quedaron en cola o a medias); todos
   quedan con `interrupted = 1`. Al arrancar, cada servicio cuyo **último**
   despliegue quedó cortado recibe la alerta `deploy_interrupted` y **un**
   reintento automático (origen `reintento`; una vuelta atrás se reintenta como
   vuelta atrás, y un despliegue del cambio de dominio o de la pestaña Correo
   que llevaba imagen —la versión en marcha, o la que ya había construido— se
   reintenta con esa imagen, sin compilar la cabeza de la rama; si esa imagen es
   la del último despliegue correcto, el registro dice «Se vuelve a desplegar la
   imagen en marcha…» y no «Rollback a la imagen…»), encolado detrás de la limpieza de los restos de intercambios
   del servicio (punto 4). Si el reintento también se corta, solo la alerta: un build que
   tumba Skyway reintentado siempre sería un bucle de reinicios. Las alertas
   `deploy_failed` y `deploy_interrupted` de una vuelta atrás guardan en
   `alerts.rollback_to` el despliegue correcto al que se volvía, y Alertas
   ofrece «Volver a esta versión» en lugar de «Desplegar» (que desplegaría la
   cabeza de la rama).

**Prueba real con Docker** (`scripts/prueba-real-bots.mjs`, §9). Arranca un
Skyway propio (carpeta de datos temporal, puerto 4999 solo en 127.0.0.1) y mide
con `docker events` cuántas copias de cada servicio hay en marcha a la vez y
con qué código termina cada una: un bot de imagen sin puerto ni dominio, un bot
de repositorio local (vuelta atrás y sondeo de la rama) y una web con
healthcheck a la que una sonda en la red del proyecto pide cada 0,1 s. Cubre
volver a desplegar, réplicas, comando al parar (también con comillas, con
código distinto de 0, sin terminar y en una imagen sin `sh`), SIGKILL al agotar
la gracia, Reiniciar, Detener e Iniciar con restos, «sin corte» elegido a mano,
caídas de Skyway (`SIGKILL` y apagado ordenado) durante la parada de la versión
anterior, durante la validación de la nueva y con dos réplicas, versión rota,
Cancelar, «Desplegar todos» y la web sin corte también tras una caída. Al
terminar retira el proyecto, los contenedores, las imágenes y las redes que ha
creado. Sin Traefik, la sonda entra por el alias de la red del proyecto, y el
DNS de Docker reparte entre las copias: alguna petición suelta puede fallar en
el instante en que una copia entra o sale (también antes de «una sola copia»
y la parada limpia); un corte serían decenas seguidas.

**Feed de despliegues.** Cada cambio de fase (encolado, construyendo,
desplegando, terminado) se publica en un bus en memoria (`events.ts`) que
alimenta `GET /api/projects/:id/deploys/stream` y viaja también por el stream de
métricas del proyecto (§7.5). El panel lo usa para anunciar «hay una versión
nueva saliendo» en la rejilla de servicios, en la cabecera del proyecto y en las
tarjetas del panel general, sin esperar al refresco periódico. En el historial
del servicio, **lo que está saliendo va por encima del activo**.

**Diagnóstico y arreglos de un despliegue fallido.** Al fallar, `diagnose.ts`
elige la causa por reglas. Si el proceso llegó a arrancar (el contenedor murió,
salió o no pasó la sonda de salud), además lee **las últimas líneas del
contenedor fallido** que el despliegue copió al registro: primero las reglas de
imágenes conocidas (PostgreSQL, MySQL y MariaDB sin contraseña, con su variable
exacta), después las reglas de los logs de aplicación (`help/runtime.ts`: la
variable que falta, la conexión rechazada…) y, si nada casa, al menos la línea
que parece el error. Esa línea viaja como `evidence` y se escribe en el registro
(«ℹ Línea del error: …»). Al abrir un despliegue fallido, el panel pide el
diagnóstico **recalculado** (`GET /deployments/:id/diagnostico`), que añade los
**arreglos** que Skyway sabe aplicar con la configuración actual (`arreglos.ts`):
generar la contraseña de la imagen de base de datos (y `DATABASE_URL` en
PostgreSQL), montar los volúmenes que la imagen declara y el servicio no tiene,
cambiar el puerto interno al único `EXPOSE` de la imagen, fijar
`NIXPACKS_NODE_VERSION` ante avisos EBADENGINE y cambiar a la rama por defecto
del repositorio cuando la configurada no existe. Solo cambios de configuración
acotados y reversibles: nada borra datos, cambia la versión de una base con
datos ni toca el código. «Aplicar y desplegar» los aplica (recalculados en el
servidor: aplicar dos veces no hace nada) y lanza un despliegue. Con la clave de
Gemini del operador, **«Explicar con IA»** pide a `gemini-4-hydrogen` (ajustable)
una explicación en lenguaje sencillo con los secretos tachados; solo explica,
nunca aplica cambios, y se guarda en el despliegue para no pagarla dos veces.

---

## 3. Modelo de datos (SQLite)

| Tabla | Claves / campos relevantes |
| --- | --- |
| `users` | `id`, `email` (único), `password_hash` (scrypt `s2:salt:hash`), `role` (`admin`/`owner`/`member`), `workspace_id` (owner/member), `session_epoch` |
| `user_projects` | `(user_id, project_id)` — proyectos asignados a un miembro |
| `plans` | `id`, `name`, `slug`, `price_cents`, `currency`, `interval`, cuotas incluidas (`cpu_cores`, `memory_mb`, `disk_mb`, `max_projects`, `max_services`, `max_members`), `modules` (JSON), `is_default`, `archived`, `discount_pct` (descuento comercial % de las cuentas del plan), y el consumo de sus cuentas: `consumption_mode` (`cerrado`/`ampliable`), `cpu_ceiling`, `memory_ceiling_mb` (techos en `ampliable`; null = la cuota) y `overage_products` (JSON: productos del catálogo que cobran el exceso) |
| `workspaces` | `id`, `name`, `slug`, `plan_id`, overrides de cuota (mismos campos, null = hereda del plan), `modules_override` (concesión del admin), `owner_disabled_modules` (acotado del propietario), `status` (`active`/`suspended`), `billing_email`, `billing_tax_id` (NIF/CIF del cliente), `billing_address` (domicilio fiscal del cliente), `billing_country` (ISO 3166-1 alfa-2, `ES` por defecto), `billing_day`, `discount_pct` (descuento % de la cuenta; null = hereda del plan), `plan_since` (contratación del plan vigente: ancla del aniversario de las cuotas anuales), `last_billed_period_end` (ancla de facturación: fin de lo último facturado), `notes`, y estado de morosidad (`ai_suspended`, `dunning_stage` 0→3, `dunning_since`, `last_dunning_action_at`, `dunning_exempt`) y `server_id` (servidor donde vive la cuenta; null = «Este servidor», §6.8), y el modo de consumo propio: `consumption_mode` (`cerrado`/`ampliable`/`sin_tope`; null = hereda del plan; las cuentas anteriores a 0.46.0 quedan en `sin_tope`), `cpu_ceiling`, `memory_ceiling_mb` |
| `workspace_plan_periods` | historial de plan **por tramos**: `id`, `workspace_id`, `plan_id` (null = sin plan en ese intervalo), `from_ms`, `to_ms` (null = tramo vigente), y una copia congelada de la tarifa (`plan_name`, `price_cents`, `currency`, `interval`) que solo se usa si el plan se borró del catálogo. Se abre en el alta y se parte en cada cambio de plan, en la misma transacción que `workspaces.plan_id`: el ciclo factura **cada tramo a su precio**, prorrateado por los días servidos |
| `workspace_invoices` | `id`, `workspace_id`, `series_id` (FK `invoice_series`), `number` (nº correlativo por serie/ejercicio, p. ej. `FRA-2026-0001`), `invoice_type` (`normal`/`simplificada`/`rectificativa`), `rectifies_invoice_id`+`rectify_reason`+`rectify_cause` (si rectificativa; la causa del libro registro: `R1`, `R3` o `R4`), `period_start/end`, `operation_date` (fecha de operación si difiere de la expedición), `status` (`draft`/`issued`/`paid`/`void`), `currency`, `subtotal_cents` (base imponible), `tax_cents`, `tax_rate` (tipo por defecto), `tax_breakdown` (JSON: bases y cuotas **por tipo de IVA**), `vat_regime` (general/exento/inversión SP…), `legal_mentions`, `irpf_rate`+`irpf_cents` (retención), `total_cents`, `lines` (JSON, con `taxRate` por línea), `plan_name`, `issuer_snapshot` (datos fiscales del emisor congelados al emitir), `client_name`+`client_tax_id`+`client_address` (destinatario congelado al emitir), `payment_method` (`bank_transfer`/`stripe`/`card`/`cash`/`other`), `stripe_session_id`, `stripe_url`, `issued_at`, `paid_at`, `locked` (1 = emitida, inmutable), `envio_pendiente` (1 = emitida y aún sin enviar al cliente), `notes` |
| `qonto_ingresos` | un apunte por ingreso de Qonto ya procesado (§6.13): `qonto_id` (único: idempotencia), `importe_cents`, `moneda`, `referencia`, `ordenante`, `liquidado_en`, `resultado` (`cobrada`/`sin_referencia`/`importe_distinto`/`duplicado`/`ya_cobrada`/`anulada`/`otra_moneda`), `detalle`, `facturas` (ids separados por comas) y `procesado_en` |
| `invoice_series` | `id`, `code`, `year` (ejercicio; reinicio anual), `prefix`, `padding`, `next_seq` (incremento atómico al emitir), `kind` (`ordinaria`/`rectificativa`/`simplificada`), `UNIQUE(code, year)`. Sustituye al contador global; las rectificativas usan serie propia |
| `catalog_products` | catálogo multimodular: `id`, `name`, `slug`, `category` (`web`/`correo`/`ia`/`app`/`hosting`/`bbdd`/`dominio`/`soporte`/`custom`), `service_group` (servicio al que pertenece, o null; §7.2.2), `billing_model` (`flat_one_off`/`subscription`/`metered`/`tiered`), `price_cents`, `currency`, `interval`, `unit`, `unit_size` (nº de unidades del medidor por unidad de precio; p. ej. 1000000 → precio por 1M tokens con céntimos enteros), `meter` (medidor de uso), `tier_mode` (`graduated`/`volume`), `tax_rate`, `irpf_rate`, `tax_exempt`, `modules` (JSON), `description`, `active`, `archived`, `provision` (JSON: qué activa al contratarse, `{"kind":"none"}` por defecto; §6.4), `portal_offer` (1 = se ofrece en el Área de clientes para ampliar) y `first_charge_months` (meses desde la contratación hasta la primera cuota, 0–60; 0 = desde el primer ciclo; solo productos de cuota) |
| `catalog_price_tiers` | tramos de precio de un producto `tiered`: `id`, `product_id`, `up_to` (null = último), `unit_cents`, `flat_cents`, `sort` |
| `workspace_subscriptions` | suscripciones/add-ons por cuenta: `id`, `workspace_id`, `product_id`, `service_id` (opcional), `qty`, `unit_cents` (congelado al contratar; null = sigue catálogo), `currency`, `interval`, `status` (`active`/`paused`/`cancelled`), `anchor_day`, `started_at`, `cancelled_at` |
| `pending_charges` | cargos puntuales pendientes del próximo ciclo: `id`, `workspace_id`, `product_id`, `label`, `kind`, `qty`, `unit_cents`, `tax_rate`, `irpf_rate`, `status` (`pending`/`invoiced`/`cancelled`), `invoice_id` |
| `usage_events` | ingesta cruda de consumo (idempotente): `id`, `idempotency_key` (único), `subject_type` (`workspace`/`service`), `subject_id`, `meter`, `quantity`, `product_id`, `ts`, `metadata` |
| `usage_meter_hourly` | agregado horario del uso para tarifar: `PK(subject_id, meter, hour)`, `quantity` |
| `invoice_ledger` | **reservada** (Verifactu, RD 1007/2023): libro inmutable encadenado por huella SHA-256 — `id`, `seq`, `invoice_id`, `record_type` (`alta`/`anulacion`), `huella`, `huella_anterior`, `qr_url`, `sif_mode`, `estado_remision`… Se crea vacía para no exigir migración al activar Verifactu; la lógica llega en fase posterior |
| `invoice_events_log` | **reservada** (Verifactu): registro de eventos del SIF encadenado por huella |
| `workspaces` (IA) | `ai_enabled` (la IA de la cuenta; solo la cambia la administración), `ai_billing_mode` (excepción al modo global; null = el global), `ai_budget_cents_month` y `ai_rate_limit_rpm` (presupuesto y ritmo de la cuenta, suma de sus claves; null = el valor por defecto) |
| `workspace_api_keys` | claves de API por cuenta para el proxy de IA: `id`, `workspace_id`, `name`, `key_hash` (sha256, único; el secreto `skai_…` solo se muestra al crear), `prefix`, `provider`, `allowed_models` (JSON), `status` (`active`/`suspended`/`revoked`), `budget_cents_month`, `spend_cents_cycle`, `rate_limit_rpm`, `last_used_at`, `expires_at`, `revoked_at`; en la clave de la IA de un proyecto, además, `project_id` y `secret_enc` (el secreto cifrado con `ai-keys.key` para entregarlo a los servicios; se borra al revocar). El prefijo **no** empieza por `sky_`: nunca se resuelve como token de panel |
| `ai_model_prices` | coste del operador por modelo y margen: `model` (PK), `provider` (`gemini`/`anthropic`/`openai`, por el nombre), `cost_micros_in`/`cost_micros_cache`/`cost_micros_out` (micro-céntimos por millón de tokens; `cache` = lectura de caché), `cost_micros_cache_write_5m`/`_1h` (escritura de caché corta y larga: 5 min y 1 h en Anthropic, 30 min y 12 h en OpenAI; null = 1,25×/2× la entrada, y 1,25×/2,5× en OpenAI), `long_threshold_tokens` y `long_cost_micros_*` (tramo de contexto largo), `margin_pct` (margen s/ venta), `currency`, `source` (`auto` = lo mantiene la sincronización con la tarifa de su proveedor, `manual` = fijado por el operador), `synced_at`, `list_source` (JSON: proveedor, fecha, USD/Mtok y cambio aplicado) y `list_loaded_at`, `updated_at`. Con el cobro `cost_plus` **es** el precio que se factura |
| `ai_usage_events` | una fila por petición medida del gateway, con clave idempotente (`gw:<proveedor>:<id de respuesta>`): cuenta, clave, proveedor, modelo, vía de cobro (`catalog`/`cost_plus`, congelada al medir), moneda, tokens (entrada, caché leída, caché escrita corta y larga, salida), `cost_micros`, `sale_micros` y `estimated`. Se poda con `usage_events` |
| `ai_usage_hourly` | agregado de `ai_usage_events` por `(workspace_id, hour, provider, model, key_id, billing, currency)`: peticiones (y cuántas estimadas), tokens, coste y venta en micro-céntimos. Alimenta los informes y las líneas `cost_plus` de la factura |
| `passkeys` | credencial WebAuthn: `credential_id`, `public_key`, `counter`, `rp_id`… |
| `api_tokens` | `token_hash` (sha256 hex), `prefix`, `expires_at` — tokens `sky_…` |
| `gestion_keys` | claves de gestión `skg_…` del panel de Nubimio (§6.9.1): `id`, `name`, `key_hash` (sha256 hex, único; el secreto no se guarda), `prefix` (los 12 primeros caracteres, para reconocerla), `created_at`, `created_by`, `last_used_at` (se refresca como mucho una vez por minuto) y `revoked_at` |
| `gestion_tickets` | accesos de un solo uso al panel de Nubimio: `id`, `ticket_hash` (sha256 hex, único), `user_id` (cae en cascada con la persona), `created_at`, `expires_at` (60 s) y `used_at`. Los caducados se purgan con los del Área de clientes |
| `gestion_envios` | formularios del panel de Nubimio ya enviados (§6.9.1): `clave` y `cuerpo` (hashes de quién, qué formulario y qué ruta, y de los datos), `estado` (`en_curso`, `hecho` o `dudoso`) y `at`. Se borran a la semana |
| `avisos_por_enviar` | avisos a la administración cuyo correo aún no ha salido: `id`, `workspace_id`, `correo` (JSON con el aviso) y `created_at`. Se apuntan antes de enviar y se borran al salir; el planificador repite los que queden (varios, en un solo correo), y al mes se olvidan. Se borran con la cuenta |
| `settings` | pares clave/valor: `jwtSecret`, `githubToken`, `rootDomain`, `letsencryptEmail`, `serverIp`, `serverIpv6` (vacía con el `docker-compose.yml` de Skyway: Traefik solo escucha por IPv4 para no perder la IP del visitante; sin ella, cualquier AAAA de un dominio cuenta como ajeno), canales de alerta, `importReport:<projectId>`, `billingProfile` (perfil fiscal del emisor, JSON: razón social, NIF, domicilio, IVA por defecto, `defaultIrpfRate`, `sifMode` veri/no-veri, IBAN…), claves de Stripe (`stripeSecretKey`, `stripeWebhookSecret`, `stripePublishableKey` — las secretas nunca se devuelven), gateway de IA (`ai.geminiApiKey` — clave del operador, nunca devuelta; `ai.allowedModels`, `ai.geminiBaseUrl`), autoactualización de la tarifa de IA (`ai.prices.auto` por defecto activada, `ai.prices.url` fuente propia, `ai.prices.currency` por defecto EUR, `ai.prices.fx`/`ai.prices.fxAt` cambio USD→moneda, `ai.prices.defaultMarginPct`, `ai.prices.autoAllow`, `ai.prices.lastAt`/`ai.prices.last` resultado del último pase, `ai.prices.geminiList` lo que publicaba la fuente de Gemini en ese pase, para ofrecer los modelos nuevos con su precio), dunning (`billing.dunningGraceDays` por defecto 14, `billing.dunningCancelDays` por defecto 44, `billing.emailOnOverdue` aviso de impago al cliente por correo, apagado por defecto; `billing.emailOnRenewal` recordatorio de las renovaciones anuales, apagado por defecto), Mailway (`mailway.baseUrl`, `mailway.serviceId`, `mailway.token` — token de gestión, nunca devuelto —, `mailway.traefikToken` y `mailway.traefikCache`, última configuración de Traefik saneada; `mailway.defaultPlanId`, plan con el que se crea el cliente si no lo elige un administrador; `mailway.hosts`, hosts públicos que anuncia la instancia; `mailway.containerHosts`, hosts de las reglas `Host(…)` de las etiquetas de Traefik de los contenedores `mailway-mail`, `mailway-webmail` y `mailway-panel`; `mailway.previousHosts`, nombres que fueron de la instancia (`[{host, lastSeen}]`) y siguen reservados hasta que el administrador los libera; `mailway.whitelabelHosts`, última lista buena de nombres de marca blanca de todos los clientes en cualquier estado, reservados para los servicios; `mailway.previousClient:<projectId>`, cliente que tenía el proyecto antes de desactivar el correo)… |
| `projects` | `id`, `name`, `slug` (único), `workspace_id` (cuenta de cliente), `client` (reflejo denormalizado del nombre del workspace para la UI), página de estado (`status_token`, `status_enabled`, `status_notice`) |
| `services` | `id`, `project_id`, `name`, `slug`, `type` (`git`/`database`/`image`), `config` (JSON), `config_rev` (revisión de la configuración: sube con cada cambio guardado que exige redesplegar) |
| `env_vars` | `(service_id, key)` → `value` — variables por servicio |
| `project_vars` | `(project_id, key)` → `value` — variables compartidas |
| `service_shares` | `(service_id, project_id)`, `created_at` — servicios compartidos con otro proyecto (§5.5); cae en cascada con el servicio y con el proyecto que lo recibe |
| `deployments` | `status`, `trigger`, `commit_sha/msg`, `image_tag`, `error`, `diagnosis`, `build_key` (huella de las entradas de compilación, para reutilizar imagen), `repo_config` (config-as-code del repo en ese commit, JSON), `build_vars` (digest `{NOMBRE: hash}` de las variables que entraron en ese build; nunca el valor), `force_build`, `target_commit` (commit concreto pedido al reconstruir), `config_rev` (revisión de configuración que aplicó), `ai_explanation` (explicación del fallo con IA, JSON; se guarda para no volver a pedirla), `interrupted` (1 = cortado por un reinicio de Skyway, pendiente de tratar al arrancar; 2 = tratado). `logs` y `runtime_logs` son columnas antiguas: solo se leen si el despliegue no tiene fila en `deployment_logs` |
| `deployment_logs` | `deployment_id`, `logs` (compilación y despliegue), `runtime_logs` (salida archivada de la aplicación). Aparte de `deployments` para que leer un despliegue no recorra sus registros; `trasladoregistros.ts` pasa los antiguos en segundo plano |
| `autodeploy_state` | por servicio git con auto-deploy: `last_seen_sha` (última cabeza de la rama ya tratada, la línea base del sondeo), `checked_at`/`ok_at` (última comprobación y última correcta), `error` y `failing_since` (racha de fallos al leer la rama). Se borra al desactivar el auto-deploy y cae en cascada con el servicio |
| `audit_log` | `ts`, `actor`, `action`, `target_*`, `detail`, `ip` y `workspace_id` (la cuenta a la que pertenece la acción; la rellena `insertAudit` por el destino o por quien actúa y, para lo anterior, una migración única; índice `(workspace_id, ts)`; alimenta la actividad de la cuenta, §6.7) |
| `alerts` | `severity`, `type`, `title`, `message`, `explanation`, `dedupe_key`, `resolved_at`, `dismissed_at` (la cerró una persona), `read_at`, `rollback_to` (despliegue correcto al que volvía una vuelta atrás fallida o interrumpida) |
| `uptime_hourly` | `(service_id, hour)` → `up`, `total` — histórico de disponibilidad |
| `service_metrics_hourly` | `(service_id, hour)` → sumas y máximos de CPU/RAM, bytes de red del periodo (delta) y foto de disco — histórico de consumo (~90 d). `cpu_ns` y `mem_byte_s`: consumo real del cubo (nanosegundos de CPU y bytes × segundos de RAM); null en los cubos anteriores a 0.46.0, que se leen con la fórmula antigua |
| `workspace_quota_hourly` | `(workspace_id, hour)` → `mode`, `cpu_cores`, `memory_mb`: la cuota vigente de la cuenta en cada hora (la anota el monitor), contra la que se calcula el exceso de una cuenta `ampliable` |
| `host_metrics_hourly` | `hour` → carga, RAM y disco del host (sumas, máximos y última foto) — histórico de consumo del servidor (~90 d) |
| `github_connectors` | `id`, `project_id`, `name`, `token` (en claro: se necesita para clonar; jamás sale por la API), `gh_login`, `token_type`, `created_by`, `last_used_at` — cae en cascada con el proyecto |
| `mailway_links` | correo del proyecto: `project_id` (PK, cae en cascada con el proyecto), `client_id` (cliente de Mailway; índice normal, no único: lo **comparten los proyectos de una misma cuenta**, nunca proyectos de cuentas distintas), `client_name` (copia del nombre en Mailway), `created_by`, `created_at`, `legacy_credentials` (1 = vínculo anterior a compartir clientes: las credenciales de envío con el nombre de antes que haya en su cliente son de este proyecto). En Mailway el cliente lleva la referencia externa de la cuenta, `skyway:workspace:<workspaceId>`, o, en un proyecto sin cuenta (y en el cliente propio que conserve un proyecto de una cuenta), `skyway:project:<projectId>`; es la fuente de verdad. Si falta la fila de un proyecto con cliente propio, `GET /api/projects/:id/mail` la recupera; con la referencia de la cuenta no (la comparten todos sus proyectos): al activar el correo se vincula de nuevo al mismo cliente. No guarda credenciales. La migración `mailway_links_shared_v1` retiró el índice único anterior |
| `service_managed_env` | variables que escribió Skyway por su cuenta (correo, plan de integraciones, importación del `.env` del repositorio): `(service_id, key)` → `origin` (`mail.smtp.password`, `postgres.DATABASE_URL`, `generate`, `value`, `self.public_url`, `import`…), `value_hash` (SHA-256 del valor escrito, nunca el valor), `updated_at`. Si el valor actual ya no casa con el hash, la variable es de quien la cambió y no se vuelve a tocar. Cae en cascada con el servicio |
| `mailway_renovaciones` | renovación automática de la contraseña de aplicación SMTP de un servicio cuando Mailway la invalida al cambiar de motor (`mailwayrenovacion.ts`): `service_id` (PK, cae en cascada con el servicio), `status` (`renewed` hecha, `waiting` se hará cuando se pueda, `failed` no se ha podido), `reason` (por qué espera o ha fallado, texto de la interfaz), `renewed_at`, `app_password_id` (la que creó Skyway y tienen las variables: con ella, un intento que no llegó a revocar la invalidada no crea otra), `mailbox`, `deployment_id` (el despliegue que la aplica), `updated_at`. Sin secretos. «Conectar a un servicio» por SMTP la borra |
| `domain_migrations` | cambio de dominio de un proyecto (§6.1): `id`, `project_id` (cascada), `from_domain`, `to_domain`, `estado` (`preparando`/`lista`/`pasando`/`pasada`/`volviendo`/`dando_de_baja`/`terminada`/`cancelada`; **un solo cambio abierto por proyecto**, índice parcial), `paso`, `error`, `solo_web`, `hosts_json` (`[{serviceId, from, to, modo: redirigir/servir/no_cambiar}]`), `env_json` (`{excluidas, huella}`), `mailway_client_id`, `mailway_migration_id` (el estado del correo vive en Mailway), `servicios_json` (`{serviceId: {deploymentId, estado, error}}`), `pasada_at`, `terminada_at` |
| `domain_migration_snapshots` | valores anteriores al pasar, **en claro** como `env_vars`, para deshacer clave a clave: `(migration_id, ambito, service_id, key)` → `valor_original`, `valor_escrito` (`ambito`: `service`/`project`/`build`, o `domains` con la lista de dominios del servicio). Se purgan al volver, al terminar, al dar de baja y al cancelar |
| `domain_redirects` | redirecciones del nombre viejo al nuevo: `host` (PK), `project_id` (cascada; sobreviven al borrado del servicio), `to_host`, `migration_id`, `permanent_from`, `created_at` |
| `domain_prepublished` | nombres nuevos servidos antes de pasar: `host` (PK), `project_id`, `service_id` (cascada), `migration_id`, `dns_ok_at` (solo se publican con él), `created_at` |
| `visitas_dia` | visitas de una web por día (hora de Madrid): `service_id` (cascada) y `dia` (PK), `visitas`, `paginas`, `movil`. Se conservan 25 meses ([VISITAS.md](VISITAS.md)) |
| `visitas_detalle` | páginas y procedencias de cada día: `service_id` (cascada), `dia`, `tipo` (`pagina`/`origen`), `clave` (`''` = «otras»), `n`. Se conservan 13 meses |
| `resenas_google` | negocio de Google que muestra una web: `service_id` (PK, cascada), `place_id`, `elegida_at`. Nunca el nombre ni la nota ([RESENAS-GOOGLE.md](RESENAS-GOOGLE.md)) |
| `resenas_google_claves` | clave de Google Maps de cada web, cifrada: `service_id` (PK, cascada), `clave_enc` |
| `resenas_google_usos` | veces que se ha mostrado el recuadro de Google cada día, entre todas las webs: `dia` (PK), `usos` |
| `domain_watch` | último estado de cada dominio de un servicio en marcha (`vigiladominios.ts`): `host` (PK), `service_id` (cascada), `checked_at`, `dns` (`ok`/`mal`/`desconocido`), `dns_detail`, `dns_ok_at` (última vez que apuntó aquí), `dns_fails` (comprobaciones malas seguidas), `cert` (`ok`/`por_caducar`/`mal`/`desconocido`), `cert_detail`, `cert_expires_at`, `cert_ok_at`, `cert_fails`; y la portada (`vigilaweb.ts`): `web` (`ok`/`mal`/`desconocido`), `web_detail`, `web_ok_at`, `web_fails` |
| `provision_jobs` | trabajos de aprovisionamiento (§6.4): `id`, `workspace_id`, `quote_id`, `line_id` (único con `quote_id`: encolar dos veces no duplica), `kind` (`hosting_plan`/`resources`/`ai`/`mail`), `payload` (JSON: `provision`, `qty`, `label`), `status` (`pending`/`done`/`failed`/`cancelled`), `attempts`, `last_error`, `result` (JSON de lo aplicado), `created_at`, `updated_at`, `done_at`, `next_attempt_at` |
| `quotes` (inicio «al cobrar») | `recurring_start` admite `on_payment` (además de `on_accept` y `manual`); `payment_reminders` y `payment_reminder_at`: cuántos recordatorios de pago se han enviado y cuándo el último. Una base creada con la restricción anterior se rehace al arrancar (`ensureQuoteStartSchema`), sin perder filas |
| `quotes` (aprovisionamiento) | `provision_notified_at`: el correo «Tus servicios están activos» ya se ha enviado o descartado (se marca al terminar: si Skyway se reinicia a mitad, el aviso sale en la tarea periódica, hasta 3 días después). Las líneas del presupuesto llevan además `provision`, la instantánea de lo que activa el producto, congelada en la versión enviada |
| `mail_log` | un registro por correo enviado o fallido por `deliverMail` (§6.5): `id`, `ts`, `workspace_id`, `kind` (`quote`, `quote_accepted`, `quote_reminder`, `quote_payment_reminder`, `welcome`, `portal_access`, `invoice`, `admin_notice`, `request_reply`, `services_active`, `ai_key`, `invite`, `password`, `test`; `brand` si el envío no indica tipo), `to_addr`, `subject`, `transport` (`smtp`/`mailway`), `status` (`sent`/`failed`), `error`, `message_id`, `cuerpo` (copia del texto, sin claves, códigos, contraseñas ni la parte secreta de los enlaces: `copiacorreo.ts`; se ve en `GET /api/mail/log/:id`, con sesión o panel, nunca con un token; los avisos a la administración no dejan copia). No guarda HTML, adjuntos ni secretos; la fila se borra a los 12 meses y el asunto y la copia se vacían a los 30 días (`plazos.ts`) |
| `password_links` | enlaces de un solo uso para crear o restablecer la contraseña del panel (§4): `id`, `user_id` (cae en cascada con el usuario), `token_hash` (único; el token nunca se guarda), `purpose` (`invite`/`reset`), `created_by`, `created_at`, `expires_at`, `used_at` |
| `recovery_codes` | códigos de recuperación de la cuenta (§4): `id`, `user_id` (cae en cascada con el usuario), `code_hash` (único; el código nunca se guarda), `created_at`, `used_at`. Generar una tanda nueva sustituye la anterior; `revocarCredencialesDeUsuario` los borra junto con los tokens y las llaves de acceso |
| `servers` | red de servidores (§6.8): `id`, `name`, `kind` (`skyway`/`mailway`), `base_url`, `token_enc` (token cifrado; no sale por la API), `region`, `notes`, `is_local` (la fila `srv_local`, «Este servidor», se crea sola), `status` (`ok`/`down`/`unknown`), `last_checked_at`, `last_ok_at`, `last_error`, `version`, `stats` (JSON), `created_at` |
| `github_installations` | instalaciones de la GitHub App: `id`, `installation_id`, `account_login`, `account_type`, `repo_selection`, `project_id` (null = global del administrador), `created_by`, `last_used_at`, `suspended`. **No guarda credenciales**: el token de clonado se emite bajo demanda y caduca en una hora |

`site_access` guarda las credenciales propias de una web estática subida a
Skyway (§5.8): `service_id` (PK, se borra con el servicio), `username` (único en
todo el servidor: identifica a la web), `secret_hash` (sha256 de la contraseña,
que solo se muestra al crearla), `created_at`, `created_by` y `last_used_at`.
El contenido de esas webs no está en SQLite: vive en disco, en
`<DATA_DIR>/sites/<servicio>/www`.

`config` de servicio (ver `types.ts`): `GitConfig`, `DatabaseConfig`, `ImageConfig`
comparten `domains`, `hostPort`, `extraPorts` (salvo en las bases de datos), `cpus`, `memoryMb`, `diskMb`, `healthcheckPath`,
`volumes`, `replicas`; git añade `repoUrl`, `githubInstallationId`, `connectorId`,
`branch`, `rootDir`, `dockerfilePath`, `builder`, `startCmd`, `buildCmd`, `port`,
`portAuto`, `buildArgs`, `webhookSecret`, `autoDeploy`, `needs` (detección del último
despliegue) e `integrationsPending` (variables que el `skyway.json` pide y esperan
aprobación); database añade `template`, `version`, `backupSchedule`, `backupRetention`.
`staticSite` (`{spa?, cleanUrls?, redirecciones?, auth?}`) son las opciones de una web estática
(§5.8): en un servicio `image` su presencia lo marca como web subida a Skyway, y
en uno `git` valen con `builder: 'static'`.

### 3.1 Borrado de proyectos y servicios, y datos sin proyecto (`purge.ts`)

Borrar un proyecto o un servicio borra **siempre** sus datos; no hay opción para
conservarlos (hasta la 0.35 los volúmenes solo se borraban con `?volumes=true`,
una casilla que venía desmarcada). Un volumen que sobrevive a su proyecto es
peligroso: los volúmenes se nombran por slug (`skyway-<proyecto>-<servicio>-data`,
`skyway-<proyecto>__<prefijo>__<clave>` en las pilas) y se crean con
`Binds "nombre:ruta"`, sin etiquetas, así que un proyecto nuevo con el mismo
nombre y un servicio con el mismo nombre montaba los datos viejos.

Orden del borrado (la API exige la confirmación con el nombre, §7.3 y §7.4, y
Docker disponible: sin él responde 503 sin tocar nada):

1. Marca sus servicios como «eliminándose» (`markServicesDeleting`): mientras
   dura el borrado, un despliegue nuevo (webhook de GitHub, autodeploy,
   `deploy-all`, botón) nace cancelado y uno que estaba construyendo se cancela
   antes de crear el contenedor. Cancela los despliegues en cola o en marcha y
   espera hasta 15 s a que terminen (uno a medias volvería a crear contenedor,
   red y volumen).
2. Retira sus contenedores por etiqueta (réplicas y restos de intercambios) con
   sus volúmenes **anónimos** (`v: true`; nunca afecta a los que tienen nombre).
   Si falla la parada, se intenta igualmente la retirada forzada. **Si un
   despliegue no termina de cancelarse, o algún contenedor no se puede enumerar
   o retirar, el borrado se interrumpe aquí con 409** y la lista de motivos en
   `warnings`, sin tocar volúmenes ni filas: seguir dejaba un contenedor sin
   proyecto, sirviendo su dominio y montando su volumen (que por estar en uso no
   aparece en «Datos sin proyecto»). Reintentar es seguro.
3. Borra los volúmenes que declaran (`serviceVolumeNames`: el de datos de una
   base de datos y los de `config.volumes`), salvo los que declare un servicio
   que se queda —las pilas comparten volumen entre servicios; con otro proyecto
   es una coincidencia de nombres y se avisa—, los que empiecen por el prefijo
   de un servicio (`skyway-<p>-<s>-`) o de un proyecto (`skyway-<p>__`) de
   **otro proyecto** (por la ambigüedad de los guiones, `a` + `b-c` y `a-b` + `c`
   generan los mismos nombres: sin esto, borrar el primero se llevaba una ruta
   quitada del segundo, aunque fuera de otra cuenta; se conserva con aviso) y
   los que monte otro contenedor.
4. Borra las imágenes que Skyway construyó para ellos (`skyway/<p>-<s>:…` de sus
   despliegues) que ningún otro servicio referencia; nunca las de los servicios
   de imagen. Sin `force`: una imagen en uso no se borra (aviso).
5. Borra sus copias de seguridad en disco (`DATA_DIR/backups/<serviceId>`).
6. Proyecto: borra su red privada (nunca `skyway-edge`, la de plataforma,
   aunque el proyecto se llame «edge») y su red de borde, desconectando antes
   a Traefik (`retirarRedDeBorde`; si falla, el conciliador la retira después).
7. En la base del panel: cierra (resuelve y marca como leídas) sus alertas,
   borra el informe de importación (`importReport:<id>`, lleva comandos con
   contraseñas) y el cliente de correo anterior, olvida `mailway.serviceId` si
   era uno de sus servicios, **libera sus reservas de dominio** y borra la fila
   (el resto cae en cascada).
8. Barre los restos de lo que se acaba de borrar que no figuraban en su
   configuración (una ruta quitada en Ajustes, volúmenes de un proyecto anterior
   con el mismo nombre borrado sin sus datos), con la regla de los huérfanos.

Lo que no se puede retirar a partir del paso 3 vuelve en `warnings` para
hacerlo a mano, y su texto queda también en el detalle de la auditoría
(`project_deleted`, `service_deleted`, recortado). Se conservan
a propósito el registro de auditoría (el detalle de `project_deleted` lleva el
slug), las métricas y el uso para facturación (caducan a los ~90 días), el
cliente de correo y sus buzones en Mailway (se suelta la referencia) y los
registros DNS de Cloudflare.

**Reservas de dominio** (`cloudflare_dns_records`, `mailway_dns_reservas`): no se
borran, porque el registro A sigue existiendo en Cloudflare y apuntando a este
servidor; pasan a `project_id = NULL`. Con NULL ningún proyecto coincide, así que
solo el administrador puede volver a asignarse el nombre (`domainguard.ts`), igual
que antes, y Ajustes → Cloudflare lo muestra como «Sin uso · proyecto eliminado».
Al arrancar la 0.36, una migración única (`migrations:deleted_project_refs_v1`)
hace lo mismo con las reservas que dejaron los borrados anteriores (las que
apuntan a un proyecto que ya no existe) y cierra las alertas abiertas de
proyectos o servicios que ya no existen.

**Datos sin proyecto** (Ajustes, solo administrador con sesión): volúmenes y
copias de seguridad que dejaron los borrados anteriores. Un volumen es huérfano
solo si se cumplen todas:

- nombre exacto de Skyway: `^skyway-[a-z0-9]+(-[a-z0-9]+)+-data([2-9]|[1-9][0-9]+)?$`
  o `^skyway-<slug>__<slug>__<slug>$` (los de Compose llevan `_`: `skyway_skyway-data`
  no encaja, y `skyway-data` tampoco);
- controlador `local` y **sin etiquetas** (las llevan los de Compose —Skyway,
  Traefik, Mailway— y los anónimos);
- no lo declara ningún servicio vivo (de ningún tipo; también `volumeName`);
- no lo monta **ningún contenedor**, aunque esté parado;
- no empieza por `skyway-<proyecto>-<servicio>-` de un servicio vivo ni por
  `skyway-<proyecto>__` de un proyecto vivo (rutas quitadas, ambigüedad de los
  guiones: `acme` + `prod-web` y `acme-prod` + `web` dan el mismo nombre).

Las copias huérfanas son las carpetas `backups/svc_<16 hex>` cuyo servicio ya no
existe (nunca `backups/skyway`, las del panel). Nunca es automático: el listado
solo propone y el borrado exige escribir «eliminar»; el servidor **recalcula** la
lista en ese momento y cada nombre pedido debe seguir siendo huérfano (el resto
vuelve en `skipped` con el motivo). Cada borrado se audita
(`orphan_volume_deleted`, `orphan_backup_deleted`). Cada carpeta de copias
muestra el nombre de su copia más reciente (`latestFile`, que lleva el proyecto
y el servicio). Nunca se usa `docker volume
prune`. Si se va a restaurar una copia del panel que incluya esos proyectos, no
deben eliminarse antes. Quedan fuera los volúmenes anónimos que dejaron
contenedores ya retirados (no se pueden atribuir; los redespliegues siguen
retirando el contenedor anterior sin ellos, porque son la única copia que
quedaría de los datos de una imagen cuyo `VOLUME` no se configuró como ruta
persistente), las imágenes `skyway/…` de proyectos borrados antes de la 0.36
(no son datos: se pueden reconstruir y ningún proyecto nuevo las hereda) y dos
instancias de Skyway contra el mismo Docker (los de la otra parecerían
huérfanos).

### 3.1 Plazos de conservación (`plazos.ts`, RGPD 3)

Una sola tabla (`PLAZOS`) con lo que se guarda con fecha y cuánto tiempo. Los
plazos los fija Legal (registro de tratamientos de Nubimio). La purga la hace el
planificador una vez al día (`plazosTick`, ajuste `plazos:ultima_purga`) y deja
en la actividad `plazos_purgados` si borró algo.

| Plazo | Tabla | Conservación |
|---|---|---|
| `actividad` | `audit_log` | 12 meses. Con una alerta crítica abierta, desde 30 días antes de que empezara |
| `correo_enviado` | `mail_log` | 12 meses; el asunto y la copia del texto se vacían a los 30 días |
| (sin fila propia) | `correos_preparados` | el texto y el PDF, 30 días; la fila, 12 meses, como `mail_log` |
| (sin fila propia) | `aprobaciones` | 30 días desde que se decide o caduca |
| `captacion` | `captacion_oportunidades` | 12 meses desde el último cambio, salvo las `aceptada`. `captacion_bajas` nunca se borra |
| `encargos` | `encargos_web_eventos` | 12 meses, solo de los encargos cerrados. El resto del encargo dura lo que su presupuesto |
| `minutos` | `minutos_trabajo` | 24 meses. Sin datos del cliente |
| `respuestas` | `captacion_respuestas`, `captacion_envio` y `envio_comercial_permisos` | 12 meses desde que se recibió el correo. Sin su texto ni su remitente, que no se guardan. El borrador, cifrado, se borra al atenderla |
| `lista_robinson` y `lista_robinson_sin_envio` | `lista_robinson` | 37 meses desde la consulta si después se dio permiso para escribir a esa dirección (`usada_at`); si no, un mes. Sin la dirección: su huella, el resultado y el comprobante cifrado |
| `aceptaciones` | `aceptaciones_legales` | 5 años desde el fin del contrato (`contratos_fin`, al eliminar la cuenta) |
| `declaraciones` | `declaraciones_contenidos` | Los permisos de las fotografías del cliente: 5 años desde el fin del contrato, como las aceptaciones |
| (90 días) | `alta_contenidos` y sus ficheros | Fotografías y textos del cliente: 90 días desde que se publica la web o se cancela el alta (`contenidos.ts`) |
| (90 días) | `solicitud_imagenes` y sus ficheros | Logotipo y fotografías de una solicitud de presupuesto: 90 días desde que se reciben o, si se contrata, desde que se acepta (`imagenessolicitud.ts`) |
| (30 días) | `whatsapp_archivos` y sus ficheros | Imágenes, stickers y audios recibidos por WhatsApp: 30 días desde que llegan, o antes si se elimina la conversación (`whatsapparchivos.ts`) |
| `documentos` | `documentos` y sus PDF | 5 años desde el fin del contrato, como las aceptaciones. Con una reclamación abierta (`conservar`) no se borran; los propios de Nubimio, tampoco |
| `facturas` | `workspace_invoices` | Nunca se borran solas: a los 6 años de su emisión se abre un aviso |
| `visitas` | `visitas_dia` | 25 meses |
| `visitas_detalle` | `visitas_detalle` | 13 meses |
| `gastos` | `gastos` y sus justificantes | Igual que las facturas, desde la fecha del gasto |
| `asistente` | `asistente_dias` y sus avisos, cierres y cambios de máximo | 6 años desde la factura, que es del mes siguiente. Las conversaciones, 30 días |

Los datos de la analítica completa están en otro volumen y los borra el medidor
con sus propios plazos ([ANALITICA.md](ANALITICA.md)).

Las alertas resueltas tienen su propio plazo, más corto (90 días, `db.ts`).
Los meses se cuentan por el calendario (UTC).

**Registros de los contenedores: 90 días** (`registroscontenedores.ts`). Llevan
las IP de las visitas. Docker solo acota el tamaño (`max-size` 10 MB × 3, en
`docker/containers.ts` y en `docker-compose.yml`; vale para los contenedores que
se crean después de ponerlo). Con el recorte activado, una vez al día Skyway
lanza su propia imagen (`tools/recortar-registros.ts`; sin red, sin permisos
adicionales y con `<raíz de Docker>/containers` como único montaje) y borra lo
anterior a 90 días de los registros json-file de cada contenedor, por su id.
- Lo vencido se sobrescribe con espacios, que el lector de Docker ignora. El
  fichero no cambia de tamaño: si encoge, `docker logs` se bloquea hasta reiniciar
  el contenedor. El dato desaparece, pero no libera disco, que ya limita la
  rotación. Los ficheros rotados vencidos enteros sí se borran. Lo comprueba con
  Docker `scripts/registros/prueba-real.sh`.
- Los contenedores de Mailway (`mailway-*`) quedan fuera: el registro de su motor
  es hoy la única copia del tráfico del correo (Ley 25/2007, 12 meses).
- Una línea ilegible se conserva, y todo lo posterior. Eso, un fallo o un
  fichero sin revisar abren un aviso en Alertas y se reintenta cada hora.
- Apagado por defecto. Rutas, solo con la sesión del administrador:
  `GET /api/system/registros` → `{ activo, dias, ultimo }`,
  `PUT /api/system/registros` `{ activo }` y
  `POST /api/system/registros/contar` → `{ cuenta }` (no cambia nada, 5/min).

### 3.2 Exportación de los datos de una cuenta (`exportaciones.ts`, RGPD 1)

Tabla `exportaciones` (sin clave foránea: la fila es la prueba de la entrega y
sobrevive a la cuenta): `estado` (`preparando`, `lista`, `error`, `caducada`),
`bytes`, `sha256`, `pedida_por`, `via` (`admin` o `portal`) y las fechas. El ZIP
va en `DATA_DIR/exportaciones` (0600, fuera de las copias externas) y caduca a
los 7 días (`exportacionesTick`). Contenido, rutas y límites en
[AREA-CLIENTES.md](AREA-CLIENTES.md), «Exportación de los datos de la cuenta».

### 3.3 Fin del contrato y supresión de los datos (`supresion.ts`, RGPD 2)

Solo el administrador con la sesión del navegador (ni `sky_` ni `skg_`), y
confirmando con el nombre de la cuenta. Pantalla: ficha de la cuenta, pestaña
«Datos» (`DatosTab.tsx`), con la copia de los datos, el fin del contrato y la
supresión, en ese orden:

- `POST /api/workspaces/:id/fin-contrato` `{ confirm, date?, noticeEmail?, noticeVia? }` →
  `{ finAt, avisado, previsto }` (`fincontrato.ts`). Sin `date`, o con la de hoy, termina en
  ese momento. Con otra (`AAAA-MM-DD`, hasta un año: `400 invalid_end_date`) termina al
  acabar ese día en Madrid: se guarda en `contratos_fin_previsto`, el cliente recibe la fecha
  (`legal_fin_previsto`) y todo sigue igual hasta entonces, también las cuotas mensuales. La
  ficha propone el final de lo que el cliente ya ha pagado (`pagadoHasta`) y, si faltan menos
  de 30 días, 30 días después de la solicitud (`fechaPropuesta`). Si después de ponerla contrata algo, no se aplica: sale en «Pendiente» (`fin_contrato_sin_aplicar`).
- **Cuotas anuales** (Legal, 23-12-2026): la que vence después de pedir la baja
  (`pedido_at`, que no cambia al mover la fecha) no se cobra otro año ni se recuerda. Si el
  fin llega más de 30 días después de ese vencimiento, los días que pasen de 30 se cobran a
  precio de la cuota (`ampliaciones`: un cargo puntual al terminar) y el correo de la fecha lo
  dice antes. La del dominio es distinta: si caduca antes del fin se renueva, porque los
  servicios lo necesitan; si caduca después, ni se factura ni se renueva y el titular recibe
  sus dos avisos. Al deshacer el fin, el año pendiente se cobra entero y los días que ya
  estén en una factura se descuentan.
- **A qué dirección se avisa** (`direccionaviso.ts`): nunca a un buzón de la cuenta, porque se
  cierra. Si el correo de facturación lo es, vale el del titular; si tampoco sirve, la ruta
  responde `409 notice_address_needed` hasta que llega otra dirección (`noticeEmail`;
  `400 notice_address_closing` si es de un dominio de la cuenta) o consta cómo se le ha
  avisado (`noticeVia`, en la actividad como `contrato_fin_avisado_otra_via`). Desde el fin,
  esa dirección es también la de facturación; al deshacerlo vuelve la anterior.
- **En la fecha** (`finesDeContratoTick`, antes de facturar), todo en una transacción: anota
  `contratos_fin` (idempotente), cancela el plan y las cuotas (guarda cómo estaban en
  `contratos_fin.antes`) y pide el corte de la web y el correo, el mismo que el del impago
  con `cortes_impago.motivo = 'contrato'`. Las claves de IA responden 403 y no se crean
  claves, buzones ni alias (`409 contract_ended`). **No se borra nada**. Pagar una factura antigua no levanta
  este corte, y una factura sin pagar se reclama sin anunciar una suspensión.
- **Recepción del correo** (Legal, 23-12-2026): los buzones cerrados siguen recibiendo
  durante el plazo de descarga, para entregar los mensajes al cliente. Al día siguiente de
  acabar (`cerrarRecepciones`) rechazan el correo y quien escribe recibe el error. Si el
  cliente lo pide antes por escrito, `POST /api/workspaces/:id/fin-contrato/recepcion`
  `{ confirm, closed, request }` la cierra o la vuelve a abrir, y `request` (fecha y vía)
  queda en la actividad (`contrato_recepcion_admin`). Lo aplica Mailway
  (`receptionClosed`, si declara `features.receptionClosed`) y se repite cada 10 minutos
  hasta que lo confirma (`cortes_impago.recepcion_at` y `recepcion_hecho`). Si todos los
  dominios de la cuenta ya reciben en otro proveedor (`recepcionExterna`, que mide Mailway),
  se cierra a los tres días (`cerrarSiRecibeFuera`, cada hora; desde cuándo, en
  `correo_fuera_at`): con los buzones abiertos, lo que otros clientes escriban a esa
  dirección se quedaría aquí. Si uno vuelve, o al abrirla una persona, se cuenta de nuevo; si
  Mailway no responde, no se cierra. Al deshacer el
  fin vuelve a abrirse, también si la cuenta queda suspendida por impago.
- **Qué cuenta como volver**: un presupuesto aceptado o una cuota contratada después del fin
  (`HA_VUELTO`, en `legal.ts`). Aceptar un documento legal suelto, no: con el contrato
  terminado ni se ofrece ni se admite (`409 contract_ended`).
- El cliente recibe `legal_fin_contrato`, de tú: qué se ha retirado, los 30 días para
  descargar sus datos (cuentan desde el aviso, que sale al empezar el día siguiente al fin; es la
  misma fecha que se anunció, `descargaPrevista`), cómo pedir los mensajes de sus buzones y el código de traslado de
  sus dominios, y la caducidad de cada uno. Después se suprime en 30 días como máximo, o
  antes si lo pide por escrito. Un aviso que no sale se repite cada hora
  (`contratos_fin.aviso_at`) y, pasada la primera, está en «Pendiente» (`fin_contrato_sin_aviso`).
- **Un alta a medias se detiene** (`detenidaPorFin`, en `altaweb.ts`): no se compra el
  dominio, no hay recordatorios y la página del cliente no pide nada (`contratoTerminado`,
  estado `cancelada`). Sale en «Pendiente» (`fin_contrato_alta_a_medias`), porque está pagada
  y sin entregar. Si el fin se deshace, continúa donde estaba.
- `contract_end` en la cuenta (`GET /api/workspaces` y `/:id`): `null` o
  `{ at, ended, downloadUntil, mailClosedAt }`, la misma forma que `contractEnd` en el Área de clientes.
- `POST /api/workspaces/:id/fin-contrato/deshacer` `{ confirm }` → `{ cuotas, avisado }`:
  quita la fecha o anula el fin, y vuelven el plan, las cuotas, la web y el correo. Deshecho
  el mismo día se factura como si no hubiera terminado; después, desde ese momento. El año
  que venció con la baja pedida se cobra entero (con un cargo aparte si el siguiente vence en
  el mismo ciclo, que solo cobra un vencimiento). Con la
  cuenta suspendida por impago, los servicios esperan al pago. No se puede con la supresión
  pedida (`409 deletion_requested`). Se avisa solo a quien sabía que terminaba
  (`legal_fin_anulado`, pendiente en `contratos_fin_anulado` hasta que sale).
- Los contratos que terminaron antes de existir este corte no se cortan automáticamente:
  salen en «Pendiente» (`contrato_con_servicios`) y una persona retira sus servicios con el
  mismo botón.
- Si el cliente vuelve (otra aceptación, presupuesto aceptado o suscripción
  posterior), ese fin deja de contar y queda en la actividad
  (`contrato_reanudado`): hay que terminar otra vez para suprimir, y los 5 años
  de sus documentos cuentan desde el último fin. Con una suscripción o un
  proyecto en marcha no vence ninguno (`reanudarContratos`, en `legal.ts`). La web y el
  correo vuelven con una cuota activa que no sea solo la de un dominio (`levantarAlVolver`).
- `POST /api/workspaces/:id/supresion` `{ confirm, via, renuncia? }` →
  `200 { supresion }` (hecha) o `202` (pendiente). `via`: `correo_cuenta`,
  `sesion_cliente` o `fin_contrato` (cómo se comprobó que es el cliente).
  Exige el contrato terminado (`409 contract_active`), ningún alta en marcha
  (`409 provision_running`). El cliente tiene 30 días para descargar desde el
  aviso (`descargaHasta`; Reglamento (UE) 2023/2854, art. 25.2.g): dentro de
  ese plazo, `fin_contrato` se rechaza (`409 download_period`) y, si lo pide el
  cliente, hace falta una exportación descargada por él o su renuncia por
  escrito en `renuncia` (`409 delivery_missing`). `fin_contrato` exige además
  que el aviso haya salido (`409 notice_missing`). Idempotente: una supresión
  por cuenta. Las dos rutas POST admiten 5 peticiones por minuto.
- `GET /api/workspaces/:id/supresion` → `{ finContrato, finPrevisto, finMaximo, servicios, retirados, avisado,
  anualidades, impago, descargaHasta, deuda, archivadosQueSeBorran, supresion }`.

Pasos, en este orden e idempotentes (`pasos` en la fila):
1. **Correo**: en Mailway, los clientes con la referencia de la cuenta o de
   uno de sus proyectos (`acceptedClientRefs`): primero sus dominios (con sus
   buzones, `DELETE /api/domains/:id?confirm=`), después el cliente
   (`DELETE /api/clients/:id`). Un 404 de Mailway (con su `code`) cuenta como
   hecho; el de un proxy, no. Un 503, un 409, Mailway sin responder o sin
   configurar cuando la cuenta tuvo correo dejan la supresión `pendiente` con el motivo, y
   `supresionesTick` la reintenta cada 15 minutos. Antes de seguir se comprueba
   que no queda ningún cliente de la cuenta.
2. **Proyectos**: `purgeProject` de cada uno (sin Docker, pendiente).
3. **Datos**: se borran las personas (y con ellas sesiones, llaves, códigos y
   enlaces), WhatsApp, las claves de IA, los avisos, los de la administración que
   la nombran (`avisosdecuenta.ts`) y los ZIP de sus
   exportaciones (con una en preparación, `409 export_in_progress` al pedirla); se vacían los datos
   personales de solicitudes, presupuestos (salvo los aceptados si hay deuda,
   con sus versiones y eventos), `mail_log` (también los correos anteriores a la
   cuenta, que constan sin ella), `altas_web` (también las
   direcciones y los enlaces de sus buzones y el dominio que trajo el cliente) y la oportunidad de captación de la
   que nació, con sus respuestas. De los documentos (`suprimirDocumentos`) solo
   se quedan los que firmó el cliente, los archivados que prueban un contrato o
   un pago (`prueba` en `TIPOS_DOCUMENTO`) y los que tienen una
   reclamación abierta, sin notas ni acceso; el resto se borra con sus PDF
   (`archivadosQueSeBorran` lo avisa antes en el panel). Con facturas emitidas, la cuenta se anonimiza
   («Cliente suprimido ‹código›») y queda suspendida; con deuda conserva,
   bloqueados, nombre, NIF, dirección y correo hasta el cobro o 5 años (CC
   art. 1964.2): `supresionesTick` los borra entonces, sin repetir el
   certificado (`cobro_cerrado_at`). Qué ocurre con cada tabla, en
   `supresiontablas.ts`: la prueba exige que estén todas. Sin facturas ni deuda, la cuenta se elimina.
   De cada dominio comprado para la cuenta se guardan el nombre, la caducidad y el
   nombre y el correo de su titular, solo para avisarle antes de que caduque
   (`titulardominio.ts`); `supresionesTick` borra todo 30 días después de caducar o de
   trasladarse, y el certificado lo dice.
4. **Stripe** (`stripeficha.ts`): si la cuenta tiene ficha de cliente, se
   elimina (`DELETE /v1/customers/:id`, sin vuelta atrás). Los cobros ya hechos
   se quedan en Stripe 6 años y nunca se ocultan. No se elimina con deuda, saldo
   sin aplicar, un cobro en curso, una devolución pendiente o una disputa
   abierta: la supresión termina, el certificado lo dice y `supresionesTick` lo
   repite cada hora. Si Stripe falla, el certificado espera un día. En
   `supresion.stripe`: `null` (sin ficha) o `{ eliminada, motivo }`.
5. **Borrado completo** (`borradoreal.ts`): el certificado no se envía hasta que lo
   borrado deja de estar también en los ficheros. En la base del panel, SQLite
   sobrescribe lo borrado (`secure_delete`), se vacía el registro de escritura y la base
   se compacta una sola vez, en el primer arranque. En Mailway se lee `borradoReal` de
   `GET /api/integrations/info`: motor, correo web, sus bases y ningún motor
   anterior; el del motor lo pide la copia externa ([COPIAS.md](COPIAS.md) §9.2). Se
   comprueba también que la cuenta no ha vuelto a tener correo en Mailway, por ejemplo al
   restaurar una copia suya. Se repite cada 15 minutos (`borrado_real_at`, y el motivo de la espera en
   `borrado_real_falta`). A los 20 días sin terminar, aviso a la administración.
6. **Certificado**: correo de tú (`legal_supresion`) al contacto guardado
   antes de borrar, con lo suprimido, lo conservado y por qué, la caducidad de
   las copias (210 días desde el borrado completo, `DIAS_COPIAS`) y el código de traslado de los dominios.
   El envío está apagado de fábrica (Legal, 22-12-2026): el certificado queda en
   espera (`certificadoEnEspera`), con el contacto guardado, y sale en «Pendiente» y en
   Área de clientes → «Certificados de supresión», donde se activa.
   `GET · PUT /api/supresiones/certificados` `{ envio }` (administrador con la sesión
   del navegador) → `{ envio, enEspera: [{ id, codigo, hechaEn }], fueraDePlazo }`; al activarlo,
   `supresionesTick` envía los que esperan.
   El contacto se guarda hasta 30 días después de enviarlo, o 90 desde la supresión si
   no puede salir (Legal). `fueraDePlazo` lista las peticiones que pasan del plazo, con
   su contacto, para escribir al cliente. Después se vacían el contacto, el
   nombre y el texto de la renuncia (queda su fecha), también en el registro de
   correo: queda el código de cliente. La
   auditoría lleva siempre el código, nunca el nombre.

Se conservan `aceptaciones_legales`, los documentos que prueban el contrato o un pago, `audit_log`, las facturas y
`captacion_bajas`. La tabla `supresiones` (sin clave foránea) es el registro de
lo hecho (art. 5.2).

**Una cuenta suprimida no vuelve** (`cuentasuprimida.ts`): reactivarla,
rellenar sus datos o darle personas, proyectos o suscripciones responde `409`.
Si el cliente vuelve, estrena cuenta.

**Restaurar una copia.** Al arrancar, `revisarSupresiones` reabre toda
supresión hecha cuya cuenta vuelve a tener personas, proyectos o datos sin
anonimizar, y `importarSupresionesTrasRestaurar` importa las filas de
`DATA_DIR/supresiones-tras-restaurar.json` (las de la copia más reciente, que
deja ahí la restauración; solo ids, cuenta, deuda, vía y fechas): las dos
vuelven a aplicarse sin repetir el certificado. Si la cuenta tiene personas o
proyectos creados después de suprimirla, no vienen de la copia: no se borra
nada y se avisa a la administración. El fichero se borra siempre
tras leerlo; si no se puede leer, también se borra y se avisa al
administrador, sin su contenido, de que hay que generarlo de nuevo.

---

## 4. Modelo de seguridad

- **Contraseñas**: hash **scrypt** (`crypto.scryptSync`, N=16384, salt de 16 B,
  64 B de salida), formato `s2:salt:hash`, comparación en tiempo constante
  (`timingSafeEqual`). Nunca se guardan ni registran en claro. (`util.ts`)
- **Sesiones**: JWT **HS256** (algoritmo fijado en firma y verificación) en cookie
  `httpOnly`, `SameSite=Lax`, `Secure` sobre HTTPS, TTL 30 días. Por HTTPS se
  llama `__Host-skyway_token`, que una aplicación de un subdominio no puede
  escribir, y no se acepta el nombre sin prefijo; por HTTP, `skyway_token`. El `session_epoch`
  del usuario invalida todas las cookies previas al cambiar/restablecer contraseña.
  Rotar `jwtSecret` (Panel de seguridad) invalida **todas** las sesiones.
- **Claves de Ajustes** (token global de GitHub, bot de Telegram, claves de
  Stripe, contraseña del correo saliente, tokens de Mailway y token de
  Cloudflare): se guardan cifradas (`ajustessecretos.ts`, AES-256-GCM con `registrador-secrets.key`, que
  está en la carpeta de datos y no en la base). Al arrancar se cifran las que
  guardó una versión anterior. Si no se pueden descifrar, no se cobra ni se
  envía con ellas ni se sustituyen: se genera una alerta crítica con las que hay
  que volver a guardar (`avisosecretos.ts`). Volver a una versión anterior al
  cifrado obliga a guardarlas otra vez.
- **Tokens de API** (`sky_…`): se guardan **hasheados** (sha256); el valor en
  claro solo se muestra al crearlos. Heredan los permisos del usuario, son
  revocables y caducables, y quedan auditados. Crear tokens/passkeys exige
  **sesión de navegador** (`requireSession`), no un token: un token robado no
  puede fabricarse acceso persistente. La única otra vía es la terminal del
  servidor (`tools/token.ts`, §9), sin endpoint HTTP: quien la ejecuta ya
  controla el Docker en el que corre Skyway.
- **Claves de gestión** (`skg_…`, §6.9.1): la credencial del panel de Nubimio
  (la web pública). Solo abren una lista cerrada de rutas del negocio, y solo
  junto a la sesión del panel de una persona administradora (un secreto que
  sale al entrar), comprobada en cada petición;
  nunca cuentan como sesión, no controlan el servidor, no crean credenciales
  y no cambian a dónde va el dinero. Hasheadas (sha256), revocables al
  instante y creadas solo con sesión de navegador.
- **Roles**: `admin` (control total del servidor), `owner` (propietario de un
  workspace: gestiona sus proyectos, crea sub-usuarios en él, acota sus módulos y
  ve su facturación; nunca toca ajustes del servidor, otros workspaces, su propia
  cuota ni la concesión de módulos) y `member` (limitado a los proyectos que se le
  asignan dentro de su workspace). `assertProjectAccess` protege cada recurso de
  proyecto; `assertProjectManage`/`assertWorkspaceAccess` protegen la estructura y
  la cuenta. La creación de sub-usuarios exige **sesión de navegador**
  (`requireSession`), como los tokens/passkeys.
- **Cuota agregada y módulos**: cada workspace tiene una cuota (CPU, RAM, disco,
  proyectos, servicios, usuarios) acotada a **todos sus proyectos en total**
  (`quota.ts`). Se comprueba al crear proyectos/servicios/usuarios y al subir los
  recursos de un servicio; un workspace **suspendido** detiene despliegues y
  operaciones nuevas. El admin la amplía/recorta en vivo; el propietario solo
  **acota** (desactiva) los módulos concedidos, nunca los amplía. La comprobación
  de cuota es atómica (lectura+escritura síncrona, sin `await` intermedio) y
  cubre todas las dimensiones.
- **La cuota como tope real** (`tope.ts`, [CONSUMO-CUENTAS.md](CONSUMO-CUENTAS.md)):
  cada cuenta tiene un modo de consumo, propio o heredado del plan. En `cerrado`
  y en `ampliable` todo servicio lleva límite de CPU y de RAM y la suma de
  límites × réplicas no pasa del tope (la cuota en `cerrado`; el techo en
  `ampliable`, donde lo consumido sobre la cuota se factura). Las guardas viven
  en `createService` y `updateService`, así que ningún camino que cree o cambie
  un servicio se las salta. `sin_tope` es el comportamiento anterior (la cuota
  solo suma lo que cada servicio declara) y es donde quedan las cuentas que ya
  existían: al actualizar no se frena a nadie. Las gates de módulo se aplican de verdad a
  propietarios y miembros (el admin las traspasa): bases de datos, consola de
  datos, archivos, backups, terminal, réplicas, dominios y cuentas de GitHub.
- **Token de Cloudflare del operador**: lo guarda el administrador (Ajustes →
  Cloudflare o `tools/cloudflare.ts`) y da acceso a **sus** zonas. Solo se usa
  en peticiones de un administrador (cookie o token `sky_` de un admin): para
  un propietario o un miembro no se lee el token, no se consulta la IP y no
  sale ninguna petición a Cloudflare, ni directa ni a través de Mailway (el alta
  de correo de quien no es admin va con `autoDns: false` y `?soloCliente=1`, y
  la del admin solo pide `autoDns` a un Mailway que declara
  `features.cloudflareSoloCrear`).
  Al editar un servicio solo se procesan los dominios **nuevos** respecto a la
  base de quien edita (`domainsBase`): un administrador que guarda el servicio
  de un cliente, aunque sea con un formulario anterior a un cambio del cliente,
  no crea los registros de los dominios que puso el cliente. Los nombres
  creados quedan reservados al proyecto para el que se crearon hasta que el
  administrador borra su registro (también si Cloudflare lo creó pero su
  respuesta se perdió: al reintentarlo, un A hacia este servidor con el
  comentario «Skyway» se anota). Lo mismo con los nombres A, AAAA o CNAME que
  Mailway crea para el administrador (autoconfiguración y webmail del correo,
  tabla `mailway_dns_reservas`): siguen apuntando aquí aunque se borre el
  dominio de correo o se desconecte Mailway, y solo su proyecto (o el
  administrador, que puede reasignarlos) puede asignárselos. Nunca se modifica un registro y solo se
  borra, a petición del administrador, uno que creó Skyway y nadie ha cambiado
  (§7.13).
- **Anti fuerza bruta**: límite por IP (8 intentos / 15 min) en login por
  contraseña y por passkey. La IP real se obtiene respetando el proxy **solo**
  de rangos privados/loopback (`config.trustProxy`), de modo que un cliente en
  internet no puede falsear `X-Forwarded-For` para evadir el límite. Lo mismo
  vale para `X-Forwarded-Host` y `X-Forwarded-Proto` (HSTS, cookie `Secure`,
  guarda CSRF y URLs públicas del panel): solo cuentan si los envía un proxy
  de confianza.
- **IP real detrás del proxy de Cloudflare** (`docker-compose.yml`): Traefik
  respeta el `X-Forwarded-For` que manda Cloudflare solo en el 443 y solo si la
  conexión viene de sus rangos publicados (`CLOUDFLARE_IPV4` y
  `CLOUDFLARE_IPV6` en `domains.ts`; una prueba comprueba que coinciden con el
  compose). Las apps reciben así la IP del visitante: la primera de
  `X-Forwarded-For` empezando por la derecha que no sea de Cloudflare ni de la
  red de Docker (lo de su izquierda lo puede escribir el visitante).
  `X-Real-Ip` sigue siendo la del nodo de Cloudflare, y `CF-Connecting-IP` solo
  es fiable si la petición llega de Cloudflare: cualquiera que conecte
  directamente puede escribirla. De cualquier otra IP, Traefik borra las
  cabeceras `X-Forwarded-*` como siempre. En el 80 no se confía en nadie: con
  el modo SSL/TLS «Flexible», Cloudflare entra por ahí diciendo «https» y, si
  se le creyera, la web se serviría sin cifrar entre Cloudflare y el servidor
  en lugar del bucle que Skyway detecta y avisa. El panel no cambia: su
  `trustProxy` solo confía en rangos privados, así que detrás de Cloudflare
  su límite de intentos cuenta la IP del nodo de Cloudflare, como antes, y
  nadie puede falsearla.
- **Cabeceras de seguridad** (todas las respuestas, `app.ts`): `Content-Security-Policy`
  (mismo origen; sin scripts externos ni inline), `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `Cross-Origin-Opener-Policy: same-origin`, `Permissions-Policy` restrictiva y
  `Strict-Transport-Security` sobre HTTPS. Única excepción de la CSP:
  `form-action` admite además `https://github.com`, porque crear la GitHub App
  exige que el navegador envíe el manifiesto por POST a github.com (no hay forma
  servidor-a-servidor). No afecta a scripts, estilos ni peticiones.
- **Tamaño del cuerpo** (`app.ts`): JSON de hasta 1 MB (8 MB en el proxy del
  gateway de IA y 100 MB binarios en la subida de archivos) y, como máximo,
  20 000 elementos (elementos de lista más claves de objeto, en todo el
  cuerpo; `superaTopeElementos` en `topecuerpo.ts`). Pasado el tope responde
  400 `demasiados_elementos` antes de que corra ningún handler ni esquema:
  zod 3 recorre una lista entera aunque pase de `.max()` (aviso
  GHSA-mrhx-c7xc-m3w5). Quedan fuera el proxy del gateway (`/gw/…`) y los
  webhooks (`/api/webhooks/…`), que no validan el cuerpo con zod.
- **Saltos a GitHub**: el estado anti-CSRF de crear e instalar la App viaja
  **firmado** (HS256 con el secreto de sesión, 30 min) en vez de guardado, y al
  volver se comprueba además que la sesión sea la del mismo usuario. Las rutas de
  retorno exigen sesión de navegador; las de creación, además, rol admin.
- **Webhooks**: firma **HMAC-SHA256** verificada con comparación en tiempo
  constante sobre el cuerpo crudo. El de la GitHub App usa el secreto que GitHub
  generó al crearla, y antes de desplegar comprueba que el proyecto del servicio
  tenga conectada **esa** instalación (si no, cualquiera que instalase la App en
  un repo homónimo dispararía despliegues ajenos). El webhook de Stripe añade
  tolerancia temporal (anti-replay) y solo actúa si Stripe confirma
  `payment_status == paid`; las claves de Stripe se guardan en `settings` y nunca
  se devuelven en claro.
- **Consola de BBDD y explorador de archivos**: todo corre **dentro** del
  contenedor con exec; las consultas/rutas viajan como variables de entorno del
  exec, **nunca interpoladas en el shell**. La consola tiene modo solo-lectura
  por defecto (reforzado en el propio motor). El mismo patrón cubre el comando
  previo al despliegue y la copia de datos entre bases: el comando y las URLs de
  conexión viajan por entorno y el shell los lee con `"$VAR"`. En el comando
  previo, además, los nombres que la CLI de Docker respeta en su entorno no se
  le entregan como entorno (ver «Pipeline de despliegue»). El comando al parar
  (`stopCommand`) sigue el mismo patrón: viaja en `SKYWAY_STOP_CMD` del exec y se
  ejecuta con la orden fija `eval "$SKYWAY_STOP_CMD"` dentro del contenedor del
  servicio. A diferencia del comando de arranque, que solo corre al desplegar,
  se ejecuta en el contenedor en marcha en cada parada, también al pulsar
  Reiniciar: equivale a la terminal (`POST /services/:id/exec`) y tiene sus
  mismas protecciones. Guardarlo exige el módulo «Terminal de comandos» y un
  workspace no suspendido (la administración lo salta), y el cambio queda en la
  auditoría como `service_stop_command`, con los primeros 120 caracteres.
  `rootDir` y `dockerfilePath` se confinan al repositorio clonado (`paths.ts`).
  `rootDir` se normaliza al guardar y al desplegar (`normalizeRootDir`): «/» y
  «./» son la raíz del repositorio, «/apps/api/» es `apps/api`; lo que se sale
  (`..`, `a/../../b`) se rechaza con 400 al guardar y con «rootDir fuera del
  repositorio» al desplegar.
- **Webs estáticas** (§5.8): el contenido que se sube es de quien lo sube y
  Skyway nunca lo ejecuta ni lo sirve desde el origen del panel: se guarda en
  disco, se descarga siempre como adjunto (por WebDAV, además, con
  `Content-Security-Policy: sandbox`) y solo se publica dentro de la imagen de
  la web, en su propio dominio. Toda ruta que llega de fuera (nombre de
  archivo, entrada de un ZIP, URL de WebDAV, cabecera `Destination`) pasa por
  `normalizarRuta` y por la comprobación de que sigue dentro de la carpeta de
  la web; un ZIP con `..` se rechaza entero y sus tamaños declarados no se
  creen. Lo oculto (`.git`, `.env`) no entra en la imagen ni se sirve. Las
  **credenciales propias de la web** son otro plano de acceso, deliberadamente
  estrecho: usuario único y contraseña generada (sha256 guardado), válidas solo
  en `/dav/` y `/api/hosting/deploy` y solo para el contenido de esa web; no
  son una sesión ni un token de API, tienen su propio límite de fallos por IP
  y cada cambio queda en la auditoría con el actor `web:<slug>`. La contraseña
  de una web protegida se guarda como hash `$6$` de crypt y la API no lo
  devuelve.
- **Aislamiento de red entre proyectos** (§2, «Redes de borde»): los servicios
  de un proyecto solo comparten red con los de su proyecto (red privada) y con
  Traefik (red de borde); no alcanzan los contenedores de otro proyecto, el
  panel (`skyway:4000`) ni los de Mailway. `skyway-edge` es solo de la
  plataforma y de los proyectos que la administración mantiene en ella. Abrir
  esa red (desactivar el aislamiento, marcar un proyecto de plataforma) exige
  administrador con **sesión de navegador** y queda en la auditoría; un token,
  aunque sea de administrador, solo puede leer el estado, conciliar y aplicar
  lo ya decidido. Traefik no reenvía paquetes entre sus redes
  (`net.ipv4.ip_forward=0`). Los servicios desplegados antes de este cambio
  siguen en `skyway-edge` hasta que se vuelven a desplegar o se pasan con
  «Aislar ahora»; la alerta `red_borde_sin_aislar` los cuenta.
- **Gestión del cliente** (§6.6): el propietario de una cuenta, con sesión del
  panel o desde el Área de clientes, puede crear y quitar buzones y alias, cambiar
  contraseñas de buzón, suspenderlos, pedir enlaces de configuración, crear claves
  de IA (hasta el tope de claves de la cuenta) y dar acceso a personas de su
  equipo. No toca la cuota, el plan, los módulos ni el estado de la cuenta, y no
  gestiona a otro propietario. Cada operación vuelve a leer el cliente de la cuenta
  en Mailway y comprueba que el buzón, el alias o el dominio es de ESE cliente:
  un id de otra cuenta responde 404 como si no existiera y no cambia nada.
  Activar el correo de una cuenta y ver su actividad en Mailway son solo de
  administración.
- **Autoservicio (`selfService`)**: en «Área de clientes»
  (`PUT /api/portal-admin/settings`), tres interruptores, todos activos por
  defecto: `ai` (crear claves de IA), `mail` (buzones y alias) y `team` (personas
  con acceso). Con uno apagado, las escrituras de esa área responden
  `403 self_service_disabled`. Lo aplican las rutas del Área de clientes y, para
  quien no es administrador, las del panel: correo de la pestaña «Correo»
  (`/api/workspaces/:id/mail/*`), personas (`POST`/`PATCH`/`DELETE
  /api/workspaces/:id/members`, y el enlace de contraseña de otra persona) y
  creación de claves de IA (`POST /api/workspaces/:id/keys`); la administración
  no está sujeta. Las altas de personas que no hace la administración se limitan
  a 10 por hora y 30 al día por cuenta (`429 rate_limited`). No se apagan, a propósito, revocar una clave de
  IA (ante una filtración el cliente siempre puede cortarla) ni pedir un enlace de
  contraseña para uno mismo. Las lecturas siguen disponibles.
- **El cliente nunca ve costes ni lo interno**: `GET /api/workspaces/:id/ai/usage`
  devuelve a un propietario solo el precio de venta (sin `costCents`, ni en
  `totals`, `byModel`, `byKey` o `byDay`); `GET /api/workspaces/:id/services` no
  enseña presupuestos en borrador a un propietario; el Área de clientes no recibe
  la `provision` de las líneas ni lo que activa cada producto por dentro; y la
  actividad (`/timeline`, `/activity`) sale de una **lista blanca** (§6.7): ni
  correos de la administración, ni IP, ni notas internas, ni costes.
- **Secretos que se ven una sola vez**: la clave de IA creada desde el Área de
  clientes (`key`), la contraseña de un buzón nuevo o restablecido (`password`,
  que genera Skyway: 20 caracteres) y la clave de envío de Mailway (que no se ve
  nunca: solo su prefijo). Del secreto solo se guarda el hash (clave de IA) o nada
  (contraseña de buzón: va a Mailway). Ni los secretos ni las URL de
  configuración de un buzón van a la auditoría, a los avisos ni a los registros.
  Crear un buzón o restablecer su contraseña desde el panel exige **sesión de
  navegador** (`requireSession`): un token `sky_` robado no puede fabricarse
  credenciales de correo.
- **Claves de fichero**: además de `quote-links.key`, hay tres más en la carpeta
  de datos, con permisos 0600 y AES-256-GCM (formato `v1.<base64url>`), ajenas a la
  base de datos: `mail-secrets.key` cifra la clave de envío de Mailway del correo
  a clientes (`mail.mailway.keyEnc`), `servers.key` cifra el token de cada
  servidor remoto (`servers.token_enc`) y `ai-keys.key` cifra el secreto de la
  clave de IA de cada proyecto (`workspace_api_keys.secret_enc`), que Skyway
  necesita en claro para entregarlo a los servicios al desplegar. Una copia de la
  base sin su fichero no revela el secreto; sin el fichero, hay que volver a
  conectar Mailway, introducir el token o renovar la clave de IA del proyecto.
  Ninguno se devuelve por la API: solo `hasToken` y el prefijo de la clave.
- **Clave de envío de Mailway** (`mw_…`): se crea al conectar un buzón remitente
  (`POST /api/mail/mailway/connect`, solo con sesión de navegador); Mailway fija
  el remitente, así que no se puede enviar como otro buzón. Se manda solo a la
  dirección interna o pública del panel de Mailway (nunca a un dominio que sirva
  otro servicio de Skyway), sin seguir redirecciones, y cualquier texto con forma
  de clave se tacha en `mail_log` y en los errores. Al sustituir o desconectar la
  conexión, la clave anterior se revoca en Mailway.
- **Token de servidores remotos**: el `sky_` (Skyway) o `mwt_` (Mailway) de cada
  servidor se valida por su prefijo, se guarda cifrado, nunca se devuelve ni se
  audita (solo el nombre de los campos que cambian) y la comprobación no sigue
  redirecciones (llevarían el token a otro sitio). Crear, cambiar y borrar un
  servidor exige sesión de navegador. Al cambiar la dirección o el token, el
  estado vuelve a `unknown` hasta la siguiente comprobación.
- **Enlaces de contraseña** (`passwordlinks.ts`): invitación (`invite`, caduca a
  las **72 h**) y restablecimiento (`reset`, **2 h**), de un solo uso y con 32
  bytes aleatorios; solo se guarda el hash. El token viaja únicamente en el correo
  a la persona: quien lo pide (administrador o propietario) recibe `{ ok, sent }`,
  nunca la URL, para que un propietario no pueda quedarse con la cuenta de un
  miembro. Pedir uno nuevo anula los pendientes del usuario. Se canjean con un
  `UPDATE` condicionado (dos canjes a la vez no ganan los dos) y canjear cierra
  las sesiones (`session_epoch`) y revoca los tokens `sky_`, las llaves de acceso
  y los códigos de recuperación del usuario. Nunca valen para un administrador (ni se envían ni se canjean,
  tampoco si lo ascendieron después). Un enlace que no existe, ya se usó, caducó o
  es de un administrador da la misma respuesta (`404 invalid_link`). Límites: 20
  peticiones por IP y 15 minutos en las rutas públicas, y 5 enlaces por persona y
  hora en las de envío. Los usados o caducados se borran a los 30 días. Sin correo
  configurado no se crea el enlace (`sent: false`); sin dirección pública del
  panel, `409 panel_url_missing`.
- **Recuperación de la cuenta** (`recoverycodes.ts`, `routes/auth.ts`): dos vías
  que la persona usa sola desde «Recuperar el acceso», en la pantalla de acceso.
  - **Códigos de recuperación**, para cualquier cuenta, también de
    administración. Los genera la propia persona en «Mi perfil» con la sesión del
    navegador y su contraseña actual (un token `sky_` o una cookie sin la
    contraseña no bastan): 8 códigos de 16 caracteres de un alfabeto sin letras
    ni cifras que se confunden (unos 78 bits cada uno), que se muestran una sola
    vez; solo se guarda su hash. `POST /api/auth/recover` cambia la contraseña con
    uno de ellos y abre la sesión: un solo uso con consumo atómico en la misma
    transacción que el cambio, cierre de las demás sesiones (`session_epoch`) y de
    las del correo, y aviso por correo a la persona si hay correo configurado. No
    revoca tokens ni llaves de acceso: es un secreto de la propia titular,
    equivalente a su contraseña. La respuesta es la misma para un correo que no
    existe y para un código incorrecto, usado o de otra cuenta
    (`401 invalid_recovery`), y la búsqueda es una sola consulta por hash, exista
    o no la cuenta. Comparte con el inicio de sesión el tope por IP (8 fallos en
    15 minutos). **No hay bloqueo por cuenta**, a propósito: con 78 bits tantear
    no llega a ninguna parte, y un bloqueo por correo dejaría que cualquiera le
    cerrase la vía a otra persona.
  - **Enlace por correo pedido por la propia persona**
    (`POST /api/auth/recovery-link`), solo para cuentas que **no** son de
    administración y solo si hay correo y dirección pública del panel
    (`recuperacion.enlacePorCorreo` en `GET /api/auth/me`). Responde siempre
    `{ ok: true }`, sin esperar al envío: ni el cuerpo ni el tiempo dicen si la
    cuenta existe o es de administración. Es el mismo enlace de restablecimiento
    de arriba (2 h, un uso, revoca tokens, llaves y códigos al canjearse). Límites:
    5 peticiones por IP y 15 minutos, y por cuenta un enlace cada 10 minutos y 3
    al día, comprobados antes de crear nada (crear uno anula el vigente).
  - Echar a alguien de una cuenta borra también sus códigos: cuando otra persona
    le restablece la contraseña, al canjear un enlace o cuando la titular marca
    «revocar accesos» (`revocarCredencialesDeUsuario`). Si no, quien robó la
    contraseña y generó los suyos conservaría una puerta trasera.
  - Siguen valiendo la passkey, otro administrador (Usuarios) y, como último
    recurso, `reset-password` desde el servidor.
- **Superficie crítica**: quien accede a Skyway controla el Docker del host. El
  `docker-compose` publica la UI solo en `127.0.0.1:4000` (acceso por dominio+TLS
  vía Traefik, o túnel SSH). Recomendado: contraseña fuerte, dominio con TLS o
  VPN, y revisar la auditoría.

Ver el informe **[AUDITORIA.md](AUDITORIA.md)** para el detalle de hallazgos.

---

## 5. Tipos de servicio y sus opciones

Los tres tipos se editan con `PATCH /api/services/:id` (campo `config`). Cambiar
un campo de *redeploy* marca `needsRedeploy: true`; los recursos (CPU/RAM) se
aplican **en caliente**.

Una base de MySQL con un límite de hasta 1024 MB arranca sin `performance_schema`
(`--performance-schema=OFF`, `templates.ts`): con la configuración de serie ocupa
unos 235 MB. Hasta 512 MB, además, arranca sin el protocolo X y con memorias
pequeñas (búfer de InnoDB de un octavo del límite, 400 tablas abiertas y 60
conexiones a la vez): con la tienda de muestra pasó de unos 470 MB a unos 160, con
la misma velocidad. Se aplica al desplegarla. Si una aplicación necesita más
conexiones, hay que subir el límite por encima de 512 MB y desplegar la base.

| Opción | git | image | database | Notas |
| --- | --- | --- | --- | --- |
| `repoUrl`, `branch`, `rootDir`, `dockerfilePath`, `startCmd` | ✓ | — | — | build del repo |
| `buildCmd` | ✓ | — | — | comando de compilación con Nixpacks (equivale al «Build Command» de Railway) |
| `builder` | ✓ | — | — | `auto` (def.), `dockerfile`, `nixpacks` o `static` (web estática: la carpeta se publica sin compilar, §5.8). Elegirlo manda sobre `railway.json` (§5.3) |
| `staticSite` | ✓ (con `builder: static`) | ✓ (web subida) | — | opciones de una web estática: `spa`, `cleanUrls`, `redirecciones` y `auth` (§5.8). En `image`, su presencia marca el servicio como web subida a Skyway: `image`, `port`, `startCmd` y `volumes` dejan de poder editarse |
| `portAuto` | ✓ | — | — | interno: marca que el puerto lo puso Skyway y nadie lo eligió. Ver «Puerto interno» abajo |
| `githubInstallationId` | ✓ | — | — | instalación de la GitHub App con la que clonar (§5.4) |
| `connectorId` | ✓ | — | — | conector con token personal para clonar (null = token global) |
| `buildArgs` | ✓ | — | — | `--build-arg` |
| `image` | — | ✓ | — | imagen pública |
| `template`, `version` | — | — | ✓ | postgres/redis/mysql/mongo/minio |
| `port` (interno) | ✓ (def. 3000) | opcional (null = **worker**) | fijo por plantilla | Traefik enruta a este puerto |
| `domains` | ✓ | ✓ | — | Traefik + TLS; cada dominio registrable o con www nuevo llega con su pareja con o sin www (§5.5) |
| `dominiosSinPareja` | ✓ | ✓ | — | dominios cuya pareja con o sin www se ha descartado; solo los de `domains` a los que les falta (§5.5). No pide volver a desplegar |
| `hostPort` (público) | ✓ | ✓ | ✓ (⚠ expone BBDD) | salta Traefik; solo lo fija o cambia un administrador (403 para el resto) |
| `extraPorts` (públicos, TCP o UDP) | ✓ | ✓ (no en una web subida) | — | hasta 10, además de `hostPort`. Solo un administrador. Ver «Puertos adicionales» abajo |
| `cpus`, `memoryMb` | ✓ | ✓ | ✓ | en caliente |
| `diskMb` | ✓ | ✓ | ✓ | cuota orientativa, vigilada por el monitor |
| `healthcheckPath` | ✓ | ✓ | — | validación del deploy |
| `volumes` | ✓ | ✓ | fijo (su volumen) | conserva nombre al editar |
| `replicas` (1–10) | ✓ | ✓ | 1 | requiere sin volúmenes ni puertos públicos (`hostPort`, `extraPorts`); con «una sola copia», todas se detienen antes de arrancar las nuevas |
| `deployStrategy` | ✓ | ✓ | — | «Al desplegar»: `recreate` («Una sola copia») u `overlap` («Sin corte»); ausente = automática (§2). Con volúmenes o puerto público, siempre una sola copia. No pide volver a desplegar: vale desde el siguiente despliegue |
| `stopGraceSeconds` | ✓ | ✓ | ✓ (10–600) | gracia de parada (SIGTERM → SIGKILL), entero 0–600; ausente = `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` o 30 (§2). En una base de datos, de 10 a 600 y sin la variable de Railway: ausente = 30. Las paradas de Skyway leen siempre el valor actual; el `StopTimeout` del contenedor se actualiza en el siguiente despliegue. No pide volver a desplegar |
| `stopCommand` | ✓ | ✓ | — | comando al parar (hasta 1000 caracteres): se ejecuta dentro del contenedor antes del SIGTERM, con la gracia como plazo (§2). Guardarlo exige el módulo «Terminal de comandos» (§4). No pide volver a desplegar |
| `autoDeploy` | ✓ | — | — | sondeo de la rama; despliega al haber commit nuevo (opt-out) |
| `needs` | ✓ | — | — | interno: dependencias detectadas en el repo en el último despliegue (§5.5), con el correo y el `skyway.json`. Se reescribe en cada clonado |
| `integrationsPending` | ✓ | — | — | interno: variables que el `skyway.json` pide y esperan aprobación (§5.7): las bases, de cualquiera con acceso al proyecto; el correo, de quien lo gestiona. La tarjeta del servicio muestra «Pendiente de aprobar» |
| `backupSchedule`, `backupRetention` | — | — | ✓ | diario/semanal ~04:00 |
| `alertsMuted` | ✓ | ✓ | ✓ | silencia alertas del servicio |

**Puertos adicionales** (`puertospublicos.ts`; Ajustes del servicio → Dirección interna): `extraPorts`
es una lista de `{protocol: 'tcp' | 'udp', port, hostPort}`, para servicios que escuchan en varios
puertos, como un servidor de juegos. `hostPort` sigue siendo el principal, siempre TCP, y un servicio
sin adicionales se crea igual que antes.

- **Puerto público**: de 1024 a 65535. Sin él (`null` o ausente), Skyway asigna uno libre entre 20000
  y 29999 y lo guarda: no cambia en los despliegues. TCP y UDP no entran en conflicto entre sí.
- **No se admiten** (400) los de la plataforma, SSH, SFTP y el panel, ni en UDP los protocolos que sirven para ataques
  de amplificación (DNS, NTP, SSDP, Memcached…), tampoco como puerto del servicio. Uno que ya publica
  otro servicio, aunque esté detenido, responde 409.
- **Permisos**: solo un administrador (403 para el resto). El cambio queda en la auditoría
  (`service_ports`) y, con un token, envía un aviso (§7.2.3).
- **Despliegue**: se aplican al volver a desplegar, siempre con una sola copia y sin réplicas. Si
  otro programa del servidor ocupa el puerto, el despliegue falla y vuelve la versión anterior.
- **Solo IPv4**: por IPv6, Docker entregaría a todos los visitantes con la IP de su puente.
- **Cortafuegos**: Docker abre el puerto en el servidor, también con `ufw` activo; el cortafuegos del
  proveedor se abre aparte, con el mismo protocolo. Skyway no limita los paquetes por segundo: esa
  protección es del proveedor. Los límites de CPU y RAM del servicio protegen al resto del servidor.

La prueba con Docker es `node scripts/prueba-real-puertos.mjs`.

**Worker/módulo sin HTTP**: un servicio `image` con `port: null` (o un `git` cuyo
proceso no escucha) corre en segundo plano; sin puerto no se crea router de
Traefik y la validación del deploy usa el periodo de gracia en vez del healthcheck.
Esto reproduce el comportamiento de un *worker* de Railway. Sin dominio, sin
healthcheck y sin otros servicios que lo llamen, se despliega con **una sola
copia** (§2): la versión anterior se detiene antes de arrancar la nueva.

**Ajustes → Despliegue y parada** (servicios de repositorio y de imagen; en una
base de datos, solo la gracia):

- **Al desplegar**: «Automático (recomendado) — ahora: Una sola copia» (o «Sin
  corte», según la regla del §2 aplicada al formulario y a `deploy.calledByOthers`,
  `deploy.repoHealthcheckPath` y `deploy.botLibraries` del servidor; la ayuda
  dice qué la decide, también la ruta de healthcheck del repositorio o la
  biblioteca de bots), «Una sola copia: se detiene la versión anterior antes de iniciar
  la nueva; unos segundos sin servicio. Recomendado para bots y workers.» y «Sin
  corte: la versión nueva se valida antes de retirar la anterior; durante unos
  segundos hay dos copias.». Con volúmenes o puerto público el selector está
  deshabilitado: «Con volúmenes o puerto público, la versión anterior siempre se
  detiene antes de arrancar la nueva.».
- **Gracia de parada (s)**: 0–600, con la gracia efectiva como marcador
  (`deploy.stopGraceSeconds`) y la ayuda «SIGTERM y, si el proceso no termina en
  este plazo, SIGKILL. Vacío: 30 s o RAILWAY_DEPLOYMENT_DRAINING_SECONDS.». En
  una base de datos, de 10 a 600 (vacío: 30 s).
- **Comando al parar** (texto monoespaciado): «Opcional. Se ejecuta dentro del
  contenedor antes del SIGTERM, con el mismo plazo.». Nunca pasa por un shell
  del host. Como corre en el contenedor en marcha en cada parada, guardarlo
  exige el módulo «Terminal de comandos», igual que la terminal (§4).
- **Réplicas sin tráfico**: con más de una réplica y un servicio que no recibe
  tráfico (la regla daría `sin_trafico`), Ajustes avisa en ámbar: «Este servicio
  no recibe tráfico (sin dominio, healthcheck ni llamadas de otros servicios):
  con N réplicas hay N copias en marcha a la vez de forma permanente. Un bot de
  polling (Telegram, Discord…) solo admite una; un worker tiene que repartir el
  trabajo con SKYWAY_REPLICA y SKYWAY_REPLICAS o usar una cola.»; para un bot de
  Telegram o Discord sin dominio, que esas réplicas son copias del bot y solo
  admite una. El registro del despliegue lo repite (ℹ). La nota de réplicas («siempre queda una réplica en
  servicio») solo aparece con «sin corte»; con «una sola copia»: «Con una sola
  copia, todas las réplicas se detienen antes de iniciar las nuevas.».

Los servicios `image` admiten además dos campos que rellenan las pilas y que la
API devuelve tal cual: `icon` (marca con la que el panel pinta el servicio, en vez
de adivinarla por el nombre de la imagen) y `stack` (pila de la que salió).

### 5.1 Pilas de aplicaciones (`stacks.ts`)

Una **pila** es una plantilla que crea **varios servicios coordinados de una vez**,
igual que el catálogo de bases de datos pero para aplicaciones completas. Se elige
en «Nuevo servicio → Aplicación completa».

| Pila | Servicios | Entrada pública |
| --- | --- | --- |
| **Supabase** | `db` (supabase/postgres), `rest` (PostgREST), `auth` (GoTrue), `realtime`, `meta` (postgres-meta), `imgproxy`, `storage`, `studio`, `kong` | `kong` (API + Studio) |
| **WordPress + MySQL** | `db` (MySQL gestionado), `app` | `app` |
| **Ghost + MySQL** | `db` (MySQL gestionado), `app` | `app` |
| **n8n + PostgreSQL** | `db` (Postgres gestionado), `app` | `app` |
| **Metabase + PostgreSQL** | `db` (Postgres gestionado), `app` | `app` |

Cómo funciona:

- **Nombres**: todos los servicios se llaman `<prefijo>-<clave>` (`supabase-db`,
  `supabase-kong`…). El prefijo se elige al crear la pila y se numera entero si
  alguno de esos nombres ya existe, así que dos instancias no se pisan.
- **Secretos**: los genera el servidor (contraseña de Postgres, `JWT_SECRET`, las
  claves `ANON_KEY`/`SERVICE_ROLE_KEY` firmadas HS256 con ese secreto, credenciales
  del Studio…) y viven **una sola vez**, en las variables del servicio *ancla* de
  la pila (el `db` en Supabase). El resto los referencia con `${{<ancla>.CLAVE}}`:
  rotar uno es editarlo ahí y redesplegar. **No** van a las variables compartidas
  del proyecto a propósito: esas se inyectan en el entorno de *todos* los
  servicios, incluidos los que se desplieguen después, y una clave `service_role`
  —que se salta el RLS— no tiene por qué acabar dentro de una imagen de terceros.
- **Bases de datos**: cuando la pila usa un motor estándar, el servicio es un
  `database` normal de Skyway, con sus copias de seguridad y su consola de datos.
  La de Supabase es una imagen propia (`supabase/postgres`), no una plantilla.
- **Ficheros de configuración**: no hay bind mounts, así que lo que el compose
  oficial montaría como fichero (la configuración declarativa de Kong) viaja en una
  variable de entorno y el comando de arranque la escribe antes de levantar el
  proceso.
- **Orden de arranque**: los servicios se despliegan **por etapas**; entre una y
  otra Skyway espera a que la base acepte conexiones de verdad (sondeo con
  `pg_isready`/`mysqladmin ping` dentro del contenedor) y aplica el SQL de
  inicialización que la pila necesite. Sin eso, lo que cuelga de la base arrancaría
  en bucle y su primer despliegue se daría por fallido.
- **Dominio**: es opcional. Con dominio, las URLs públicas de la pila son
  `https://<dominio>` (o `http://` si no hay TLS configurado) y lo recibe el
  servicio de entrada. Sin dominio, apuntan al alias interno del proyecto y la pila
  solo es accesible desde dentro.

La pila de Supabase se crea con el **alta pública de usuarios cerrada**
(`GOTRUE_DISABLE_SIGNUP=true`): con dominio, `/auth/v1/signup` queda expuesto a
internet, y como no hay SMTP configurado las altas se autoconfirman, así que
abrirlo de fábrica permitiría registrarse con cualquier correo ajeno ya
«verificado». Se abre cuando la aplicación lo necesite, desde las variables del
servicio `auth`.

### 5.2 Plantillas de Railway dentro de un proyecto

Además del catálogo propio, se puede instalar **cualquier plantilla del catálogo
público de Railway** dentro de un proyecto existente, pegando su URL
(`railway.com/new/template/<código>`) o su código. El catálogo de Railway es
público: no hace falta token.

- **Se respeta lo que dice la plantilla**: cada servicio se crea con la imagen o
  el repositorio que declara. A diferencia de la importación de un proyecto
  ajeno, aquí **no** se sustituye una imagen por una base de datos gestionada de
  Skyway: el «Postgres» de una plantilla suele ser una imagen propia con sus
  roles y extensiones, y cambiarlo rompería todo lo que cuelga de él.
- **Se adapta el cableado**: las variables mágicas de Railway se traducen igual
  que en la importación de proyectos (§6), y las referencias entre servicios se
  reescriben al **slug** del destino — el nombre original puede llevar espacios o
  comillas (`${{"Supabase Studio".JWT_SECRET}}`), que el resolutor de Skyway no
  admite, y además los servicios se renombran con el prefijo de la instalación.
- **Orden de arranque**: bases de datos primero (con sondeo real de arranque),
  después las aplicaciones y la puerta de entrada al final. No se deduce del
  grafo de referencias: en una plantilla real ese grafo es cíclico, porque las
  variables sirven para cablear, no para ordenar.
- **Los buckets de Railway se resuelven en local**, y por este orden. Primero se
  intenta lo simple: si la aplicación que usa el bucket sabe guardar en disco, se
  le activa ese modo y se le monta un volumen — el bucket deja de hacer falta y
  hay un contenedor menos. Hoy se conoce el de **Supabase Storage**
  (`STORAGE_BACKEND=file`); ampliar la lista es añadir una entrada a
  `FILE_BACKENDS` en `railway/template.ts`. Si alguien sigue necesitando hablar S3
  —porque no sabemos desactivárselo—, entonces se levanta un **MinIO** en el
  proyecto, con el bucket ya creado en su volumen y las credenciales cableadas en
  las variables que la plantilla referencia (`${{S3.ACCESS_KEY_ID}}` y compañía),
  cuyos nombres se leen de la plantilla en vez de adivinarse. En los dos casos los
  ficheros acaban en un volumen del servidor y nada sale de él.
- **Lo que no tiene equivalente se dice antes de crear nada**: variables que la
  plantilla deja en tu mano, servicios que exponen más de un dominio, o
  referencias a servicios que no existen.

Lo que la pila de Supabase **no** incluye: **Edge Functions** (requiere montar el
código de las funciones dentro del contenedor), el pooler **supavisor** (se conecta
directamente a Postgres) y **analytics/logflare** — y por tanto la pestaña de Logs
del Studio, que viene desactivada.

---

### 5.3 Config-as-code de Railway (`railway.json` / `railway.toml`)

Un proyecto traído de Railway suele llevar su configuración dentro del
repositorio, y allí **manda sobre el panel** —esa es la precedencia de Railway y
Skyway la reproduce—. Se busca en el directorio raíz del servicio (monorepos) y
después en la raíz del repo; se admiten JSON y un subconjunto de TOML.

| Clave | Efecto en Skyway |
| --- | --- |
| `build.builder` | `DOCKERFILE` exige Dockerfile; `NIXPACKS`/`RAILPACK` lo ignoran aunque exista. Ver más abajo la precedencia |
| `build.buildCommand` | `NIXPACKS_BUILD_CMD` al construir sin Dockerfile |
| `build.dockerfilePath` | Dockerfile alternativo (también con la variable `RAILWAY_DOCKERFILE_PATH`, que va por delante) |
| `deploy.startCommand` | comando de arranque del contenedor |
| `deploy.preDeployCommand` | se ejecuta antes del intercambio; si falla, el despliegue se aborta |
| `deploy.healthcheckPath`, `deploy.healthcheckTimeout` | validación del despliegue |
| `deploy.restartPolicyType`, `restartPolicyMaxRetries` | política de reinicio de Docker (`NEVER`→`no`, `ON_FAILURE`→`on-failure`, `ALWAYS`→`unless-stopped`) |
| `deploy.numReplicas` | **no se aplica**: las réplicas consumen cuota del workspace y se fijan en Ajustes. Se avisa en el log |
| `deploy.cronSchedule` | **no se aplica**: Skyway aún no ejecuta servicios programados. Se avisa en el log |
| `deploy.drainingSeconds`, `deploy.overlapSeconds` | **no se aplican**: se leen y solo se indican en el registro (ℹ). La gracia de parada se fija en Ajustes del servicio → Despliegue y parada o con la variable `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`; el solape de Railway no tiene equivalente (§5.5) |
| `build.watchPatterns` | sin efecto |

La configuración leída se guarda con el despliegue (`deployments.repo_config`),
de modo que reutilizar una imagen o hacer rollback recupera **la configuración
de ese commit**, no la del último.

**Qué constructor se usa**, de más prioridad a menos:

1. El ajuste `builder` del servicio (Ajustes → Constructor), si no es `auto`.
   Es una decisión explícita y gana a todo lo demás, incluido `railway.json`.
   Sirve para tener un repo válido para Docker y para Railway a la vez y
   decidir en Skyway con cuál se construye, sin tocar el repositorio.
2. `build.builder` del fichero de configuración del repo, **salvo** que pida
   Nixpacks sobre un servicio cuyo último despliegue correcto se hizo con el
   Dockerfile: ahí se mantiene el Dockerfile y se avisa en el log. Cambiar de
   constructor cambia el comando de arranque y el entorno entero, y eso no debe
   pasarle solo por añadir un fichero a un servicio que ya va. Para forzarlo,
   se elige a mano (punto 1).
3. La regla de siempre: Dockerfile si lo hay, Nixpacks si no.

Si el fichero pide Nixpacks, hay Dockerfile y `nixpacks` no está instalado en el
servidor, se construye con el Dockerfile y se avisa. Elegido a mano, en cambio,
el despliegue falla con el motivo: no se entrega en silencio una imagen distinta
de la pedida.

**Puerto interno.** Skyway inyecta `PORT` y confía en que la aplicación lo
respete; cuando no lo hace y escucha en otro sitio, el proceso sigue vivo, el
despliegue sale verde y el dominio da 502. Desde la v0.31 el desplegador
contrasta el puerto configurado con el `EXPOSE` de la imagen construida:

- Si no coinciden, **siempre se avisa en el log** y el diagnóstico de un
  healthcheck fallido señala el desajuste concreto.
- Solo se **adopta** el de la imagen en el primer despliegue de un servicio cuyo
  puerto nadie eligió (`portAuto`), que nunca ha desplegado bien y cuya imagen
  expone un único puerto. Se deja escrito en el log y se guarda en los ajustes:
  a partir de ahí es una decisión, no una suposición.
- Un puerto elegido a mano, o un servicio que ya despliega bien, **no se toca
  nunca**. `EXPOSE` se hereda de la imagen base y miente a menudo.

**Dominio sin puerto.** Un servicio de imagen puede no tener puerto interno (así
se declara un worker), pero entonces no se le pueden poner etiquetas de Traefik:
no hay router, no hay certificado y el dominio responde 404. Antes se guardaba
sin más y el log decía «Dominios activos». Ahora la API rechaza crear esa
combinación, el log del despliegue la explica, el panel avisa junto al dominio y
el escáner de seguridad la marca en los servicios que ya la tenían.

**Variables que entraron en el build.** Skyway reutiliza la imagen cuando el
commit y la huella de compilación no han cambiado, sin llegar a clonar. Con
Dockerfile, qué variables entran lo deciden los `ARG` que declare el repo, y eso
no se sabe sin clonar: por eso cada despliegue guarda en `build_vars` un digest
de las que consumió. Al reutilizar se comparan; si alguna cambió, se compila de
nuevo y se dice cuál. Los despliegues anteriores a este registro no tienen
`build_vars` y se reutilizan como siempre: actualizar Skyway no recompila nada.

### 5.4 Credenciales de GitHub

Tres caminos, resueltos en un único sitio (`github/resolve.ts`) para que el
despliegue, el sondeo y el webhook usen siempre la misma credencial:

1. **GitHub App** (recomendado). El administrador la crea desde Ajustes con el
   flujo de manifiesto de GitHub: el navegador envía a github.com un formulario
   ya relleno (permisos `contents:read` y `metadata:read`, evento `push`, URL del
   webhook y retornos) y GitHub devuelve un código de un solo uso que Skyway
   canjea por el id de la App, su clave privada y el secreto del webhook. A
   partir de ahí, cada cuenta u organización se conecta pulsando «Conectar con
   GitHub» y eligiendo allí qué repositorios ve Skyway.
   La conexión **no caduca** y no guarda credenciales: para clonar se emite un
   token de instalación de una hora, cacheado en memoria y renovado con margen.
   Una instalación puede ser **del proyecto** (la conecta el cliente) o
   **global** (la conecta el administrador y sirve para todos). Una instalación
   ya conectada a otro proyecto o al servidor solo la reasigna el administrador
   (el id que GitHub devuelve al instalar es adivinable). El nombre y el slug de
   la App se **refrescan desde GitHub** (como mucho una vez cada 5 min):
   renombrarla allí ya no deja en 404 su enlace ni el de «Conectar cuenta». El
   enlace para elegir repos es la página real de ajustes de la instalación
   (`github.com/settings/installations/<id>` u
   `github.com/organizations/<login>/settings/installations/<id>`).
   La App **solo ve los repos de las cuentas donde está instalada**: un repo
   ajeno donde el usuario es solo colaborador no aparece en su lista.
2. **Conector con token personal** (`connectorId`): lo anterior, disponible para
   cuentas donde no se puede instalar una App y para repos ajenos donde se es
   colaborador (un token **clásico** con permiso `repo` ve todo lo que ve el
   usuario; uno fine-grained, solo lo concedido). El token se guarda y se
   enmascara en los logs.
3. **Token global** (`settings.githubToken`): el atajo del administrador.

Un servicio sin cuenta elegida busca una instalación que ya vea la cuenta del
repositorio antes de caer al token global. Una instalación de OTRO proyecto no
vale aunque se escriba su id a mano.

En el panel, el selector de repos admite además **pegar la URL o escribir
`owner/repo`**: si no está en la lista se comprueba al momento con la cuenta
elegida (rutas `…/repos/lookup`) y, si esa cuenta no lo ve, el error explica el
motivo y qué hacer. Bajo el campo de URL (al crear un servicio o en sus ajustes)
un aviso dice si la cuenta elegida, el token global o nadie va a poder clonarlo.

### 5.5 Variables de sistema y de compatibilidad con Railway

**Variables de sistema.** Skyway calcula de cada servicio, sin que nadie las
escriba, por dónde se le llama dentro del proyecto y por qué dominio se le llega
desde fuera (`systemVars` en `variables.ts`):

| Variable | Valor | Cuándo existe |
| --- | --- | --- |
| `INTERNAL_HOST` | slug del servicio (su nombre DNS en la red del proyecto) | siempre |
| `INTERNAL_PORT` | puerto interno (plantilla en BBDD; elegido en imagen; elegido o 3000 en repo) | si tiene puerto |
| `INTERNAL_URL` | `http://<slug>:<puerto>` | repo/imagen con puerto (una BBDD ya exporta su `DATABASE_URL`, `REDIS_URL`…) |
| `PUBLIC_DOMAIN` | dominio principal del servicio (ver abajo) | si tiene dominio |
| `PUBLIC_URL` | `https://<dominio principal>` (o `http://` sin Let's Encrypt) | si tiene dominio |

**IA del proyecto** (`projectai.ts`, §7.2.3). Con la IA activada en el
proyecto, cada servicio que no sea una base de datos recibe al desplegar:

| Variable | Valor |
| --- | --- |
| `SKYWAY_AI_API_KEY` | la clave `skai_…` del proyecto |
| `SKYWAY_AI_GEMINI_BASE_URL` | `<panel>/gw` (API nativa de Gemini) |
| `SKYWAY_AI_OPENAI_BASE_URL` | `<panel>/gw/openai/v1` (API de OpenAI: Responses y Chat Completions; por Chat Completions sirve también los modelos de Gemini) |
| `SKYWAY_AI_ANTHROPIC_BASE_URL` | `<panel>/gw/anthropic` (Messages API) |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` | la clave y la dirección de Anthropic, para que el SDK oficial funcione sin configurar nada |
| `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL` | lo mismo para el SDK de Google |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | lo mismo para el SDK de OpenAI; solo con la clave de OpenAI del operador |

`<panel>` es la dirección pública del panel: los contenedores de un proyecto no
alcanzan a Skyway por la red interna. Solo se entregan las direcciones de los
proveedores configurados. Una variable guardada con el mismo nombre gana
siempre, y cada pareja de un SDK se entrega entera o no se entrega: si el
servicio define `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` o
`ANTHROPIC_BASE_URL` (o `GEMINI_API_KEY`, `GOOGLE_API_KEY` o
`GOOGLE_GEMINI_BASE_URL`; o `OPENAI_API_KEY` u `OPENAI_BASE_URL`), Skyway no toca esa pareja, para no mandar una clave
propia del cliente al gateway ni la del gateway al proveedor. El registro del
despliegue nombra las variables entregadas, nunca su valor.

**Servicios compartidos entre proyectos** (`shares.ts`). Cada proyecto tiene
su red privada y el nombre interno de un servicio (su slug) solo existe en
ella. Dos proyectos con una base `postgresql` cada uno: la cadena de conexión
de la del primero, copiada a mano en el segundo, apunta a la base del segundo
(«password authentication failed»). **Ajustes → Compartir con otros
proyectos** elige con qué proyectos de la **misma empresa** (mismo
`workspace_id`; nunca se cruza la red de dos clientes) se comparte un
servicio:

- Sus copias se conectan también a la red del otro proyecto con el alias
  `<servicio>.<proyecto de origen>`. Se aplica al marcar, a las copias en
  marcha y sin redesplegar (`conectarARedCompartida` / `desconectarDeRed`), y
  en cada despliegue al crear el contenedor (`crearYArrancar`; la copia de
  validación de «sin corte» no se anuncia fuera). Un fallo al conectar avisa
  en el registro y no tumba el despliegue del servicio.
- Desde el otro proyecto, sus variables se referencian como
  `${{proyecto/servicio.VAR}}` (nombre o slug en ambos lados). El resolutor
  devuelve el valor ya resuelto en su proyecto con el **host interno cambiado
  por el alias** (`reescribirHost`): en una URL, solo el host de la autoridad
  (nunca el usuario ni la ruta); `slug:puerto` a secas; y el valor entero solo
  en variables de host (`PGHOST`, `INTERNAL_HOST`…). Solo las variables
  propias del servicio y las de sistema: las compartidas de su proyecto no se
  pueden leer. Sin compartir, la referencia se queda sin resolver (y el
  despliegue avisa, como con cualquier otra). Un ciclo entre proyectos se
  corta sin resolver.
- La pestaña Variables del proyecto que lo recibe lo ofrece en las referencias
  como `proyecto/servicio`. Sin «Conectar a…» de un clic: copiaría
  `DATABASE_URL` con ese nombre y pisaría la de la base propia.
- Al borrar el proyecto que lo recibe, las copias compartidas se sacan de su
  red antes de borrarla (`vaciarRed`): siguen en marcha en su proyecto.

Lo que no cubre: guardar o quitar una compartición no redespliega a quien la
usa (sus variables se resuelven al desplegar), y el aviso de «cambios sin
desplegar» no cruza proyectos.

**Dominio principal.** Con varios dominios, el que se publica como dirección de
la web (`PUBLIC_DOMAIN`, `PUBLIC_URL`, `RAILWAY_PUBLIC_DOMAIN`,
`RAILWAY_STATIC_URL`, `self.public_url` del manifiesto) lo decide una regla
fija, sin selector manual (`dominioprincipal.ts`): primero un dominio propio con
`www.`; después el resto de dominios propios en el orden guardado; el subdominio
generado (`<slug>.<dominio raíz>`) al final, salvo que sea el único. Antes era
el primero de la lista, que se guardaba en el orden en que se añadían: quien
daba de alta `ejemplo.com` y después `www.ejemplo.com` dejaba la URL pública
sin www (y con ella la URL canónica, las redirecciones y la indexación). La
lista se guarda ya en ese orden al crear o editar el servicio y al importarlo de
Railway, y el despliegue y el resolutor aplican la regla al leer: un servicio
guardado con el orden antiguo publica el principal correcto en el siguiente
despliegue. Reordenar no es añadir ni quitar: ni el DNS automático (§7.13) ni la
comprobación de `domainsBase` lo cuentan como cambio, y el enrutado de Traefik
sigue atendiendo todos los dominios. Ajustes del servicio → Dominios enseña la lista en ese
orden con el chip «Principal» en el primero (con dos dominios o más).

**Pareja con o sin www.** Una web pública responde con y sin www, así que la
pareja no es una sugerencia: cada dominio propio **nuevo** que sea un dominio
registrable (`ejemplo.com`) o su www (`www.ejemplo.com`) se guarda con la otra
mitad (`completarParejasWww`; un subdominio más profundo como
`app.ejemplo.com` y lo que cuelga del dominio raíz de la plataforma no tienen
pareja; los sufijos de dos niveles más habituales, como `.com.es` o `.co.uk`,
están en una lista corta). Lo hace el servidor al crear el servicio, en el
PATCH, en las pilas y plantillas de Railway con `domain` y en la importación de
Railway (la vista previa ya la enseña, con una nota), así que la API, la línea
de comandos y las importaciones se comportan igual que el panel. Solo se
completan los dominios nuevos de cada cambio: guardar otra cosa o reordenar un
servicio antiguo al que le falta la pareja no la añade (ni pide volver a
desplegar ni llama a Cloudflare). La pareja que no se puede asignar (la usa
otro servicio, es del panel, de Mailway o está reservada) se omite sin error.
La renuncia expresa se guarda en `config.dominiosSinPareja` (los dominios cuya
pareja no se quiere): solo dominios de `domains` a los que les falta la pareja
(`limpiarSinPareja`; lo demás se descarta al guardar), así que nunca es mayor
que la lista de dominios (y la petición admite 200 como mucho). La pareja
añadida es un dominio nuevo más: pasa la misma comprobación de dominios y el
mismo DNS automático (§7.13), así que con Cloudflare configurado los dos
registros se crean en el mismo guardado.

Se usan de dos formas: **otro servicio las referencia** (`${{api.INTERNAL_URL}}`,
`${{web.PUBLIC_URL}}`) y el resolutor las aplica cuando el servicio apuntado no
tiene esa variable guardada; y **el propio servicio las recibe** en su entorno
al desplegar, calculadas con el puerto y los dominios de ese despliegue. Una
variable guardada con el mismo nombre gana siempre, en los dos casos. La
pestaña Variables las enseña en «Referencias del proyecto» con trazo discontinuo,
y Ajustes → Dirección interna ofrece la referencia lista para copiar: al cambiar
el puerto o el dominio se actualiza sola, cosa que un `http://api:3000` pegado a
mano no hace.

**Conectar a…** Cada plantilla de base de datos declara en `templates.ts` qué
variables de conexión exporta y con qué papel (`conn`: `main`, `host`, `port`,
`user`, `password`, `database`) y el juego mínimo que otro servicio necesita para
engancharse (`connect`: la URL; en MinIO, endpoint y credenciales). Es la única
tabla: la lee el panel, el importador de Railway y la detección de dependencias.
`GET /services/:id/env` devuelve por cada servicio del proyecto ese `connect`
(en una app con puerto, `INTERNAL_URL`), y la pestaña Variables lo convierte en
un botón «Conectar a <servicio>» que inserta de golpe las referencias que falten:
`DATABASE_URL=${{postgres.DATABASE_URL}}` para una base, `API_URL=${{api.INTERNAL_URL}}`
para otra app. Se aplican, como todo, al guardar y redesplegar.

**Detección de dependencias.** Al clonar un repositorio, antes de construir,
`needs.ts` mira en sitios fijos (en `rootDir` y en la raíz, sin recorrer el
árbol) qué motores usa y qué variables espera:

- Librerías inequívocas: `package.json` (`pg`, `ioredis`, `mongoose`, `mysql2`,
  `minio`, `@aws-sdk/client-s3`…), `requirements.txt`/`pyproject.toml`
  (`psycopg2`, `redis`, `pymongo`, `boto3`…), `go.mod`, `Gemfile`,
  `composer.json`. Un ORM multi-motor (typeorm, sqlalchemy, doctrine) no cuenta:
  no dice qué base hay detrás.
- `prisma/schema.prisma`: el `provider` da el motor y `env("…")` la variable.
- `docker-compose.yml`: las imágenes `postgres`, `redis`, `mysql`, `mongo`, `minio`.
- `.env.example` (o `.env.sample`, `.env.template`, `.env.dist`): los nombres de
  variable que la app espera. Un `REDIS_URL` delata Redis aunque la librería no
  esté en la lista; `DATABASE_URL` a secas asume PostgreSQL y lo dice.
- **Correo**: la web envía correo si depende (en producción) de una librería de
  envío —`nodemailer`, `resend`, `@sendgrid/mail`, `postmark`, `emailjs`,
  `mailgun.js`; `Flask-Mail`, `fastapi-mail`, `django-anymail`, `sendgrid`;
  `phpmailer/phpmailer`, `symfony/mailer`; `gomail`, `go-mail`; las gemas `mail`,
  `pony`, `postmark`…— o si su `.env.example` nombra variables de correo: cualquier
  `SMTP_*` y las de papel conocido de `MAIL_*`, `EMAIL_*`, `MAILER_*` y
  `MAILWAY_API_*` (`mailenv.ts`; un `EMAIL_VERIFICATION` suelto o las variables
  propias de Mailway, como `MAILWAY_SECRET`, no cuentan). Se guarda como `needs.mail`
  con el **modo sugerido** (API si pide `MAILWAY_API_KEY` o `MAILWAY_API_URL`; SMTP
  si no) y los **nombres exactos** que espera, con su papel. Esas variables no
  salen como «missing»: las escribe «Correo → Conectar a un servicio» (§6), y la
  pestaña Variables avisa de las que faltan.
- `skyway.json`: el manifiesto opcional de la web (§5.7). Si existe, manda sobre
  la detección.

El resultado se guarda en `config.needs` del servicio y se cuenta en el log del
despliegue («Dependencias detectadas…», «⚠ Faltan variables para esas
dependencias…»). `GET /services/:id/env` lo convierte en `suggestions`
(clave a crear, referencia lista si el proyecto ya tiene esa base, o `value:
null` si hay que crearla), `missing` (variables esperadas sin propuesta
automática) y `needs` (motores con su pista). Los nombres se casan por papel:
`DB_HOST` → `${{Postgres.PGHOST}}`, `S3_ACCESS_KEY` → `${{MinIO.MINIO_ROOT_USER}}`,
`NEXTAUTH_URL` → `${{<este servicio>.PUBLIC_URL}}` si tiene dominio. La pestaña
Variables lo pinta en la sección plegable «Variables sugeridas» (siempre
plegada al entrar; la cabecera dice cuántas hay y se abre al pulsarla): cada sugerencia con su «Añadir» propio
—las que no tienen valor añaden solo esa fila, con el cursor en el valor; nunca
se añade un lote de variables vacías—, «Añadir las N referencias» cuando hay
varias con valor real, «Crear <motor> y conectar» (crea la base en el proyecto y
añade sus referencias) y unas habituales (`NODE_ENV`, `TZ`, `LOG_LEVEL`; `PORT`
no, porque Skyway la pone sola con el puerto interno). **No se propone lo que
ya está cubierto**: lo que hay en la tabla (también sin guardar), las variables
compartidas del proyecto, las que Skyway pone a ese servicio (`PORT`, `RAILWAY_*`,
sus `SKYWAY_*`, y `PUBLIC_URL` o `INTERNAL_URL` solo si tiene dominio o
puerto) y las que ya proponen el plan del manifiesto o, sin manifiesto, la
conexión con el correo. Lo que el `.env` del repositorio dejó sin valor se guarda al
desplegar, pero el servidor lo vuelve a cruzar en cada consulta (`repoPending`)
con lo que existe en ese momento. Los **nombres nuevos se escriben en mayúsculas** al teclear, pegar o
editar el texto `.env` (solo lo que va antes del `=`); los que ya existen, o los
que el repositorio espera con minúsculas, se respetan tal cual. Nada de esto
escribe una variable por su cuenta: todo se propone y se aplica al guardar y
redesplegar.

Lo mismo **antes de crear el servicio**: al elegir repositorio y rama en «Nuevo
servicio → Repositorio de GitHub», `GET /projects/:id/github/needs` pide a GitHub
(con la credencial que vaya a clonar) solo los ficheros candidatos que el árbol
del repo dice que existen (incluido `skyway.json`), los pasa por la misma
detección y devuelve las propuestas y el **plan de integraciones** (§5.7) contra
lo que ya hay en el proyecto. El asistente enseña el plan —bases que se crean o
se reutilizan, correo, secretos, URL propia y variables vacías— con una casilla
por recurso, y un solo botón: «Crear, aplicar el plan y desplegar». El servidor
vuelve a leer el repositorio, aplica el plan con los permisos de quien crea el
servicio y lanza el primer despliegue con todo puesto. Si GitHub no responde, el
alta sigue igual y el plan se puede aplicar después desde Variables. `env` en
`POST /projects/:projectId/services` sigue disponible para quien llame a la API.

**Compatibilidad con Railway.** En cada despliegue se rellenan las variables
mágicas de Railway con el
equivalente de Skyway, **sin pisar nunca** un valor definido por el usuario, para
que una aplicación migrada que las lea siga funcionando:

`RAILWAY_PROJECT_NAME`, `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_NAME`,
`RAILWAY_SERVICE_ID`, `RAILWAY_ENVIRONMENT`, `RAILWAY_ENVIRONMENT_NAME`,
`RAILWAY_DEPLOYMENT_ID`, `RAILWAY_REPLICA_ID` (por copia: igual que
`SKYWAY_INSTANCE_ID`; antes era el id del despliegue, el mismo en todas las
réplicas), `RAILWAY_PRIVATE_DOMAIN` (el alias
del servicio en la red del proyecto), `RAILWAY_TCP_PROXY_PORT`,
`RAILWAY_PUBLIC_DOMAIN` y `RAILWAY_STATIC_URL` (si el servicio tiene dominio: el principal),
`RAILWAY_GIT_COMMIT_SHA`, `RAILWAY_GIT_COMMIT_MESSAGE` y `RAILWAY_GIT_BRANCH`.

Dos variables de Railway que gobiernan el relevo de versiones se tratan aparte:

- **`RAILWAY_DEPLOYMENT_DRAINING_SECONDS` se lee**: si el servicio no tiene
  gracia de parada propia (`stopGraceSeconds`), su valor del entorno resuelto
  (solo dígitos, hasta 600; otro valor se descarta) es la gracia entre SIGTERM y
  SIGKILL (§2). Es exactamente lo que significa en Railway, y una app migrada
  que la fijó espera ese plazo. Ajustes indica de dónde sale la gracia
  (`deploy.stopGraceSource`: `servicio`, `railway` o `defecto`). Las bases de
  datos no la leen: en Skyway las variables compartidas también les llegan (en
  Railway, no), y su gracia nunca baja de 10 s.
- **`RAILWAY_DEPLOYMENT_OVERLAP_SECONDS` no se aplica.** En Railway, sin
  volúmenes, la versión nueva arranca antes y la anterior sigue activa esos
  segundos después de que la nueva esté lista (con un volumen, Railway detiene
  antes la anterior): alarga el solape, y con `0` no significa «una sola
  copia». Aplicarla solo serviría para que dos copias convivieran más tiempo, lo
  contrario de lo que necesita un bot. Si el entorno la define, el registro del
  despliegue lo indica (ℹ «Skyway no aplica RAILWAY_DEPLOYMENT_OVERLAP_SECONDS:
  …») y remite a Ajustes del servicio → Despliegue y parada, donde se elige la
  estrategia. Las claves `deploy.drainingSeconds` y `deploy.overlapSeconds` de
  `railway.json` solo se indican en el registro (§5.3).

**Variables de Skyway en cada copia.** Además de las de sistema, Skyway pone en
cada contenedor:

| Variable | Valor |
| --- | --- |
| `SKYWAY_PROJECT` | slug del proyecto |
| `SKYWAY_SERVICE` | slug del servicio |
| `SKYWAY_DEPLOYMENT` | id del despliegue (el mismo en todas sus copias) |
| `SKYWAY_INSTANCE_ID` | UUID nuevo por contenedor creado: distinto en cada réplica, en la copia de validación `--next` y en cada despliegue. Un «Reiniciar» conserva el contenedor y, con él, su valor |
| `SKYWAY_REPLICA` | índice de la réplica, de `1` a `N` (`--next` lleva `1`) |
| `SKYWAY_REPLICAS` | número de réplicas configuradas |
| `SKYWAY_VALIDATION` | `1` solo en la copia de validación `--next` (estrategia «sin corte»): una app puede evitar efectos de arranque (registrar un webhook, empezar a pedir actualizaciones, lanzar tareas) mientras se valida |

Sirven para que un worker con varias réplicas reparta el trabajo
(`SKYWAY_REPLICA` de `SKYWAY_REPLICAS`) y para distinguir en los registros o en
un servicio externo qué copia hizo qué. Para repartir por índice, el worker
tiene que ir con «una sola copia»: con «sin corte», durante el intercambio
conviven la copia anterior y la nueva con el mismo índice (y `--next` lleva el
1), así que ese tramo se procesaría dos veces. El contenedor lleva además las
etiquetas `skyway.instance` y `skyway.replica`.

### 5.6 Copia de datos desde una base externa

`datamigrate.ts` vuelca una base de datos externa —la de Railway, normalmente—
sobre una base gestionada del proyecto. Es el último paso de una migración y
antes obligaba a entrar por SSH al servidor.

- Motores: **PostgreSQL, MySQL y MongoDB**. Redis (caché) y MinIO quedan fuera.
- Se ejecuta en un contenedor efímero de la imagen del propio motor, dentro de la
  red del proyecto. La URL de origen y las credenciales de destino viajan como
  **variables de entorno**, nunca interpoladas en el shell.
- Volcado a fichero y después restauración (no tubería): `sh` no siempre admite
  `pipefail`, y con tubería un volcado que muere a medias devolvería el éxito del
  restore dejando la base a medio copiar.
- Una copia por servicio, con comprobación previa del origen, log en vivo por
  SSE, cancelación y tope de una hora.
- El destino **se sobrescribe**: la interfaz lo advierte.

---

### 5.7 Plan de integraciones y manifiesto `skyway.json`

Formato completo, reglas y ejemplos en **[MANIFIESTO.md](MANIFIESTO.md)**.

Una web puede declarar en `skyway.json` (raíz del repositorio o de su `rootDir`;
versión 1, zod estricto, máximo 64 KB, sin comandos ni rutas) las bases que
necesita (`postgres`, `redis`), el correo (`mode`, `mailbox`) y sus variables:
`{from: 'postgres.url'|'redis.url'|'mail.<papel>'|'self.public_url'}`,
`{generate: {bytes}}` o `{value}` (texto no secreto, sin `${{…}}`). Nunca `PORT`
ni `SKYWAY_*`. Sin manifiesto, el plan sale de la detección (§5.5).

`integrations.ts` construye el **plan sin efectos** (`buildPlan`): por cada
variable, de dónde sale, si es privilegiada y su estado (`apply`, `done`,
`manual` —puesta a mano, no se toca— o `blocked`, con el motivo); por cada
recurso, si se crea o se reutiliza (bases del **mismo proyecto**; buzón en el
dominio del cliente de correo del proyecto con la **propiedad comprobada**).
Aplicarlo (`applyPlan`):

- **Sin preguntar**: secretos generados (hex, nunca se regeneran; sí sustituyen
  el valor de ejemplo importado del repositorio), la URL propia
  (`${{<slug>.PUBLIC_URL}}`, solo con dominio), valores literales y huecos vacíos.
- **Con aprobación** (nunca en un despliegue, solo cuando una persona lo
  aprueba): crear o conectar una base lo aprueba **cualquiera con acceso al
  proyecto**, con la regla de crearla a mano (módulo «Bases de datos» y cuota,
  `dbCreateBlock`); crear el buzón y la credencial de correo (los mismos nombres
  y la misma credencial que «Conectar a un servicio»), **quien gestiona el
  proyecto** (administrador o propietario). Lo que quien aplica no puede
  aprobar queda pendiente. Cada recurso del plan dice si quien lo consulta puede
  aprobarlo (`canApprove`).
- **Ligada a lo revisado**: el plan lleva la huella de lo privilegiado
  (`fingerprint`: recursos y variables con su origen) y aprobar exige enviarla
  (`expect`). Sin ella, lo privilegiado queda pendiente; si no coincide (un push
  cambió el manifiesto entre ver el plan y aprobarlo), `…/integrations/apply`
  responde 409 con el plan nuevo sin aplicar nada, y el alta deja lo privilegiado
  pendiente. Reutilizar en SMTP un buzón que ya existe pide además
  `confirmMailboxAccess` (`confirmation` en el recurso): su contraseña de
  aplicación abre todo el buzón por IMAP.
- Se respetan los módulos («Bases de datos», «Correo»), la cuota de servicios y
  la suspensión de la cuenta. **Nunca** se pisa una variable puesta a mano
  (`managedenv.ts` + `service_managed_env`; lo importado del `.env.example` sin
  tocar no cuenta como puesto a mano). El correo no se aplica si la conexión
  quedaría a medias (servidor, puerto, usuario o URL de la API puestos a mano
  con otro valor). Un manifiesto no válido no aplica nada.
- Un bloqueo por servicio impide dos aplicaciones a la vez (409).

En **cada despliegue** (`reconcileOnDeploy`, tras clonar o, si se reutiliza la
imagen del mismo commit, con el manifiesto que se guardó al clonarlo) se vuelve
a leer el manifiesto: lo inofensivo nuevo se aplica y entra en ese build (si es
una variable de compilación y la imagen se iba a reutilizar, se compila de
nuevo); lo privilegiado
nuevo se anota en `integrationsPending` («Cambios pendientes de aprobar» en la
tarjeta del servicio y en Variables → Integraciones) y el registro avisa: «⚠
skyway.json pide cambios que requieren aprobación (…). El despliegue continúa
con lo ya aprobado». Nunca se escriben valores en el registro ni en la auditoría.

### 5.8 Webs estáticas (`webestatica.ts`, `sitios.ts`, `sitioacceso.ts`)

Páginas HTML con sus recursos, sin servidor propio. Skyway las despliega **como
cualquier otro servicio**: construye una imagen Docker que solo contiene nginx,
su configuración y una copia de los archivos, y la pone en marcha con el mismo
desplegador (dominios, TLS, réplicas, relevo sin corte, recursos, métricas,
registro, vuelta a una versión anterior). No hay Dockerfile que escribir ni
puerto que elegir. Cada publicación es una imagen nueva
(`skyway/<proyecto>-<servicio>:<despliegue>`) y un despliegue más del servicio.

Dos orígenes, que el panel presenta igual («Web estática»):

- **Subida a Skyway**: `POST /projects/:id/services` con `type: 'static'` crea un
  servicio de tipo **`image`** con `staticSite` (su presencia es lo que lo
  distingue), `port: 80`, `healthcheckPath: '/.skyway/health'` e `image` con el
  servidor web del que parte cada publicación (`nginx:stable-alpine`, o
  `STATIC_SERVER_IMAGE`). Al ser un servicio de imagen, todo lo que Skyway sabe
  hacer con uno vale sin cambios (cambio de dominio, estrategia de despliegue,
  seguridad, cuotas); solo cambia de dónde sale la imagen: `runDeployment` llama
  a `buildUploadedSite` en vez de descargarla. `image`, `port`, `startCmd` y
  `volumes` se ignoran en el PATCH.
- **Repositorio**: un servicio `git` con `builder: 'static'`. Todo lo de un
  servicio de repositorio sigue igual (GitHub App, despliegue automático,
  webhooks, commits, reconstruir); lo único distinto es `buildImage`, que
  publica la carpeta (`rootDir`) tal cual en vez de usar un Dockerfile o
  Nixpacks. Con `builder` automático, un repositorio **que nunca ha desplegado**,
  sin Dockerfile, con `index.html` y sin nada que indique una aplicación
  (`package.json`, `requirements.txt`, `go.mod`, `index.php`…; `pareceWebEstatica`)
  se publica así y `builder: 'static'` queda guardado; a un servicio que ya
  despliega no se le cambia el constructor.

**La imagen** (`prepararContexto`): `FROM` el servidor web, `nginx.conf` propio
(dos procesos, IP real del visitante desde `X-Forwarded-For` de las redes
privadas), la plantilla del servidor y `COPY site/ /srv/www/`. La plantilla solo
sustituye `${PORT}` al arrancar (`NGINX_ENVSUBST_FILTER`): la web escucha en el
puerto interno que tenga el servicio, sea cual sea (por eso `resolveGitPort` no
aplica el `EXPOSE` a un servicio con `builder: 'static'`). Al copiar:

- No entra **nada oculto** (`.git`, `.env`, `.htpasswd`…) salvo `.well-known`, ni
  los restos del sistema (`.DS_Store`, `Thumbs.db`, `__MACOSX`).
- Un enlace simbólico se sigue solo si apunta a un fichero dentro de la web;
  si apunta fuera o a una carpeta, se omite (el registro lo dice).
- Los ficheros quedan con modo 644 y su fecha original (un archivo que no
  cambia conserva su `ETag` entre publicaciones).
- Sin archivos, se publica una página «Web en preparación».

**Cómo sirve** (`confServidor`):

- Página de inicio: `index.html` (o `index.htm`); si no hay y la raíz tiene
  **una sola** página, esa. Si no hay ninguna, el registro lo avisa.
- `cleanUrls` (ausente = activado): `/contacto` sirve `contacto.html`.
- `spa`: una ruta que no existe sirve la página de inicio (aplicaciones de una
  sola página). Un recurso con huella que falta sigue dando 404.
- 404 con la `404.html` de la web si la trae; si no, la página de error de
  Skyway (§2, «Páginas de error de las webs alojadas»). Una carpeta sin página
  de inicio también responde 404. Con esa misma página salen el 401 de una web
  con contraseña, el 405 y el 500 de nginx. Las páginas van dentro de la
  imagen (`/usr/share/skyway/<código>.html`, `PAGINAS_DE_ERROR`): se sirven
  aunque Skyway no esté, y una web ya publicada las estrena en su siguiente
  publicación.
- Lo oculto responde 404 aunque estuviera en la imagen (`.well-known` no).
- Caché (en una web con contraseña, `private` en lugar de `public`): todo con `Cache-Control: public, max-age=0, must-revalidate` (lo
  publicado se ve al momento; las revalidaciones son 304 con `ETag`), salvo los
  recursos con huella en el nombre (`app-3f9a1c2b.js`), que van con un año e
  `immutable`, y las imágenes y letras sin huella: diez minutos y, durante un
  día, la guardada mientras se pide la nueva (`stale-while-revalidate`). Una foto
  sustituida con el mismo nombre se ve, como tarde, en la segunda visita. `gzip` para texto, `X-Content-Type-Options: nosniff`, tipos MIME
  propios (también `.mjs`, `.avif`, `.webmanifest`, `.wasm`) y UTF-8 en texto.
- `auth: {user, hash}`: autenticación básica de nginx para toda la web. Se
  guarda el hash `$6$` de crypt (`cryptsha512.ts`, el formato que nginx
  verifica), nunca la contraseña, y **la API no devuelve el hash**
  (`maskBuildArgs`): las lecturas dan `auth: {user}`. El hash va dentro de la
  imagen de la web. En el PATCH: `auth: null` la quita, `{user, password}` la
  activa o cambia (contraseña de 8 a 200 caracteres) y `{user}` conserva la que
  hubiera.
- `redirecciones: [{desde, hacia}]` (`redireccionesweb.ts`, hasta 200): las
  direcciones de la web anterior del cliente, con código 301.
  - `desde` es una dirección exacta (`/contacto.php`), con parámetros
    (`/inmuebles.asp?categoria=1`, en cualquier orden y con otros añadidos) o
    una carpeta entera (`/productos/*`). Gana la más concreta. No distingue
    mayúsculas y entiende tildes y espacios codificados en UTF-8 y en Latin-1.
  - `hacia` es siempre una ruta de la misma web, con ancla opcional.
  - Nunca tapan un archivo: nginx mira antes los archivos. Sin cadenas ni
    ciclos: al publicar, la regla cuyo destino no existe se queda fuera y el
    registro del despliegue lo dice.
  - Nada llega tal cual a nginx: el origen sale como una expresión regular en
    hexadecimal y el destino, codificado por ciento.
  - En el PATCH la lista sustituye a la anterior; vacía, las retira. El alta de
    un cliente (`asegurarWeb`) copia las de su propuesta. Se ven, se editan y se
    descargan en «Opciones de la web», y van en CSV con la exportación de los
    datos de la cuenta (`web/<proyecto>/<web>.redirecciones.csv`).
  - Pruebas: `server/test/redirecciones-web.test.ts` (con un nginx real, si
    está instalado).
- `/.skyway/health` responde 200 siempre (también con la web protegida o vacía):
  es la sonda con la que se valida cada publicación.

**Contenido de una web subida** (`sitios.ts`): la copia de trabajo vive en
`<DATA_DIR>/sites/<servicio>/www`. Nada de lo que hay ahí se sirve ni se ejecuta:
se lista, se lee y se copia a la imagen al publicar.

- Todas las rutas llegan de fuera y pasan por `normalizarRuta` (relativas, con
  `/`, en NFC, sin `..` ni caracteres de control; se rechazan, no se arreglan) y
  por una comprobación de que el resultado sigue dentro de la carpeta. El
  almacén nunca crea enlaces y al recorrerlo ignora lo que no sea fichero o
  carpeta.
- Cada archivo se escribe en un temporal y se renombra: una publicación en
  curso ve el archivo anterior o el nuevo, nunca medio.
- Topes: 100 MB por archivo, 300 MB por ZIP, 20 000 archivos, y el tamaño de la
  web (`diskMb` del servicio si lo tiene; si no, 1 GB).
- **ZIP** (`zip.ts`, sin dependencias): deflate y almacenado; cifrado y ZIP64 se
  rechazan con su motivo. Un `..` o una ruta absoluta rechazan el ZIP entero;
  enlaces, restos del sistema y `.git` se omiten. Si todo cuelga de una única
  carpeta que contiene páginas, se quita (`mi-web/index.html` → `index.html`).
  El tamaño que declara cada entrada no se cree: zlib corta al pasar del tope.
  Con `replace`, el contenido se sustituye entero y de una vez.
- Al borrar el servicio se borra su carpeta (`purge.ts`); al arrancar se
  limpian los temporales de subidas cortadas.

**Publicar**: un despliegue normal del servicio (`publicarWeb`). `claveWebSubida`
(rutas, tamaños y fechas del contenido, más las opciones, la imagen del servidor
y `VERSION_GENERADOR`) es el `build_key` del despliegue: si coincide con el de
una publicación correcta cuya imagen sigue en el servidor, se reutiliza sin
construir, así que un despliegue por otro motivo (un dominio nuevo, más memoria)
no construye nada. El panel compara esa clave con la del último despliegue
correcto para decir **«Hay cambios sin publicar»**. Se conservan las imágenes de
las últimas publicaciones (`keepImages`) y se puede **volver a una anterior**
(`POST /deployments/:id/rollback`), que no toca el contenido del almacén.

**Credenciales propias de la web** (`sitioacceso.ts`): un usuario
(`<slug>-<5 caracteres>`, único en el servidor) y una contraseña de 28
caracteres que genera Skyway, se muestra una vez y se guarda como sha256. Solo
dan acceso al contenido de **esa** web: no son una sesión del panel ni un token
de API. Con ellas:

- **WebDAV** en `/dav/` (`routes/webdav.ts`): la raíz es la raíz de la web (el
  usuario la identifica), así que la dirección es la misma para todas. Monta
  como carpeta de red en Windows, macOS y Linux, y vale con Cyberduck, WinSCP o
  rclone. Clase 1 completa y bloqueos de clase 2 simulados (se conceden siempre;
  Finder y Windows los exigen para escribir). Los archivos se sirven como
  adjunto y con `Content-Security-Policy: sandbox`: es contenido del usuario en
  el origen del panel.
- **`POST /api/hosting/deploy`**: un ZIP que sustituye el contenido y publica
  (para scripts y CI).
- Los cambios por WebDAV se publican solos 8 s después del último
  (`programarPublicacion`); si ya hay un despliegue en cola, lleva también esos
  cambios y no se crea otro.
- Veinte fallos de autenticación desde una IP en 15 minutos la bloquean para
  estas rutas (contador aparte del login del panel). Las peticiones sin
  credenciales —el cliente aún no ha preguntado— no cuentan.

**«Skyway Web», el panel sencillo** (`web/src/hosting/`, ruta `/web`): un
entorno aparte del panel principal para quien solo quiere tener su web en
línea. Es Skyway —su logotipo, su azul y su letra—, en claro y con otro
vocabulario: no hay proyectos, despliegues ni contenedores a la vista. Misma
sesión y misma API.

- **Marco propio**: `/web/*` no usa `Layout`. Quien llega sin sesión entra en
  una pantalla propia (`Entrar.tsx`, correo y contraseña o passkey) y se queda
  en `/web`; el enlace «Panel avanzado» solo se enseña a administradores y
  propietarios. Los estilos van en `hosting.css` (clases `mw-` colgadas de
  `.mw`): los neutros del panel llevados al claro y el mismo azul de acento.
  No usan la paleta de Tailwind del panel (fija y oscura), así que ninguno
  toca al otro.
- **Mis webs** (`/web`): las webs subidas a las que la persona tiene acceso
  (`GET /websites`, `static: 'upload'`), cada una dibujada como una ventana de
  navegador con su dirección y su estado en una palabra: «En línea»,
  «Publicando…», «Sin publicar», «No publicada» o «En pausa» (`estado.ts`).
- **Nueva web** (`/web/nueva`): subir o arrastrar los archivos, un nombre y
  «Publicar web». Se crea con `autoDomain: true` (abajo), así que nace con
  dirección. Con un solo proyecto no se pregunta dónde; sin ninguno, a un
  administrador o propietario se le crea «Mis webs».
- **Una web** (`/web/:id`): su ventana (dirección, abrir, estado), sus archivos
  (subir, editar, cambiar nombre, eliminar, descargar todo) y cuatro ajustes:
  dirección (dominio propio), contraseña, versiones (volver a una anterior) y
  eliminar. **No hay «publicar» que recordar**: cada cambio se publica solo
  (1,5 s después del último, para que varios seguidos sean una publicación);
  el botón «Publicar» solo aparece si algo quedó sin publicar.

**Dirección automática** (`autoDomain: true` al crear, `direccionAutomatica`):
sin dominios en la petición y con dominio raíz configurado, la web recibe
`<slug del nombre>.<dominio raíz>`; si ese nombre ya lo tiene otro servicio,
con un sufijo de 4 caracteres. Sin dominio raíz, o sin el módulo «Dominios y
TLS» en el workspace, se crea sin dirección.

En el panel: **Nuevo servicio → Web estática** (o **Sitios web → Nueva web**)
con dos orígenes, «Subir archivos» (arrastrar una carpeta, archivos o un ZIP) y
«Repositorio de GitHub». El servicio de una web subida tiene la pestaña **Web**
(contenido, estado de la publicación, opciones y credenciales) en lugar de
Variables y Archivos, y «Publicaciones» en lugar de «Despliegues». Subir
archivos publica al terminar; editar, mover o eliminar deja los cambios sin
publicar hasta pulsar «Publicar».

## 6. Áreas funcionales (resumen)

- **Despliegues**: build en vivo (SSE), historial, cancelación, rollback a
  cualquiera de las imágenes conservadas (el historial marca `imageAvailable` y,
  sin imagen, ofrece reconstruir el commit), diagnóstico de fallos en español.
- **Auto-deploy** (servicios git). Tres vías, todas gobernadas por el mismo
  interruptor `autoDeploy` (opt-out, en Ajustes del servicio):
  1. **Webhook de la GitHub App** (`/api/webhooks/github/app`): el camino rápido.
     La App lo registra sola al crearse, así que cualquier repo conectado
     despliega al hacer push sin configurar nada. Un push se reparte entre todos
     los servicios que apuntan a ese repo y esa rama **y cuyo proyecto tenga
     conectada esa instalación**.
  2. **Webhook por servicio** (`/api/webhooks/github/:serviceId`, HMAC con el
     `webhookSecret` del servicio): para quien use tokens. Ajustes del servicio
     da su URL con el dominio del panel (no el del túnel SSH) y no lo ofrece si
     el servicio clona con una instalación de la App, que ya recibe los push.
  3. **Sondeo** cada ~1 min (el primero, a los 10 s de arrancar): pregunta la
     cabeza de la rama por la API de GitHub con ETag (un 304 no consume cuota ni
     arranca un proceso) y cae a `git ls-remote` si no hay credencial o el repo
     no es de GitHub. Es la red de seguridad: funciona sin dominio público y sin
     tocar GitHub. La línea base («última cabeza tratada») se guarda en
     `autodeploy_state`: un push hecho con Skyway parado (un `skyway update`) se
     despliega al arrancar, y un reinicio tras una vuelta atrás no vuelve a
     desplegar la cabeza. Solo la primera comprobación de un servicio (auto-deploy
     recién activado) fija la línea base sin desplegar. Si no puede leer la rama,
     guarda el error (Ajustes → Despliegue automático lo muestra con la última
     comprobación) y, tras 15 minutos seguidos, lanza la alerta
     `autodeploy_failing` con el remedio; se cierra automáticamente al recuperarse o al
     desactivar el auto-deploy. Un despliegue correcto no la cierra (no dice
     que la rama vuelva a poder leerse).

  Las tres vías comparten estado: un commit ya desplegado (o desplegándose) no
  se repite, y con un despliegue vivo que aún no ha clonado no se encola otro:
  clonará la cabeza actual. Si el vivo ya clonó otro commit, el push nuevo se
  encola detrás. En los webhooks, un commit que falló o se canceló sí se
  repite, para que «Redeliver» en GitHub lo relance; el sondeo, en cambio, no
  relanza un commit ya intentado aunque fallara (un despliegue manual roto de
  una cabeza nueva se reconstruiría solo al minuto, y fallaría igual).
- **Cambios sin desplegar**: cada servicio tiene una revisión de configuración
  (`services.config_rev`) que sube al guardar sus variables, las compartidas del
  proyecto, un campo que exige redesplegar, el `.env` importado, el plan de
  integraciones o Correo → Conectar, y también al guardar los dominios o el
  puerto de **otro** servicio cuyas variables de sistema referencia
  (`${{web.PUBLIC_URL}}`, `${{api.INTERNAL_URL}}`…): se compara el entorno
  resuelto de los demás servicios antes y después de guardar, y los que cambian
  quedan con cambios sin desplegar. Si es mayor que la del último despliegue
  correcto, `pendingChanges` es `true` en `GET /services/:id` y en cada servicio
  de `GET /projects/:id`: la tarjeta, el panel del servicio (su botón pasa a
  «Desplegar cambios», sin recuadro aparte que desplace el contenido) y
  `skyway status` lo muestran, también tras cerrar el panel o recargar. Las escrituras del propio
  despliegue (importación del `.env`, manifiesto) no cuentan: van en él.
- **Variables**: por servicio y compartidas por proyecto; referencias
  `${{Servicio.VAR}}` y `${{shared.VAR}}` resueltas al desplegar. Cada servicio
  tiene además variables de sistema (`INTERNAL_URL`, `PUBLIC_URL`…) que Skyway
  calcula de su puerto y su dominio (§5.5).
  `${{Servicio.VAR}}` y `${{shared.VAR}}` resueltas al desplegar.
- **Importación del `.env` del repositorio** (`deploy/envimport.ts`): al construir
  un servicio git se buscan `.env.example`, `.env.sample`, `.env.template`,
  `.env.dist`, `.env.defaults`, `example.env` y `.env` (este último manda) en el
  directorio raíz del servicio y en la raíz del repo. Cada clave se valida
  (nombre, reservadas como `PORT`/`RAILWAY_*`, ya definida en el servicio o en las
  compartidas, tratada en una pasada anterior) y su valor se clasifica: útil →
  se **importa**; vacío o de ejemplo (`changeme`, `<…>`, `your-…`) → queda
  **pendiente** de rellenar; apunta a `localhost` → se ignora (dentro del
  contenedor no existe). Nunca pisa una variable existente, escribe solo claves
  en el log y deja un aviso en la campana. Lo importado se apunta en
  `service_managed_env` con origen `import` (y el hash del valor): mientras nadie
  lo cambie, «Conectar a un servicio» y el plan de integraciones lo tratan como
  escrito por Skyway y lo sustituyen (el `MAIL_HOST=mailpit` del `.env.example`
  de Laravel no es una decisión de nadie). El informe se guarda en la config del
  servicio (`envImport`, sin valores) y se puede desactivar por servicio
  (`autoImportEnv: false`). Desde Variables → «Importar del repositorio» se hace
  lo mismo sin clonar (API de contenidos de GitHub), con vista previa.
- **Ayuda para clientes** (`help/`, página «Ayuda»): FAQ en español buscable por
  categorías y un **asistente determinista** (sin LLM) que responde con las
  preguntas coincidentes y, si la pregunta describe un fallo, **revisa el servicio**:
  último despliegue fallido (reutiliza `diagnose.ts`), estado del contenedor,
  referencias `${{…}}` sin resolver, variables pendientes del `.env` y patrones en
  la cola de logs de la aplicación (variable ausente, conexión rechazada, puerto
  ocupado, módulo no encontrado, memoria…). Cada hallazgo trae causa, arreglo,
  el detalle del registro (con secretos tapados) y enlaces a la pestaña del
  servicio. «Detectar errores» pasa la misma revisión a todos los servicios
  accesibles.
- **Pilas de aplicaciones**: Supabase, WordPress, Ghost, n8n y Metabase con todos
  sus servicios, secretos generados y arranque ordenado (§5.1).
- **Consola de consultas** (Consultas): explorador de tablas/colecciones/claves,
  ejecución con export CSV/JSON, snippets, historial, solo-lectura por defecto.
- **Explorador de archivos** (Archivos): navegar, descargar, subir, crear
  carpeta y borrar dentro de cada contenedor, **sin FTP ni credenciales** (va por
  el socket de Docker). Ver §7.7.
- **Métricas en vivo** (SSE): CPU, memoria y red por servicio (agregando réplicas)
  y del host, cada 2,5 s.
- **Histórico de consumo**: el monitor persiste cada 30 s el consumo por servicio
  y del host en cubos horarios (CPU y RAM con media y **pico**, bytes de red del
  periodo, foto de disco), conservados ~90 días. En la pestaña Métricas del
  servicio se ve a 24 h / 7 d / 30 d como **bandas media→pico** —que revelan la
  irregularidad, no solo el promedio—, la CPU en **núcleos** y **% del límite**
  (no un porcentaje suelto), la red como tráfico transferido divergente
  (enviado/recibido) y el disco frente a su cuota. El Monitor añade la vista
  **Servidor** con el histórico de carga, RAM y disco del host.
- **Monitor global**: todos los servicios con estado, consumo, disco, uptime 24 h,
  reinicios y alertas; buscador de logs entre todos los contenedores.
- **Alertas y notificaciones**: caídas, bucles de reinicio, CPU/RAM sostenidas,
  cuota de disco, deploy y backup fallidos, copias externas atrasadas
  (`copias_externas_atrasadas`: la última correcta tiene más de 26 h con la
  copia diaria activa) o fallidas (`copias_externas_fallidas`, una vez por
  copia) y cada cambio de su segunda contraseña (`copias_externas_contrasena`); por Discord/Telegram/webhook, incidencias de GitHub y campana. La
  clave de las incidencias se guarda cifrada con `registrador-secrets.key` y
  nunca se devuelve.
  - **Una alerta por problema**: mientras dura, no se repite, y su texto lleva
    siempre el dato de ahora («2 correos sin entregar») sin otro mensaje. La de CPU o memoria
    se abre tras `alertSustainMinutes` con el uso alto y se cierra con el mismo
    tiempo normal; si vuelve en menos de 24 horas, se reabre la misma sin otro
    aviso a los canales. La que cierra una persona (`dismissed_at`) no vuelve hasta
    24 horas después. Con réplicas, avisa cualquiera y se cierra con todas vistas y bien.
    En «Pendiente», la del correo y la del disco se reabren sin otro mensaje si vuelven
    antes de una hora (`reabrirAlerta`). La que cierra una persona vuelve al día siguiente si el problema
    sigue, y la de los correos sin entregar, solo si falla otro. Del disco del servidor
    avisa solo «Pendiente», al 85 % y al 95 %. Lo que se comprueba cada pocos minutos y avisa por
    correo mira antes si su alerta sigue abierta (`alertaAbierta`): un correo por
    incidencia, no uno por comprobación.
  - **Un aviso que no sale se repite** por el mismo canal a los 15 segundos, al minuto y a los
    5 minutos. Si el canal rechaza la clave o no llega a la última, queda en Actividad.
  - **Las variables pendientes** del repositorio se avisan una vez, no en cada
    despliegue. Las de los documentos legales se cierran cuando otra versión u otro
    texto las dejan atrás, o cuando la web se vuelve a leer bien; la de una versión
    nueva sin clientes que avisar, a las 24 horas.
  - **Cada una lleva a donde se arregla** (`alertasdestino.ts`) y tiene su nombre
    (`alertasnombre.ts`): un tipo nuevo se apunta en los dos
    (`server/test/alertas-destino.test.ts`). `GET /api/alerts` los envía como
    `enlace` y `nombre`; `null` si no hay pantalla o nombre.
    Lo que se resuelve en el panel de Nubimio (los mensajes de los buzones y el envío de
    propuestas) lleva además `enNubimio`, su dirección allí, y el panel abre esa; igual en
    `/api/pendientes` (`enlacenubimio.ts`). `enlace` no cambia: lo convierte la web de Nubimio.
  - **Su texto dice qué ha pasado y qué hacer**, en español y sin palabras internas (opciones de
    Docker, códigos de red, disparadores): lo exige la misma prueba. Lo que solo sirve para
    buscar, como la sesión de Stripe, va al final de la explicación.
  - **Incidencias del correo** (`correo_incidencia`, `incidenciascorreo.ts`): cada dos
    minutos Skyway lee las abiertas de Mailway (`GET /api/alerts`, con el token de
    gestión) y mantiene una alerta por cada una, que se cierra con la suya. No avisa
    de un corte de menos de dos minutos ni de las informativas, envía como mucho
    cinco mensajes por lectura y no los envía de lo que ya llevaba más de un día
    abierto. Ninguna dirección de correo sale de Mailway y, si la incidencia es de
    un cliente, solo viaja su título. Si no puede leerlas durante una hora, avisa. No
    pregunta un servidor en espera ni uno con `mailway.cuenta` en «no».
- **Backups**: volcado comprimido de postgres/mysql/mongo en un clic o programado
  con retención; descarga, restauración y borrado. Además, **snapshot diario del
  propio `skyway.db`** (usuarios, proyectos, variables), que conserva las 7
  últimas y la última de cada uno de los 7 días anteriores, creación
  manual y descarga desde Ajustes, y **verificación de integridad** de la BD del
  panel al arrancar (alerta crítica si falla).
- **Copias externas** (docs/COPIAS.md): copia cifrada de todo el servidor
  (panel, proyectos con sus volúmenes, volcados e imágenes, Mailway, código y
  configuración) en un S3 externo (Backblaze B2…) cada noche con restic, con
  restauración de todo o por partes y de cualquier fecha (también en un
  servidor nuevo con `restaurar.sh`) y kit ZIP para guardar en local. Se
  gestiona con `sudo skyway copias`; el panel (Ajustes → Copias externas)
  muestra el estado y pide copias, comprobaciones y kits.
- **Borrado con datos**: eliminar un proyecto o un servicio borra siempre sus
  volúmenes, imágenes compiladas y copias de seguridad, tras escribir su nombre
  para confirmar. Ajustes → **Datos sin proyecto** lista los volúmenes y copias
  que dejaron los borrados anteriores y los elimina tras escribir «eliminar»
  (§3.1).
- **Aislamiento de red** (Ajustes, solo administrador): el interruptor «Una red
  por proyecto» (pide confirmación al desactivarlo), los avisos (Docker no
  disponible, Traefik sin encontrar o sin `ip_forward=0`: «ejecuta `skyway
  update`»), los servicios pendientes de cambiar de red con «Aislar» por
  servicio y «Aislar ahora» para todos (o «Volver a la red compartida» con el
  interruptor apagado), el avance y el resultado de cada uno, cuántos están
  detenidos y los **proyectos de plataforma** con su motivo, con un selector
  para mantener otro en la red de plataforma (§2, «Redes de borde»).
- **Dominios y TLS**: verificación DNS en vivo, subdominios con comodín, TLS
  automático con Let's Encrypt vía Traefik y redirección de HTTP a HTTPS en todo
  servicio con dominio. Dominio principal automático (www primero, §5.5). El
  editor muestra los dominios en una lista con el estado del DNS (punto de color
  y etiqueta: «Configurado», «Esperando DNS», «Apunta a otra IP», «Proxy de
  Cloudflare») y, si falta algo, el registro A que hay que crear (tipo, nombre y
  valor, con botón de copiar). La pareja con o sin www se añade con el dominio
  (§5.5): al escribir un dominio registrable o su www aparece debajo del campo la
  casilla «Añadir también www.ejemplo.com» (o «ejemplo.com»), marcada por
  defecto; desmarcarla es la renuncia expresa. Quitar una mitad de la pareja pide
  confirmación («Si quitas www.ejemplo.com, la web no responderá en esa
  dirección») y guarda la renuncia en el dominio que se conserva. Un dominio al
  que le falta la pareja (por renuncia o por ser de antes) lo indica en su fila
  con una línea ámbar («Sin www.ejemplo.com: la web no responde con www.») y un
  botón «Añadir», que también retira la renuncia. El subdominio generado se
  ofrece como fila sugerida al final de la lista. La comprobación del DNS de
  cada dominio que aún no es correcto se repite sola: cada 15 s los dos
  primeros minutos, después cada minuto y hasta 30 minutos, solo con la pestaña
  visible y con el intervalo alargado según el número de dominios para no pasar
  de 20 comprobaciones por minuto (el tope del servidor es 30).
  **Proxy de Cloudflare** (nube naranja), para emergencias (lo normal es
  ir directo al servidor, ver `docs/ESCUDO.md`): desde fuera, un dominio con el proxy solo resuelve a IP de Cloudflare.
  Para el administrador, si la zona está en su Cloudflare, se pregunta a la API
  (solo lectura) a dónde lleva el registro: si apunta a este servidor la fila
  dice «Configurado» con el proxy y, con HTTPS, se pide la portada a través de
  Cloudflare para detectar el bucle del modo SSL/TLS «Flexible» («Bucle en
  Cloudflare», error, con cómo pasar a «Completo (estricto)»); si apunta a otro
  sitio, «Apunta a otra IP» con lo que hay en Cloudflare. Si no se puede saber
  (otra cuenta de Cloudflare, sin token, o quien mira no es administrador), la
  fila dice «Proxy de Cloudflare» en tono neutro y no se repite la
  comprobación. Para el administrador, la API manda sobre el proxy: el DNS
  público tarda unos minutos en reflejar que se ha activado o quitado. Con su
  zona en su cuenta, el administrador ve en el detalle del dominio «Activar
  proxy en Cloudflare» (dominio sin el proxy, con HTTPS y que cubra el
  certificado gratuito de Cloudflare: la zona y un nivel de subdominio; nunca
  el subdominio generado) o «Desactivar proxy en Cloudflare» (dominio con el
  proxy, también en el bucle del modo «Flexible» como arreglo rápido; para un
  servicio que no funciona detrás de él: subidas de más de 100 MB o peticiones
  de más de 100 s en el plan gratuito de Cloudflare) (§7.13).
- **Página de estado pública**: dashboard compartible por token (sin login), con
  disponibilidad 90 días, incidencias y aviso de mantenimiento; token rotable.
- **Importador de Railway**: analiza un proyecto por la API oficial y recrea
  servicios, variables (con referencias), dominios y volúmenes; genera los
  comandos de copia de datos. Las variables que apuntaban a bases de datos de
  Railway también importadas se **reconectan solas** como referencias
  `${{Base.VAR}}` al servicio nuevo (por host privado/proxy público, o por
  esquema si es inequívoco); solo lo no mapeable genera aviso. El token viaja
  solo en memoria.
  Las **variables mágicas de Railway** que las plantillas usan para cablear sus
  servicios entre sí se traducen a lo que existe aquí: `RAILWAY_PRIVATE_DOMAIN`
  y `RAILWAY_TCP_PROXY_DOMAIN` → el slug del servicio destino (su nombre DNS en
  la red del proyecto), `RAILWAY_TCP_PROXY_PORT` y `PORT` → su puerto interno,
  `RAILWAY_PUBLIC_DOMAIN`/`RAILWAY_STATIC_URL` → su dominio principal (§5.5), `RAILWAY_PROJECT_NAME`
  y `RAILWAY_ENVIRONMENT` → los de aquí, y `${{secret(n)}}` → un secreto generado.
  Las referencias que **no** van a resolver —un servicio que no se importó, una
  variable que la plantilla de base de datos de Skyway no exporta, un destino sin
  dominio— se avisan una a una en el informe: sin eso el contenedor arrancaría con
  el texto `${{...}}` literal como host, sin que nada fallase.
- **Cuentas y clientes, cuotas y facturación**: cada cliente es un **workspace**
  con una cuota de recursos (CPU, RAM, disco, proyectos, servicios, usuarios)
  acotada a todos sus proyectos en total, un **plan** de usos incluidos, un
  conjunto de **módulos** (capacidades) activables, y su **facturación** (facturas
  del plan o a medida). El admin gestiona todo y redimensiona la cuota en vivo; el
  **propietario** administra su cuenta (proyectos, sub-usuarios, acotado de
  módulos) y ve su facturación. Suspender una cuenta detiene despliegues y
  operaciones nuevas. La UI vive en «Cuentas y clientes» con medidores de cuota en
  vivo. Detalle de datos en §3, seguridad en §4 y API en §7.2.1.
- **Multi-empresa y usuarios/roles**: proyectos por cliente; admins, propietarios y miembros.
- **Cuentas de GitHub por proyecto** (`connectors` en la API): cada cliente
  conecta la suya (token) y asigna sus repos a los servicios con selector de repo
  y rama; el admin las ve todas y las elimina en Ajustes → Cuentas de GitHub de
  los clientes. Sin una cuenta se usa el token global.
- **Correo (Mailway)**: Skyway se conecta con la instancia de Mailway del
  operador (Ajustes → Correo (Mailway)) mediante un **token de gestión de administrador**
  y, desde el botón «Correo» de cada proyecto, permite activar el correo con
  **un cliente de Mailway por cuenta**: los proyectos de una cuenta (workspace)
  que activan el correo comparten el cliente de la cuenta (referencia externa
  `skyway:workspace:<id>`, con el nombre de la cuenta), con sus dominios,
  buzones y plan; los que nunca lo activan no crean nada, y un proyecto sin
  cuenta tiene el suyo (`skyway:project:<id>`, con el nombre del proyecto). El
  nombre del cliente sigue al de la cuenta: al renombrarla (en segundo plano,
  sin bloquear el cambio; un fallo queda en la auditoría) y, si difieren, al
  abrir el correo de uno de sus proyectos. Los vínculos de antes (un cliente
  propio por proyecto) pasan al cliente de la cuenta sin perder nada al abrir
  el correo del proyecto y, en segundo plano, al arrancar: si la cuenta aún no
  tiene cliente, ese mismo cliente pasa a serlo (referencia y nombre de la
  cuenta); si ya tenía otro, no se fusiona ni se mueve nada: el proyecto
  conserva el suyo, sigue funcionando y el panel lo indica («Este proyecto
  tiene su propio cliente en Mailway»), y queda registrado una vez en la
  auditoría (`mailway_client_kept`). Las credenciales de envío de los
  servicios de un proyecto de una cuenta llevan también el slug del proyecto
  (`skyway:tienda/web`, `Skyway · tienda/web`): dos proyectos de la cuenta con
  un servicio «web» no se revocan la credencial al volver a conectarse. Añadir
  dominios con sus registros DNS (verificación, aplicación en **Cloudflare**
  con vista previa de cambios y conflictos, o **fichero de zona** para
  importarlo, sin registros A/AAAA/CNAME/HTTPS/SVCB del dominio raíz ni de
  www, que sustituirían la web), con los **dominios registrables de los
  servicios del proyecto como sugerencias** (lista de sufijos públicos,
  `tldts`; sin los de la plataforma ni los que ya tiene el cliente), el
  **webmail con el dominio del cliente** en `webmail.<dominio>` (marca blanca
  de Mailway: registro DNS, comprobación «Esperando DNS → Emitiendo
  certificado → En servicio», Cloudflare y webmail principal; nunca con el
  nombre de un servicio de Skyway ni el del panel), crear buzones (contraseña
  visible una sola vez, sugerencias info/contacto/no-reply y **enlace de
  configuración** de dispositivos) y **conectar un
  servicio**: SMTP (contraseña de aplicación propia) o API de envío (clave
  `mw_…`). Las variables se escriben **con los nombres que espera el servicio** —los
  de su `skyway.json` o, por la tabla de alias de `mailenv.ts`, los de su
  `.env.example`: `SMTP_PASSWORD`/`SMTP_PASS`/`MAIL_PASSWORD`/`EMAIL_HOST_PASSWORD`,
  `SMTP_FROM`/`MAIL_FROM`/`EMAIL_FROM`/`DEFAULT_FROM_EMAIL`,
  `SMTP_USER`/`MAIL_USERNAME`/`EMAIL_HOST_USER`, `EMAIL_USE_TLS=true`,
  `MAIL_ENCRYPTION=tls`, `EMAIL_SERVER`/`MAILER_DSN` como URL `smtp://…`— y, para
  lo que no nombra, con los de siempre (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`,
  `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`; en API, `MAILWAY_API_URL`,
  `MAILWAY_API_KEY`, `MAIL_FROM`). Se **fusionan** con las existentes, **nunca
  se pisa una variable puesta a mano** con otro valor (ni se tapa una compartida
  del proyecto: van en `kept`) y, si la credencial no cabe en ninguna, no se crea
  (409). Tampoco se conecta a medias: si el servidor, el puerto, el usuario o la
  URL de la API están puestos a mano con otro valor, escribir la credencial la
  mandaría a otro proveedor, así que responde 409 con esos nombres sin crear
  nada. Lo importado del `.env.example` y sin tocar es de Skyway y se sustituye.
  La pestaña lo enseña antes de conectar (`…/mail/connect/preview`) y la
  respuesta solo lista nombres. Volver a conectar un servicio **revoca la
  credencial anterior** del mismo tipo que Skyway creó para él (`skyway:<servicio>`
  o `Skyway · <servicio>`; en un proyecto de una cuenta, `skyway:<proyecto>/<servicio>`)
  y actualiza lo que Skyway escribió (también lo de
  antes de llevar la cuenta de lo escrito); las credenciales vigentes se listan
  y se revocan desde la misma pestaña. Como el servicio en marcha sigue con la
  credencial revocada hasta que se vuelve a desplegar, al volver a conectar un
  servicio que ya tiene una credencial de Skyway en ese modo (la pestaña lo
  sabe con los nombres de la vista previa, `credentialNames`) la casilla
  «Volver a desplegar ahora» aparece **marcada** (salvo si el servicio está
  detenido desde el panel: desplegar lo pondría en marcha, así que queda
  desmarcada y el aviso explica que, para arrancarlo, hay que desplegarlo y no
  usar «Iniciar», que arrancaría el contenedor con la credencial revocada;
  «Conectar» espera a la vista previa y, si falla, se avisa de la revocación en
  general) y el aviso lo explica («…
  Sin volver a desplegar, el servicio no podrá enviar correo hasta el próximo
  despliegue», y en SMTP, que cada intento con la contraseña revocada cuenta
  para el bloqueo automático de IPs del servidor de correo), en ámbar si se
  desmarca. Volver a desplegar desde aquí usa la imagen en marcha, sin compilar
  la cabeza de la rama (§7.12). Si se conecta sin desplegar y se ha revocado
  una credencial, el resultado lo avisa y ofrece «Desplegar ahora», que hace lo
  mismo que la casilla (`POST …/mail/redeploy`: la versión en marcha con las
  variables nuevas; antes era un despliegue normal, que compilaba la cabeza de
  la rama, podía publicar commits que nadie había pedido y, si la compilación
  fallaba, dejaba el servicio con la credencial revocada). La API no cambia: en
  `POST …/mail/connect`, `redeploy` sigue siendo `false` si no se envía.
  **Bots y workers**: para un servicio que solo envía se recomienda el modo
  **API**: la clave `mw_…` solo envía desde su buzón, con los límites del plan y
  un registro por clave, y no da acceso a su contenido; la contraseña de
  aplicación del modo SMTP permite también leer el buzón por IMAP. La pestaña lo
  dice en el modo SMTP y, si el servicio no tiene dominio ni healthcheck
  (`sinDominio`), lo recomienda expresamente. `MAILWAY_API_URL` es la dirección
  **base** de Mailway: para enviar, `POST {MAILWAY_API_URL}/v1/send` con la
  cabecera `Authorization: Bearer {MAILWAY_API_KEY}` y un JSON con `to`,
  `subject` y `text` o `html`; con la cabecera `Idempotency-Key`, un reintento no
  envía el mensaje dos veces (la pestaña trae un ejemplo con `curl`). El **fichero de zona** añade, en
  secciones propias, los registros A de los servicios del **mismo proyecto**
  que cuelgan del dominio (hacia la IP pública de Ajustes; sin ella, se omiten
  con un aviso), comentados con la instrucción de borrar antes el registro del
  hosting anterior (importar añade y no sustituye), y el del webmail del
  cliente. **Traslados**: antes de añadir un dominio se mira dónde recibe hoy
  el correo; si es en otro proveedor, se pide confirmación y el DNS automático
  del administrador queda desmarcado. La tarjeta avisa mientras el MX siga
  fuera (y de qué pasa con lo que se envía al dominio desde aquí), pide
  confirmación antes de descargar el fichero de zona, copia el SPF combinado
  en lugar del del motor y, con Mailway posterior a la 1.2, Cloudflare permite elegir los
  conflictos uno a uno («Hacer el cambio de proveedor») y deshacer el último
  cambio.
  **Cambio de motor de Mailway**: al pasar de Stalwart 0.15 a 0.16, Mailway no
  puede conservar las contraseñas de aplicación del motor anterior: las marca
  como invalidadas (`invalidatedAt` en las contraseñas del resumen del cliente,
  anunciado con `features.appPasswordInvalidation` y `engine.api` en
  `/api/integrations/info`) y dejan de funcionar. Los servicios conectados por
  SMTP las llevan en sus variables, así que Skyway **las renueva solo**
  (`mailwayrenovacion.ts`) en el ciclo de 10 minutos del planificador (con
  Mailway configurado y Docker disponible; un solo resumen por cliente de
  Mailway en cada pasada, ninguna petición si ningún servicio lleva una
  contraseña de Skyway) y al abrir el correo del proyecto quien lo gestiona.
  Para cada servicio cuyas variables llevan, sin tocar, la contraseña que
  escribió Skyway y que Mailway ha invalidado, y en este orden: crea una nueva
  para el mismo buzón; escribe la credencial (y lo que ya es de Skyway: nunca
  una variable puesta a mano ni una que no estuviera) y anota la renovación en
  la misma transacción; vuelve a desplegar el servicio con el despliegue de
  siempre (origen `mailway_renovacion`; uno que nunca se ha desplegado la
  recibe en su primer despliegue); revoca la invalidada; lo audita
  (`mailway_app_password_renewed`) y avisa en la campana y por los canales de
  alertas (`mail_password_renewed`). Nunca retira una credencial antes de
  tener guardada la nueva: si Mailway no la crea, no cambia nada, lo indica
  (alerta `mail_password_renewal_failed`) y lo reintenta en la pasada
  siguiente; si el despliegue falla, las credenciales nuevas se quedan y el
  fallo avisa como cualquier otro (`deploy_failed`). Con el servicio detenido
  a mano, un despliegue en curso o la cuenta o el cliente suspendidos, espera
  sin crear nada y lo hace cuando se puede. Si el servidor, el puerto o el
  usuario están puestos a mano con otro valor (o, en una conexión anterior a
  llevar la cuenta de lo escrito, no coinciden con los de Mailway), no la
  renueva y explica por qué. Es idempotente (la contraseña que creó queda
  anotada: si no llegó a revocar la invalidada, la pasada siguiente solo la
  revoca) y comparte con «Conectar a un servicio» y el plan de integraciones
  el turno por servicio de los cambios de credencial: a la vez, dejan una sola
  contraseña vigente, la de las variables. «Conectar a un servicio» indica
  cuándo se renovó («Contraseña de aplicación renovada automáticamente el …
  tras la actualización del servidor de correo») o por qué no se ha podido, y
  marca las contraseñas invalidadas. Los servicios conectados por la API de
  envío no se tocan: Mailway vuelve a emitir por su cuenta la credencial
  interna de cada clave. Con un Mailway anterior, sin el anuncio ni el campo,
  ninguna contraseña se da por invalidada.
  **Webmail propio**: Mailway da a cada dominio del cliente su webmail en
  `webmail.<dominio>` automáticamente (registro DNS en Cloudflare con proxy,
  certificado…). La pestaña «Dominios» enseña los webmail de marca del cliente
  (estado «Esperando DNS», «Emitiendo certificado», «En servicio» o «Con
  error», el principal y el enlace en servicio) y el interruptor «Crear el
  webmail automáticamente» del cliente: apagarlo pide confirmación (los que
  Mailway creó solo dejan de funcionar, con su registro DNS, y los titulares
  vuelven al webmail general); encenderlo los crea de nuevo. Si el interruptor
  global de Mailway está apagado, se avisa de que no tiene efecto. Con un
  Mailway sin la función (`features.webmailAutomatico` ausente) la sección no
  aparece. **Configuración inicial**: «Enviar configuración inicial» crea el
  enlace de bienvenida de Mailway para la persona de contacto del cliente (con
  él crea su propio acceso al panel de Mailway y entra en un asistente para
  añadir el dominio y los buzones): correo propuesto (el de contacto del
  cliente o el del propietario de la cuenta), nombre opcional y validez (1, 3,
  7 o 30 días); el enlace se muestra al crearlo con su caducidad y un «Enviar
  por correo» (`mailto:` con asunto y texto), y la lista de enlaces recientes
  permite volver a ver uno pendiente y revocarlo. Con un Mailway que no
  declara `features.invites` el botón no aparece y sus rutas responden 409 sin
  llamarle. Con un Mailway que exige la cuenta Nubimio a quien administra un
  cliente enlazado (`features.cuentaNubimioObligatoria`), en lugar del botón
  se lee «El cliente accede a Mailway con su cuenta Nubimio: no necesita un
  enlace de bienvenida», y si Mailway rechaza un enlace con
  `nubimio_account_required` la respuesta es un 409 con ese mismo motivo.
  Ambos son ajustes del cliente de correo: en una cuenta, valen para
  todos sus proyectos.
  Aislamiento: como el token es de administrador, **cada dominio y buzón se
  comprueba contra el resumen del cliente vinculado** antes de actuar (si no es
  suyo, 404 sin llegar a Mailway) y la referencia externa del cliente tiene que
  ser exactamente una de las del proyecto: la de su cuenta o la suya propia.
  Solo comparten cliente proyectos de la **misma cuenta**: vincular a un
  proyecto el cliente de otra cuenta, de otro proyecto o de otra integración
  responde 409 (también en Mailway: `409 external_ref_in_use` si la referencia
  de la cuenta ya es de otro cliente). Un miembro con acceso a un proyecto ve
  el correo de la cuenta (es el mismo cliente), pero solo los nombres de los
  proyectos a los que tiene acceso. El plan lo elige el administrador (el
  propietario recibe el predeterminado de Ajustes → Correo (Mailway)), los buzones los
  crean el propietario o el administrador (los nombres reservados —postmaster,
  abuse, admin, hostmaster, webmaster, root…— solo el administrador) y, con la
  cuenta suspendida, no se crea nada. Desactivar el correo solo retira el
  vínculo de ese proyecto: el cliente de una cuenta conserva la referencia de
  la cuenta (también al desactivarlo el último proyecto, o al borrarlo), y
  volver a activarlo vincula el proyecto al mismo cliente con sus dominios. Un
  cliente propio se recuerda y, al reactivar, se puede **recuperar ese mismo
  cliente**. La desvinculación en Mailway es condicional (`DELETE
  /api/integrations/clients/:id/link?externalRef=skyway:project:<id>`): si
  entretanto el cliente se ha vinculado a otra referencia, Mailway responde
  409 `external_ref_mismatch` y no lo toca. Borrar una cuenta suelta en
  segundo plano, igual de condicional, la referencia `skyway:workspace:<id>`
  de su cliente (que sigue en Mailway con sus buzones).
  Módulo de plan `mail` («Correo»).
  **Puente de Traefik**: Traefik lee `GET /api/traefik/mailway` (proveedor HTTP,
  cada 2 s; a Mailway se le pregunta como mucho cada 13 s, y las lecturas de en
  medio comparten la respuesta); Skyway obtiene la configuración de Mailway y la **sanea** (solo
  reglas `Host()` hacia contenedores `mailway-…` o del proyecto de Mailway,
  comparados por nombre completo, nunca un dominio del panel o de un servicio de
  Skyway, solo redirecciones a HTTPS y el emisor `le`) y, si Mailway no responde
  o se quita el token, sirve la última configuración buena: solo «Desconectar
  Mailway» retira las rutas. A la inversa, ningún servicio de un cliente puede
  asignarse un dominio que publique Mailway, los de su panel y webmail ni un
  nombre de marca blanca de cualquier cliente, también mientras espera DNS: en
  cada lectura el puente obtiene además la lista completa
  (`GET /api/whitelabel/domains` sin `clientId`), conserva la última buena si
  Mailway no responde y «Desconectar Mailway» la vacía; el webmail creado desde
  un proyecto se reserva al darlo de alta.
- **Passkeys (WebAuthn)** y **tokens de API** para automatización/agentes.

### 6.1 Cambiar de dominio (`domainmigration.ts`)

Asistente del proyecto (botón «Cambiar de dominio», solo la administración o el
propietario del workspace) para pasar la web y, si el proyecto tiene el correo
en Mailway 1.3+, el correo de `dominio.es` a `dominio2.es` sin perder nada.
Fases: **Qué cambia → Preparar → En transición → Terminado**
(`preparando ⇄ lista → pasando → pasada → dando_de_baja → terminada`; desde
`pasada`, «Volver» lleva a `volviendo → lista`; antes de pasar, «Cancelar» a
`cancelada`). Un proyecto tiene un solo cambio abierto.

- **Plan** (sin efectos): mapa de nombres por defecto (cada dominio de un
  servicio que no es base de datos igual a `dominio.es` o que cuelga de él,
  salvo `webmail.`, `autoconfig.`, `autodiscover.`, `mta-sts.` y `mail.`, pasa
  al mismo nombre bajo `dominio2.es`) con tres modos por nombre: **redirigir**
  (el nuevo sustituye al viejo en su sitio y el viejo redirige), **servir** (el
  viejo se sigue sirviendo al final de la lista, sin redirigir: APIs y
  webhooks) y **no cambiar**. Cada nombre nuevo pasa `domainClaimError`. El
  correo: plan de Mailway (`POST /api/domain-migrations/plan`, con
  `soloCliente` para quien no es administrador, tras comprobar con
  `ownedSummary` que el cliente y el dominio son del proyecto). Las variables:
  `envreplace.ts` con un **mapa exacto** (hosts servidos y direcciones que se
  mudan; `db.dominio.es` o una dirección que no está en Mailway no se cambian y
  se enseñan como nota), sin tocar referencias `${{…}}` ni los usuarios para
  entrar en el correo (también con un prefijo propio delante del nombre
  conocido, como `TG_SMTP_LOGIN`, `BOT_SMTP_USER` o `MYAPP_EMAIL_HOST_USER`, que
  salen como nota «usuario para entrar»); los argumentos de compilación se
  planifican sin enseñar su valor. `servicios` lista los que se volverán a
  desplegar con sus `motivos` (`dominios`, `variables`, `compartidas`,
  `remitente`, `referencias`) y `reinicio` (se despliega con una sola copia,
  `estrategiaEfectiva`: la confirmación de «Pasar» avisa de que esos servicios
  se detienen antes de arrancar la versión nueva, unos segundos sin servicio);
  `webhooks`, los servicios con webhooks en nombres que redirigen (ver
  «Webhooks» más abajo). WordPress recibe en `WORDPRESS_CONFIG_EXTRA` un bloque que fija
  `WP_HOME`/`WP_SITEURL` (sin él, un bucle de redirecciones). La huella
  combinada (`expect`) cubre nombres, variables y los buzones y alias de
  Mailway: si algo cambia, 409 `plan_changed`.
- **Preparar** no despliega nada: guarda el cambio, **prepublica** los nombres
  nuevos (§2, proveedor HTTP; se publican en cuanto `checkDomain` da `ok`), abre
  el cambio en Mailway con `origen: 'skyway'` (desde ese momento solo Skyway lo
  pasa, vuelve, cancela o da de baja) y reserva al proyecto los nombres que
  Mailway crea en Cloudflare (en cada respuesta, no solo al crear: el webmail
  se crea al probarse la propiedad y el MX con «Cambiar el MX»; un nombre ya
  reservado no se mueve). Un cambio que Mailway ya tenía abierto con el mismo
  origen y destino pero que no abrió este proyecto (desde el panel de Mailway
  o desde otro proyecto: crear lo devolvería) no se adopta: el plan lo
  bloquea y preparar, o vincular un alta sin confirmar, responde 409
  `migration_exists`. Si Mailway lo rechaza (4xx), el cambio se borra
  entero; si no responde (plazo, red o 5xx), pudo crearlo igualmente y nadie
  podría cerrarlo desde su panel, así que el cambio se conserva con el error y
  la compuerta del correo pendiente: la comprobación lo busca en Mailway
  (`GET /api/domain-migrations?clientId=&domainId=`, por `referenciaExterna`)
  y lo vincula, o lo vuelve a pedir (crear es idempotente); «Cancelar» lo busca
  y lo cancela allí. Para la administración, DNS automático de los nombres
  nuevos (§7.13). El asistente comprueba cada 30 s: DNS de los nombres nuevos
  (bloquea; a la administración, un nombre con el proxy de Cloudflare se
  comprueba con su API, como en `POST /domains/check`; sin ella no se sabe a
  dónde lleva, así que vale solo si ya se comprobó y, si no, no se prepublica y
  se explica cómo seguir), certificado servido por Traefik con SNI
  (`comprobarTlsLocal`; bloquea si no es válido, no si no se puede comprobar o
  no hay TLS; un CAA que no autoriza a Let's Encrypt lo deja pendiente con el
  registro que falta) y correo de Mailway en `listo` (bloquea). Si el dominio nuevo recibe hoy en otro
  proveedor, el fichero de zona trae su MX comentado (importar lo añadiría al
  actual en vez de sustituirlo) y, con la zona en Cloudflare, «Cambiar el MX a
  este servidor» se lo pide a Mailway tras la pre-recepción.
- **Pasar** (`expect` = huella de las variables de la confirmación): primero el
  correo en Mailway. Si falla, la web no se toca y el estado lo decide el de
  Mailway: `pasando` con el error si Mailway se quedó a medias (ofrece
  «Reintentar» y «Volver»), `lista` si sigue `listo`, y si ya había pasado (la
  respuesta se perdió) se sigue con la web. Al reintentar con el correo ya
  pasado, las direcciones que cambian en las variables salen del plan inverso
  de Mailway (sin efectos), que lista los buzones y alias en el dominio nuevo.
  Después, en **una transacción**: instantánea y dominios en su
  sitio (el primero es el principal: `PUBLIC_URL` pasa al nuevo), variables
  (`writeManagedEnv` si las escribió Skyway y nadie las cambió, conservando su
  origen; el resto con `patchEnv`/`patchProjectVars`; `buildArgs` en la
  configuración), remitentes de correo gestionados (`refrescarVariablesCorreo`;
  el **usuario SMTP no cambia**: el buzón entra con el anterior hasta la baja),
  redirecciones (`permanent_from` = ahora + 7 días; antes se borran las que
  salían de los nombres nuevos) y `bumpConfigRev`. Los servicios cuyo entorno
  resuelto cambia por los dominios nuevos (los que referencian a otro con
  `${{api.PUBLIC_URL}}`…) entran también en los afectados, con motivo
  `referencias`: se compara el entorno resuelto de los servicios antes y
  después de escribir. Fuera de ella, un
  despliegue normal de cada servicio afectado (`cambio-de-dominio`); al
  terminar bien se retira su prepublicación y, si falla, el contenedor anterior
  sigue sirviendo y la interfaz ofrece «Reintentar este servicio».
- **Volver**: Mailway `rollback` y, en una transacción, los dominios viejos en
  su sitio **y los nuevos como secundarios** (una redirección permanente ya
  guardada en un navegador no puede acabar en error), las variables clave a
  clave solo si su valor actual es el que escribió el cambio (si no, el aviso
  «No se ha restaurado X: cambió después del cambio de dominio.»), remitentes de
  vuelta y sin redirecciones; después se despliegan los servicios afectados
  (también, como al pasar, los que referencian la dirección de un servicio que
  vuelve a cambiar de nombre).
  Los nombres viejos que el contenedor en marcha ya no tiene se **prepublican**
  (con el DNS dado por bueno) hasta que el despliegue termine bien: sin ello
  nadie los serviría mientras tanto, ni nunca si el despliegue falla. Un nombre
  nuevo que el servicio ya no tiene solo se vuelve a añadir si sigue libre
  (`domainClaimError`): si otro proyecto se lo ha asignado, se avisa y no se
  añade (dos servicios con el mismo host se repartirían su tráfico).
- **Cancelar** (antes de pasar): Mailway primero (puede negarse con
  `migration_new_mx_here`, que se enseña tal cual, y entonces nada cambia);
  después se retira la prepublicación. Tras un «Volver», quien había
  actualizado su usuario entra con el de `dominio2.es`, y al cancelar Mailway
  le devuelve el de `dominio.es`: las aplicaciones que envían con esos buzones
  reciben el usuario y el remitente de `dominio.es` y se despliegan con la
  imagen en marcha, como en la baja (si su despliegue falla, «Reintentar este
  servicio» sigue disponible en el cambio cancelado). Los registros DNS creados
  se conservan, reservados al proyecto.
- **Dar de baja** (con correo, `confirm` = dominio anterior): si hay buzones
  que usan aplicaciones de Skyway, antes de tocarlas se mide el MX del dominio
  anterior: si apunta al servidor de correo de Mailway (por nombre o por IP),
  409 `migration_old_mx_here` sin cambiar nada (Mailway lo mide de todos modos
  al dar de baja, pero cuando las aplicaciones ya tienen el usuario nuevo). En
  segundo plano,
  buzón a buzón, los que usan aplicaciones de Skyway (`skyway:…`) **o** tienen
  usos sin gestionar en el proyecto (ver más abajo) pasan al usuario nuevo si
  siguen pendientes (`login-update`) y, justo después, sus servicios reciben el
  usuario y el remitente nuevos y se despliegan **con la imagen en marcha** (15
  min como máximo; un despliegue fallido se reintenta una vez, ver «Baja y
  “Actualizar ahora”»). Lo que decide si un servicio está al
  día son sus variables, no que el buzón siga pendiente: una respuesta perdida
  o una baja a medias dejan el buzón al día y la aplicación con el usuario
  anterior. Solo con **todos** los servicios del cambio desplegados, Mailway da
  de baja el dominio anterior. Si algo falla, el estado lo decide Mailway:
  `dando_de_baja` con el error si su baja quedó a medias (con «Reintentar»),
  `pasada` si sigue `pasado`; si ya lo había dado de baja, se cierra. Las
  redirecciones se quedan.
  **Terminar** hace lo mismo en el caso «solo la web». **Quitar las
  redirecciones** las borra (recomendado: no antes de 12 meses).
- **Webhooks y «Servir también»**: un servicio con indicios de recibir webhooks
  —por sus variables (propias, de compilación y las esperadas del
  `.env.example`): `TELEGRAM_*`/`TG_*` (Telegram), `DISCORD_*`, `SLACK_*`,
  `WHATSAPP_*`, `TWILIO_*`, `STRIPE_*` (con o sin prefijo público), y
  `BOT_TOKEN`, `*_BOT_TOKEN` o cualquier variable con `WEBHOOK` en el nombre
  (webhook genérico); o por sus dependencias (`needs.bots`, §5.5: `telegraf`,
  `grammy`, `node-telegram-bot-api`, `python-telegram-bot`, `aiogram`,
  `discord.js`, `discord.py`, `discordgo`, `@slack/bolt`, `slack-bolt`, las SDK
  de Twilio y de Stripe…; en npm, solo las de producción; en Python, los
  nombres se comparan normalizados según PEP 503 y se leen también las
  dependencias de Poetry de `[tool.poetry.dependencies]` y del grupo `main`,
  no las de desarrollo)— sale en `webhooks`
  del plan y de la vista si algún nombre que **redirige** al pasar le llega:
  uno de los suyos, o uno del cambio que aparece en su entorno resuelto (un bot
  sin dominio con `WEBHOOK_URL=${{api.PUBLIC_URL}}/tg` recibe en el nombre de
  `api`). Cada entrada (`WebhookEnRiesgo`) lleva el servicio, los proveedores,
  las evidencias («TELEGRAM_BOT_TOKEN», «package.json: telegraf») y los
  nombres (`hosts[{serviceId, from, to}]`). El aviso dice que el servicio
  «puede recibir» webhooks en esos nombres (usar la biblioteca o tener el token
  no dice que los reciba: puede solo enviar notificaciones de Telegram, SMS de
  Twilio o cobrar con Stripe Checkout sin webhooks), que Telegram y Stripe no
  siguen redirecciones (un webhook registrado con la URL anterior deja de
  recibir al pasar) y, del resto, que «puede dejar de recibir»; la salida es
  volver a registrarlo con la URL nueva después de pasar o **«Servir también»**
  el nombre anterior (modo `servir`: se sigue sirviendo, sin redirigir). Con
  Stripe añade que el endpoint nuevo tiene otro secreto de firma
  (`STRIPE_WEBHOOK_SECRET`), y entonces el aviso general de Stripe de
  `avisos` («Stripe → Webhooks: crea el endpoint…») no sale: eran dos avisos
  del mismo endpoint; sale si ningún servicio con Stripe queda en riesgo. Con la
  cuenta suspendida, «Servir también» después de pasar responde 403
  `account_suspended`, como pasar. Un bot
  de polling sin dominio ni URL hacia un nombre del proyecto no sale: no recibe
  webhooks. Tampoco los **webhooks de salida** (los que el servicio llama, no
  los que recibe): ni las variables `SLACK_…WEBHOOK(_URL)` o
  `DISCORD_…WEBHOOK(_URL)`, ni las de cualquier nombre cuyo valor resuelto
  apunta a `hooks.slack.com`, `discord(app).com/api/webhooks`,
  `*.webhook.office.com`, `outlook.office.com/webhook` o `chat.googleapis.com`.
  La detección por dependencias (`needs.bots`) se rellena al desplegar: un
  servicio desplegado con una versión anterior de Skyway solo avisa por sus
  variables hasta su siguiente despliegue. «Servir también» está disponible en la vista previa (vuelve a pedir
  el plan con esos nombres en `servir`), con el cambio preparado (`preparando` o
  `lista`, en los dos sentidos) y **también después de pasar** (`pasada`, solo
  de redirigir a servir; la vista solo enseña entonces los nombres que siguen
  redirigiendo): en una transacción, el nombre anterior se añade al final de
  los dominios del servicio, se borra su redirección, se prepublica (con el DNS
  dado por bueno: ya apuntaba aquí) para que nadie lo deje sin servir mientras
  despliega y sube `config_rev`; después el servicio se despliega con la imagen
  en marcha. Los nombres de un mismo servicio van juntos (la web manda una
  petición por servicio): una transacción y un solo despliegue. Antes de pasar
  se admite servir también el nombre que seguirá siendo el principal del
  servicio, con el mismo aviso que la vista previa; después de pasar se
  rechaza con 409 `host_principal` (cambiaría su `PUBLIC_URL`, que ya es la
  nueva). Auditoría `domain_migration_host_mode` («<nombre>: redirigir →
  servir»).
- **Servicios que usan la dirección de otro**: un servicio que no cambia de
  nombre pero referencia uno que sí (`${{api.PUBLIC_URL}}`,
  `${{web.PUBLIC_DOMAIN}}`…) se vuelve a desplegar al pasar y al volver, con
  motivo `referencias` (««bot» se vuelve a desplegar porque usa la dirección de
  un servicio que cambia de nombre.»). El plan lo predice resolviendo su entorno
  con los dominios de después (`resolveServiceEnv(s, { dominios })`).
- **Usuarios de correo que Skyway no gestiona**: el usuario para entrar se
  reconoce también con un prefijo propio (`mailRoleLoose`: `TG_SMTP_LOGIN`,
  `BOT_SMTP_USER`…), dentro de una URL SMTP (el usuario, decodificado:
  `smtp://bot%40dominio.es:…@…`) y en las variables a las que apunta un usuario
  SMTP (`SMTP_USER=${{shared.MAIL_LOGIN_COMUN}}`, `${{mailer.SMTP_USER}}`,
  siguiendo hasta 5 referencias encadenadas): son usuario, no cambian al pasar
  (salen como nota «usuario para entrar») y se ponen al día al actualizar el
  buzón o en la baja. Los usos se buscan en el **entorno resuelto** de cada
  servicio, con el nombre de la variable del servicio. En `pasada` y `dando_de_baja`, la vista enseña
  en `usuariosSinGestionar` (por buzón del cambio: `mailboxId`, `email`,
  `login`, `pendiente` y `usos`) las variables del proyecto, de servicio o
  compartidas, cuyo usuario es la dirección anterior o la nueva del buzón y que
  no son la variable de usuario que Skyway escribió con una credencial
  `skyway:*` de ese buzón: una contraseña de aplicación creada a mano, una
  variable con un nombre propio, una URL… Cada uso dice el servicio, la
  variable, el usuario y su estado: `cambiara` (entra hoy y dejará de entrar al
  actualizar el buzón o en la baja) o `no_entra` (ya no es el usuario del
  buzón). El asistente los agrupa en «Servicios que envían con un usuario que
  cambia» con **«Actualizar y desplegar»** por buzón, que es «Actualizar ahora»
  (`…/login-update`): además de las credenciales `skyway:*`, reescribe esas
  variables con el usuario nuevo (en una URL, codificado; lo que escribió
  Skyway conserva su origen) y despliega con la imagen en marcha los servicios
  cuyo entorno resuelto cambia (se guarda el de todos los que no son bases de
  datos antes de reescribir y se compara después): así entran también los que
  toman el usuario de otra variable y, con una compartida, los que la heredan
  sin definirla (Skyway no puede saber si la usan). Un servicio que nunca se ha
  desplegado bien solo queda con cambios sin desplegar (`bumpConfigRev`). Las
  confirmaciones (la baja, «Actualizar ahora» y «Actualizar y desplegar») solo
  nombran los usos que se reescriben; los que ya llevan la dirección nueva
  salen aparte («Ya usan … y entrarán en cuanto se actualice el buzón, sin
  volver a desplegar»). La baja y cancelar tras un «Volver»
  hacen lo mismo con todos los buzones con credenciales `skyway:*` **o** con
  usos sin gestionar.
- **Contraseñas de aplicación creadas a mano**: con un Mailway que lo informa,
  cada buzón del plan y de la vista trae `appsManuales` (las contraseñas de
  aplicación activas que no son `skyway:*`; un Mailway anterior no lo manda y
  no se avisa; Mailway ya descarta las revocadas y las invalidadas). Si un
  buzón pendiente las tiene, la vista lo enseña en `appsManuales`
  (`{mailboxId, email, apps, usadoEnProyecto}`) como aviso informativo: las
  aplicaciones de fuera de Skyway que las usan tendrán que entrar con la
  dirección nueva tras actualizar el buzón o tras la baja. Sale también si
  algún servicio del proyecto usa el buzón (`usadoEnProyecto`): Skyway pone al
  día ese servicio, pero no puede saber si la misma contraseña la usa además
  algo de fuera. Las confirmaciones de «Actualizar ahora» y «Actualizar y
  desplegar» de ese buzón lo repiten. Antes de preparar, el paso «Qué cambia»
  del asistente lo dice en la lista de buzones («Contraseñas de aplicación
  creadas a mano (…): tendrán que entrar con la dirección nueva»), además del
  aviso general de Mailway.
- **Baja y «Actualizar ahora» sin servicios que dejen de enviar**: el orden se
  mantiene (usuario en Mailway → variables → despliegue con la imagen en
  marcha). Desplegar antes con el usuario nuevo solo sería seguro con un único
  servicio por buzón y con Mailway respondiendo: con dos servicios, si uno
  falla, el otro ya estaría entrando con un usuario que aún no existe; y si
  Mailway no responde después de desplegar, el servicio nuevo tampoco entra. En
  su lugar: «una sola copia» por defecto en los bots retira la causa más
  probable del fallo (el 409 de dos copias); un despliegue que falla (no uno
  cancelado) se **reintenta una vez** automáticamente con la misma imagen; y si
  vuelve a fallar, alerta **crítica** `mail_login_deploy_failed` del servicio
  (««<servicio>» no puede enviar correo»: «El usuario de correo de
  «<servicio>» ha cambiado a <nuevo> y su despliegue ha fallado dos veces: el
  contenedor en marcha sigue entrando con <anterior>, que ya no es válido.»,
  con la solución «Abre «Cambiar de dominio» en el proyecto y pulsa «Reintentar
  este servicio». Si vuelve a fallar, revisa el registro del despliegue.») y el
  error del servicio en el cambio: «El despliegue ha fallado dos veces y
  «<servicio>» no puede enviar correo: su usuario ya es <a> y el contenedor en
  marcha sigue con <de>. Pulsa «Reintentar este servicio».». La baja no sigue
  (Mailway no da de baja el dominio anterior) y su error lo repite. La alerta
  se cierra automáticamente con el siguiente despliegue correcto del servicio. Lo usan la
  baja (que espera), «Actualizar ahora» y cancelar (en segundo plano). Cada
  despliegue guarda con el servicio del cambio lo que necesita su seguimiento
  (`correo: {de, a, imageTag, reintento}`): si Skyway se reinicia a mitad,
  `marcarCambiosInterrumpidos` lo retoma al arrancar. Si hay un reintento
  automático del arranque en curso, cuenta como el reintento (si falla, la
  alerta salta sin volver a desplegar); si no queda ningún despliegue en
  curso, la alerta `mail_login_deploy_failed` salta al momento, con el texto
  «no ha terminado correctamente tras un reinicio de Skyway».
- **Servicios**: el estado de cada despliegue del cambio es el real
  (`estadoServicio`): un despliegue posterior correcto del servicio (manual, o
  el reintento automático del arranque) resuelve uno fallido. Cancelar,
  terminar y dar de baja exigen todos desplegados (409
  `migration_services_pending`): antes, «Reintentar este servicio», que
  reutiliza la imagen en marcha si el despliegue fallido también lo hacía (el
  reintento automático tras un reinicio, también). Un servicio eliminado no
  bloquea: sus despliegues se borran con él y ninguno resolvería su error.
- **El proyecto y su correo**: con un cambio abierto que incluye el correo, ni
  se elimina el proyecto ni se desactiva su correo (409 `migration_open`): el
  cambio de Mailway (origen `skyway`) quedaría abierto sin que nadie pudiera
  cerrarlo desde su panel.
- **Correo de la cuenta**: los proyectos de una cuenta comparten su cliente de
  Mailway, así que el dominio de correo y sus buzones son de toda la cuenta y
  el cambio de Mailway los muda todos; el asistente, en cambio, solo actualiza
  y despliega los servicios de su proyecto. Mientras otro proyecto vinculado al
  mismo cliente tenga variables de correo (usuario, remitente o URL SMTP, del
  servicio o compartidas) con una dirección del dominio anterior, el plan lo
  bloquea (salvo «Solo la web»), la vista no ofrece la baja y lo explica, y la
  baja y «Actualizar ahora» responden 409 `migration_shared_mail` sin cambiar
  nada: tras la baja, esas aplicaciones se quedarían con un usuario o un
  remitente que ya no existen. Las credenciales de los servicios se reconocen
  con los nombres de `credentialNames` (`skyway:<proyecto>/<servicio>` en una
  cuenta y, en un vínculo de antes de compartir los clientes,
  `skyway:<servicio>`). La renovación automática de las contraseñas de
  aplicación (`mailwayrenovacion.ts`) escribe el usuario del motor (`login`):
  entre «Pasar» y la baja, la dirección anterior.
- Las acciones guardan el estado intermedio antes de empezar y son
  idempotentes («Reintentar»); un mutex en memoria por proyecto las serializa.
  Al arrancar, `marcarCambiosInterrumpidos` deja con error los que cortó el
  reinicio y vuelve a seguir los despliegues en curso (o el reintento
  automático que lanzó el arranque en su lugar).
- Auditoría: `domain_migration_created`, `…_switched`, `…_rolled_back`,
  `…_cancelled`, `…_retired`, `…_finished`, `…_service_retried`,
  `…_mx_changed`, `…_host_mode` y `domain_redirects_removed` (proyecto,
  `dominio.es → dominio2.es`; en `…_host_mode`, el nombre y el cambio de modo);
  `service_env_replaced` con los nombres de las claves, nunca los valores;
  `mailway_mailbox_login_updated`.

---

### 6.2 Presupuestos, solicitudes y alta de cliente

Referencia completa en **[PRESUPUESTOS.md](PRESUPUESTOS.md)**. En resumen:

- **Solicitudes** (`requests.ts`): una sola lista para la web, el Área de clientes, Nubi,
  WhatsApp y el panel, con número y canal. Se convierten en presupuesto con un clic y, al
  terminar una del Área, el cliente recibe un correo (`cierresolicitud.ts`).
- **Presupuestos** (`quotes.ts`): `PRE-<año>-<nnnn>`, con versiones (el cliente
  ve la última enviada), líneas de pago único y de cuota (al mes o al año),
  descuento, IVA e IRPF, anticipo (`depositPct`) y caducidad. Estados: borrador,
  enviado, cambios pedidos, aceptado, rechazado, caducado y cancelado.
- **Enlace público**: el cliente abre su presupuesto con un token de 32 bytes
  (solo se guarda su hash y una copia cifrada para volver a copiarlo), pide
  cambios, lo rechaza o lo acepta. La aceptación guarda la prueba (quién, cuándo,
  IP, navegador y versión) y es automática: crea la cuenta del cliente si no
  existe y la factura del pago al aceptar (en borrador por defecto,
  `quotes.onAccept`). Las cuotas y los servicios empiezan **al cobrar** por
  defecto (`quotes.defaultStart`: al registrar el cobro o marcar pagada esa
  factura), o al aceptar o a mano si así se elige en el presupuesto. El cliente
  ve los datos para pagar por transferencia, puede avisar de que ya ha pagado y
  recibe un recordatorio si pasan los días (`quotes.paymentReminderDays`).
- **Alta de cliente en un paso** (`POST /api/clients/onboard`): cuenta, datos
  fiscales, propietario con bienvenida, cliente de correo en Mailway y clave de
  IA (que activa la IA de la cuenta). Un paso opcional que falla no deshace la
  cuenta: se devuelve en `warnings`.
- **Lanzar cliente y aprovisionamiento** (§6.4): desde un único sitio se elige
  qué productos del catálogo lleva el cliente, se crea el presupuesto y, al
  aceptarse, Skyway activa lo contratado (plan, recursos, IA, correo).

- **Invitaciones entre clientes** (`recomendaciones.ts`), apagadas por defecto:
  quien trae a un cliente nuevo con su código acumula saldo, según la web que
  contrate, y el invitado tiene un descuento en su primer pago. Reglas, activación y API en
  **[RECOMENDACIONES.md](RECOMENDACIONES.md)**.

### 6.3 Área de clientes (API del portal)

Referencia completa en **[AREA-CLIENTES.md](AREA-CLIENTES.md)**. La web pública
habla con Skyway de servidor a servidor por `/api/portal/*` con una clave
`skp_…` (Área de clientes → Claves). Esa clave solo abre esas rutas y nunca el
resto de la API. El cliente accede con un enlace de un solo uso que recibe por
correo y ve sus presupuestos, facturas, servicios, correo y consumo de IA (a
precio de venta). Desde ahí salta a su panel de Skyway o de Mailway con un
ticket de un solo uso; los saltos nunca valen para la administración.

Además de leer, el propietario puede gestionar desde ahí sus claves de IA, sus
buzones y alias y su equipo (§6.6), ver su actividad (§6.7) y pedir ampliaciones
del catálogo (§6.4). Cada área se puede apagar en «Área de clientes»
(`selfService`, visible en `features.selfService` de `GET /api/portal/ping`).

Pago con tarjeta: si Stripe está configurado, el cliente pide él mismo el enlace
de pago del presupuesto aceptado (`POST /api/portal/quotes/by-token/:token/stripe-link`)
o de una factura emitida de su cuenta (`POST /api/portal/accounts/:ws/invoices/:id/stripe-link`),
con la misma lógica que `POST /api/invoices/:id/stripe-link` (`enlaceStripeFactura`):
reutiliza la sesión abierta, concilia la cerrada y cobrada (como el webhook),
no crea otra con un cobro en curso y solo crea una nueva si la anterior
caducó. El cliente solo paga facturas ya emitidas (nunca emite un borrador) y
sus sesiones solo admiten tarjeta. La vuelta solo puede ser del origen de la
URL pública del Área de clientes. Detalle en AREA-CLIENTES.md, «Pago con
tarjeta».

**Modo de prueba de Stripe** (`company.ts`: `stripeAdmiteCuenta`,
`stripeDisponible`, `esDelModoDeStripe`). Una clave `sk_test_` o `rk_test_` es de
pruebas; cualquier otra, real. Con la de pruebas, la tarjeta solo se ofrece y
solo se concilia en las cuentas de prueba (`stripeTestAccounts` de
`PUT /api/billing/profile`, vacío de fábrica; Contabilidad → Ajustes): sin eso,
la tarjeta pública 4242… activaría servicios sin pagar. Un aviso del webhook
cuyo `livemode` no coincide con el modo de la clave responde 200, no cobra nada
y crea una alerta (`stripe_modo_distinto`).

La forma de cobro (`payment_method`) se guarda al cobrar, nunca al crear el
enlace: así un segundo pago por otra vía sale como `cobro_duplicado`, con su
alerta.

### 6.4 Lanzar cliente y aprovisionamiento (`provision.ts`, `routes/launch.ts`)

Regla de partida: **todo cambio de servicio pasa por un presupuesto**, que es el
rastro de facturación. «Lanzar cliente» (`/launch` en el panel, solo
administración) no activa nada por su cuenta: crea un presupuesto con productos
del catálogo y el aprovisionamiento actúa cuando ese presupuesto inicia el
servicio. Ver también [PRESUPUESTOS.md](PRESUPUESTOS.md).

- **Qué activa un producto** (`catalog_products.provision`, JSON, validado con zod
  estricto; `POST/PATCH /api/products` aceptan `provision` y `portalOffer`):

  | `kind` | Campos | Efecto al activarse |
  | --- | --- | --- |
  | `none` | — | Nada (el valor por defecto). |
  | `hosting_plan` | `planId` (un plan que exista y no esté archivado) | Asigna el plan a la cuenta y lo anota en su historial. Si ya lo tenía, no cambia nada. Si el plan es `ampliable`, suscribe la cuenta a los productos que cobran su exceso. En una cuenta con tope, si sus límites no caben en el plan nuevo el trabajo falla con el motivo. La línea del presupuesto lleva la condición de consumo del plan (`condition`). |
  | `resources` | al menos uno de `cpuCores` (hasta 512, 2 decimales), `memoryMb`, `diskMb`, `projects`, `services`, `members` | Suma `cantidad × valor` a la cuota efectiva de la cuenta (guarda el resultado como ajuste de la cuenta). |
  | `mail` | `mailPlanId?` (plan de Mailway) | Crea el cliente de correo de la cuenta en Mailway (idempotente por su referencia externa) y, si ya existía con otro plan, se lo cambia. |
  | `ai` | `budgetCentsMonth?` (0 a 10 000 000, o null) | Activa la IA de la cuenta y suma `cantidad × presupuesto` a su tope mensual. |

  Un producto por uso (`metered` o `tiered`) no puede activar nada ni ofrecerse
  en el Área de clientes (400). `portalOffer` (`portal_offer`) marca los productos
  que el cliente puede pedir desde su Área.
- **La línea congela lo que activa**: al guardar un presupuesto, cada línea con
  `productId` copia la `provision` del producto (nunca la que llegue en la
  petición) y queda congelada en la versión enviada. El cliente no la ve: la vista
  del Área de clientes la quita. La vista de administración añade `provisionPlan`
  (`lineId`, `kind`, `label`, `detail`: «qué se activará», con lo aceptado cuando
  el presupuesto ya está aceptado).
- **Cuándo se crean los trabajos**: en la misma transacción que inicia las cuotas
  (`activateRecurringTx`), es decir, al registrar el cobro con
  `recurringStart: 'on_payment'` (el valor por defecto; si no hay pago al aceptar,
  al aceptar), al aceptar con `on_accept` o con
  `POST /api/quotes/:id/activate-recurring`. Hay un trabajo por línea con `provision` en `provision_jobs`;
  la clave única `(quote_id, line_id)` impide duplicarlos. Un presupuesto que solo
  tiene líneas de pago único con `provision` también inicia servicio.
- **Cuándo se ejecutan**: nada más confirmar la transacción, los trabajos locales
  (plan, recursos, IA; cada uno con su marca de «hecho» en la misma transacción,
  así que repetirlos no suma dos veces) en ese orden, para que la respuesta ya
  refleje la cuenta; el de correo habla con Mailway en segundo plano. Todas las
  ejecuciones van en fila (aceptación, tarea periódica y reintento manual no se
  pisan). La tarea del servidor (`quotesTick`, cada 10 minutos) recoge lo que
  esté pendiente y cuya espera haya vencido.
- **Reintentos**: un trabajo local que falla pasa a `failed` sin reintentos
  (cuenta borrada, plan que ya no existe). El de correo se reintenta solo si el
  fallo puede arreglarse solo (Mailway sin configurar, token rechazado, red,
  plazo agotado, 5xx, 408 o 429), hasta **8 intentos** (`MAIL_MAX_ATTEMPTS`) con
  espera creciente tras cada fallo: 1 min, 5, 15, 60 min y después 6 h; en total,
  algo más de 19 horas. El primer fallo deja un evento en el presupuesto («Se
  reintentará»). Otro error de Mailway, o el octavo intento, deja el trabajo en
  `failed`.
- **Si Mailway no responde**: el resto de lo contratado ya está activo y solo el
  correo queda `pending` con su próximo intento (`nextAttemptAt`). No se avisa al
  cliente de «servicios activos» hasta que no queden trabajos pendientes ni
  fallidos. Si se agotan los intentos, la administración recibe una alerta
  (`quote_provision_failed`) y un correo, y puede reintentar (`retry`, que
  reinicia la cuenta de intentos y ejecuta ya) o cancelar el trabajo desde
  `/api/provision/jobs`.
- **Aviso al cliente**: cuando todos los trabajos de un presupuesto han terminado
  (hechos o cancelados, al menos uno hecho) sale un único correo «Tus servicios
  están activos» (`services_active`), con una línea por lo activado y sin nada
  interno. Se marca `quotes.provision_notified_at` al terminar: si
  Skyway se reinicia a mitad, sale en la tarea periódica, hasta 3 días después.
- **Lanzar cliente** (`POST /api/launch`): `workspaceId` (cuenta existente) o
  `customer` (cliente nuevo), uno de los dos; `items` del catálogo (precio, texto,
  IVA y periodicidad salen del producto, salvo `unitCents`, `label` y
  `description` que los sobrescriben) y `extraLines` a medida. Tres salidas
  (`mode`): `draft` deja el presupuesto en borrador; `send` lo envía al cliente
  por correo (si no hay correo, queda listo con el enlace para copiar y un
  aviso); `activate` («Activar ya») congela la versión sin mandarla y la acepta en
  nombre del cliente, por el mismo camino que si la aceptara él: cuenta
  (la crea para un cliente nuevo), factura, cuotas y trabajos. El cliente recibe
  la confirmación de la aceptación y, después, el de servicios activos. Un fallo
  al enviar o activar no pierde el presupuesto: se devuelve en `warnings`.
- **Ampliaciones**: desde el panel, «Lanzar cliente» con una cuenta existente
  (título «Ampliación de servicios»). Desde el Área de clientes,
  `POST /api/portal/accounts/:ws/upgrades` guarda siempre una solicitud
  (`kind: 'change'`, idempotente por `externalId`) con los productos pedidos en
  `meta.items`; con `autoQuoteUpgrades` activo (Ajustes de presupuestos, por
  defecto no), además crea y envía el presupuesto de la cuenta con esas líneas, y
  el cliente lo acepta como cualquier otro. Sin él, la administración convierte la
  solicitud con `POST /api/requests/:id/quote`, que ya trae las líneas (lo que
  ya no se ofrece o está en otra moneda se omite y queda anotado en las notas
  internas).
- **«Qué tiene» la cuenta**: `GET /api/workspaces/:id/services` junta plan, cuota
  y uso, cuotas activas y su ingreso mensual, correo (con plazo de 6 s), IA,
  presupuestos abiertos y trabajos pendientes. Lo ve la administración y el
  propietario (sin presupuestos en borrador).

### 6.5 Correo saliente (`correo.ts`, `routes/correo.ts`)

Todo lo que Skyway envía a un cliente (correos de marca, facturas con su PDF,
la prueba de Ajustes) pasa por `deliverMail`. Nunca lanza y deja una fila en
`mail_log` por mensaje, con el transporte que acabó usándose.

- **Transportes**: `smtp` (el servidor de Contabilidad de siempre, por defecto) o
  `mailway` (`POST /v1/send` de Mailway con una clave de envío `mw_…`, a nombre del
  buzón remitente que se eligió al conectar). Ajustes: `mail.transport` y
  `mail.fallbackSmtp` (por defecto activo).
- **Conectar Mailway**: con Mailway ya conectado a Skyway (Ajustes → Correo (Mailway)
  (Mailway)), se elige un cliente de Mailway y uno de sus buzones activos
  (Ajustes → «Correo saliente»); Skyway crea la clave de envío con
  `senderMailboxId` de ese buzón, la guarda cifrada con `mail-secrets.key` y pasa
  el transporte a `mailway`. Si no puede guardarla, la revoca. Desconectar la
  revoca y vuelve a `smtp`.
- **Respaldo**: si Mailway falla por red, 5xx, plazo (20 s) o responde que no ha
  podido entregar, y el SMTP está configurado y permitido, el mismo mensaje se
  reintenta por SMTP y el registro lo anota. Si se cortó a mitad y Mailway no sabe
  si ha salido (`code: "delivery_unknown"`), no: podría llegar dos veces. Los 4xx (clave rechazada, petición
  inválida) no se reintentan por otro camino, para no ocultar la causa. Contra
  Mailway hay dos intentos y, si la dirección interna del panel no es alcanzable,
  se prueba la pública.
- **Idempotencia**: cada envío lleva `Idempotency-Key`. Los que pueden repetirse
  traen una clave determinista (la factura, `invoice:<id>:<número>`, no se duplica
  en Mailway en 24 h; un reenvío manual usa otra) y el resto, una aleatoria.
- **Límites de Mailway**: hasta 8 adjuntos, 10 MB en total y tipos admitidos
  (PDF, calendario, texto, CSV, JSON, PNG, JPEG, GIF y WebP); fuera de eso,
  Mailway no se usa y se pasa al SMTP si procede.
- **Tipos de correo** (`mail_log.kind`): `quote`, `quote_accepted`,
  `quote_reminder`, `quote_payment_reminder`, `welcome`, `portal_access`, `invoice`, `admin_notice`, `request_reply`,
  `services_active`, `ai_key`, `invite`, `password`, `preparado` y `test`; `brand` si quien envía
  no indica tipo. Los que afectan a una cuenta llevan su `workspace_id`.
- **Aviso de un correo sin enviar** (`sendBrandMail`): si un correo a un cliente
  falla, se abre la alerta interna `portal_mail_failed`, una por cuenta y tipo de
  correo, y la cierra el siguiente envío correcto del mismo tipo. Un tipo nuevo
  avisa sin apuntarlo; `FALLO_CON_AVISO_PROPIO` lista los que no la necesitan
  (los internos, los que envía una persona que ve el error y los que ya tienen su
  propia alerta). La alerta no copia direcciones de correo.
- **Correos preparados** (`correospreparados.ts`): un correo suelto a una persona,
  con la plantilla de marca y un PDF como máximo (7 MB), que la administración
  revisa en Ajustes → «Correo saliente» (`/settings?correo=<id>#correo`) antes de enviarlo.
  - Preparar no envía nada. Enviar exige la sesión del navegador y la huella del
    borrador (SHA-256 de remitente, destinatario, contenido y PDF).
  - Un solo uso: el estado pasa a `enviando` antes de llamar a Mailway. Un envío
    fallido o sin confirmar no se repite; antes de preparar otro, hay que comprobar
    en Mailway que no salió.
  - Remitente: el buzón conectado. Sin respaldo por SMTP (`sinRespaldo`), que lo
    cambiaría. Tope: 5 envíos cada 24 horas.
  - El texto y el PDF van cifrados en `DATA_DIR/correos` (`correos.key`), se borran
    al descartar o a los 30 días, y la auditoría solo guarda el id y el principio de la huella.
- **Registro**: `GET /api/mail/log` (filtros `workspaceId`, `status`, `limit` hasta
  500). Sin cuerpos ni claves; el error de un envío fallido se guarda con lo que
  parezca una clave tachado. Se muestra el motivo en español (`motivoDeEnvio`) y, al
  situar el cursor sobre él, el texto del servidor de correo. Los plazos de conservación (`plazos.ts`) borran lo
  de más de 12 meses y vacían el asunto a los 30 días, una vez al día.
- **Disponibilidad** (`mailReady`): con `mailway`, hay clave legible, Mailway
  conectado y dirección del panel (o, si no, SMTP permitido y configurado); con
  `smtp`, el SMTP configurado. `canSendMail()` de los avisos y del acceso al Área
  de clientes usa esa misma regla.

### 6.6 Gestión por el cliente (IA, correo y equipo)

El propietario gestiona sin pasar por la administración lo que se le ha dejado
(interruptores `selfService.ai`, `.mail` y `.team`, §4). Las mismas operaciones
existen en el Área de clientes (`/api/portal/accounts/:ws/*`, con la clave `skp_` y
`X-Portal-User`; detalle y ejemplos en [AREA-CLIENTES.md](AREA-CLIENTES.md)) y, para
correo, en la pestaña «Correo» de la ficha de la cuenta en el panel
(`/api/workspaces/:id/mail*`). Ambas llaman a `cuentacorreo.ts`. Los
interruptores se aplican igual en el panel (personas, enlace de contraseña de
otra persona y claves de IA) para quien no es administrador.

- **IA**: `GET …/ai` da el estado (¿activada?, ¿puede crear?, `reason` si no:
  `disabled`, `not_enabled`, `suspended` o `limit`), claves con su gasto del ciclo,
  consumo por modelo, por clave y por día (todo a precio de venta; `byKey` y
  `byDay` suman exactamente el total del ciclo) y las direcciones del gateway
  (`endpoints`). Crear una clave devuelve el secreto `skai_…` una vez y avisa por
  correo a los propietarios (sin el secreto). Presupuesto, ritmo y modelos son los
  valores por defecto de las cuentas; el cliente solo pone el nombre.
- **Correo**: vista de dominios, buzones (uso y cuota), alias y límites del plan;
  alta de buzón (la contraseña la genera Skyway y se devuelve una vez),
  contraseña nueva, suspender, activar, enlace de configuración (una URL con
  caducidad que da Mailway), baja de buzón (hay que escribir la dirección entera en
  `confirm`) y alta y baja de alias (hasta 20 destinos). La vista se cachea 15 s y
  se olvida tras cada escritura; con el cliente suspendido en Mailway, `canManage`
  es falso. Un buzón de otra cuenta responde 404. Activar el correo de una cuenta
  (`POST /api/workspaces/:id/mail/enable`) y ver su actividad en Mailway son solo de
  administración.
- **Buzones contratados** (`buzonescontratados.ts`): el cliente crea los buzones que
  paga, aunque su plan de Mailway admita más.
  - Cada producto de cuota dice cuántos da su unidad (`mailboxes`; el que activa
    `mailboxes` da uno aunque no lo diga). Se copia a la cuota al contratar: cambiar
    el catálogo no altera lo vendido. El número de la cuenta es la suma de sus cuotas
    y nunca es menor que los buzones de un alta abierta.
  - Sube con el cobro, que es cuando nace la cuota. Baja en la renovación: una cuota
    cancelada, o a la que se le baja la cantidad (`mailboxes_extra`,
    `mailboxes_extra_until`), cuenta hasta el final del periodo pagado. Si su última
    anualidad no está cobrada (`unidadesCobradas`), deja de contar en la baja; si se
    cobra después, vuelve a contar hasta el final de ese año. Una pausada, también por
    impago, sigue contando.
  - Los buzones de una cuenta se crean de uno en uno (`altaDeBuzonEnTurno`): varias
    altas a la vez no pasan del número.
  - Una cuenta que nunca ha tenido una cuota con buzones no tiene número: manda su
    plan y no se le envía nada.
  - Mailway aplica el menor de los dos límites (`features.buzonesContratados`,
    `PATCH /api/clients/:id { buzonesContratados }`). El número se envía al cobrar,
    antes de crear un buzón y cada 10 minutos si no coincide
    (`buzonesContratadosTick`). A un Mailway anterior no se le envía, y Skyway aplica
    el límite en el Área, el panel y WhatsApp.
  - **Buzón adicional**: el producto de cada cuota dice con cuál se contrata uno más
    (`extra_mailbox_product_id`: el precio depende de si la cuenta tiene web). El
    Área lo ofrece solo a esa cuenta y hasta lo que admite su plan, y su cuota
    empieza siempre al cobrar. Para regalar un buzón se le añade esa misma cuota a 0 €.
  - Nunca se elimina ni se suspende un buzón, y no cambia ningún cobro. Los creados
    de más y los contratados que no caben en el plan salen en «Pendiente», salvo con el contrato terminado.
- **Equipo**: lista de personas y proyectos de la cuenta; alta de un miembro por
  correo y proyectos asignados (con contraseña aleatoria que nadie conoce y una
  invitación por correo, `inviteSent`), cambio de proyectos y baja. Respeta el
  límite de usuarios del plan (`member_limit`) y no permite tocar a un propietario.
- **Enlaces de contraseña**: `…/team/:userId/password-link` (Área de clientes) y
  `/api/workspaces/:id/members/:userId/password-link` y
  `/api/users/:id/password-link` (panel) mandan por correo un enlace de
  restablecimiento a la persona (§4). Ella lo abre en `/crear-contrasena?t=…`, que
  consulta `GET /api/auth/password-link/:token` y lo canjea con el POST de la misma
  ruta.

### 6.7 Actividad de la cuenta (`timeline.ts`)

Una línea de tiempo por cliente, de la más reciente a la más antigua, que junta
cinco fuentes: el registro de auditoría de la cuenta (`audit_log.workspace_id`),
los eventos de sus presupuestos, sus facturas (emitida y cobrada), sus
solicitudes y, si existen, los correos de `mail_log` y los trabajos de
aprovisionamiento. La administración ve todo, con los elementos internos marcados
(`internal: true`) y el actor real; el cliente, solo lo de una **lista blanca**
(`ACCIONES_AUDITORIA` con texto para el cliente, eventos de presupuesto ya
enviados, solicitudes de la web o del Área, correos enviados que no son de la
administración y trabajos hechos), con títulos escritos para él y sin IP ni
costes. Quien actúa se pinta «Tú» o el nombre de la marca; nunca el correo de un
administrador. La paginación usa el cursor opaco `nextBefore`. Para añadir una
acción visible para el cliente hay que añadirla a esa lista, con su prueba.

### 6.8 Red de servidores (`servers.ts`)

Registro de los servidores que Skyway conoce, hoy **informativo**: no despliega en
los remotos. El local («Este servidor», `srv_local`) existe siempre y no se puede
borrar ni cambiar de dirección. Un servidor remoto es un Skyway (token `sky_`,
se sondea `GET /api/system`) o un Mailway (token `mwt_`, `GET /api/integrations/info`).
Cada 5 minutos (la primera, a los 20 s de arrancar) se comprueba cada uno: guarda
estado, versión y estadísticas; al caer lanza la alerta `server_down` (una abierta
por servidor, crítica) y al volver la resuelve. Cada cuenta indica en qué servidor
vive (`workspaces.server_id`, null = el local); un servidor con cuentas no se
puede eliminar. Qué hay hecho y qué falta para repartir la carga:
[MULTISERVIDOR.md](MULTISERVIDOR.md).

### 6.9 Cuenta Nubimio: una sola cuenta para los dos paneles (`cuentanubimio.ts`, `routes/cuenta.ts`)

Skyway identifica (contraseña o llave de acceso, aquí) y Mailway confía en él
para abrir su panel sin otra contraseña. Mailway nunca llama a Skyway: todo
sale de aquí, con el token de gestión de administración. Hace falta Mailway
1.11 o posterior (`features.cuentaNubimio`).

| Ruta | Quién | Qué hace |
|---|---|---|
| `GET /api/cuenta` | sesión del navegador | `{ correo, panel }`: si esta persona puede abrir el correo con su cuenta (el menú solo ofrece «Correo» entonces) y, solo para un administrador, la dirección del panel de Nubimio (`<web>/panel`) cuando ya se puede abrir; `null` si no (§6.9.1). |
| `POST /api/cuenta/mailway` | **solo sesión del navegador**, 12 por persona y minuto | `{ url, expiresAt }`: acceso de un solo uso al correo (120 s). `Cache-Control: no-store`. |
| `POST /api/cuenta/panel` | **solo sesión del navegador** de un administrador, 12 por minuto | `{ url, expiresAt }`: acceso de un solo uso al panel de Nubimio (60 s). `Cache-Control: no-store`. Detalle en §6.9.1. |

- **Solo la sesión del navegador** pide el salto (`requireSession`): abre una
  sesión en otro panel, así que ni un token `sky_` ni una clave `skp_` pueden
  fabricársela.
- Un **administrador** entra en la administración de Mailway: Skyway pide
  `POST /api/integrations/cuenta-nubimio/acceso` para el administrador de
  Mailway con **su mismo correo** (nunca se crea uno: si no existe,
  `409 mail_admin_missing`). La sesión que se abre allí es **delegada**: puede
  lo mismo que el token de gestión y nada más (no crea tokens ni cambia
  contraseñas, llaves de acceso o la conexión con el motor), así que el salto
  no le da a Skyway nada que su token no tuviera ya. Mailway puede apagarlo
  (Conexiones → Cuenta Nubimio; `409 mail_admin_sso_disabled`). La URL que
  devuelve Mailway solo se entrega al navegador si es del panel de Mailway
  (`502 mail_url_mismatch`).
- El **propietario** de una cuenta entra en el correo de su cuenta con el
  mismo acceso de un solo uso del Área de clientes
  (`POST /api/integrations/clients/:id/sso`), si el acceso directo está activo
  (`ssoEnabled`; si no, `409 sso_unavailable`) y la cuenta tiene correo
  (`409 mail_not_contracted`). Un miembro, no (`403 mail_owner_only`).
- La página `/cuenta/mailway` del panel pide el acceso con un `POST` al
  cargar y lleva allí el navegador. Quien llega sin sesión accede primero y
  sigue hacia el correo (solo esa ruta: no es un «volver a» genérico). Es
  también adonde lleva «Accede con tu cuenta…» en la pantalla de acceso de
  Mailway.
- **Skyway se da a conocer a Mailway** (`conectarCuentaEnMailway`): guarda en
  Mailway el origen público de este panel y el nombre de la marca
  (`PUT /api/integrations/cuenta-nubimio`). Al arrancar, al cambiar la
  conexión con Mailway, al guardar la URL del panel o el nombre de la marca
  en «Área de clientes» y en cada pasada del planificador, y solo escribe si
  algo cambia. Solo hay una presentación a la vez (`cuentaTick`): la que
  llega durante otra la espera y se repite con los ajustes nuevos. Sin URL
  pública del panel (`SKYWAY_DOMAIN` o «Área de clientes») no hay
  nada que guardar.
- **Salida encadenada**: al cerrar sesión, cambiar la contraseña, o cuando la
  administración elimina a un usuario, le cambia el perfil o le restablece la
  contraseña, Skyway cierra en Mailway las sesiones que esa persona abrió con
  la cuenta (`POST /api/integrations/cuenta-nubimio/salida`). No espera más
  de 2,5 s y nunca impide salir. Las sesiones abiertas en Mailway con
  contraseña o llave no se tocan.
- Queda en el registro como `cuenta_correo`, sin el acceso.
- **Una sola puerta**: la pantalla de acceso de Skyway se presenta como
  «Cuenta Nubimio» y la de Mailway pone «Accede con tu cuenta Nubimio» como
  primera opción. Las cuentas viven solo aquí (no hay base de datos
  compartida: Mailway confía en el acceso de un solo uso), así que la
  contraseña se recupera solo aquí (§4, «Recuperación de la cuenta»). Las
  passkeys siguen siendo de cada panel: su identificador (`rpId`) es el nombre
  exacto del panel y no se amplía al dominio común, porque entonces cualquier
  web de ese dominio podría pedirlas.
- **Una sola llave de acceso**: la llave de la cuenta se registra solo aquí.
  En Mailway, quien accede con la cuenta usa el botón de la cuenta, que trae
  a `/cuenta/mailway`: se entra con la llave de Skyway y el salto de un solo
  uso abre Mailway. Si allí prueba una llave local y su usuario debe entrar
  con la cuenta, Mailway lleva al navegador a esa misma dirección fija (Mailway
  #191). Skyway no cambia para esto.

### 6.9.1 Panel de Nubimio: clave de gestión (`gestionauth.ts`, `routes/gestion.ts`)

El panel de la web pública (`<web>/panel`, el panel de Nubimio) es el panel
principal del negocio: cuentas, presupuestos, facturas, catálogo y precios,
correo y alojamiento. No guarda datos: se los pide a Skyway servidor a
servidor con una **clave de gestión** `skg_…`. Existe para que una web pública
no tenga que guardar un token `sky_` de administrador, que lo puede todo
(Docker incluido).

**Modelo de seguridad**

- **Lista cerrada, denegado por defecto.** La clave solo abre las rutas de
  `RUTAS_GESTION` (`gestionauth.ts`), comparadas con el método y el **patrón**
  de la ruta que resolvió Fastify (`req.routeOptions.url`), nunca con la URL
  que envía el cliente. Lo que no está en la lista responde
  `403 gestion_route_forbidden`, también las rutas públicas, las que no
  existen y las que se añadan después: una ruta nueva no se abre sola. El
  criterio: lo que es llevar el negocio, sí; lo que controla el servidor, crea
  credenciales o cambia a dónde va el dinero, no.
- **Dos capas.** Un gancho `onRequest` de `app.ts` resuelve cualquier petición
  con `Authorization: Bearer skg_…` antes que ninguna ruta y la rechaza si no
  pasa; además, `currentUser` solo reconoce a la persona cuando la clave, la
  persona y la ruta son buenas. Una petición con `skg_` nunca cae a la cookie
  de sesión.
- **La clave identifica a la web, no a la persona, y sola no abre nada.**
  Cada petición lleva además `X-Gestion-Session: sgs_<64 hex>`, la sesión del
  panel: un secreto de 32 bytes que Skyway entrega al canjear el acceso de un
  administrador y del que solo guarda el hash (`gestion_sessions`), con la
  clave que lo pidió y el `session_epoch` de la persona. La web lo deja en la
  cookie firmada de esa persona, no en su configuración: quien se lleve solo
  la clave del servicio (una copia, un volcado del entorno) no tiene ninguna
  sesión que presentar. Skyway comprueba en CADA petición que la sesión
  existe, es de esa clave, no ha caducado (12 h) y que la persona sigue
  existiendo, es administradora y conserva su `session_epoch`: cambiarle la
  contraseña, quitarle el rol o eliminarla corta su sesión del panel de
  Nubimio en la siguiente petición (`401 gestion_session_expired`). Si la web
  envía también `X-Gestion-User`, tiene que ser la persona de la sesión.
  `X-Gestion-Client-Ip` y `X-Gestion-Client-Ua` dicen desde dónde actúa esa
  persona: solo son evidencia (la firma de un documento, `evidencia.ts`) y nunca
  deciden un acceso.
  Salir del panel la cierra aquí (`POST /api/gestion/salir`), y revocar la
  clave borra todas las suyas. «Rotar sesiones» (§7.9) y cerrar sesión en
  Skyway no cambian el `session_epoch`: para cortar el panel de inmediato
  para todos, revoca la clave.
- **Sin caché de claves.** Cada petición busca el hash SHA-256 de la clave en
  `gestion_keys`; revocarla corta al instante (`401 gestion_key_invalid`). El
  secreto se muestra una sola vez, al crearla. Como mucho hay 5 claves activas.
- **Nunca cuenta como sesión del navegador.** `requireSession` la rechaza
  siempre (`403 gestion_session_required`), así que no crea tokens, llaves de
  acceso, claves del portal ni otras claves de gestión, ni pide los saltos de
  §6.9. Tampoco abre `/api/portal/*` (exige `skp_`) ni `/gw/*` (exige una clave
  de IA).
- **Un formulario vale una sola vez** (`enviosgestion.ts`). La web envía en cada
  `POST` la cabecera `Idempotency-Key`: el identificador del formulario, de 16 a
  100 letras, cifras, puntos o guiones, distinto para cada llamada de un mismo
  envío. Repetir la petición con el mismo identificador (la respuesta se perdió,
  un doble clic) devuelve la respuesta de la primera, con `Idempotent-Replayed:
  true`, sin otro cargo, factura ni correo; si la primera sigue en marcha, la
  espera. Las respuestas se guardan 15 minutos en memoria. Sin ella, o con otros
  datos, responde `409 envio_ya_hecho`; si Skyway se apagó a mitad o hubo un error
  no previsto, `409 envio_dudoso`; si tras 25 s sigue en marcha, `409
  envio_en_curso`. Un rechazo (4xx) o un servicio que no responde (502, 503) no
  cuentan: se corrige y se envía otra vez. En la base solo hay hashes, durante una
  semana. Los cálculos (`/quotes/preview` y `/consumption/preview`) no guardan nada
  y no lo miran. Sin la cabecera, o con otra credencial, todo funciona como antes.
- **Lo que no cambia aunque la ruta esté en la lista** (`403
  gestion_session_required`, «se cambia en Skyway, con la sesión iniciada»):
  la cuenta bancaria, Stripe y el correo saliente del perfil fiscal
  (`PUT /api/billing/profile`); la dirección de la web y la del panel
  (`PUT /api/portal-admin/settings`), que deciden a dónde van los enlaces de
  acceso; y la fuente de las tarifas de IA (`PUT /api/ai/gateway/prices/config`,
  campo `url`). Los secretos del perfil fiscal (`smtpPass`, `stripeSecretKey`,
  `stripeWebhookSecret`) no se envían con la clave ni aunque coincidan con el
  guardado: responder distinto al acertar dejaría adivinarlos. El alta de
  cliente con clave de IA (`POST /api/clients/onboard` con `ai`) sigue
  exigiendo sesión del navegador.
- **Aviso de cambios que reducen un cobro** (`avisoprecios.ts`): lo que reduce un cobro y
  llega con la clave de gestión o la de los agentes (bajar un precio, ponerlo a 0, archivar o
  eliminar en productos, planes, suscripciones, cargos y tarifas de IA; cambiar
  el medidor de un producto; el descuento o el plan de una cuenta; más cuota,
  otro modo de consumo o la exención de impago; rectificar a la baja, reducir,
  anular o eliminar una factura; marcar a mano un cobro, y apagar la facturación
  automática o alargar los plazos de impago) queda en la auditoría como `price_lowered`,
  con el valor anterior y el nuevo. La administración recibe un aviso agrupado,
  un minuto después del último cambio, por los canales de Alertas y en el correo
  de cada administrador, que la clave no puede cambiar. La auditoría es la cola:
  un reinicio no pierde avisos.
- **Límite por clave**: 1200 peticiones por minuto (`429 rate_limited` con
  `Retry-After`). Se cuenta en cuanto la clave es buena, también para lo que
  después se rechaza.
- **Auditoría**: cada acción queda con el actor
  `<correo> · gestión:<nombre de la clave>`. Nunca se registran claves,
  accesos de un solo uso ni sesiones.
- **La guarda de origen (CSRF) no cambia**: la web habla con `Bearer` y sin
  cookie.

**Entrar en el panel de Nubimio**

1. En Skyway, «Panel de Nubimio» (menú, solo para la administración) lleva a
   `<web>/panel`. La web, sin sesión propia, genera un `estado` y redirige a
   `/cuenta/panel?estado=…` de Skyway. Quien llega sin sesión accede primero
   (solo esa ruta y la del correo: no es un «volver a» genérico).
2. La página pide `POST /api/cuenta/panel` con `{ state }` (16 a 128
   caracteres de `A-Z a-z 0-9 _ -`). Solo la sesión del navegador de un
   administrador: `403 admin_only` para el resto, `409 panel_unavailable` si
   falta la dirección de la web o no hay ninguna clave de gestión activa.
   Responde `{ url, expiresAt }` con
   `url = <web>/panel/acceso?ticket=…&estado=…`. El acceso son 32 bytes
   aleatorios, solo se guarda su hash, vale 60 s y un solo uso. Queda en el
   registro como `cuenta_panel`, sin el acceso ni el `estado`.
3. La web comprueba su `estado` y canjea el acceso con su clave:
   `POST /api/gestion/acceso` con `{ ticket }` → `{ user: { id, email, name },
   epoch, session, sessionExpiresAt }` (la única ruta sin `X-Gestion-Session`;
   30 canjes por clave y minuto). `session` es la sesión del panel: sale aquí
   una sola vez y la web la envía en cada petición.
   El canje es atómico (un solo ganador) y vuelve a comprobar que la persona
   sigue siendo administradora; si no vale, `401 invalid_ticket`. Queda en el
   registro como `login_gestion`. Skyway no guarda el nombre de quien accede:
   `name` es la parte local de su correo.

**Qué abre la clave** (la lista completa y su porqué, en `RUTAS_GESTION`)

| Área | Rutas |
|---|---|
| Cuentas | `GET`/`POST /api/workspaces`, `GET`/`PATCH /api/workspaces/:id`, su consumo (`usage`, `usage/series`), `alerts`, `timeline` y `services`, y `GET /api/modules`. Sin eliminar una cuenta, sin su equipo y sin sus módulos ni su servidor. |
| Facturas | listar, generar y crear en una cuenta; `PATCH`/`DELETE /api/invoices/:id`, su PDF, enviarla por correo y rectificarla. Sin el enlace de pago de Stripe. |
| Contabilidad | `GET`/`PUT /api/billing/profile` (con el límite de arriba), `GET`/`PUT /api/billing/automation`, `GET /api/accounting/summary`, `…/invoices` y `…/export.csv`. |
| Presupuestos | todo su ciclo (`/api/quotes*`: crear, previsualizar, ajustes, cambiar, enviar, duplicar, cancelar, aceptar, factura del resto, activar lo recurrente, registrar el pago y PDF). |
| Solicitudes | `GET /api/requests`, `GET`/`PATCH`/`DELETE /api/requests/:id`, `POST /api/requests/:id/quote`, `GET /api/requests/:id/imagenes/:imagen` (el logotipo y las fotografías que añadió, como descarga) y, para contestarla por correo con la plantilla de Nubimio (`respuestasolicitud.ts`), `POST /api/requests/:id/vista` (`{ texto? }` → `{ html }`, no envía nada) y `POST /api/requests/:id/responder` (`{ texto }`): solo una persona con su sesión y solo a la dirección de la solicitud. `respondidaAt` dice cuándo se contestó por última vez. |
| Altas | `POST /api/clients/onboard` (sin `ai`), `GET /api/launch/options`, `POST /api/launch` y los trabajos de aprovisionamiento (listar, reintentar, cancelar). |
| Catálogo y precios | productos y planes (`GET`, `POST`, `PATCH`, `DELETE`), suscripciones de una cuenta y cargos puntuales. |
| IA | claves de una cuenta (ver, cambiar límites, bloquear, desbloquear y revocar; **no crear**), `GET /api/ai/gateway/config` (solo dice si hay claves de proveedor), tarifas (`GET`, `PUT …/prices/config` sin `url`, `PUT`/`DELETE …/prices/:model`), ajustes de IA de una cuenta y consumo. |
| Avisos y «Pendiente» | `GET /api/alerts`, `POST /api/alerts/read-all`, `POST /api/alerts/:id/resolve` y las cinco rutas de `/api/pendientes*`. |
| WhatsApp | `GET /api/whatsapp/conversaciones`: solo cuántas conversaciones hay en cada montón (§6.13). Sin nombres, teléfonos ni mensajes, que se leen y se contestan en la bandeja de Skyway. |
| Conexiones | `GET /api/conexiones` (§6.10.1): el estado de cada una, sin ninguna clave. Sin volver a comprobarlas y sin cambiarlas. |
| Área de clientes | `GET`/`PUT /api/portal-admin/settings` (sin las direcciones). |
| Correo | `GET /api/mailway/status`, `GET /api/mailway/plans`, el correo de una cuenta (`GET …/mail`, `POST …/mail/enable`, `GET …/mail/activity`, suspender y activar un buzón), `GET /api/mail/settings` y `GET /api/mail/log`. Sin la conexión con Mailway y sin altas de buzones (entregan una contraseña). |
| Visitas | `GET /api/visits` y `GET /api/visits/:id`: solo totales por día de cada web, sin datos de quien la visita. |
| Analítica completa | `GET /api/analytics`, `…/:id`, `…/:id/visits` y `…/:id/visits.csv`: solo de webs propias, sin la hora ni el número de quien la visita. Las dos rutas de un número concreto, no. |
| Personas | `GET /api/users` y `POST /api/users/:id/password-link` (nunca a un administrador; el enlace viaja solo por correo). Sin altas, cambios ni bajas. |
| Propias | `POST /api/gestion/acceso`, `GET /api/gestion/ping`, `…/resumen`, `…/correo` y `…/alojamiento` (§7.21). |

**Nunca**: proyectos, servicios, despliegues, variables, archivos, consola de
base de datos, stacks, dominios, GitHub, WebDAV, monitor, sistema, servidores,
`POST|PATCH|DELETE /api/users*`, tokens, llaves de acceso, seguridad,
`PUT /api/mailway/config`, `/api/mail/mailway/connect`, claves del portal,
claves de gestión, `/api/cuenta/*` y `/api/auth/*`.
`server/test/gestion.test.ts` lo comprueba con rutas reales, además de que
todas las de la lista existen.

**Antes de añadir una ruta a la lista**, lee su manejador: no puede devolver un
secreto en claro, controlar el servidor, crear una credencial ni cambiar a
dónde va el dinero.

**Puesta en marcha**: en «Área de clientes» → «Panel de Nubimio» se crea la
clave (con la sesión iniciada) y se copia a la web como `SKYWAY_GESTION_KEY`,
junto a `SKYWAY_URL`. El menú solo ofrece «Panel de Nubimio» cuando hay
dirección de la web y al menos una clave activa. En ese caso, las secciones que
también están allí (lanzar cliente, solicitudes, presupuestos, WhatsApp,
catálogo, planes, contabilidad y consumo de IA) pasan a un grupo plegado,
«También en el panel de Nubimio»; sin panel conectado, el menú las muestra en
«Negocio», como siempre. Para relevar la clave: crea otra, cámbiala en la web y
revoca la anterior.

### 6.9.2 Captación: oportunidades, bajas y clave `skc_` (`captacionauth.ts`, `routes/captacion.ts`)

La herramienta de prospección de Nubimio (`herramientas/prospeccion/`) guarda
aquí sus oportunidades de captación y consulta las bajas antes de preparar un
correo. Antes vivían en un fichero JSON fuera del servidor, sin copia; ahora
están en `skyway.db` y entran en sus copias.

**Clave `skc_`.** La herramienta corre en sesiones de agentes, sin navegador:
no le vale `skg_` (exige la sesión de una persona) y no debe tener un token
`sky_` (el de un administrador gobierna Docker). Su clave propia:

- Abre solo `RUTAS_CAPTACION` (método y patrón de la ruta), comprobada en
  `app.ts` antes que cualquier ruta. Lo demás responde
  `403 captacion_route_forbidden`, también lo que se añada después.
- No es una persona: `currentUser` no la toma por nadie y no mira la cookie que
  viaje con ella, así que `requireSession` y `requireAdmin` la rechazan.
- Solo se guarda su hash SHA-256, caduca siempre (90 días por defecto, 365 como
  mucho) y se busca en cada petición: revocarla corta al instante. Límite: 600
  peticiones por minuto.
- Se crea y se revoca en «Área de clientes» → «Captación», con la sesión del
  navegador de un administrador (`/api/captacion-admin/keys`). Como mucho tres
  vivas. La herramienta la lee de `SKYWAY_CAPTACION_KEY` en los ajustes del
  entorno, nunca de un fichero.

| Ruta | Qué hace |
|---|---|
| `GET /api/captacion/oportunidades?estado=` | Lista las oportunidades (ficha completa en `datos`). |
| `GET /api/captacion/oportunidades/:slug` | Una oportunidad. |
| `PUT /api/captacion/oportunidades/:slug` | Crea o sustituye: `{ idFuente?, nombre, estado, datos, correos?, dominios?, version? }`. Si alguno de esos contactos ya está de baja, queda `noContactar` y `descartada`. `datos` hasta 256 KB. `409 id_fuente_duplicado` si el negocio ya está con otro `slug`; `409 baja` si pidió la baja y el estado no es `descartada`. `version` es la que devolvió la lectura (`null` al crear): si la ficha ha cambiado desde entonces, `409 ficha_cambiada` y no se guarda nada; sin ella no se compara. `409 ya_presentada` si el negocio ya ha recibido su propuesta y el estado es `nueva` o `maqueta`, o si vuelve de `aceptada` a `presentada`: con otra fase recibiría un segundo correo. |
| `POST /api/captacion/bajas` | Registra una baja: `{ slug?, correos?, dominios?, motivo? }`. Marca la oportunidad (`noContactar`, `descartada`) y guarda solo la huella de cada correo y dominio normalizados: HMAC-SHA-256 con un secreto del servidor, creado la primera vez y guardado cifrado en los ajustes (`captacion_bajas_hmac`). |
| `POST /api/captacion/bajas/consulta` | `{ slug?, correos?, dominios? }` → `{ deBaja, motivos }`. POST para que los correos no queden en la URL. |
| `POST /api/captacion/dominios` | `{ dominios }`, de uno a diez → `{ resultados: [{ dominio, libre }] }`. Pregunta al registrador si se pueden registrar ahora, para proponer uno a un negocio sin web. No compra nada ni devuelve el precio. `libre: null` si no se ha podido saber; uno de precio especial sale como no libre. |
| `POST /api/captacion/lista-robinson` | `{ correos }`, de una a cien → `{ resultados: [{ correo, inscrito, fecha }], error }`. Si esas direcciones están en la Lista Robinson (ver abajo). `inscrito: null` si no se sabe, con el motivo en `error` (`sin_configurar`, `tope`, `tope_anual`, `clave_rechazada`, `sin_respuesta`): no se escribe. |

Una baja no se borra ni se lista: no hay ruta para ello, tampoco para un
administrador. Solo sirve para bloquear envíos (condición de Ciberseguridad).
Un administrador con sesión o token también abre `/api/captacion/*`. En la
auditoría: `captacion_oportunidad_creada`, `captacion_oportunidad_estado` y
`captacion_baja` (sin correos ni dominios, solo cuántos), con el actor
`captación:<nombre de la clave>`, y `captacion_key_created` /
`captacion_key_revoked`. Pruebas: `server/test/captacion.test.ts`.

**Lista Robinson** (`listarobinson.ts`, `routes/listarobinson.ts`). Antes de escribir
a un negocio cuyo titular es una persona hay que consultar si su dirección está en
la Lista Robinson de Adigital (Ley Orgánica 3/2018, art. 23.4).

- Las dos claves se ponen en «Área de clientes» → «Correos» → «Lista Robinson»
  (`/client-area#lista-robinson`), solo con la sesión del navegador de un
  administrador: `GET`, `PUT` (`{ claveAcceso, secreto }`) y `DELETE
  /api/captacion-admin/lista-robinson`. Se comprueban antes de guardarlas, quedan
  cifradas (§4) y nunca se devuelven. `400 clave_rechazada` si el servicio no las
  acepta y `502 sin_respuesta` si no contesta: en los dos casos siguen las anteriores.
- Al servicio solo le llega una huella SHA-256 de la dirección, normalizada como
  dice su reglamento, en una petición firmada con AWS Signature V4.
- **Cada dirección consultada cuenta para la tarifa**, que es la gratuita, y comprobar
  las claves cuenta como una: por eso no se repite una consulta en 28 días
  (`DIAS_VALIDEZ`), hay un tope de 200 al día (`TOPE_DIARIO`) y de 30.000 por año
  natural (`TOPE_ANUAL`), y «Conexiones» enseña lo último que respondió sin preguntar.
  Cuentan también las que no contesta; no las que rechaza por las claves.
- Falla cerrado: sin claves, sin respuesta, sin comprobante o con una respuesta que
  no dice sí ni no, `inscrito` es `null` y no se escribe. Nunca se reintenta.
- `lista_robinson` guarda la huella de la dirección (HMAC, como las bajas), el
  resultado, la fecha y el comprobante, cifrado, que demuestra la consulta. El permiso
  de envío anota `usada_at` en la de los correos de esa oportunidad: es la que se
  conserva como prueba; las demás se eliminan al mes.
- Auditoría: `lista_robinson_consultada` (solo cuántas), `lista_robinson_conectada` y
  `lista_robinson_quitada`. Pruebas: `server/test/lista-robinson.test.ts`, con los
  ejemplos de la documentación oficial (1.3.1).

**Respuestas a las propuestas** (`captacionrespuestas.ts`). Skyway lee por JMAP
el buzón de captación, el general (uso `soporte`, hola@) y, si se conecta, el de
clientes (uso `clientes`, soporte@ con sus alias web@ y facturas@), para que ninguna
sesión de agente tenga la contraseña de un buzón (decisión de Dirección, 22-12-2026).
El de clientes se trata como el general. El «Responder a» de las propuestas es un
alias que entrega también en el general, para leerlas a mano (Eduardo, 23-12-2026):
esa copia nace atendida (`esCopiaDeCaptacion`), porque ya se trata en captación. Solo cuenta como copia si ese mismo mensaje (su `Message-ID`) ya se ha leído en captación: el «Para» lo escribe quien envía.

- Se conectan en «Área de clientes» → «Buzones de respuestas», con la sesión del
  navegador: basta la dirección, y Skyway crea la contraseña de aplicación en
  Mailway y la guarda cifrada (`captacion.buzon.<uso>`). Desconectar la revoca.
- Solo lectura: las peticiones pasan por la lista cerrada `METODOS_LECTURA`
  (`Mailbox/query`, `Email/query`, `Email/get`). No se borra, mueve ni marca
  nada; los adjuntos no se descargan y los enlaces no se abren.
- El texto y el remitente no se guardan: se leen del buzón en cada consulta.
  `captacion_respuestas` solo dice qué correo es, de qué oportunidad y si está
  atendido.
- Cada mensaje que espera respuesta avisa por correo a la administración antes de
  que se le conteste (Eduardo, 22-12-2026), salvo los que ya están en el buzón
  general: allí los lee una persona y el aviso le llegaría repetido (Eduardo,
  23-12-2026). Tampoco se avisa de una respuesta de captación si ese mismo mensaje
  (su `Message-ID`) ha llegado también al general; si no ha llegado, sí. Todos
  quedan en la campana y en «Pendiente».
- El aviso sale cuando la IA lo ha leído y dice qué quiere («Panadería PRUEBA pide
  información»), sin el texto, el resumen ni la dirección. Con la IA sin configurar
  o tras una hora sin poder leerlo, sale igual y dice solo que ha respondido. Un
  «no» y una respuesta automática no avisan. Los de una misma pasada van juntos.
  `aviso_at` dice cuándo salió, y el que falla se repite (`avisoseguro.ts`).
- Los que siguen sin atender figuran en «Pendiente»; a las 48 horas, como
  urgentes. Cada negocio interesado tiene su asunto (`respuesta_por_aprobar`),
  hasta cinco; los demás van juntos (`respuestas_sin_atender`). Los que la IA da
  por automáticos (códigos, altas en otros servicios) van en otra fila, que nunca
  es urgente. Lo que llega a `abuse@`, `security@` o `seguridad@` no pasa por la
  IA: cuenta siempre como sin atender, aunque lo envíe un programa.
- Los avisos internos de Skyway que llegan a uno de esos buzones no son la
  petición de nadie (`avisospropios.ts`; regla de Legal, 22-12-2026): nacen
  atendidos. Para eso, todo a la vez: vienen de la dirección con la que envía
  Skyway, sin una comprobación fallida del remitente; la cabecera
  `X-Skyway-Aviso` lleva un identificador guardado al enviar y sin usar; y el
  asunto, el texto y el HTML son los mismos. Si algo falla, quedan pendientes.
  Solo se marcan los que envían `soloSkyway: true`, que **nunca** se pone en un
  aviso con texto o nombre de otra persona («Solicitud nueva», un motivo de rechazo…).
- El resto de correos nuestros también nace atendido, en «Automáticas»: no lo lee
  la IA, no avisa y no abre ningún plazo (`correoDeLaCasa`; Eduardo, 27-12-2026).
  Es nuestro si viene de una dirección nuestra, o de cualquiera de nuestro dominio
  o sus subdominios, y nuestro servidor lo ha comprobado
  (DMARC) o ha nacido en él: el «De» solo no basta. Uno sin comprobar queda
  pendiente y con su alerta, pero sin correo. Si trae el texto de otra persona
  (un reenvío, o la copia de un formulario que pide contestar fuera) con una
  petición de datos o una reclamación, sigue pendiente.
- Quien dice ser un banco u otra empresa conocida, escribe desde otro dominio y
  pide actuar va a «Spam», sin IA ni plazo, salvo que ya tenga relación con la
  casa (`suplantacion.ts`; las marcas son las de Mailway). Se puede recuperar.
- Un informe de abuso (ARF, RFC 5965) lo envía el proveedor cuando alguien marca un
  correo como no deseado (Microsoft: JMRP, a `abuse@`). Se atiende venga a la bandeja de
  entrada o a la carpeta de no deseados. Detiene el envío y queda pendiente, y no cuenta
  como suplantación. Si nombra a un negocio al que se ha escrito (`X-Envio-Ref`, que pone el
  servidor de envío y Microsoft conserva, o la dirección cuando el proveedor la da), el correo
  queda unido a ese negocio. La baja es automática solo si lo envía `staff@hotmail.com`
  (Microsoft) o `feedback@arf.mail.yahoo.com` (Yahoo), nuestro servidor lo ha comprobado
  (DMARC), `X-Envio-Ref` trae la firma del correo que se le envió (la da `envio/permiso` y
  solo la conoce quien lo recibió) y el negocio no es cliente: cualquiera puede escribir un informe con el nombre de
  otro, así que en los demás casos decide una persona. La IA no lee estos informes. De cada
  uno se leen tres partes como mucho y los primeros 64 KB de cada una; si una no se descarga
  al tercer intento, el correo queda pendiente y se sigue con los demás (`informesabuso.ts`).
- Si un buzón lleva más de una hora sin poder leerse, se abre la alerta
  `captacion_buzon_sin_leer`, que se cierra con la primera lectura correcta.
- Cada respuesta se une a su oportunidad por el correo del negocio o, si
  contesta otra persona, por su dominio propio. Si encajan varias o ninguna,
  queda `sin_identificar` y una persona indica en el panel de qué negocio es.
  Un aviso automático no cuenta como respuesta: se reconoce por
  `Auto-Submitted`, `Precedence: auto_reply`, `X-Autoreply`, `X-Autorespond`,
  un asunto de ausencia o una dirección de envío automático (`no-reply`,
  `notifications`, `mailer-daemon`, `postmaster`…, `correosmaquina.ts`).
- Lo que no espera respuesta queda como `automatica`: cerrado, sin plazo, sin
  aviso y a la vista en el panel, en «Automáticas». Entran los avisos de un
  programa, los boletines (`List-Unsubscribe`, `Precedence: bulk`), lo que llega
  por una lista sin ser respuesta y, en el buzón de captación, lo de una
  dirección que no consta que no responde a un correo nuestro, no nombra la
  propuesta y no pide nada sobre sus datos. No se ofrece contestar a un envío
  automático ni a un boletín.
- Nunca se apartan así una solicitud sobre datos personales de una persona, lo
  dirigido a `privacidad@`, `abuse@`, `security@` o `seguridad@`, una respuesta a
  un correo nuestro ni, en los buzones de soporte, una devolución. Las bajas se
  registran igual que antes.
- Al actualizar, lo automático que estuviera pendiente se aparta una sola vez, sin
  borrarlo ni contestarlo; queda la cifra en la actividad y en un aviso.
- El spam se aparta en «Spam» del panel: cerrado, con su motivo en `resumen` y sin
  aviso. Nunca se elimina ni se mueve en el buzón. Llega por dos vías: lo que el
  servidor de correo dejó en su carpeta de spam (`leerSpam`, los últimos 30 días, sin
  pasar por la IA) y lo que la IA clasifica como `spam`. En la duda no se aparta
  (`puedeSerSpam`): un negocio con propuesta, un cliente, una administración, un
  proveedor, una respuesta a un correo nuestro, lo que dice ser una respuesta
  («Re:»), lo que lleva el código de una solicitud y lo dirigido a `privacidad@` o
  `abuse@` siguen pendientes, con la nota «Puede ser publicidad no solicitada». De
  lo que apartó el servidor vuelve a los pendientes (`tratarSpam`) lo de alguien
  conocido, lo dirigido a esos buzones, una solicitud sobre datos, una reclamación, una
  baja y una respuesta a un correo nuestro. Un remitente es falso solo con `dmarc=fail`
  (`remitenteFalso`), nunca por no poder comprobarlo: entonces no basta con parecer
  conocido, y lo demás queda pendiente sin registrar ninguna baja. Si falla la lectura
  de esa carpeta, la bandeja de entrada consta como leída y se avisa a la hora.
- «No es spam» lo dice solo una persona (`…/no-spam`): el mensaje vuelve a los
  pendientes y se guarda la huella de quien escribe (`no_spam`, HMAC), para que lo
  siguiente que envíe no se aparte. Al recuperarlo se repiten las comprobaciones de la
  llegada (datos, reclamación y baja) y lo lee la IA, que ya no puede apartarlo. Un agente no puede poner esa categoría ni quitarla.
- Una baja inequívoca (el asunto «baja» o una de las tres primeras frases que lo
  pide, o un rechazo sin nada más: «no me interesa») se registra sola, aunque no se
  pueda comprobar el remitente: ante la duda no se le vuelve a escribir. Si no se
  sabe de qué negocio es, queda pendiente hasta que una persona lo indique: solo
  así queda de baja el negocio al que se escribió. En el general y en el de clientes se
  registra cuando quien escribe es de un negocio con propuesta, y el mensaje
  sigue pendiente.
- Un «no» a la propuesta (`RECHAZO`: «no, muchas gracias», «ya tenemos quien nos
  lleva la web», también en catalán, gallego y euskera) solo da de baja si **todo**
  lo que lo acompaña se conoce: saludo, gracias, otro «no», la pregunta por la baja,
  la despedida y la firma (`rechaza`). Con cualquier otra frase («No necesito nada.
  La compro.») lo lee la IA o una persona: una baja de más retira la propuesta y
  nace atendida, así que nadie la vería (Auditoría, A-33). Tampoco dan de baja, a
  propósito, lo que no es rotundo («de momento no», «no lo vemos») ni las quejas
  («esto es spam», «no he pedido esto»), que hay que conocer.
- Un «no» lo corta todo (Eduardo, 22-12-2026). El que las reglas no reconocen lo
  lee la IA: con la categoría `baja`, la baja se registra y el mensaje se cierra
  (`bajaLeidaPorIa`). No se registra si el texto pregunta algo o muestra interés
  por otra cosa, si quien escribe es cliente, ni a mitad de una conversación (ya
  se le ha contestado o tiene un presupuesto abierto): ahí un «no» puede ser la
  respuesta a una pregunta, y lo lee una persona. Pedir que no se le escriba vale
  siempre. A quien dice que no, no se le escribe ni para confirmarlo. El mensaje
  queda pendiente para una persona, con la baja ya registrada, si además pide que
  se le confirme, pregunta algo, reclama o pide algo sobre sus datos (Legal).
- Ver la lista exige el permiso `lee_respuestas` de la clave, que se marca al
  crearla; las demás reciben `403 captacion_sin_permiso`.

**Qué ve cada uno** (`respuestasia.ts`; Dirección y Legal, 22-12-2026). Las
sesiones de agente no pueden ver datos personales de los clientes:

- Una sesión con la clave `skc_` (o con un token `sky_`) solo recibe el `slug`,
  el tipo, la categoría y un resumen. `resumenSeguro` comprueba en el servidor
  que el resumen no lleve nombres, correos ni teléfonos; si hay duda, lo cambia
  entero por una frase fija.
- El mensaje y el borrador solo los ve una persona, en el panel de Nubimio
  (`requirePersona`: sesión del navegador o clave de gestión con su sesión).
- La IA interna (§6.9.3) clasifica y prepara el borrador. En una propuesta,
  solo si hay interés (`CON_INTERES`: acepta, pregunta, pide un cambio o no puede
  verla); en la duda no se le escribe. Recibe el asunto y el texto, nunca la
  dirección. Lo que habla de salud, lo que llega de un
  despacho y las reclamaciones no pasan por ella (`motivoAMano`): quedan
  `a_mano`. Tampoco las solicitudes sobre datos personales
  (`pideDerechosDeDatos`: acceso, rectificación, supresión, oposición,
  portabilidad, limitación, de dónde salieron sus datos o cualquier correo dirigido a `privacidad@`): se
  reconocen al llegar, aunque no haya clave de IA, y llevan el motivo `datos`,
  visible también sin datos personales. Si es la IA quien clasifica un mensaje
  como `datos`, queda igual: a mano y sin guardar nada de lo que haya escrito. Una baja que además lo pide se registra
  igual, pero queda pendiente para una persona. A «¿de dónde han sacado mi
  correo?» se le propone el texto fijo de Legal. También sin clave, con el tope alcanzado o tras tres fallos.
- Enviar lo hace siempre una persona, mensaje a mensaje (`respuestasenvio.ts`),
  con una clave de Mailway que solo envía desde ese buzón. No sale con un dato
  entre corchetes sin completar, sin la firma, dos veces ni, sin confirmarlo, a un
  remitente que no se ha podido comprobar. A quien está de baja tampoco, salvo
  con `excepcionBaja`: la persona confirma que pide una confirmación, pregunta por
  sus datos, se queja o ha vuelto a escribir (Legal), y queda en la auditoría.
- Toda respuesta sale con la plantilla de Nubimio (Eduardo, 23-12-2026): cabecera,
  el texto tal como se ha escrito y el pie con la dirección y los textos legales
  (`respuestamarca.ts`). No se elige y vale para cualquier buzón. Conserva el hilo
  (`In-Reply-To` y `References`) y lleva su versión en texto. `…/vista` devuelve el
  mismo HTML que se envía, con las imágenes dentro.
- Ninguna ruta contesta por su cuenta: el texto es una sugerencia
  (`respuestaspanel.ts`). A un negocio interesado se le añade el enlace de su
  presupuesto y firma el titular de «Remitente y dominios». Sin presupuesto queda
  `[enlace del presupuesto]`, que impide el envío.
- Ese presupuesto se prepara al leer la respuesta (`presupuestointeresado.ts`), con
  el catálogo: el Pack o «Solo correo», un buzón y, sin dominio propio, uno nuevo
  `.es`. Queda en borrador y su enlace no se abre hasta que una persona envía la
  respuesta con la `huella` de todo lo que verá el cliente (`presupuesto_sin_aprobar`
  sin ella, `presupuesto_cambiado` si ya es otro, `presupuesto_baja` si está de baja, `presupuesto_retirado`
  si se ha eliminado o cancelado).
  Si es seguro que el correo no ha salido, vuelve a borrador; si no se sabe
  (`envio_incierto`), se queda activo. El que nadie ha tocado se elimina cuando su
  respuesta se cierra, y no cuenta como borrador olvidado.

| Ruta | Qué hace |
|---|---|
| `GET /api/captacion/respuestas?todas=1&slug=` | Las pendientes o, con `todas=1`, las de los últimos 30 días: `{ respuestas, buzones }`, sin datos personales. |
| `GET /api/captacion-admin/respuestas`, `GET …/:id` | Una persona: la lista con el negocio o, si no se conoce, `de` (la dirección de quien escribe, leída del buzón en ese momento), y el estado de la IA (con `todas=1`, las pendientes de cualquier fecha y las cerradas de los últimos 30 días), y una respuesta con su mensaje (`texto`, el que se ve en su versión HTML, sin lo oculto ni la cita, o el de su versión en texto si no lleva HTML; `soloEnTexto`, lo que solo diga la versión en texto, que es la que leen la IA y las reglas), su borrador, los importes que no están en el catálogo, si se puede enviar, `propuesta` (lo que se le ofreció y su presupuesto), `presupuesto` (el borrador que se aprueba con ella: todo su contenido y su `huella`) y `anteriores` (sus otros mensajes). |
| `POST /api/captacion-admin/respuestas/:id/vista` | Una persona: `{ texto? }` → `{ html }`, el correo como lo recibirá. Sin `texto`, el de la respuesta sugerida. No envía nada. |
| `POST /api/captacion-admin/respuestas/:id/enviar` | Una persona: `{ texto, remitenteComprobado?, excepcionBaja?, presupuesto? }`. Activa el presupuesto que lleva el texto (`presupuesto`, su huella), la contesta en su hilo y la da por atendida. |
| `POST /api/captacion-admin/respuestas/:id/atendida`, `…/baja` | Una persona: la cierra sin contestar o registra la baja de quien escribió. |
| `POST /api/captacion-admin/respuestas/:id/no-spam` | Una persona: la saca de «Spam» y la deja pendiente. `409 no_es_spam` si no estaba ahí. |
| `POST /api/captacion-admin/respuestas/:id/negocio` | Una persona: `{ slug }` dice de quién es una sin identificar. Si era una baja, queda de baja el negocio; si no, cuenta como que respondió. |
| `POST /api/captacion/respuestas/:id/atendida` | La da por atendida. Con `{ slug }` dice de quién era una sin identificar. Si el mensaje es reservado, `423`: lo cierra una persona con la ruta de arriba. |
| `POST /api/captacion/oportunidades/:slug/respondio` | Apunta a mano que respondió (por teléfono o WhatsApp). |
| `GET /api/captacion/rebotes?desde=ms` | Lee el buzón de envío y devuelve `{ buzon: { leidoAt, error }, rebotes, retrasos }`, cada uno con `slug` y `recibidaAt`, sin direcciones ni textos. No exige `lee_respuestas`: la orden de envío la usa y no necesita leer respuestas. |
| `GET /api/captacion-admin/buzones` | Administrador: estado de los tres buzones. |
| `POST /api/captacion-admin/buzones/:uso/conectar`, `DELETE …/:uso` | Administrador y sesión del navegador. Solo buzones de la empresa: el dominio del correo de contacto o del remitente, o un subdominio suyo; con el de un cliente, `403 mailbox_not_ours`. |

**Correos devueltos** (`captacionrebotes.ts`). El tercer buzón, `envio`, es el que
envía las propuestas. Se conecta igual que los otros dos y no tiene clave para
contestar. La orden de envío de Nubimio pregunta antes de cada correo: un rebote
definitivo detiene el día. Un aviso de retraso no lo detiene; en la duda, cuenta
como definitivo. Si alguien escribe a ese buzón, sale un aviso, y
si pide la baja, se registra. El aviso queda abierto hasta que una persona lo lee;
los envíos a los demás negocios continúan. `captacion_envio` guarda el tipo, el negocio y la
fecha, nunca el texto ni la dirección.

Los correos a clientes vuelven al buzón de soporte, su remitente
(`correosdevueltos.ts`). Se busca el envío en `mail_log` (misma dirección, 10
días como máximo; entre varios, el que nombre el aviso) y se anota en
`devuelto_at`, con el estado `failed`. El mensaje nace atendido y el envío sale
en «Pendiente» (§6.10). Si no consta ningún envío, sigue siendo un mensaje que
lee una persona. Una devolución nunca cambia la cuenta ni su etapa de impago:
cualquiera puede escribir una.

**El freno del envío a negocios** (`enviocomercial.ts`, `enviocomercialparadas.ts`,
`enviocomercialtopes.ts`, `listasbloqueo.ts`; Eduardo y Ventas, 23-12-2026). Un
solo estado, en marcha o detenido, para los dos servidores que envían: el principal,
donde están los clientes, y el aparte. Lo que detiene a uno detiene a los dos.

- Quien envía pide permiso para cada negocio. En ese momento se leen los
  buzones conectados (el de clientes es opcional; los otros tres, no), se consultan las listas de bloqueo y se cuentan los topes del día y de
  la semana. Lo que no se puede comprobar es un «no», y se recupera al volver a
  contestar: no es una parada y nadie tiene que levantarla.
- Contar y apuntar el permiso van en la misma transacción. Pedir otra vez el mismo
  negocio (la orden se cortó) no gasta otro. Quien ya tiene su propuesta o está de
  baja no obtiene permiso; un dominio que no recibe correo, tampoco.
- Entre dos correos del mismo servidor pasan tres minutos (`ENTRE_CORREOS_MS`), y como
  mucho la mitad del día va al mismo servicio de correo (Google, Microsoft…), que sale
  del registro MX del dominio de quien lo recibe.
- Tampoco sale ninguno mientras haya un mensaje de respuestas o de soporte que la IA
  todavía no ha leído (`mensajesSinLeer`): puede ser una queja sin ninguna palabra
  conocida (Auditoría, A-34). Lo que ya ha leído o ha dejado para una persona, y lo
  del buzón de envío, no detiene a los demás: una respuesta solo detiene los envíos
  a su negocio, que además recibe un único correo (Eduardo, 27-12-2026). Una queja
  detiene todo por su parada.
- Desde el 25-12-2026 los correos a negocios salen solo del servidor aparte (`nuevo`):
  el tope del principal es cero y su motivo, `solo_aparte`.
- Los topes van en el código, con las fechas de Ventas. Por encima de `TOTAL_CONFORME`
  (20 a la semana) no se activa ningún paso: subir esa cifra es lo que lo hace, en
  un PR con las condiciones de Legal y de Ciberseguridad cumplidas. Un tope no
  autoriza ningún envío.
- Las listas (Spamhaus, SpamCop y Barracuda, y la de dominios de Spamhaus) se
  consultan antes de enviar, con 15 minutos de validez, y cada 6 horas. Cada una
  tiene que reconocer primero su propio valor de prueba: si no, «sin respuesta».

| Lo que ocurre | Qué se detiene | Quién lo reanuda |
|---|---|---|
| Una queja o un informe de abuso, por palabras (`vigilarCorreo`, sin el pie legal del correo; ante la duda, no es el pie), por su formato (ARF) o por la IA (categoría `queja`) | Todo | Una persona. Con denuncia, AEPD o abogado, con la conformidad de Legal |
| Aviso de netcup, el proveedor del servidor principal: lo apunta una persona con su sesión (`causa: 'netcup'`, con `confirmado`) | Todo. **El principal queda cerrado para siempre** a los correos a negocios (Legal) | Solo el servidor aparte: una persona, con la conformidad de Legal. No hay ninguna ruta que abra el principal |
| Un correo de netcup que habla de abuso o de bloqueo, el mismo aviso apuntado por una clave, o uno sobre el servidor aparte | Todo | Una persona, con la conformidad de Legal |
| Una dirección o el dominio en una lista; un rechazo por reputación, también el de un correo a un cliente; una prueba en correo no deseado; retrasos en dos días de catorce | Todo | Una persona, con la conformidad de Ciberseguridad |
| Dos devueltos de los últimos cuarenta | Siete días, y un paso menos durante cuatro semanas | Automático |
| Un devuelto o un retraso | El resto del día; con un retraso, la mitad la semana siguiente | Automático |

| Ruta | Qué hace |
|---|---|
| `GET /api/captacion/envio?comprobar=1` | El estado, las paradas, las listas y, por servidor, si puede enviar, por qué no y cuántos quedan. `comprobar=1` lee y consulta ahora. Sin lo que ha escrito una persona. |
| `POST /api/captacion/envio/permiso` | `{ slug, dominio, servidor? }` (`dominio`, el del correo que lo recibe) → `{ ok, dia, quedan, esperaMs }`, o `409 envio_detenido` con `motivos` (`detenido`, `cerrado`, `sin_comprobar`, `sin_leer`, `devuelto_hoy`, `retraso_hoy`, `sin_envio`, `tope`, `solo_aparte`, `reparto`, `pausa`, `sin_servidor`), `409 sin_correo`, `409 baja` o `409 ya_presentada`. |
| `POST /api/captacion/envio/detener` | `{ causa, detalle?, confirmado? }`; `netcup` sin confirmar, `409 confirmar`; desde una clave, se apunta como `proveedor` y el cierre definitivo lo confirma una persona. Devuelve la `causa` apuntada. La clave de captación, la de los agentes o el panel de Nubimio; 10 por minuto. |
| `GET /api/captacion-admin/envio` | Lo mismo que la primera, sin comprobar y completo. |
| `POST /api/captacion-admin/envio/reanudar` | Solo una persona con su sesión: `{ paradas, nota, conformes }`. Levanta las que ha visto; si entretanto llega otra, `409 parada_nueva`. Las que tienen fecha no se acortan. |
| `PUT /api/captacion-admin/envio/servidor-nuevo` | Administrador: `{ ip }` del servidor aparte. Con `null`, ese servidor no envía. |
| `GET /api/public/envio-comercial` | Sin clave: `{"estado":"en_marcha"}` o `{"estado":"detenido"}`, nada más. La pregunta el servidor aparte antes de cada envío; cualquier otra respuesta es para él «detenido». |

En «Área de clientes», «Correos a negocios» dice si está en marcha y por qué se ha
detenido, y permite detenerlo aunque la web no funcione. Reanudarlo está en el panel
de Nubimio.

Una parada avisa con una alerta crítica (`envio_comercial`), no se borra y nunca
lleva quién escribió ni qué dijo. El mismo hecho no detiene dos veces. Pruebas:
`server/test/envio-comercial.test.ts`.

**De la oportunidad al cliente** (`captacioncircuito.ts`). Las dos rutas son de
administrador y están en `RUTAS_GESTION`: las usa la sección «Captación» del
panel de Nubimio.

| Ruta | Qué hace |
|---|---|
| `GET /api/captacion-admin/embudo` | `{ embudo: { pasos, estados, bajas }, oportunidades, preciosDominio, admiteTraslado }` (`admiteTraslado`: la ruta siguiente acepta `dominioTrasladado`). Los pasos cuentan cuántas llegaron a cada uno, aunque después se cerraran. Sin la ficha completa. |
| `POST /api/captacion-admin/oportunidades/:slug/presupuesto` | `{ oferta: 'pack' \| 'correo', dominioNuevo?, dominioTrasladado?, extension?, buzones? }`: borrador con los datos del negocio. No envía nada. Repetirlo devuelve el que ya tiene (`creado: false`). `409 catalogo_incompleto` si falta un producto o su primera cuota no es la que toca; `409 baja`. |

- El presupuesto de una oportunidad es el que lleva su `slug` en
  `quotes.propuesta_slug`: un solo dato, sin copia.
- «Pack»: `Web de una página`, `Renovación de la web de una página` (con la
  primera cuota aplazada; valen también los nombres anteriores, `Pack Arranque` y
  `Renovación Pack Arranque`) y, si hace falta, el dominio nuevo, también con
  «Solo correo». «Solo correo»: `Solo correo Básico: alta` y
  `Solo correo Básico: buzón al año` (sin aplazar y con la activación
  `mailboxes`; valen también los nombres anteriores, sin «Básico»), con
  `mailOnlyTerms` o, si lleva dominio nuevo, `mailDomainTerms`.
- `dominioTrasladado` (con `extension`, solo con «Solo correo»; `400
  traslado_con_web` o `dominio_dudoso` si no): el cliente traslada a Nubimio el
  dominio que ya tiene. Lleva `mailTransferTerms` y una línea «Traslado del
  dominio…» **sin producto**, porque el de dominios compraría uno nuevo: un .com
  se paga al trasladarlo y un .es, desde que caduque (la nota interna recuerda
  comprobar la caducidad). Una vez pagado, sale en «Pendiente» como
  `traslado_dominio` hasta que el dominio se añade a la cuenta
  (`POST /api/workspaces/:id/dominios-trasladados`).
- Cierre (`cierreCaptacionTick`, cada 10 minutos): con el presupuesto aceptado,
  `aceptada`; con el alta de la web terminada se retira la maqueta, que ya está
  copiada en la cuenta del cliente. A los 60 días de presentarla sin respuesta ni
  presupuesto abierto, `rechazada` y maqueta retirada. Falla cerrado: si el buzón
  de captación no se ha leído bien en las últimas 24 horas o hay un correo
  posterior sin identificar, no se cierra ninguna. De baja, en la pasada siguiente:
  se cancela el presupuesto que siguiera abierto y se retira la maqueta, salvo que
  ya sea cliente. Retirar solo borra el servicio
  `maqueta-<slug>` del proyecto «Maquetas».
- Pruebas: `server/test/captacion-circuito.test.ts`.

#### Lectura del correo de Nubimio por los agentes (`correoagentes.ts`, `textocorreo.ts`)

Los agentes que atienden la empresa leen los buzones propios (respuestas y
soporte; nunca el de un cliente) sin poder entrar en una cuenta con lo que leen y
sin recibir datos personales. Con la clave `ska_` de los agentes o la sesión o el
token `sky_` de un administrador; ninguna otra clave la abre.

| Ruta | Qué hace |
|---|---|
| `GET /api/agentes/correo?pendientes=1&antes=` | Lista, de 50 en 50: buzón, fecha, categoría, resumen, automático, adjuntos, si está reservado y `solicitud` (la petición del cliente, por el código del asunto). Sin remitente ni asunto |
| `GET /api/agentes/correo/:id?motivo=` | Abre uno. `motivo`: `resumen_insuficiente`, `incidencia`, `seguridad` o `peticion_de_eduardo` |
| `POST /api/agentes/correo/:id/clasificar` | `{ categoria }`, de `CATEGORIAS_DE_AGENTES` (sin `spam`; un mensaje que ya está en «Spam», `409 es_spam`). `datos` lo reserva |
| `POST /api/agentes/correo/:id/atendido` | `{ atendido }`, por defecto `true`. Solo avisos automáticos |
| `GET /api/agentes/solicitudes/:id/cambio` y `…/imagenes/:numero` | Un cambio de la web y sus fotografías (§6.13, «Fotografías de un cambio»). Mismo interruptor y mismos topes |
| `GET` y `PUT /api/correo-agentes` | Interruptor `{ activa }`. Nace activo; volver a activarlo exige la sesión del navegador |

Qué se entrega, en este orden:

1. **Aviso automático** de Skyway (con su huella, `avisospropios.ts`) o de
   netcup, Cloudflare, Backblaze, Anthropic o Let's Encrypt con DMARC correcto:
   su texto, con los códigos, contraseñas, claves, correos, teléfonos, documentos
   y cuentas tapados, y cada enlace como `[enlace a dominio]`. GitHub y Google no
   están: sus avisos llevan texto de cualquiera. En los de Skyway, el nombre de un
   negocio o de un cliente sale como `[negocio]`.
2. **Reservado**: solicitudes de datos, reclamaciones, salud, despachos, menores y
   quien no quiere que lo lea una IA. `423 reservado` con `motivo` y, en las de
   datos, `plazo`. No pasa por la IA; lo abre una persona en el panel de Nubimio.
3. **Lo demás**: una copia sin datos personales que hace la IA interna al
   abrirlo y que el servidor comprueba sin IA. Antes de la primera, y otra vez si
   cambian el modelo o las instrucciones, pasa los doce mensajes de prueba de Legal
   (`pruebascopia.ts`): mientras falle alguno no se entrega ninguna copia, y
   `GET /api/correo-agentes` dice cuáles (`prueba.fallan`). Si algo no pasa, `texto: null` y
   `motivo` (`acceso`, si habla de un código, `sin_comprobar`, `posible_orden`, `cortado`, `sin_ia_interna` o
   `politica`, mientras la política de privacidad de la web no lo diga). Con `sin_comprobar`,
   `falla` dice qué comprobación no ha pasado (`nombre`, `web`, `numero`, `vacia`…), nunca lo encontrado.

Ni el texto ni la copia se guardan o se registran. Cada apertura y cada cambio,
también los rechazados, quedan en la actividad con el identificador, el motivo y
el resultado. Tope: 60 aperturas por hora y 300 al día, con alerta `security`.
El buzón no cambia: solo se usan los métodos de `METODOS_LECTURA`.

#### 6.9.3 IA interna (`iainterna.ts`)

La que usa la propia empresa (hoy, para leer respuestas), aparte de la que se
revende. En Contabilidad → IA → «IA interna».

- **Clave**: la suya o, si un administrador marca «Usar la misma clave que la IA
  de los clientes», la de Anthropic de §7.2.3. Viene sin marcar y se guarda solo la
  elección, nunca una copia de la clave. No cambia de una a otra por su cuenta: con
  la elegida quitada o rechazada, la IA interna se detiene y abre un aviso
  (`ia_interna`). Al revés no existe: ningún cliente usa la clave interna.
- Las dos cosas se cambian solo con la sesión del navegador (`PUT /api/ai/interna`,
  `{ clave?, compartida?, topeCents? }`; se comprueba con Anthropic antes de
  guardar) y quedan en el registro de actividad. La clave nunca se devuelve: `GET`
  dice de dónde sale (`origen`) y por qué está detenida (`motivo`).
- **Tope al mes** (15 € si no se cambia). Al alcanzarlo no se hace ninguna
  petición más hasta el mes siguiente. El servicio de los clientes sigue.
- **Gasto** medido con las tarifas de §7.2.3 y apuntado en el registro de consumo
  con la cuenta `interno`, que nunca se factura. Con la clave de los clientes suma
  también en el tope total, que es lo que se paga por esa clave.
- Los errores de la API no se registran con su mensaje: podría repetir el texto.

#### 6.9.4 Encargos web: webs a medida y aplicaciones (`encargosweb.ts`, `routes/encargosweb.ts`)

El registro de la producción de una web a medida, desde que se cobra su
presupuesto hasta que se entrega. La web sencilla no pasa por aquí: su alta
automática (§6.11) ya registra cada paso. No tiene relación con el «contrato de
encargo» de protección de datos (`legal.ts`).

Un encargo pertenece a un presupuesto (uno por presupuesto) y se borra con él. No
copia ningún dato del cliente, salvo el correo de quien da la conformidad:
nombre, precio y cobro se leen de `quotes`. El
título lo escribe la administración, lo ven los agentes y el cliente, y no debe
llevar datos personales. Este módulo no publica, no cobra y no escribe al
cliente: registra.

El encargo lo abre el planificador, como mucho diez minutos después de aceptarse
un presupuesto que lo espera (`abrirEncargosPendientes`). Toma el tipo según lo
comprado y lleva siempre `datos_personales`, de modo que Ciberseguridad y Legal
lo revisan salvo que la administración quite el rasgo. Una web de una página no
abre encargo, y tampoco una línea sin producto del catálogo. El planificador solo
abre los cobrados, aceptados desde el 25-12-2026, sin entregar (ni resto facturado
ni cuotas de inicio manual) y de una cuenta activa, con contrato y sin supresión.

Al pasar a `entregado` se crea el borrador de la factura del resto (la factura no
se emite ni se envía por este paso) y, si el presupuesto tiene inicio manual, se
inician las cuotas y los servicios (`facturarEntrega`). Solo ocurre en ese cambio
de etapa y con la cuenta activa, con contrato y sin supresión. Si algo no se puede preparar, la entrega se mantiene y queda el aviso
«Web entregada sin facturación preparada».

| Etapa | Para entrar en ella |
|---|---|
| `ficha` | Presupuesto aceptado |
| `construccion` | Cobro anotado y sitio dentro del límite (2 a la vez por defecto; no cuentan los bloqueados). Al volver de otra etapa, nada |
| `revision` | Repositorio, commit y dirección de prueba |
| `cliente` | Controles exigidos, superados en ese commit |
| `publicacion` | Conformidad del cliente **y** aprobación de la administración, las dos de ese commit |
| `entregado` | Control `publicada` superado: la web responde en su dominio |
| `cancelado` | Desde cualquiera, solo la administración |

- **Controles**: `pruebas`, `diseno` y `calidad` siempre; `ciberseguridad` y
  `legal` si el encargo tiene algún rasgo (`datos_personales`, `cuentas`,
  `reservas`, `ia`, `salud`, `pagos`). Un agente añade rasgos y solo la
  administración los quita. Cada resultado vale para un commit y se conserva; el
  commit y la dirección de prueba solo cambian en `construccion`, así que lo revisado, lo que prueba el
  cliente y lo que se publica es lo mismo.
- **Dos «sí»**: el del cliente a su web, que da su propietario en el Área de
  clientes, y el de publicarla, que da un administrador con la sesión del
  navegador. Ninguno vale por el otro. Quedan con commit, fecha y persona.
- **Fallos**: un control no superado devuelve el encargo a `construccion`. Con
  tres sin llegar al cliente, el encargo se bloquea y se abre el aviso
  `encargo_web_bloqueado`. El bloqueo es aparte de la etapa: al quitarlo, sigue
  donde estaba.
- **Reserva**: varios agentes trabajan a la vez. Quien toma un encargo recibe un
  secreto (cabecera `X-Reserva`) que dura 4 horas y se renueva; sin él no se
  cambia. Si la sesión se corta, la reserva caduca y otro puede seguir.
- Repetir un paso ya dado devuelve el encargo como está.

**Clave `ske_`** (`encargoswebauth.ts`): la de los agentes, para que no lleven un
token de administrador. Solo abre `RUTAS_ENCARGOS` (`403
encargos_route_forbidden` en lo demás). Lleva permisos: `construir` y los
controles que puede anotar. No ve al cliente ni su presupuesto, no crea ni
cancela, no aprueba y no quita un bloqueo. 90 días por defecto y 365 como mucho;
600 peticiones por minuto; diez vivas como mucho. La lógica común de este tipo
de claves está en `clavecerrada.ts`: una clave nueva se hace con él.

| Ruta | Para qué |
|---|---|
| `GET /api/encargos-web?etapa=&limite=` | Los abiertos, o los de una etapa. 100 por defecto, 200 como mucho |
| `GET /api/encargos-web/:id` | La ficha: controles pendientes, minutos, si es `publicable` e historial. La administración ve además el presupuesto y quién dio cada «sí» |
| `POST /api/encargos-web/:id/reserva` | `{ equipo }` → `{ encargo, reserva }`. Con `X-Reserva`, la renueva |
| `DELETE /api/encargos-web/:id/reserva` | La suelta |
| `PATCH /api/encargos-web/:id` | `{ repositorio?, commit?, urlPrueba?, rasgos? }`. Los tres primeros, solo en `construccion` (`409 version_cerrada`) |
| `POST /api/encargos-web/:id/etapa` | `{ a, motivo? }` |
| `POST /api/encargos-web/:id/controles` | `{ control, commit, superado, nota?, equipo? }`. Sin reserva; `409 otra_version` si el commit ya no es el vigente y `409 revision_propia` si anota `diseno`, `calidad`, `ciberseguridad` o `legal` quien ha tenido la reserva. Con la clave `ska_`, `equipo` es obligatorio y, en `ciberseguridad` y `legal`, también `nota` |
| `POST /api/encargos-web/:id/minutos` | `{ referencia, quien, minutos }` → `{ anotado }`. Repetir la referencia no suma dos veces |
| `POST /api/encargos-web/:id/bloqueo` | `{ motivo }` |
| `POST /api/encargos-web` | Administración: `{ quoteId, titulo, tipo, rasgos }`. `tipo`: `web`, `reservas`, `asistente`, `listado` o `aplicacion` |
| `GET`, `POST /api/agentes/encargos` | Solo la clave `ska_`: qué presupuestos esperan su encargo y abrirlo, sin título ni cliente (`encargosagentes.ts`, [AGENTES.md](AGENTES.md)) |
| `POST /api/encargos-web/:id/cancelar`, `DELETE …/:id/bloqueo` | Administración |
| `POST /api/encargos-web/:id/aprobacion` | `{ commit }`. Administración, solo con la sesión del navegador |
| `GET /api/encargos-web-admin/resumen` | Cuántos hay en cada etapa y, por tipo, días desde el cobro, minutos y cuántos salieron sin ninguna devolución |
| `PUT /api/encargos-web-admin/ajustes` | `{ maxConstruccion }` |
| `GET`, `POST`, `DELETE /api/encargos-web-admin/keys` | Claves `ske_`; crear y revocar, solo con la sesión del navegador |

**En el panel** (`/custom-webs`, «Webs a medida», `web/src/pages/Encargos.tsx`):
los encargos por etapa y la ficha de cada uno, con los controles, los dos «sí»,
la web de prueba y el historial. Desde ahí se crea, se cancela, se devuelve a
construcción, se retira un bloqueo y se aprueba la publicación de la versión que
se ve. «Ajustes» lleva el límite y las claves `ske_`. Con la conformidad del
cliente y sin la aprobación, el encargo sale en «Pendiente»
(`encargo_por_aprobar`). Reservar, anotar versiones y anotar controles son de
los equipos, por la API.

Al suprimir una cuenta (`supresion.ts`), el encargo se vacía cuando se vacía su
presupuesto: con deuda, los dos esperan al cobro. Los minutos se separan de la
cuenta y del encargo.

**Prueba de la conformidad** (`conformidadweb.ts`): cada conformidad del cliente
es también una fila de `aceptaciones_legales`, con quién, cuándo, la versión, la
huella del texto aceptado y el presupuesto tal como se aceptó. Se conserva como
un contrato firmado: queda tras suprimir la cuenta, 5 años desde el fin del
contrato, y se consulta en `GET /api/workspaces/:id/legal`.

Las del Área de clientes, en [AREA-CLIENTES.md](AREA-CLIENTES.md). Nada entra en
`RUTAS_GESTION`. Las notas y los motivos los leen los agentes: sin datos
personales. Tablas: `encargos_web`, `encargos_web_eventos`,
`encargos_web_controles` y `encargos_web_keys` (`encargoswebesquema.ts`).
Pruebas: `server/test/encargosweb.test.ts`.

**Minutos de trabajo** (`minutostrabajo.ts`, tabla `minutos_trabajo`): una sola
tabla para construcción, cambios y soporte, con la cuenta y el encargo o la
solicitud. Escriben en ella los encargos y la ficha de la cuenta.

**Minutos en la ficha** (`minutoscuenta.ts`, `routes/minutos.ts`, «Resumen y
cuota» de la cuenta, solo administración): minutos de cambios y soporte
incluidos, gastados y por cobrar de los últimos 12 meses (mes natural de
Madrid, sin acumular).

- Los incluidos salen de `change_minutes` de cada cuota contratada, desde su
  alta. Un pago único con 60 minutos es la tarifa de la hora de cambios; el
  catálogo solo admite uno a la venta.
- Un fallo nuestro (`fallo`) y una duda por correo (`duda`) se anotan, pero no
  gastan minutos ni se cobran. La construcción va en su presupuesto y no sale.
- El exceso se cobra por tramos de 30 minutos. El cargo (`minutos_cargos`) lo
  crea una persona, que confirma que el cliente conocía el precio
  (`precioAvisado`); repetirlo solo cobra los tramos que falten, y un cargo
  eliminado vuelve a quedar por cobrar. Sin tarifa no hay importe ni cargo.
- Un bono de horas no se descuenta de forma automática.

#### 6.9.5 Clave de los agentes (`agentesauth.ts`, `agentesvistas.ts`, `routes/agentes.ts`)

La clave `ska_` de las sesiones de IA que operan la plataforma, en Ajustes → Clave de
los agentes. Lista cerrada: `/api/agentes/*` y las rutas de la clave de captación y de la
de encargos. 90 días y sin rol. Las rutas, sus clases, los datos que pueden dar y el cambio del token anterior están en
**[AGENTES.md](AGENTES.md)**.

| Ruta | Acceso |
|---|---|
| `/api/agentes/*` | Solo la clave `ska_` (`401 agentes_key_required` a cualquier otro) |
| `GET /api/agentes-admin/keys` | Administrador: claves, proyectos admitidos, rutas y uso del token anterior |
| `POST /api/agentes-admin/keys` | Sesión del navegador de un administrador: `{ name, projectId?, dominio?, sustituye? }`; la clave sale una vez. `sustituye` es un token `sky_` suyo, que caduca a los 7 días |
| `DELETE /api/agentes-admin/keys/:id` | Sesión del navegador de un administrador |

#### 6.9.6 «Ver como el cliente» (`vistacliente.ts`, `routes/vistacliente.ts`)

La cuenta como la ve su propietario en el Área de clientes, para la administración y solo para mirar. Está en
`/workspaces/:id/vista`, y se abre desde la ficha de la cuenta y desde «Proyectos por cliente». Reutiliza lo que
el Área calcula para él (`facturasDelCliente`, `cuotasDelCliente`, `portalQuoteSummaries`…), con sus rótulos.

| Ruta | Devuelve |
|---|---|
| `GET /api/admin/vista/:ws/resumen` | Situación de la cuenta, lo pendiente de pago, puesta en marcha, servicios, dominios, cuotas, facturas, presupuestos y solicitudes |
| `GET /api/admin/vista/:ws/actividad?before=` | Su Actividad: los títulos que lee él y, solo en facturación, servicios y solicitudes, el detalle |

- **No se actúa por el cliente**: no hay sesión suya ni cabecera que cambie las rutas del portal. Solo hay `GET`, y
  ninguno escribe, envía un correo ni crea un enlace, un código o un salto.
- **Quién**: `requireAdmin` y `requireSession`. Un token `sky_`, una clave (`skg_`, `skp_`, `ska_`…) o la sesión de
  un cliente no entran, y las rutas no están en ninguna lista cerrada.
- **Qué no sale**: buzones, mensajes y conversaciones, documentos, equipo, claves, teléfonos, tarjeta guardada y
  enlaces de pago. Los datos se copian campo a campo: uno nuevo del Área no aparece aquí hasta que se añade. En la
  Actividad tampoco salen direcciones de buzón, personas del equipo, asuntos de correos ni comentarios (`CON_DETALLE`).
  Mostrar correo, mensajes o conversaciones necesita antes el visto de Legal.
- **Constancia**: cada apertura, también la de la Actividad, se anota en la auditoría interna (`vista_cliente`: quién, qué cuenta y cuándo), que se
  conserva 12 meses (`plazos.ts`). El cliente no la ve en su Actividad.
- Lo vigila `server/test/vistacliente.test.ts`, que recorre todas las rutas de este apartado: una nueva se comprueba
  sin añadirla.

### 6.10 «Pendiente»: la bandeja del propietario (`pendientes.ts`, `resumendiario.ts`)

Lo primero que ve un administrador en la página de inicio: una sola lista con lo
que tiene que hacer a mano y lo que puede pasar sin que se entere, cada asunto con
el enlace a la pantalla donde se resuelve. La auditoría de la que sale, con lo que
cubre y lo que queda fuera, está en [PANEL-PENDIENTES.md](PANEL-PENDIENTES.md).

- **Qué entra**, por áreas y en este orden: cobros (presupuesto aceptado sin
  cobrar, transferencia avisada por el cliente), servicios por activar
  (activaciones fallidas o atascadas, cuotas sin iniciar), solicitudes, mensajes
  de correo sin atender y presupuestos, facturación (borradores por emitir, facturas vencidas, cuentas
  cortadas por impago, ciclos que no se pueden facturar, contratos terminados sin
  su fecha anotada o con los datos sin suprimir en plazo), correo que no sale o que
  vuelve sin entregar (el que falló y salió después no cuenta), buzones que no
  cuadran con los contratados (§6.6), IA
  (topes, modelos sin precio) y plataforma (servidores caídos, disco, Let's
  Encrypt bloqueado, dominios que dejan de apuntar aquí, certificados que no se
  renuevan y alertas abiertas).
- **Una frase y un enlace**: cada asunto dice qué pasa y abre la casilla donde se
  arregla (`/settings#avisos`), no la página donde hay que buscarla
  (`web/test/enlaces-internos.test.ts` comprueba que la sección existe). Cada alerta
  va en su fila; solo las que se repiten en muchos servicios (copias, caídas,
  despliegues) se juntan en una cuando hay más de una.
- **Gravedad**: `urgente`, `atencion` o `info`. El menú cuenta las dos primeras.
  Un cobro avisado por el cliente es siempre lo primero.
- **Puesta en marcha**: lo que falta por configurar y lo que se hace a mano y
  puede ir solo (pasos «Recomendado»). Cada paso se calcula del estado real y
  desaparece al completarlo; los que pueden no aplicar se omiten y se recuperan.
- **Dominios** (`vigiladominios.ts`, tabla `domain_watch`): el planificador
  comprueba, por lotes de 12 y sin esperar a que terminen, el DNS (`checkDomain`,
  con la API de Cloudflare si el nombre pasa por su proxy) y el certificado que
  sirve Traefik (`sondearTlsLocal`) de cada dominio de un servicio en marcha de
  una cuenta activa: cada 6 horas si está bien y a los 30 minutos si falló, y
  en cuanto termina el traslado de su dominio. Un DNS que parece malo se
  confirma antes con los servidores DNS del dominio, sin caché: el resolutor
  puede guardar hasta un día los del proveedor anterior. La bandeja lee solo la
  tabla. Avisa, tras dos comprobaciones malas seguidas, de
  un dominio que **apuntaba aquí y ha dejado de hacerlo** (urgente), de un
  certificado al que le quedan menos de 14 días (atención; urgente a 3 o
  caducado) y de un nombre sin certificado válido (urgente si antes lo tenía;
  atención si nunca llegó a emitirse con el DNS bien). No avisa de un dominio
  que nunca ha apuntado aquí (un alta a medias), de un servicio detenido ni de
  una cuenta suspendida. «No se ha podido saber» (el DNS no responde, Traefik
  no está al alcance, el proxy de Cloudflare en una zona ajena) no cuenta como
  fallo ni como arreglo.
- **Webs** (`vigilaweb.ts`, misma tabla): cada 10 minutos se pide la portada de
  cada dominio a Traefik, con sus redirecciones dentro del dominio. Avisa
  (urgente) de una web que **respondía y ha dejado de hacerlo**: dos veces
  seguidas un 404, un error 5xx o más de 10 segundos sin respuesta. La petición
  va siempre al contenedor de Traefik, nunca a donde diga el DNS del cliente. Que
  el servidor entero no responda lo ve el vigía externo de Nubimio.
- **Correos devueltos**: uno por destinatario, durante 30 días. Urgente si era un
  aviso de renovación o de impago, el fin del contrato, el certificado de
  supresión o el alta. Se quita al revisarlo o cuando el mismo tipo de aviso sale
  a otra dirección de la cuenta. Si el corte por impago espera por esa devolución,
  lo dice.
- **Reglas**: solo lectura, sin red, una consulta por recolector con su límite
  (`hayMas` si no cabe todo; `incompleta` si una revisión ha fallado). Los
  importes son siempre lo que se cobra al cliente, nunca costes, y de las claves
  solo se sabe si existen.
- **Sin abrir el panel** (`pendientesTick`, cada 10 minutos): abre una alerta, que
  sale por los canales, para el disco, el correo que no sale o que vuelve, los topes de IA, los
  modelos sin precio, los ciclos sin facturar, las activaciones atascadas, los
  dominios que dejan de apuntar aquí y los certificados que no se renuevan, y la
  cierra cuando el asunto desaparece; lo urgente manda además un correo al
  propietario. Cierra los avisos de negocio ya atendidos (solicitud contestada,
  cobro registrado, activación reintentada). Y envía el **resumen diario**: una
  vez al día a partir de la hora elegida (8:00 por defecto, hora del servidor),
  solo si hay algo urgente o que requiera atención, con el recuento por áreas,
  cuántas solicitudes de privacidad hay y la fecha límite de la más antigua. No
  lleva títulos ni nombres: los hay que copian lo que escribió un cliente. El día se marca antes de enviar: nunca sale dos veces.
  Se apaga y se cambia de hora en Alertas.

#### 6.10.1 «Conexiones» (`conexiones.ts`, `routes/conexiones.ts`)

Todo lo que Skyway usa de otros servicios en una lista (`/connections`): las claves
de IA, Stripe, Qonto, Mailway, el correo saliente, los buzones que se leen,
la Lista Robinson, Cloudflare, Dondominio, GitHub, los canales de avisos, las copias externas, la web de
Nubimio y WhatsApp. Cada una dice para qué sirve, su estado y abre su casilla. Nunca
lleva una clave, ni entera ni en parte.

| Estado | Significa |
|---|---|
| `conectada` | El servicio ha contestado con lo guardado ahora |
| `pruebas` | Contesta, en modo de pruebas (Stripe) |
| `sin_comprobar` | Guardada y todavía sin preguntar |
| `error` | La clave no vale, el servicio no contesta o falta una parte |
| `falta` | Sin configurar, y algo no funciona sin ella |
| `opcional` | Sin configurar, y no pasa nada: no es un aviso |

- **Se pregunta al servicio**: que haya algo guardado no significa que valga. Ninguna
  comprobación gasta, envía ni cambia nada. Se repite cada seis horas, una hora
  después de un fallo y en cuanto cambia el ajuste, que se reconoce por una huella.
- **Una clave rechazada abre una alerta** (`conexion`) que lleva a su casilla y se
  cierra al arreglarla o quitarla. Un corte de red o un límite de peticiones solo se
  ve aquí: se pasa con el tiempo. Lo que ya avisa por su cuenta (copias, saldo de
  Dondominio, buzones, IA interna) no avisa dos veces.
- Con la aplicación de GitHub conectada, el token de Ajustes sale aparte
  (`github_token`, solo si hay uno guardado): uno caducado no tapa un fallo de la
  aplicación, que es la que despliega, ni abre una alerta.
- Una conexión nueva es una entrada en `FICHAS`: la lista, la comprobación y la alerta
  salen de ahí. Se llama igual que su ajuste y su enlace lleva a él
  (`web/test/enlaces-internos.test.ts`).

### 6.11 Alta automática de la web y del correo (`altaweb.ts`, `registrador.ts`, `routes/altaweb.ts`)

Tras cobrar un presupuesto con una línea de tipo `web` (el Pack Arranque), `tienda` o `mailboxes` («Solo correo»), el
cliente queda con su web publicada, su dominio y sus buzones sin que nadie
intervenga. Cada paso es una tarea (`altas_web`, una por presupuesto) que
avanza automáticamente desde la tarea programada (`altasTick`) y guarda su estado antes de
seguir: repetir no duplica nada.

- **Estados**: `esperando_dominio` → (`esperando_pago_extra`) → `registrando` →
  `esperando_dns` → `publicando` → `hecho`. Lo que falla 10 veces, o lo que no
  puede seguir (sin maqueta), pasa a `atencion` y avisa a la administración
  (`alta_web`). `cancelada` la pone solo la administración. Si el presupuesto
  aparte del dominio se cancela, se rechaza o caduca sin pagar, el alta vuelve a
  `esperando_dominio` y el cliente recibe otra vez el correo para elegir
  (`altaextra.ts`).
- **Cortes y reanudación**: cualquier paso se puede cortar y repetir. La web
  cuenta como hecha solo con `web_at` (archivos enteros y despliegue pedido) y su
  DNS con `dns_web_at`; un despliegue fallido se repite. La intención de crear un
  buzón se anota antes de pedirlo: si Mailway responde que ya existe, se recupera
  el de esta alta, y uno que el cliente ya utilizaba conserva su contraseña. Con
  Mailway detenido, la web se publica igual. `altaweb-cortes.test.ts` corta cada
  operación externa antes y después de hacerla: una operación nueva se añade ahí.
- **`hecho` es lo comprobado**: la web contesta en su dominio (`sondaweb.ts`), el
  DNS del correo está completo y el cliente ha recibido el correo final. Un correo
  imprescindible que no sale se reintenta; el alta no avanza sin él.
- **Avisos de retraso** (`alta_web_retraso:<alta>`): uno por paso, al cuarto
  intento fallido o a las 6 horas publicando, con lo que falta. No cuenta la
  espera al cliente. Se cierra al resolverse. El cliente lo ve en su página
  desde ese momento (`retrasada`) y, si pasa de un día, recibe un único correo
  por alta (`retraso_cliente_at`); no, si lo pendiente es suyo.
- **El nombre se pierde antes de comprarlo** (ocupado o más caro que el tope): el
  alta vuelve a la elección y el cliente recibe otros nombres. Un sobrecoste ya
  cobrado (`sobrecoste_pagado_cents`) se descuenta del siguiente y la
  administración recibe un aviso para revisar la diferencia.
- **Sin saldo en Dondominio**: la compra se repite cada media hora sin límite de
  intentos, con una alerta crítica hasta la recarga.
- **Dominio cobrado que ningún alta espera**: avisa siempre (`avisarExtraTardio`).
- **Modo**: `nuevo` (con la línea «Dominio nuevo», tipo `domain`), `propio` (el
  cliente ya tiene dominio) o `pendiente` (aún no lo ha dicho). El cliente
  elige en `/dominio/<token>` de la web o respondiendo al correo.
  Si ningún nombre propuesto está libre, el alta no se detiene: el correo le
  invita a escribir el suyo en esa página.
- **Tienda online** (`tipo = 'tienda'`, `altatienda.ts`): el alta es la misma, y en lugar de
  publicar una maqueta monta una tienda.
  - En una transacción crea el proyecto, la base de datos y la tienda (carpeta `tienda/` de
    `skyway-tools`) y, si no caben, amplía la cuota de la cuenta lo justo (queda en el historial). Después,
    en cada pasada, solo lo que falta: buzón, conexión de envío con Mailway y despliegues. Al tercer
    despliegue fallido seguido pasa a `atencion`.
  - `web_at` es «montada»: contesta `/salud.php` desde dentro. Hasta entonces, quien trae su dominio no
    recibe los registros DNS (`preparandoTienda`): apuntaría a una web que no existe.
  - Con la tienda abierta en su dominio, Skyway le pide que envíe el correo de acceso
    (`montar/acceso.php`, dentro del contenedor). Lo envía ella: el enlace no se devuelve, no se guarda y no se registra.
  - El dominio .es va incluido: se registra al elegir el nombre, con la factura de la tienda cobrada, y su
    cuota nace a 0 € y empieza a los 12 meses.
  - Un .com en lugar del .es: el cliente lo elige en la misma página, acepta su presupuesto y se registra
    con el cobro, como cualquier dominio con sobrecoste. El precio es el del producto «Dominio .com en
    lugar de .es, año» (`PRODUCTO_COM_EN_LUGAR_DE_ES`); sin ese producto activo solo se ofrecen los .es.
  - Sin 1.536 MB de memoria libre en el servidor no se crea: espera y avisa.
  - Se monta una vez, y la cuenta se amplía solo entonces. Si el cliente la elimina antes de terminar el alta,
    esta pasa a `atencion`: otra tienda la decide una persona con «Reintentar», y tiene que caber en su cuota.
    Con el cobro retirado o devuelto no se monta.
  - Un cambio de la plantilla no llega solo a las tiendas ya montadas (`autoDeploy: false`): se despliega
    cada una. Cambiar de dónde sale el código retira las credenciales del servidor (`cambiaPlantilla`).
  - `SKYWAY_TIENDA_REPO` y `SKYWAY_TIENDA_RAMA` cambian la plantilla, solo para ensayos.
- **Precio del dominio**: un producto anual por terminación (`provision`
  `{ kind: 'domain', extension }`, cuota sin aplazar). El primer año se paga al
  aceptar y la misma línea lo renueva a los 12 meses. Su renovación
  tiene factura propia, 30 días antes (§6.11.1). Si va incluido en un plan, se
  pone la misma línea a 0 €. Un producto de pago único se cobra una sola vez.
- **Dominio nuevo**: se proponen nombres `.com` y `.es` libres (`nombresdominio.ts`)
  con un botón por nombre. Solo se compra tras el cobro y solo el que elige el
  cliente, con un tope (Ajustes → Compra de dominios, 15 € por defecto). Uno más caro se
  ofrece solo si es más corto o encaja mejor, y se compra tras cobrar la
  diferencia en otro presupuesto. La elección se reserva con una sola
  actualización atómica (`… WHERE estado = 'esperando_dominio' AND dominio IS NULL`)
  y `registrarDominio` rechaza un segundo dominio para la misma alta: dos
  elecciones cruzadas no compran dos nombres.
- **Registradores**: `.com` y similares por Cloudflare Registrar (API beta) y
  `.es` por Dondominio, con el cliente como titular y en la cuenta de Nubimio. El
  DNS va siempre en Cloudflare. Código de traslado: Dondominio por la API;
  Cloudflare, a mano en su panel (la API no lo da). Un `.es` también lo necesita
  desde el 19-11-2024 y caduca a los 10 días: si la API de Dondominio no lo da
  (`es_sin_codigo`), se pide en su panel y no se escribe al cliente. Si al pedirlo se ha
  retirado DNSSEC, la respuesta lleva `dnssecRetirado: true` y quien envía el código avisa de la espera de 48 horas.
- **Dominio propio**: solo el dominio registrable (nunca un subdominio). La web
  no se publica hasta que el DNS apunta aquí **y** Mailway ha comprobado la
  propiedad del dominio. El dominio se reclama con la regla de un cliente
  (`isAdmin: false`). Skyway nunca escribe en su DNS: le manda los datos.
  Un servicio de correo público (gmail.com) o un nombre de la plataforma se
  rechaza al escribirlo. El dominio no se crea en Mailway hasta que el cliente
  demuestra que es suyo (`GET /api/integrations/propiedad`, Mailway con
  `propiedadPrevia`): uno creado es local para el motor y dejaría de salir el
  correo dirigido a él. El TXT es propio de su cliente de Mailway
  (`propiedadPorCliente`): el que dejó publicado quien se fue no sirve a otro, y
  tampoco un MX que ya apunte aquí. Con un Mailway anterior, que ignora el
  cliente, es el del dominio. Hasta entonces el cliente lo puede corregir
  (`puedeCorregirDominio`, la misma ruta `/propio`).
- **El correo del dominio propio va en dos fases**, porque cambiar el MX trae
  aquí todo el correo del dominio y una dirección sin buzón devolvería los
  mensajes. `preparar`: el cliente recibe los registros de la web y el TXT de
  propiedad (nunca el MX), con el aviso, e indica las direcciones que utiliza.
  Con las dos cosas se crean esos buzones y empieza `cambiar`: recibe el MX, el
  SPF (si ya tiene uno, el que lo sustituye) y los demás registros, y crea la
  contraseña de cada buzón. Si utiliza más direcciones de las contratadas, el
  alta pasa a `atencion` y sigue sola al cobrar las que faltan.
- **«Solo correo»** (`tipo = 'correo'`): lo inicia la línea `mailboxes`. Igual,
  sin web y sin registros A ni CNAME.
- **Contraseña de los buzones** (`altaactivar.ts`): la crea el cliente en su página
  (`POST …/contrasena`), una sola vez por buzón. Va directa a Mailway: Skyway no la
  guarda, no la registra y no la devuelve, y ningún correo la lleva. No se admite en
  un buzón que ya utilizaba o que ya ha configurado. Los correos llevan un solo botón,
  a esa página. Para cada dispositivo, `POST …/dispositivos` crea en ese momento un
  enlace de Mailway sin contraseña, válido 24 horas.
- **Publicar**: proyecto «Web de X» en la cuenta del cliente, servicio de web
  estática con los ficheros de la maqueta (`maqueta-<propuestaSlug>`) sin las
  partes de la propuesta (`<!--nubimio:propuesta-->`, páginas con
  `nubimio-solo-propuesta` y el `robots.txt` de la maqueta) y con lo que piden los
  buscadores en el dominio del cliente: `robots.txt`, `sitemap.xml` y la
  dirección canónica de cada página. Si una maqueta sin esas marcas conserva el
  aviso de propuesta o el `noindex`, no se publica. Después, despliegue y buzón
  del plan básico de Mailway (`info@` si el dominio es nuevo) con su enlace de
  configuración.
- **Fotografías y textos del cliente** (`contenidos.ts`, condiciones de Legal):
  los sube desde la página del alta mientras su web no esté publicada, si ha
  aceptado el contrato de encargo 1.2 o posterior, que los incluye. La casilla de
  derechos de cada envío queda en `declaraciones_contenidos` (texto, versión,
  fecha, IP y navegador). Cada fotografía se comprueba por su contenido y se guarda
  sin datos ocultos (lugar, fecha, aparato, miniaturas; `imagenlimpia.ts`), cifrada
  en `DATA_DIR/contenidos` con `contenidos.key`. Sin dirección pública: la
  administración los descarga desde el alta (`GET
  /api/altas-web/:id/contenidos/:contenido`, auditado) y el cliente puede
  eliminarlos en el enlace o en su cuenta. Un aviso interno dice que han llegado.
  Lo que ya envió no se le vuelve a pedir: la ficha lleva `imagenes` (las de la
  solicitud de su presupuesto y las de sus cambios, que se descargan con la ruta de la
  solicitud) y `contenidosDonde`, lo que anota una persona cuando llegan por correo o por
  WhatsApp (`POST /api/altas-web/:id/contenidos-recibidos` `{ donde }`; vacío, lo quita).
  Si Skyway se detiene durante una subida, la limpieza diaria borra, pasado un
  día, los ficheros que quedaron sin apuntar.
- **Aviso legal** (`avisoweb.ts`, texto según el modelo de Legal): ninguna web se
  publica sin su página `aviso-legal.html`, enlazada en el pie de todas las
  demás. Titular, NIF, correo y teléfono salen del presupuesto aceptado, nunca
  de la maqueta; el domicilio público, los datos registrales, la autorización y
  la profesión regulada los confirma el cliente en `/dominio/<token>#aviso`
  (`altas_web.aviso_legal`; `aviso_pedido_at`, cuándo se le ha pedido). Los
  registrales son obligatorios según la letra del NIF (`exigeRegistro`), y la
  autorización se pregunta siempre. Confirmar publica la web, así que la página y
  el correo le enseñan antes la maqueta y le ofrecen la ronda de ajustes que
  incluyen las condiciones: se aplican en la maqueta, de la que se copia. Hasta
  entonces tampoco recibe los registros A y CNAME. Una maqueta con formularios,
  marcos (salvo el del mapa tras su botón), cookies o cualquier recurso de otra web (programas, imágenes, letras o
  estilos, también desde una hoja CSS) no encaja en el modelo: el alta pasa a
  `atencion`. Confirmar el aviso reanuda el alta solo si se detuvo por ese motivo. `CUENTA_VISITAS` añade el párrafo de estadísticas y va siempre a la
  par de `visitas` en `asegurarWeb`.
- **Aviso de cookies** (`cookiesweb.ts`): solo en las webs que lo necesitan. Si una
  página lleva un bloque `data-cookies-bloque` (un mapa de Google, o las reseñas con
  la ficha ya elegida), se añaden el aviso, los enlaces del pie, `cookies.html`, el
  programa `aviso-cookies.js` y los párrafos del aviso legal, y se activa
  `config.pruebaCookies`. Todo va entre marcas `nubimio:cookies`, así que repetirlo no
  duplica nada. `rehacerCookies` lo pone al día y despliega la web cuando el negocio
  elige o quita su ficha, o la administración cambia la clave o apaga las reseñas. Con una profesión
  regulada no hay aviso al entrar: el mapa solo se carga con su botón, y no caben las
  reseñas. La pieza y sus textos son del kit de skyway-tools (`server/cookies/ORIGEN.json`
  dice el commit y la huella de cada copia) y se cambian allí, con el visto bueno de
  Legal. Una herramienta sin comprobar (`COMPROBADAS`) deja el alta en `atencion`.
  Si el cambio se corta a la mitad (`cookies_pendiente`), lo termina la siguiente pasada.
- **Revisión antes de publicar**: la maqueta que se envía a un negocio solo pasa por
  diseño y por las comprobaciones automáticas, así que un alta cobrada **no publica la
  web** hasta que consta su revisión completa (`POST /api/altas-web/:id/revisada`,
  panel o token de administración). El dominio, el DNS, los buzones y los correos al
  cliente no esperan; su página dice que la web está en preparación (`enRevision`).
  La ficha del alta da `maquetaHuella`; si la marca la envía (`{huella}`) y la maqueta
  ya es otra, se rechaza con `maqueta_cambiada`. Queda registrado quién la marcó (la
  persona o el token).
  La marca va atada a los ficheros de la maqueta (`revisada_huella`): si cambian antes
  de publicar, se borra y hay que revisarla otra vez. Se avisa a la administración al
  cobrar, al cambiar la maqueta y, una vez, a las 24 horas; nunca se publica por el
  plazo. La espera no cuenta como retraso.
- **Maqueta del alta** (`POST /api/altas-web/:id/maqueta` `{ slug }`, panel o token de
  administración): un presupuesto aceptado ya no se edita, así que la maqueta que falta o
  está mal se asigna en la ficha mientras la web no esté publicada. Solo vale una
  maqueta publicada del proyecto «Maquetas» (`maqueta-<slug>`, web estática) que no sea
  la de un alta o la de un presupuesto vivo de otra cuenta. Borra la
  revisión (hay que revisar la nueva), retira lo que se copió a medias, queda en el
  historial y en la auditoría con quién lo hizo, y continúa sola un alta parada por la
  maqueta. Sin maqueta, el aviso del cobro y el de las 24 horas lo dicen. La ficha da
  `faltaMaqueta`, `puedeAsignarMaqueta`, `propuestaSlug` y `maquetas`.
- **Respuestas por correo** (`respuestascorreo.ts`, JMAP): solo cuentan las del
  correo del cliente, con DMARC (o DKIM y SPF) aprobado en
  la `Authentication-Results` de nuestro servidor (la primera y con el nombre del
  host de la sesión JMAP), y solo si eligen una de las opciones propuestas.
  Lo demás pasa a una persona.
- **Recordatorios**: a los 3 y 7 días; a los 14, `atencion`. Cada fase
  del dominio propio empieza su propia cuenta. Un alta parada así continúa sin
  intervención cuando el cliente vuelve: su página enseña las mismas opciones
  y lo que haga (en la web, por correo o por WhatsApp) la reanuda. También
  continúa si añade sus registros en su proveedor o completa sus datos en su
  perfil (se mira cada 6 horas). Abrir la página no cambia nada. «Reintentar» le escribe
  otra vez y le da otros 14 días. El dominio no se compra con la cuenta suspendida ni con
  la factura de la contratación o la del coste adicional anulada, devuelta o rectificada. Si
  se detuvo al registrar por falta de teléfono o domicilio y esos datos se completan
  fuera del alta («Mis datos» o la cuenta en el panel), continúa en la siguiente pasada,
  dentro de los 90 días del enlace.
- **Respuestas en otras fases** (ajustes de la web, dudas, o después de terminar):
  no cambian nada; llegan enteras a la administración, también las que envía otra
  dirección, con ese aviso.
- **Correo de primeros pasos** (`correobienvenida.ts`): uno por cuenta, a los 7 días de
  terminar el alta, y solo si queda algún buzón sin configurar (`configuredAt` de
  Mailway): con todos configurados no se envía. Nombra los que faltan.
  Con la cuenta suspendida o Mailway sin responder se repite cada 6 horas durante 3
  días; después, o con el contrato terminado, no se envía. Si el cliente no lo quiere:
  `POST /api/altas-web/:id/primeros-pasos` `{ enviar: false }` (`primeros_pasos`).
- **Enlace del cliente**: cada acción vale una vez (después el alta cambia de estado) y el enlace caduca a los 14 días de terminar el alta, a los 7 de cancelarla y, en cualquier caso, a los 90 días de crearla (`enlaceCaducado`).
- **Ajustes** (Ajustes → Compra de dominios): token y cuenta de Cloudflare, usuario y clave
  de Dondominio, buzón de respuestas, tope y cambio USD/EUR. Los secretos se
  guardan cifrados y no se devuelven. El tope (1–50 €) y el cambio (0,80–1,20)
  los puede cambiar también la clave de gestión (`PUT /api/registrador/limites`);
  los secretos, solo la sesión del navegador.
- **Buzón de respuestas en un paso** (`POST /api/registrador/respuestas/conectar`
  `{ buzon }`, `respuestasmailway.ts`): Skyway busca el buzón en Mailway, crea
  una contraseña de aplicación («Skyway: lectura de respuestas»), la guarda
  cifrada sin devolverla y revoca la anterior que hubiera creado. Pone la URL
  JMAP (`https://<mailHostname>/.well-known/jmap`) y el usuario del motor. Solo
  con la sesión del navegador: ni token `sky_` ni clave `skg_`.
- **Remitente** (`GET`/`PUT /api/remitente`): quién firma las propuestas y los
  correos (titular, NIF, dirección, correo y WhatsApp). Sin guardar, sale del
  perfil fiscal.
- Los tokens de los enlaces del cliente (`/altas/<token>`, `/by-token/<token>`)
  no se escriben en el registro de peticiones (`ocultarTokensDeRuta`).

Rutas: `GET /api/altas-web`, `GET /api/altas-web/:id`, `POST
/api/altas-web/:id/maqueta|revisada|reintentar|cancelar|codigo-traslado|primeros-pasos` (administración y clave
de gestión), `GET|PATCH /api/registrador/ajustes`, `POST
/api/registrador/respuestas/conectar`, `POST /api/registrador/comprobar` y las del portal (`docs/AREA-CLIENTES.md`).

#### 6.11.1 Renovaciones anuales (`renovaciones.ts`, `corteimpago.ts`)

El Pack Arranque deja una cuota anual (suscripción `interval = 'yearly'` creada
al iniciar las cuotas del presupuesto). El ciclo la factura entera en el periodo
que contiene cada aniversario de su alta (`anualidadDelCiclo`); si vence durante
una pausa, al reanudarla; si vence después de pedir la baja, nunca (§3.3). Cada línea lleva `annualFee` (suscripción y
vencimiento), que es la constancia de lo cobrado. Con la primera cuota aplazada,
la primera renovación es ese primer cargo. A partir de ahí,
la tarea programada (`renovacionesTick`, cada 10 minutos, sin solaparse):

- **Recordatorio al cliente** (Contabilidad → Ajustes → «Vencimiento e impago»
  → «Recordar las renovaciones anuales», `billing.emailOnRenewal`, apagado por
  defecto: es un correo a un tercero). 30 días antes del aniversario y en la
  última semana, al correo de facturación, de tú, con lo que se
  renueva (las cuotas que caen ese día, en un solo correo), el importe previsto
  (precio pactado, o el de tarifa con el descuento de la cuenta, más IVA), el
  dominio y su caducidad si Nubimio lo compró, y el enlace al Área de clientes.
  El de 30 días añade qué hay activo (webs y buzones) y las visitas del último
  año (`resumenservicios.ts`); un dato que no se puede saber no sale.
  Cada aviso sale una vez (`recordatorios_renovacion`, única por cuenta, fecha y
  aviso; reservada antes de enviar). Uno que no sale se reintenta hasta 5 veces,
  como mucho cada hora, con alerta interna. Si el de 30 días no llegó a salir
  (ajuste activado tarde), no se manda con retraso. Cuentas canceladas, no.
  Con el cargo en la tarjeta ya anunciado, estos dos no salen: en su lugar va uno
  solo antes del cargo (§6.11.2).
- **Vencimiento**: la factura de la renovación sigue las etapas de impago
  normales (§ facturación): a los `dunningGraceDays` se paran la web y el correo.
  La del dominio, no.
- **Cuota propia del dominio** (`cuotadominio.ts`; condiciones de Legal): las
  suscripciones anuales a un producto con `provision` `domain`.
  - Factura aparte, 30 días antes del aniversario o de la caducidad, lo que
    llegue antes (`renovacionDominioTick`, con el ciclo de facturación):
    respeta la generación, la emisión y el envío automáticos. La línea nombra el
    dominio y lleva `annualFee` con `domain: true`, así que el ciclo mensual no la
    repite. Una factura anulada no se vuelve a generar.
  - Cada caducidad la paga una sola anualidad (`anualidadDeCaducidad`), aunque la
    caducidad y el aniversario de la cuota no coincidan: facturada por la caducidad,
    el aniversario siguiente no emite otra.
  - Con la cuenta suspendida por impago la factura del dominio sale igual, con sus avisos de
    caducidad: el dominio caduca aunque el servicio esté parado (Legal, 26-12-2026).
  - Una factura que solo cobra dominios (`esFacturaSoloDeDominio`) no cuenta para
    la morosidad: su impago no suspende la web ni el correo. Si lleva algo más,
    sigue las reglas de lo demás.
  - Solo esa cuota renueva el dominio: la de la web no lo cubre. A 0 € (incluido
    en un plan), se aplica la regla de «Dominio incluido en un plan». El vínculo entre cuota y dominio se deduce por la terminación y el
    orden de contratación (`dominiosPorCuota`); si no cuadra, no se supone.
  - Sin pagar a 15 días de caducar: correo al cliente (con `emailOnOverdue`) y aviso
    a la administración, que dice si el cliente lo ha recibido. El que no sale se
    repite cada 6 horas. Terminado el plazo de recuperación (10 días tras caducar en
    los `.es`, 30 en los `.com`), la cuota se cancela y se avisa de la factura que
    sigue sin cobrar. Si solo cobra ese dominio (`esFacturaDeUnDominio`), no se
    reclama: la administración emite su rectificativa, como dice el correo al cliente
    (Legal, 23-12-2026). Si se cobra después, se avisa para recuperarlo o devolverlo.
- **Dominio incluido en un plan** (`dominioincluido.ts`; regla de Finanzas y Legal, 26-12-2026): se
  comprueba cada día desde 15 días antes de caducar hasta que termina el plazo de recuperación.
  - Con cuota mensual se renueva automáticamente si el plan sigue activo, se ha pagado alguna factura,
    no hay ninguna vencida y no se ha solicitado la baja. Con cuota anual hace falta la factura del año
    nuevo pagada: emitida en los 120 días anteriores a la caducidad o después.
  - Si no se renueva por un impago, una baja o un plan que ya no está activo, el cliente recibe un aviso antes de
    caducar, con la fecha, cómo conservarlo y la cuota del dominio, y otro después. La administración
    recibe el motivo. Si paga lo vencido a tiempo, se renueva.
- **Dominio comprado solo tras cobrar** (`registros_dominio.expira_at`,
  `renovacion_auto`, `renovaciones_dominio`):
  - La caducidad sale del registrador (`tsExpir` de Dondominio) o, si no la da,
    del alta más un año. La compra en Dondominio no la devuelve, y su
    `domain/renew` rechaza una caducidad que no sea la vigente: antes de renovar se
    pregunta la real (`domain/getinfo`). Si el dominio ya consta renovado, no se
    paga otro año; si está fuera de plazo (`renewable`) o no hay respuesta, se
    espera, y a 15 días de caducar se pide igualmente para que un rechazo avise.
  - Dondominio: la renovación automática se apaga (`domain/update`,
    `renewalMode=manual`) en el primer ciclo tras la compra; un fallo se
    reintenta. Cloudflare: también apagada (`auto_renew: false`, que es como nace
    cada registro). Su API no renueva a demanda.
  - DNSSEC (`dnssec.ts`): activado en todos los dominios registrados con Nubimio.
    El cliente lo desactiva o lo activa en su Área (`…/dominios/:id/dnssec`). En
    Cloudflare basta con la zona; en Dondominio, Skyway publica y retira el DS
    (`domain/dnsseccreate`, `domain/dnssecdelete`), siempre con la zona firmada al
    menos una hora antes. Los que ya existían se activan de uno en uno, con una hora
    entre ellos, y el segundo de cada registrador espera a que el primero esté
    activo; si uno lleva tres días sin terminar, se avisa a la administración. Se miran cada hora el primer día y después cada día. Tras activarlo se comprueba que el dominio se valida: si no, se retira, se
    avisa y no se activa ninguno más en una semana. Se retira también al pedir el
    código de traslado y cuando la cuenta se queda sin servicios, porque con él
    puesto el dominio no funcionaría en otro proveedor. El token de Cloudflare del
    registrador necesita «Zone → DNS → Edit».
  - Correo del titular (`verificaciontitular.ts`): el registrador puede pedirle que lo
    confirme y suspender el dominio si no lo hace. Dondominio da el estado
    (`domain/getinfo` con `infoType: contact`): se mira cada hora el primer día y
    después cada día. Mientras falte, el cliente recibe hasta tres avisos, separados
    cuatro días, y desde el segundo se pide a Dondominio que repita su mensaje
    (`domain/resendverificationmail`): tres veces como mucho y una cada cuatro días,
    aunque el aviso al cliente no salga, y ninguna si no hay a quién escribir. Con la confirmación caducada o tras el tercer
    aviso, se avisa a la administración cada semana. Los dominios de una cuenta que piden
    el mismo aviso a la vez van en un solo correo. Si consta como confirmado o no
    aplica, no se escribe a nadie. La API de Cloudflare no da ese estado: el cliente
    recibe un aviso al registrar el dominio y otro a los siete días, y cada día se
    comprueba que el dominio conserva sus servidores DNS, porque Cloudflare los
    cambia a los 15 días sin confirmar. Si faltan en dos lecturas seguidas y el dominio
    sigue en la cuenta de Cloudflare, se avisa al cliente y a la administración; un DNS
    que no contesta no cuenta como lectura. El plazo de 15 días solo se nombra si la
    petición es de ese día. Los avisos no dan la dirección del remitente:
    ninguno de los dos la documenta para estos dominios. Al traer un dominio, el correo
    del titular nunca es de ese mismo dominio (`409 transfer_holder_email`): suspendido,
    no podría leer el mensaje.
  - Servidores de nombres: un dominio de Dondominio se compra ya con los de su
    zona de Cloudflare, y el mismo ciclo lo comprueba (`domain/getinfo` con
    `infoType: nameservers`). Si no coinciden, los pone (`domain/update` con
    `updateType: nameservers`) y lo vuelve a mirar en el ciclo siguiente; a la
    tercera corrección sin efecto avisa a la administración y deja de insistir
    (`ns_comprobado_at`, `ns_correcciones`). Solo en los dominios comprados por
    Skyway y en los 3 días siguientes a la compra: visto bien una vez, o pasado
    ese plazo, no se tocan (el cliente puede cambiarlos a propósito). La
    auditoría guarda los servidores de antes y de después.
  - Cobrada la renovación —la de su cuota propia o, en las cuentas sin ella, una
    factura **pagada** del ciclo cuyo periodo
    contiene el aniversario de una cuota anual de la cuenta y la cobra (línea
    «<producto> (anual)»), o una factura pagada cuyo concepto nombra el dominio,
    entre 120 días antes y un mes después de caducar—, desde 90 días antes de
    caducar se renueva un año (`domain/renew` con `curExpDate`). La fila de
    `renovaciones_dominio` (única por dominio y caducidad) se escribe `en_curso`
    antes de pedirlo: nunca se paga dos veces el mismo año. Un corte de red deja
    la fila en curso y el ciclo siguiente pregunta la caducidad al registrador
    antes de nada; si no consta a los 15 minutos, o el registrador la rechaza,
    queda `fallida` y se avisa a la administración (no se repite sola). En
    Cloudflare, al cobrar se enciende su renovación automática (`automatica`), que
    renueva en los 30 días anteriores a caducar. La caducidad guardada avanza
    cuando Cloudflare la confirma, y entonces se vuelve a apagar.
    Cloudflare hace su último intento la víspera de caducar: lo cobrado desde ese día
    queda `fallida` y la administración recibe ese mismo día el aviso para renovarlo a
    mano en su panel (hasta 40 días después de caducar).
  - Sin cobro, nada se renueva. A 15 días de caducar se avisa una vez a la
    administración (`notifyAdmin`: alerta y correo). Si
    el pago llega antes de caducar o dentro del plazo de recuperación, se renueva (en
    Cloudflare, a mano desde la víspera);
    después, el periodo queda `caducado` y la alerta se cierra. El plazo es de 10
    días en los `.es` (Dondominio): después el registro elimina el dominio y queda
    libre. En los `.com` (Cloudflare) es de 30, cuando deja de funcionar.
  - Antes de reclamar el pago o de dar el dominio por perdido se leen los cobros
    (`lecturaDeCobros`): el cliente pudo pagar con el servidor parado.
  - Al caducar sin cobrar, un correo al cliente con la fecha límite para pagar, un
    día antes de que termine el plazo (`caducado_avisado_at`). Antes se pregunta al
    registrador: si ya consta renovado o trasladado, no se le dice que ha caducado.
    Va a una dirección que no sea del propio dominio, porque deja de recibir, ni un
    buzón cerrado por impago; lo segundo vale también para el aviso de los 15 días.
    Si no se le puede avisar, lo sabe la administración, una vez. Con los servicios
    terminados no sale: ya tuvo sus dos avisos y no hay factura que pagar.
  - Con los servicios terminados (baja o impago), dos avisos al titular, a 45 y a
    15 días de caducar (Legal: con 15 no da tiempo a trasladarlo), sin precios ni
    otros servicios; con facturas sin cobrar, dicen que puede trasladarlo igual.
    Salen también con la cuenta ya suprimida: `titulardominio.ts` guarda el
    nombre y el correo del titular hasta 30 días después de caducar (§3.3). Cada
    día se pregunta al registrador: tras 3 días seguidos sin estar en la cuenta, el
    dominio consta como trasladado (`trasladado_at`), no hay más avisos y la
    administración lo sabe, por si no fuera un traslado. Se sigue preguntando 30
    días: si vuelve a aparecer y es el mismo registro, el traslado se anula y continúan
    los avisos; si puede haberlo traído otra cuenta, lo decide una persona.
  - Una renovación `fallida` se resuelve a mano en el panel del registrador. Con el
    periodo abierto se pregunta la caducidad cada 6 horas, hasta 60 días después
    de caducar: si ya ha avanzado, se guarda y el año siguiente sigue vigilado.
  - A 7 días de caducar, otro aviso a la administración de lo que sigue sin
    resolver: cobrado y sin renovar, o sin cobrar y sin que el cliente lo sepa.
  - El año entero se prueba día a día, con la fecha simulada, en
    `server/test/ciclo-anual.test.ts`.

- **Dominio trasladado a Nubimio** (`dominiotrasladado.ts`): el que ya tenía el
  cliente paga la misma cuota anual. Un traslado que solicita el cliente es automático cuando se puede
  (`docs/AREA-CLIENTES.md`, «Traer un dominio» y «Traer un .com»); los demás se hacen a mano en el registrador
  y después `POST /workspaces/:id/dominios-trasladados` los añade: lee la caducidad
  real (Dondominio, `domain/getinfo`; Cloudflare, `GET …/registrations/:dominio`),
  lo guarda en `registros_dominio` y crea la cuota del producto `.es` o `.com` con
  inicio en esa fecha. No compra, traslada ni renueva. Exige el contrato y las
  condiciones de dominios aceptados, el traslado terminado y más de 31 días hasta
  la caducidad (con 10 basta en uno solicitado con margen desde el Área de clientes: `docs/AREA-CLIENTES.md`,
  «Traer un dominio»). Sus servidores de nombres no se tocan. El año que paga Nubimio al
  trasladar un `.com` se cobra antes, con un presupuesto de pago único y sin el
  producto de dominio, que compraría uno nuevo.

Auditoría: `renewal_reminder_sent|failed`, `domain_autorenew_off|on`, `domain_transferred_in`, `domain_transferred_out`, `domain_transfer_undone`,
`domain_renewed`, `domain_fee_ended`, `domain_renewal_unpaid`, `domain_renewal_failed`,
`dunning_mail_suspended|resumed`, `dunning_service_stopped|started|recreated`,
`dunning_cut_failed`.

#### 6.11.2 Renovación con la tarjeta guardada (`tarjetaguardada.ts`, `avisorenovacion.ts`, `cobrotarjeta.ts`)

Decisión de Eduardo y textos de Legal del 25-12-2026. Sin suscripciones de
Stripe: Skyway sigue siendo quien factura, y solo pide el cobro. Ajuste
`billing.cardRenewal`, apagado de fábrica; pide correo saliente, Stripe y un buzón de clientes conectado.
Contrato con la web, en [AREA-CLIENTES.md](AREA-CLIENTES.md), «Tarjeta guardada».

1. **Permiso.** Lo da al aceptar un presupuesto con la cláusula «Cobro automático» y pagarlo con
   tarjeta (Eduardo, 25-12-2026), sin casilla ni aviso al pagar: Stripe enseña el suyo en su página, y no se oculta. Solo en la
   factura que se paga al aceptar y si lo aceptó el cliente, no la administración. Si algo de la cuenta se contrató sin
   esa cláusula o a mano, o si ha quitado una tarjeta después de aceptarla, se le pregunta con la casilla
   (`cobroAceptado`, en `quotes.ts`), como en su Área. Un enlace de pago que guarda la tarjeta no se envía ni se
   enseña (`enlaceSinGuardar`): quien lo abriera guardaría la suya con el permiso de otra persona. La domiciliación lleva siempre su orden SEPA. En
   `tarjetas_guardadas` quedan el texto exacto, su versión y la de las condiciones que enlaza
   (`CONDICIONES_COBRO`; su texto, en la web, `/condiciones-cobro`: tiene que estar publicada
   antes de activar el ajuste, y si cambia se sube la versión en los dos sitios), la fecha, la IP y la
   persona; de la tarjeta, la marca, las cuatro últimas cifras y la caducidad. La
   constancia se conserva al quitarla. En Stripe se elimina al quitarla, al
   cambiarla y al terminar el contrato. Quitarla anula también la que se estuviera
   guardando en ese momento. El alcance del permiso (`solo_dominios`) se guarda con él.
2. **Aviso** (`avisos_renovacion`), entre 45 y 30 días antes: importe con IVA,
   día del cargo, tarjeta y cómo darse de baja. Sale aunque «Recordar las
   renovaciones anuales» esté apagado, porque es una condición del contrato. Uno
   por fecha y tarjeta; el dominio, aparte. Un correo sin confirmar o devuelto
   cuenta como no enviado: el devuelto se repite cuando cambia la dirección de
   facturación. Si el cliente cambia de tarjeta, la nueva lleva su propio aviso,
   también con 30 días. Si sale tarde, el cargo se retrasa hasta 20 días para respetar los
   30, la factura vence ese día y la baja se admite hasta él; si haría falta más, ese año se paga con el
   enlace.
   Unos 14 días antes del cargo sale un único recordatorio con el importe y cómo
   darse de baja (norma de las marcas de tarjeta: entre 7 y 30 días antes), también
   con «Recordar las renovaciones anuales» apagado. No sale si hay baja, si el
   primer aviso ha vuelto, o si la factura ya está pagada o no se va a cobrar. Un
   servicio dado de baja no se nombra ni se suma, y con la cuota del mes se dice
   que se cobra junto a ella. Se anota al empezar a enviar: si la respuesta del
   servidor de correo se pierde, no se repite.
3. **Precio** (`cuotas_vigentes`). Una subida solo se aplica con su aviso
   enviado 30 días antes, haya tarjeta o no. Sin él, ese año se factura el precio
   anterior y se avisa a la administración. Una rebaja se aplica siempre. El precio
   facturado y su borrador se guardan en la misma transacción: un ciclo rechazado
   o un fallo de escritura no consolida una subida que no llegó a facturarse.
4. **Cobro** (`cobros_tarjeta`), a las 10:00 del día avisado y una sola vez por
   factura. Solo si cada línea es una renovación avisada y el importe no supera
   el del aviso, a esa misma tarjeta y dentro de lo que autorizó; si no, se retiene
   y el cliente recibe cómo pagarla. Con una baja pedida o la cuota cancelada
   también se retiene, y lo mira una persona: al cliente no se le escribe. Cuenta lo
   que el cliente envía en «Gestionar mi contrato» desde ese momento, sin esperar a que
   se tramite: finalizar; no renovar esa cuota; no renovar el plan, el correo o la IA (toda
   la cuenta); y trasladar un dominio (sus dominios). También si la solicitud está ya
   cerrada y la cuota sigue activa: cerrarla no prueba que haya cambiado de idea. Solo las
   del último año. Con una pedida antes del aviso, no se anuncia el cobro. El cobro
   **espera** mientras haya una transferencia sin resolver, el banco sin leer, un correo de
   esa cuenta sin atender (el aviso se contesta al buzón de clientes, y `cuentas` dice de
   quién es) o ese buzón lleve dos horas sin leerse; a los 15 días de la fecha
   avisada ya no se cobra. Quien conteste desde una dirección que no consta en la cuenta
   no se reconoce: ese mensaje lo ve una persona como cualquier otro. El intento se
   guarda antes de pedirlo: tras un reinicio se pregunta a Stripe y solo se repite
   si no lo tiene y todo sigue como cuando se avisó. Mientras no se sepa el resultado no se ofrece otro pago con tarjeta.
5. **Si el banco lo rechaza o pide confirmarlo**, no se insiste: sale un correo
   con el enlace al Área de clientes y la regla de impago espera 7 días.

Sin el ajuste siguiente, en una cuenta con cuota mensual o plan solo se cobra así el
dominio, que tiene factura propia: la renovación va en la factura del mes, y el
permiso de las renovaciones no incluye consumos (Legal).

**Factura de cada mes** (`cargocuota.ts`; `billing.monthlyAutopay` y
`billing.directDebit`, apagados de fábrica y cada uno dependiente del anterior). El
cliente autoriza con otra casilla su tarjeta o una domiciliación bancaria (adeudo SEPA
de Stripe, con la orden que Stripe enseña y registra), y solo una a la vez. Cubre la
factura entera.

- **El aviso es la factura.** Al emitirla se decide el día (`cargos_cuota`) y su correo
  lo dice, con el importe y la forma de pago. El cargo espera 5 días completos desde
  que consta el envío. Si el correo tarda, el día se recalcula antes de enviarlo; si no
  sale o vuelve, no se cobra. La factura vence ese mismo día.
- **No se cobra**, y se paga con el enlace: una cuota que ha subido respecto a la última
  factura mensual pagada o al permiso, una renovación anual sin su aviso de 30 días, la
  anualidad de un plan, un importe mayor que el anunciado, o si la forma de pago ha cambiado.
  Tampoco lo que no conste que el cliente ha aceptado (`noAceptada`): un cargo puesto por la
  administración, una línea añadida o encarecida al editar el borrador (`lineaseditadas.ts`) y
  una cuota posterior al permiso, hasta que la paga una vez. La subida se mira en lo que se
  paga, con su cantidad y su descuento. Con la cuenta suspendida, el contrato terminado o la
  baja pedida, nada. Suspendida incluye el impago (`suspendidaPorImpago`): ni cuotas nuevas ni
  renovaciones avisadas, y ningún aviso ni pantalla anuncia un cargo. El cliente paga con el enlace o por transferencia y, al pagar, se reactiva. El cargo
  retenido de una factura no se retoma aunque se reactive ese mismo día: esa la paga el cliente.
- **Con el cobro en trámite**, la factura no se anula, no se marca como pagada ni se rectifica
  (`409 cobro_en_curso`): se podría cobrar dos veces.
- **Recibo rechazado o devuelto.** Se elimina la domiciliación guardada: para volver a cobrar así
  hace falta un permiso nuevo.
- **Activar** cualquiera de los tres ajustes exige la sesión del navegador (`403`); desactivarlos
  puede hacerlo también un token. Cada cambio queda en la auditoría.
- **Domiciliación.** Tarda unos 6 días hábiles: mientras tanto, la factura está en curso, no
  se ofrece otro pago ni cuenta como impago. A los 14 días sin respuesta se avisa a la
  administración. El cliente puede devolver el recibo durante 8 semanas y no se puede
  recurrir: Stripe envía una disputa y la administración registra el cobro retirado.
- No hay eventos nuevos en el aviso de Stripe: el resultado se pregunta en cada pasada.

Auditoría: `portal_card_link`, `portal_card_removed`, `card_saved`,
`card_removed`, `renewal_notice_sent|failed`, `card_charged`,
`card_charge_failed`, `card_charge_held`, `card_charge_error`.

**Buzones casi llenos** (`avisosbuzon.ts`, `billing.emailOnMailboxFull`, apagado
por defecto; Contabilidad → Ajustes → «Avisar de los buzones casi llenos»). Cada
6 horas se lee de Mailway la ocupación de los buzones de cada cuenta activa y se
envía un correo a la dirección de facturación cuando uno alcanza el 80 % y otro
cuando alcanza el 95 %. Cada nivel sale una vez (`avisos_buzon`, sin guardar la
dirección); vuelve a contar si el buzón baja del 70 %. El correo no
cita precios ni ofrece otro buzón: sería una comunicación comercial (Legal).

### 6.12 Transferencia por Stripe (`stripe.ts`): retirada

La transferencia por Stripe (`customer_balance` con `eu_bank_transfer`) está
retirada: Stripe da un IBAN de otro país y Nubimio cobra con IBAN español.
`getStripeBankTransfer()` responde siempre `enabled: false`, el Checkout solo
ofrece la tarjeta y el ajuste antiguo (`stripeBankTransfer`) se ignora. Los
pagos diferidos que ya estaban en curso se siguen conciliando con
`checkout.session.async_payment_succeeded`.

### 6.13 Transferencias con Qonto (`qonto.ts`, `transferencias.ts`, `cobro.ts`)

El cobro tiene dos proveedores (`metodosDeCobro()` en `cobro.ts`): Stripe para
la tarjeta y la transferencia al IBAN de Contabilidad → Ajustes → «Cobro por
transferencia». Si esa cuenta es de Qonto y está conectada, los ingresos se
cuadran solos.

- **Conexión** (Contabilidad → Ajustes → «Transferencias con Qonto»): el
  identificador y la clave secreta de la clave de API de Qonto (Ajustes →
  Integraciones y asociaciones → Clave de API). Solo con la sesión del
  navegador (`requireSession`); la clave nunca se devuelve ni se registra.
  La clave y el secreto del aviso se guardan cifrados (AES-256-GCM, con la
  clave de `registrador-secrets.key`, fuera de la base de datos).
  Al guardar se prueba con `GET /v2/organization` y se elige la cuenta del
  IBAN de las facturas (si no está, la principal en euros, con aviso).
- **Lectura**: al arrancar, antes de cada ciclo de facturación (`leerCobros`, en
  `scheduler.ts`) y cada 10 minutos (`iniciarRepasoQonto`) se piden los ingresos
  completados de esa cuenta desde la última lectura menos 15 minutos de
  solape (`GET /v2/transactions`, `side=credit`, por `updated_at`). Es la vía
  principal: funciona aunque el aviso falle.
- **Aviso** (`POST /api/webhooks/qonto`): suscripción a `v1/transactions` con
  un secreto propio; se comprueba `X-Qonto-Signature` (HMAC-SHA256 de
  `t.cuerpo`) y solo dispara una lectura. El cuerpo del aviso nunca se usa
  como dato.
- **Cuadre** (`conciliarIngreso`): el concepto debe nombrar el número de la
  factura (o del presupuesto mientras su factura es un borrador), con
  cualquier separador y sin ceros a la izquierda. Lo pendiente es el total
  menos sus rectificativas (`pendienteDeFactura`): al cobrar justo la
  diferencia, factura y rectificativas quedan pagadas el mismo día. Si el importe es igual a lo
  pendiente (o a la suma de varias facturas nombradas), se cobra con
  `markIssuedInvoicePaid(…, 'bank_transfer', fecha de Qonto)` o
  `markQuotePaid`, lo que arranca el alta «al cobrar». Nunca se marca nada con
  dudas: importe distinto, otra moneda, factura anulada (también la de un
  presupuesto anulada en borrador, sin número) o ya cobrada generan
  una alerta crítica (`qonto_importe_distinto`, `qonto_otra_moneda`,
  `qonto_cobro_duplicado`…) y se resuelven a mano. Un ingreso sin número solo
  avisa si su importe coincide con una factura pendiente
  (`qonto_sin_referencia`).
- **Pagos en partes y repetidos**: un ingreso que no cuadra queda apuntado con
  sus documentos; cuando otro para los mismos completa justo lo pendiente, se
  cobra. Si se devuelve, se marca su alerta como resuelta y deja de contar. Un pago único para varias facturas con alguna ya registrada a mano
  cobra las demás. Una segunda transferencia para algo que ya tiene la suya
  avisa siempre (`qonto_cobro_duplicado`), también si se registró a mano o si
  nombra el presupuesto; la que llega a una factura rectificada por completo,
  con `qonto_factura_saldada`.
- **Pago antes que la factura**: si el presupuesto consta cobrado cuando se
  emite la factura del pago al aceptar, la factura nace cobrada con la fecha
  del pago. Si su importe ya no es el cobrado, queda pendiente y avisa
  (`quote_paid_invoice_mismatch`).
- **Cobro a mano de una factura rectificada** (`cobroManual`,
  `routes/billing.ts`): «Marcar como pagada» da por cobrado lo pendiente y
  salda a la vez sus rectificativas. Si el cliente pagó el total antes de la
  corrección (`paidCents` con el total, o `paidAt` de un día anterior), la
  rectificativa sigue abierta: el abono queda por devolver y el aumento, por
  cobrar. Otro importe responde `409 amount_mismatch`, y una factura sin nada
  pendiente, `409 nothing_due` si no se indica lo cobrado. Las facturas llevan
  `pending_cents`.
- **Idempotencia**: cada movimiento se apunta una vez en `qonto_ingresos`
  (`qonto_id` único) con su resultado. Si un ingreso falla, la posición de
  lectura no avanza y se reintenta en la siguiente vuelta.

### 6.13 WhatsApp de Nubimio: clave `skw_`, bandeja y avisos (`whatsappauth.ts`, `whatsapp.ts`, `whatsappservicios.ts`, `whatsappgestiones.ts`, `whatsappavisos.ts`, `routes/whatsapp.ts`)

Los clientes hablan con Nubimio por WhatsApp. El bot (un servicio aparte,
desplegado en Skyway, que recibe el webhook de Meta y llama a la IA) no guarda
nada del negocio: todo lo consulta y lo cambia aquí con una clave propia.

**Código de cliente.** Cada cuenta tiene un código `NB-XXXX`
(`workspaces.client_code`, único, alfabeto sin 0/O/1/I), asignado al crearla y,
a las anteriores, en la migración. Aparece en la ficha de la cuenta, en el Área
de clientes y en el pie de los correos al cliente y del PDF de la factura
(«Hable con nosotros por WhatsApp: +34 … Su código de cliente es NB-XXXX.»),
solo con el WhatsApp activo y el número público configurado.

**Clave `skw_`.** Igual que `skc_`: abre solo `RUTAS_WHATSAPP` (lo demás,
`403 whatsapp_route_forbidden`), no es una persona, solo se guarda su hash,
caduca a los 365 días, 600 peticiones por minuto. Hay una sola viva: se emite y
se revoca en WhatsApp → Ajustes con la sesión del navegador y Skyway la escribe
directamente en `SKYWAY_WHATSAPP_KEY` del servicio del bot (nunca se devuelve).

**Reglas.**

- Ningún cuerpo de la API del bot lleva el id de la cuenta: la cuenta sale del
  `waId` verificado (`400` si llega `workspaceId`).
- **Sin teléfono** (`whatsappidentidad.ts`): quien elige un nombre de usuario en WhatsApp puede
  ocultar su número, y Meta manda entonces solo su identificador (`from_user_id`, `ES.` y cifras).
  `waId` y las columnas `wa_id` admiten los dos: nunca supongas que son cifras. Si un teléfono
  llega con otro identificador, lo tiene otra persona: `whatsapptraspaso.ts` le quita la cuenta y
  cierra lo hablado. `whatsapp_usuarios`
  guarda qué teléfono es de cada identificador, solo a partir de avisos firmados: quien ya se
  conocía conserva su cuenta, su conversación, sus topes y su baja, y lo de quien no se conocía
  pasa a su teléfono cuando llega. A quien no lo enseña se le identifica con el código por correo.
  En la bandeja, `numero` y `telefono` son entonces `@usuario` o «Sin teléfono visible»; en un
  correo, «usuario ···1234». Se elimina con la conversación y va en la exportación de la cuenta.
- Verificar un número exige una prueba: el teléfono de la ficha igual al `waId`
  o un código de 6 cifras enviado al correo de facturación (10 minutos, un
  uso). Hasta 3 números por cuenta; un número habla por una sola cuenta.
  La respuesta es la misma exista o no el código de cliente. Un teléfono que ha cambiado de manos
  deja de valer como prueba para las cuentas que lo tienen en su ficha: el código va al correo.
- Topes: 5 intentos por `waId` y hora → 24 h de bloqueo y aviso a la
  administración; 3 códigos por cuenta y día; 30 códigos por hora en total;
  acciones por día (`topeAccionesDiario`, `429 tope_acciones`).
- **Prueba firmada de Meta** (`whatsappprueba.ts`): la clave sola no actúa en
  nombre de ningún número. Toda ruta que lo hace (entrada, verificar,
  confirmar el código, ficha, historial, servicios, visitas, estado de la web, documento, IA,
  proponer y confirmar acciones, derivar,
  avisos y todas las `/admin/*`) lleva `{ waId, wamid, prueba: { cuerpo,
  firma } }`: el cuerpo crudo del webhook en base64 y su
  `X-Hub-Signature-256`. Skyway comprueba el HMAC SHA-256 con el secreto de la
  aplicación de Ajustes (tiempo constante), busca dentro el mensaje `wamid`
  escrito desde `waId`, exige su `timestamp` de Meta de menos de 10 minutos y
  lo que pida la ruta (confirmar: el botón `acc:<id>` de esa acción; cerrar:
  `cerrar:<conversación>`; activar avisos: `avisos:si`; desactivar: el texto
  «BAJA»; verificar, el código, el PIN y la respuesta de la administración:
  ese mismo texto en el mensaje firmado; IA y consulta: un texto). Las que
  cambian algo consumen el `wamid` una vez por ámbito (`whatsapp_pruebas`,
  purga a los 20 min); la entrada no, porque ya es idempotente por `wamid` y
  Meta reenvía los avisos. Errores: sin secreto `503 whatsapp_no_configurado`
  (falla cerrado), sin prueba `401 prueba_requerida`, firma que no cuadra
  `401 prueba_invalida`, otro mensaje o contenido `403 prueba_no_corresponde`,
  más de 10 minutos `403 prueba_caducada`, reutilizada `409 prueba_usada`.
  La prueba nunca se guarda ni se registra (puede llevar el PIN).
- Acciones (`enlace_pago`, `elegir_dominio`,
  `dominio_propio`, `crear_buzon`, `crear_alias`, `reenviar_configuracion`,
  `contratar`, `cambio_web`, `aviso_transferencia`, `soporte`, `cambio_tienda`, `baja`):
  se guardan en el servidor y el botón lleva un id de un solo uso que caduca a
  los 10 minutos (`410 accion_caducada`). Sus `params` se validan con zod
  estricto (`.strict()`, dominio por etiquetas, parte local sin puntos
  seguidos, nombre visible sin saltos de línea, ids `[A-Za-z0-9_-]`) al
  proponer y otra vez al ejecutar; los ids (factura, alta, buzón) solo valen si
  son de la cuenta. El importe sale de la factura. Todo lo de Mailway comprueba
  antes que el dominio o el buzón es de la cuenta (`404 no_encontrado` sin
  detalle). **Por WhatsApp no se cambia ni se pide cambiar ninguna
  contraseña** (sin `enlace_contrasena`, veto de Ciberseguridad): el bot
  ofrece una persona o el Área de clientes. Una acción pendiente de un tipo
  retirado responde `410`.
- **Contratar** (`contratar {servicio}`) nunca cobra ni activa nada: crea la
  misma solicitud que «Ampliar servicios» del Área de clientes
  (`pedirAmpliacion`, `ampliaciones.ts`), con los productos del catálogo y el
  origen WhatsApp. Si todos se ofrecen en el Área y los presupuestos
  automáticos están activados, devuelve el enlace del presupuesto; si no, lo
  prepara una persona. `cambio_web {texto}` registra una solicitud de cambio
  con las palabras del cliente. Entre estas, `soporte` y `cambio_tienda`, 5 confirmadas por
  cuenta y día (`409 tope_solicitudes`). `aviso_transferencia {facturaId}` es el «Ya he
  hecho la transferencia» del Área (`avisotransferencia.ts`): la factura sigue
  pendiente hasta que llega el ingreso.
- **Más gestiones** (`whatsappgestiones.ts`). `gestion`, en la ficha del bot: cuotas, facturas que
  se cobrarán con la forma de pago guardada, minutos de cambios, tienda, traslados, fin del contrato y si
  la baja está solicitada. `POST /estado-web` dice si responden las webs de la cuenta, hasta 5 y
  6 veces por hora: solo sus dominios, a nuestro Traefik y sin el detalle del fallo. Ninguna de estas
  acciones ejecuta nada, y todas acaban en una persona:
  - `soporte {texto}`: una solicitud de ayuda.
  - `cambio_tienda {texto}`: solo con la cuota de la tienda online o «Gestión de tienda» en vigor. Cuenta los cambios como el Área y
    enseña el precio de los que superan los incluidos; `aceptado` lo pone Skyway. Si al confirmar la
    cuenta o el precio son otros, no se registra.
  - `baja {}`: la misma gestión que en el Área (`gestionPortal: 'finalizar'`), con el texto de Legal y
    sin el tope de solicitudes. No interrumpe nada; sí detiene los cobros automáticos.
  - De cada solicitud, y de `cambio_web`, se avisa al correo de la cuenta (`request_whatsapp`), sin el
    texto: si alguien usa el teléfono del titular, se entera.
- **Vigencia del número**: el que se vinculó por ser el teléfono de la ficha deja de valer en cuanto
  ese teléfono cambia (`sigueVinculado`); el vinculado con el código del correo, no. El planificador lo
  retira con lo que tuviera en la cola, y lo que habló la cuenta no lo lee quien use después el número
  (`historial_desde`).
- **Sin cuenta**: la IA también contesta, con otro tope (10 por número y 100 entre todos al día,
  `sin:` en `whatsapp_ia_usos`) y sin ningún dato de una cuenta. La conversación de quien nunca ha sido
  cliente ni es un negocio con propuesta se elimina a los 30 días de su último mensaje.
- **Fotografías de un cambio**: el mensaje que se confirma en `cambio_web` termina
  con la declaración de derechos de Legal (`declaracioncambio.ts`): si no cabe, se
  recorta el cambio. Al confirmar, y no antes, el cliente recibe un código
  (`requests.referencia`, «CAMBIO-7K4Q») para enviarlas por correo con él en el
  asunto. La declaración queda en `declaraciones_contenidos` con la
  solicitud, el canal y el número verificado; cuando llegan fotografías, otra fila
  dice cuántas. La dirección es
  `correoCambios` (Ajustes → WhatsApp); vacía, el correo de ayuda. Tiene que ser un
  buzón que Skyway lea (§6.9.2). Al leerlo, `solicitudDelCorreo` une el correo a su
  solicitud (`captacion_respuestas.solicitud_id`) solo si el dominio está
  comprobado (DMARC) y es el correo de la solicitud o el de facturación de la cuenta: el
  código no es un secreto. Además, la solicitud sigue abierta, tiene menos de 30
  días y no pasa de 5 correos; con dos códigos no se une. Al llegar no se descarga ningún archivo. La alerta nombra el
  código, y `GET /api/agentes/solicitudes` devuelve `codigo` y `correos`.
- **Entrega de un cambio a los agentes** (`cambiosweb.ts`, condiciones de Legal y
  Ciberseguridad, 23-12-2026). Solo una petición abierta con código, de una cuenta
  con el contrato 1.3 y sin nada reservado (`423 reservado`, con `motivo`).
  - `GET /api/agentes/solicitudes/:id/cambio`: `codigo`, `cuenta` (código de
    cliente), `servicios`, `estado`, `texto`, `confirmar`, `imagenes` (los números que
    se pueden pedir), `otrosArchivos` y `declaracion`. El texto lleva los datos del
    negocio y, en lugar de cada persona, `[nombre 1]` o `[dato]`. Los tapa la IA
    interna, y `soloTapa` comprueba que no ha cambiado nada más; si no, `texto: null`
    y `motivo`. `confirmar` dice qué tiene que confirmar antes una persona con el
    cliente (teléfono, correo, pago, formulario, enlace, código o textos legales):
    suma lo que encuentran las expresiones y lo que añade la IA. Si el texto lleva una
    orden para quien prepara el cambio, o la IA se niega a prepararlo, `motivo: posible_orden`
    (el registro de actividad anota `negativa_ia`).
  - `GET /api/agentes/solicitudes/:id/imagenes/:numero`: la imagen, sin datos ocultos.
    JPEG, PNG o WebP por su contenido y de un solo fotograma (`415`), hasta 10 MB y 40 megapíxeles leídos
    en la cabecera (`413`) y 10 por correo; el correo `n` numera de `10(n-1)+1` a `10n`.
    Sin declaración, `409 sin_declaracion`. La IA interna la mira antes: con una
    persona, un documento, datos de alguien, un código QR, una marca de agua, una orden escrita, o si
    duda o no contesta, `423 imagen_reservada` con las medidas y, si es una persona, una
    descripción hecha con palabras de una lista. El resultado se guarda por la huella
    (`cambio_imagenes`, hasta 90 días después de cerrar la petición) y no cambia al
    volver a pedirla. Las imágenes se miran de una en una y no se guardan.
  - Antes de entregar nada, la IA de verdad tiene que superar los casos inventados por
    Legal y Ciberseguridad (`pruebascambios.ts`, y las imágenes en
    `server/pruebas/cambios`): una prueba para los textos y otra para las imágenes. Se
    hacen automáticamente y se repiten si cambian el modelo, las instrucciones o los
    casos; si fallan, como mucho cada seis horas. En los casos que esperan una orden, una
    negativa de la IA cuenta como superada, y el registro de actividad lo dice. Mientras no se superen, `sin_comprobar`.
    El resultado, en `GET /api/correo-agentes` (`pruebasCambios`).
- **Servicios** (`SERVICIOS_CHAT`): la lista cerrada de lo que se ofrece, por
  el `slug` de sus productos. El precio sale siempre del catálogo; si falta un
  producto o está inactivo, el servicio no se ofrece. Es lo único que se
  responde a un número sin cuenta: son precios públicos. Primero van la web y la
  tienda online, y después los extras (Eduardo, 27-12-2026). Quien no tiene web, sea
  cliente o no, ve las webs y la tienda; quien ya la tiene, el módulo de tienda y los
  extras. Tiene web quien paga la cuota de una o tiene alguna publicada. El precio se dice
  como en la web: la cuota anual que empieza en el segundo año, por meses.
- **Lo que no pasa por Meta** (Legal, 23-12-2026; `whatsappprivacidad.ts`): su
  norma no admite documentos de identidad, tarjetas ni cuentas completas. Ni el
  PDF de una factura o de un presupuesto ni el IBAN salen por el chat: la
  transferencia se consulta en el Área de clientes. Los números de cuenta, de
  tarjeta, DNI y NIE que escribe el cliente se sustituyen por «[dato retirado]»
  antes de guardarlos y antes de la IA.
- **Facturas y presupuestos** (`documento`): solo facturas emitidas y presupuestos
  enviados de la cuenta, con un enlace o en PDF al correo de la cuenta (nunca a
  uno escrito en el chat). Uno por mensaje del cliente (consume la prueba), 10
  correos por cuenta y día (`409 tope_documentos`) y con su apunte en la
  auditoría. Lo ajeno, un borrador o lo que no existe responde lo mismo
  (`404 no_encontrado`).
- **Buzones y alias**: solo con el contrato de encargo 1.3 o posterior aceptado y
  vigente (`admiteBuzones`). Sin él, la ficha del bot lleva `correo: null` y
  `correoEnArea: true`, y sus acciones responden `409 correo_en_area`.
- **Lo que contesta una persona**: `POST /ia` aplica al mensaje y a lo que escribió
  el cliente en el historial el filtro del correo (`motivoAMano`, con el nombre de
  la cuenta). Si da un motivo, responde `motivo: 'persona'`, no gasta un uso y el
  bot deriva la conversación.
- **Historial** para la IA: los 10 últimos mensajes de las últimas 24 horas y
  posteriores a la vinculación del número (o, sin cuenta, a la última que tuvo), sin los que solo llevan cifras
  (códigos).
- **Visitas**: totales de 30 días de las webs de la cuenta que miden visitas;
  nunca direcciones ni nada de una persona.
- Topes de IA (`POST /ia`, antes de cada uso de la IA): por número y día de
  Madrid (`topeIaPorNumero`, 30 por defecto) y entre todos
  (`topeIaDiario`, 500), en `whatsapp_ia_usos`; con 0, sin IA. Responde
  `{ permitido, texto }` (`texto`, el mensaje que puede leer la IA) o `{ permitido:
  false, motivo }` (`numero`, `global` o `persona`); al
  agotar el global, un aviso a la administración al día.
- PIN de la administración: nunca en claro. El bot envía a `entrada` el texto
  redactado («pin ······») y Skyway redacta además cualquier texto del número
  de la administración que parezca un PIN antes de guardarlo; la auditoría
  solo anota el tipo del mensaje.
- Administración: el número de la administración (Ajustes) y un PIN (scrypt,
  6–12 cifras; 5 fallos → 1 h de bloqueo y aviso; vale 12 h) para consultar,
  responder y cerrar desde WhatsApp; cada orden, con la prueba firmada de su
  mensaje. Si falta el PIN, la prueba no se gasta: la misma petición vale después de escribirlo.
  Su menú está en `whatsappadmin.ts`: cada consulta devuelve `texto` y el siguiente paso
  (`filas`, `enlace` a la pantalla de Nubimio o `botones`). El mensaje firmado tiene que traer el
  identificador exacto de lo que se consulta (`admin:<consulta>[:<valor>]`) o, si es texto, contener
  lo que se busca. Sin PIN solo salen `resumen` (recuentos, sin nombres ni importes) y `pendientes`.
  `conversacion` pone los últimos mensajes en la cola (`encolado: true`), para poder contestar citándolos.
- Cola de salida: el bot recoge los mensajes (`GET salida`, con reserva de
  2 minutos) y marca cada uno. Los avisos no urgentes esperan al fin del
  silencio. Cada mensaje lleva `texto` y, aparte, `pie`: la nota que WhatsApp enseña en letra pequeña.
- **Formato** (Eduardo, 27-12-2026; `whatsappformato.ts`): título en negrita, un dato por línea y un hueco
  entre bloques. Un emoji por mensaje como norma, delante del título; ninguno en una baja, una queja, un problema
  o una factura vencida. En los avisos a la administración, el título dice quién escribe.
- **La respuesta de una persona desde WhatsApp** lleva su propio mensaje (`acuse_wamid`): cuando sale, el bot
  le pone un ✅ (`reaccion`). Si Meta la rechaza, no se puede confirmar o caduca su reserva, se le dice con un
  aviso, nunca con el ✅.
- **«Finalizar chat»** (`finalizarDesdeWhatsapp`): la conversación vuelve al asistente y el cliente recibe una
  despedida (`tipo = 'despedida'`, 10 minutos como mucho en la cola). No se envía pasadas 24 horas, a quien
  ha dicho que no se le escriba, a un negocio con propuesta (queda cerrada) ni dos veces; `motivo` lo dice.
- **Plantillas** (`whatsappplantillas.ts`, `whatsappmeta.ts`): fuera de la ventana de 24 h, Meta
  solo admite una plantilla aprobada, y cobra más por las que considera publicidad. El texto va
  cerrado y dice de qué es (solo cambia el nombre del negocio, nunca su código: con el teléfono de la ficha basta para vincularse): uno que sea casi todo variable,
  Meta lo trata como publicidad. `vigilarPlantillas` las lee cada hora y crea una vez las que faltan;
  solo se utilizan las aprobadas como de servicio (`plantillaUtil`), y lo que no se sabe es un «no».
  Meta no deja cambiar la categoría de una aprobada: un texto nuevo es una plantilla con otro nombre,
  siempre con «nubimio» (es como se buscan).
  - A un cliente, las de `PLANTILLAS_MENSAJE`; lo que contesta una persona, en `respuesta_nubimio`,
    en una sola línea (Meta rechaza los saltos) y hasta 900 caracteres: una más larga no se corta, se
    rechaza (`400 demasiado_largo`). Sin plantilla, `409 sin_plantilla`: por correo.
  - A la administración se la llama con `nubimio_alerta_cuenta` (cuándo y cuántos), una para todos los avisos
    que esperan y como mucho cada 4 horas. Mientras Meta no la admita como de servicio y haya un cliente
    esperando, sale una alerta por los canales de Skyway (`whatsapp_avisos_en_espera`), sin sus datos; se
    resuelve cuando la administración escribe al número. Al pulsar «Ver los avisos» se abre el chat y salen como mensajes
    normales, sin coste. Esperan 30 como mucho, y lo que nadie ha podido leer en 7 días ya no sale.
- **Aviso de una derivación** (Eduardo, 27-12-2026): dice quién es, el motivo y qué necesita, con
  los botones «Ver la conversación» (con su PIN) y «Finalizar chat». El de un cliente entra en la cola retenido 45 segundos
  (`ESPERA_RESUMEN_MS`) mientras la IA interna hace su resumen (`resumirParaAviso`, el mismo que se ve en la
  bandeja y con sus mismas reglas). Si no llega, o es de quien no tiene cuenta, sale con sus tres
  últimos mensajes; de lo reservado, solo que lo es, igual que si algún mensaje nombra una
  contraseña (`nombraClave`). Los códigos y las claves que queden se ocultan (`sinAccesos`).
- **Conversación con una persona**: cada mensaje del cliente se reenvía al número de la
  administración, que contesta citándolo. Freno por hora: 2 avisos de derivación y 20
  mensajes por conversación, y 40 entre todos los números sin cuenta. De noche solo suena
  por un cliente. Vuelve al asistente tras 24 horas sin mensajes si nadie ha contestado
  (con un aviso) y tras 48 si sí; cuenta también una respuesta que espera en la cola. Sin
  atender (`sin_atender`), sigue «por responder» en la bandeja y en el menú de la administración
  hasta que una persona la conteste, la resuelva o la devuelva al asistente (Legal, 27-12-2026).
- **Quien no tiene cuenta** (`whatsappnegocios.ts`): los negocios con una propuesta
  enviada se reconocen por el teléfono de su ficha o de su web y los atiende siempre una
  persona; el bot no les escribe. Su «no» registra la baja sin contestar, con las mismas
  reglas que el correo (`esBaja`); una queja, una pregunta por sus datos o cualquier duda
  la lee una persona. Un número que no consta va también a una persona si menciona la
  propuesta, rechaza de entrada o pregunta por sus datos. Solo le atiende el bot si lo
  elige («menú») o da su código de cliente.
- Mensajes purgados a los 12 meses (los de quien nunca ha sido cliente, a los 30 días, con sus notas; una petición sobre sus datos o una reclamación, cuando una persona la resuelve). Teléfonos en E.164 sin `+` (España por
  defecto). Secretos comparados en tiempo constante. Todo lo que cambia algo
  queda en la auditoría (`whatsapp_*`).

**Bandeja** (`whatsappbandeja.ts`, `whatsappbandejaajustes.ts`, `whatsappresumen.ts`,
`routes/whatsappbandeja.ts`). Lo que añade a cada conversación va en `whatsapp_bandeja` y
`whatsapp_notas`, que se borran con ella y salen en la exportación de la cuenta. Cada nota es
de la cuenta que tenía entonces el número: si pasa a otra, ni se ve ni se entrega con ella, y
las etiquetas, el tema y el resumen se vacían.

- **Montones**: `por_responder` (el cliente ha escrito después de lo último que hizo el
  equipo), `en_espera`, `asistente` y `resueltas`. Se calculan con los mensajes, no se
  guardan. Una respuesta en la cola cuenta como contestada; si Meta la rechaza, la
  conversación vuelve a `por_responder`. Atenderla sin escribir no cuenta: el cliente sigue
  esperando y no se cierra. Orden: lo prioritario (reclamaciones y derechos sobre
  los datos) y después quien más tiempo espera.
- **Pantalla** (`web/src/components/whatsapp/`): lista, conversación y ficha del cliente; en el
  móvil, una cada vez. El montón, la búsqueda y la conversación abierta van en la dirección
  (`?monton=&id=`). En la lista, `ultimoTexto` es lo último que se han dicho el cliente y
  Nubimio, nunca lo que anota Skyway («Derivada a una persona»). En rojo, lo prioritario y lo
  que espera más de una hora. Los ajustes, en `?ver=ajustes`. El menú se queda como lo tenga
  cada persona, igual que en las demás páginas.
- **Recordatorio y cierre** (`bandejaTick`, solo en el servidor activo): únicamente si lo
  último es nuestro y la atiende una persona. Un recordatorio a las 20 h del último mensaje del
  cliente, dentro de las 24 h de Meta, fuera del silencio y no antes de 4 h desde la respuesta;
  se anota antes de encolarlo, así que nunca se repite. `tomarSalida` lo cancela si el
  cliente ya ha escrito o han pasado las 24 h: no sale como plantilla de pago. El cierre, a las
  48 h de la respuesta y sin enviar nada. Las horas y el texto están en los ajustes; el texto
  lo revisa Legal.
- **Sin recordatorio** (condición de Legal): lo reservado (`motivoReservado`) y quien ha pedido que
  no se le escriba. Tampoco se cierran automáticamente, ni vuelven al asistente si el cliente
  escribe, las reclamaciones y las peticiones sobre datos: la marca se guarda al llegar el
  mensaje (`prioritaria_at`) y solo se quita al resolver la conversación. A los 3, 14 y 25 días
  sin resolver sale una alerta (`whatsapp_peticion`): el plazo para contestar es de un mes. Ni se cierran las de un negocio con propuesta ni las marcadas «Mantener abierta».
  Cerrar una conversación no cierra su solicitud.
- **Escribir primero** (`escribirPrimero`): solo a un cliente que acepta los avisos, con un
  texto de `PLANTILLAS_MENSAJE` (avisos de su servicio, nunca una oferta). El número sale de la
  conversación. 20 al día y 2 por persona, una vez por `Idempotency-Key`, y el permiso se comprueba otra
  vez al enviar.
- **Retirar el permiso** (`retiraElPermiso`): si un cliente escribe que no se le escriba o que se
  opone, se desactivan sus avisos, se cancela lo que esperaba en la cola y queda anotado
  (`baja_at`) hasta que vuelva a aceptarlos. Se lee del texto firmado por Meta, no del que
  envía el bot. Un simple «No, gracias» no lo retira, pero en los 30 días siguientes tampoco
  se le escribe primero ni se le recuerda nada.
- **Resumen y tema**: con la IA interna, para las que esperan una persona, con las reglas y los
  topes de la IA del bot (`usarIa`): número con cuenta, diez mensajes, 24 horas y nada
  reservado. Uno por mensaje del cliente, también si falla. El tema sale de una lista cerrada. No
  cambian el estado ni envían nada.
- **Imágenes, stickers y audios** (`whatsapparchivos.ts`, `audiocomprobado.ts`): cada mensaje lleva
  `archivo` con su `clase`, `estado` (`pendiente`, `guardado`, `solo_nombre`, `no_disponible` o
  `eliminado`) y `motivo` (`formato`, `tamano`, `tope`, `sin_sitio` o `descarga`). Los descarga
  Skyway con el identificador del mensaje firmado, después de contestar al bot, y repite hasta
  cuatro veces si Meta falla. El token solo se envía a `HOSTS_META`, sin seguir redirecciones. El tipo
  sale del contenido: JPEG, PNG y WebP (5 MB; un sticker, 500 KB), y OGG con Opus, MP3, AAC y
  MP4 de audio (16 MB, 20 audios o 50 MB por número y día). De un número se guardan a la vez 200 MB
  como mucho y entre todos 2 GB, y se comprueba antes de pedir nada a Meta. Sin sitio (`sin_sitio`), sigue
  `pendiente` y se repite cada 3 horas durante 6 días. Un vídeo o un documento, solo tipo y
  nombre. Se guardan cifrados en `DATA_DIR/whatsapp` (`whatsapp-archivos.key`), sin los datos
  ocultos de las fotografías, y se eliminan a los 30 días, con la conversación o cuando lo decide
  la administración. Nunca van a la IA, a un correo ni a un aviso; sí a la exportación de la cuenta.

**Avisos a la administración** (`avisarAdminWhatsapp`, sin repetir por
clave): derivaciones, bloqueos, pagos recibidos, altas que piden atención y
saldo de Dondominio. El saldo (`account/info`) se consulta cada 6 h y antes de
cada registro, también con WhatsApp apagado (`saldoDondominioTick`): por debajo de
`dondominioUmbralCents` se abre además una alerta de Skyway, con sus canales, que
se cierra al recargar. Un día sin poder leerlo también avisa. La última lectura
sale en `GET /api/registrador/ajustes` (`dondominio.saldo`).
Si Dondominio rechaza la consulta (clave, IP sin autorizar), avisa enseguida, guarda el
motivo en `dondominio.saldoError` y repite cada hora. Si no llega para la
compra, el registro falla con aviso urgente.

**Variables del servicio del bot** (escritas al guardar Ajustes o emitir la
clave, con las reglas de `managedenv`: una variable puesta a mano gana):
`WHATSAPP_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`,
`WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`, `WHATSAPP_GRAPH_VERSION`, `SKYWAY_URL` y
`SKYWAY_WHATSAPP_KEY`. Después se vuelve a desplegar el servicio.

| Ruta (clave `skw_`, prefijo `/api/whatsapp/bot`) | Qué hace |
|---|---|
| `GET /config` | Activo, número de la administración, silencio y topes (`topeIaDiario`, `topeIaPorNumero`, `topeAccionesDiario`), la dirección de la web (`webUrl`) y el correo de ayuda (`correoAyuda`). |
| `POST /entrada` | Con prueba. Registra un mensaje entrante (idempotente por `wamid`) y devuelve la identidad del número. |
| `POST /salida-registro` | Registra un mensaje que el bot ha enviado en la conversación. `forma`, opcional: su imagen (por su nombre), botones, lista o tarjetas, para enseñarlo como lo ve el cliente. Sin direcciones: `whatsappforma.ts`. |
| `POST /verificar` | Con prueba. `{ codigoCliente }`: vincula por teléfono o envía el código al correo. |
| `POST /confirmar-codigo` | Con prueba. `{ codigo }`. |
| `POST /ficha` | Con prueba. Ficha común de la cuenta: datos, facturas, presupuestos enviados, servicios, documentos por firmar, solicitudes, altas, dominios, correo y `gestion`. |
| `POST /historial` | Con prueba; también sin cuenta. `{ mensajes: [{ autor, texto }] }`, para la IA. |
| `POST /servicios` | Con prueba; también sin cuenta. `{ servicios: [{ clave, titulo, descripcion, precio }] }`. |
| `POST /visitas` | Con prueba. `{ dias, midiendo, webs: [{ dominio, desde, visitas, paginas, anteriores, movil, porDia: [{ dia, visitas }], masVistas }] }`. |
| `POST /estado-web` | Con prueba, una vez por mensaje. `{ webs: [{ dominio, estado: 'responde'\|'no_responde'\|'sin_comprobar' }] }`; `409 tope_estado_web`. |
| `POST /documento` | Con prueba, una vez por mensaje. `{ tipo: 'factura'\|'presupuesto', como: 'correo'\|'enlace', id }` → `{ texto, url?, boton? }`. |
| `POST /ia` | Con prueba (un texto). Cuenta un uso de la IA si quedan: `{ permitido, texto?, motivo? }`. |
| `POST /acciones` | Con prueba. `{ tipo, params }`: propone una acción; devuelve su id y el resumen a confirmar. |
| `POST /acciones/:id/confirmar` | Con prueba del botón `acc:<id>`: la ejecuta una vez: `{ resultado, texto, url?, boton? }` (`boton`, el título del botón que abre `url`). |
| `POST /derivar` | Con prueba. `{ motivo }`: pasa a atención personal y avisa a la administración, con un resumen si es de un cliente. |
| `POST /volver` | Con prueba: el propio cliente escribe «menú» o pulsa «Volver al asistente». La conversación vuelve a `bot`. `entrada` avisa con `conversacion.pendiente` si nadie ha contestado en 30 minutos. |
| `POST /avisos` | Con prueba. `{ activar }`: avisos de la cuenta por WhatsApp. |
| `GET /salida`, `POST /salida/:id` | Cola de salida y su resultado (`enviado`/`fallido`). |
| `POST /admin/pin`, `POST /admin/consulta`, `POST /admin/responder`, `POST /admin/cerrar` | Con prueba. Solo el número de la administración (si no, `404`); consulta (`{ que, codigo? }`), responder y cerrar piden el PIN vigente (`403 pin_requerido`). `responder` devuelve `acuse: true` (el ✅ llega por la cola) y `cerrar`, `{ despedida, motivo? }` (`ventana`, `no_escribir`, `negocio` o `ya_finalizada`). Una respuesta con un IBAN, una tarjeta o un DNI no se envía (`400 dato_reservado`), tampoco desde el panel. |

| Ruta del panel (administrador) | Qué hace |
|---|---|
| `GET/PUT /api/whatsapp/ajustes` | Ajustes; el `PUT` exige sesión del navegador. `token` y `appSecret` solo se escriben (cifrados); vacío los borra. |
| `GET /api/whatsapp/meta` | Comprueba en Meta el token, el secreto, el número, si Meta limita o bloquea sus envíos (`health_status`), si su nombre se ve ya en los chats (`name_status`) y el límite de mensajes, el almacenamiento, los avisos y las plantillas. Solo lee y no devuelve secretos. |
| `POST /api/whatsapp/meta/preparar` | Configura en Meta la dirección de los avisos, la suscripción de la cuenta y las plantillas que falten (sesión del navegador; se puede repetir). |
| `POST /api/whatsapp/meta/registrar` | Registra un número nuevo con su PIN de 6 cifras (sesión del navegador). Fija antes el almacenamiento en Alemania y, si Meta no lo confirma, no registra. Un número ya registrado no se toca; uno retirado (`DISCONNECTED`) se puede registrar otra vez. Si tenía otro PIN, se cambia por el escrito. |
| `POST /api/whatsapp/meta/retirar` | Retira el número de Meta para volver a la aplicación del móvil (sesión del navegador). El asistente deja de atender al momento; el número y su historial siguen en Meta. |
| `PUT /api/whatsapp/pin` | PIN de la administración (sesión del navegador). |
| `POST/DELETE /api/whatsapp/clave` | Emite (o renueva) y revoca la clave `skw_` (sesión del navegador; `409 sin_servicio` sin servicio del bot). |
| `GET /api/whatsapp/conversaciones[?estado=]`, `GET /:id`, `POST /:id/responder`, `POST /:id/cerrar` | Bandeja: derivadas primero, con `recuento` (cuántas hay en cada montón). De las cuatro, solo la primera está en `RUTAS_GESTION`, y a la clave del panel de Nubimio le devuelve únicamente las cifras (`recuento`, `pendientes` y `salidasSinConfirmar`), sin ninguna conversación; con un token de API, `403 session_required`. |
| `GET /api/whatsapp/bandeja[?monton=&buscar=&etiqueta=]` | Un montón (o todos), hasta 100, con `recuento`, `etiquetas` en uso y `hayMas`. Esta y las siguientes, solo con la sesión del navegador. |
| `GET /api/whatsapp/bandeja/:id`, `GET /:id/ficha` | Conversación con sus mensajes, notas, resumen y `envios` (lo que espera en la cola o no ha salido); y su teléfono y ficha común. |
| `POST /:id/leida`, `POST /:id/estado`, `PUT /:id/mantener-abierta`, `PUT /:id/etiquetas` | `{ leida }`, `{ estado: 'resuelta'\|'asistente'\|'persona' }`, `{ activa }`, `{ etiquetas }` (8 como máximo). |
| `POST /:id/notas`, `DELETE /:id/notas/:notaId` | Notas internas. Se les retiran los números de documentos, tarjetas y cuentas. |
| `GET/POST /api/whatsapp/mensajes-nuevos` | Escribir primero: destinatarios con su `impedimento`, plantillas y cuántos quedan hoy; y `{ conversacionId, plantilla }` con `Idempotency-Key` (un UUID). |
| `GET/DELETE /api/whatsapp/bandeja/:id/archivos/:archivo` | Una imagen, un sticker o un audio, para verlo en la conversación (admite tramos con `Range`), o eliminarlo antes de su plazo. |
| `GET/PUT /api/whatsapp/bandeja-ajustes`, `PUT /api/whatsapp/respuestas-rapidas` | Cierre, recordatorio, resumen y respuestas rápidas. |
| `GET /api/workspaces/:id/whatsapp`, `DELETE /api/workspaces/:id/whatsapp/numeros/:numeroId` | Código de cliente y números vinculados. |
| `GET /api/workspaces/:id/ficha` | La misma ficha común que ve el bot. |
| `GET /api/portal/accounts/:ws/whatsapp`, `DELETE /api/portal/accounts/:ws/whatsapp/numeros/:id` | Área de clientes (`requirePortalOwner`): código, número público, enlace `wa.me` y números vinculados. |

## 7. Referencia de la API REST

Convenciones: base `/api`. Autenticación por **cookie** de sesión o **`Authorization: Bearer sky_…`**.
Las claves `skp_` (Área de clientes) y `skg_` (panel de Nubimio, §7.21) solo abren sus rutas.
Niveles: **público** · **auth** (sesión o token) · **session** (solo cookie) ·
**admin** (rol admin) · **+access** (además, acceso al workspace del recurso).
Los cuerpos son JSON salvo indicación; la subida de archivos es binaria.

### 7.1 Autenticación y cuenta
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/auth/me` | público | `needsSetup` + usuario actual + `recuperacion: { enlacePorCorreo }` (si la pantalla de acceso puede ofrecer el enlace por correo: hay correo y dirección pública del panel; no dice nada de ninguna cuenta) |
| POST | `/auth/setup` | público¹ | crea el primer admin (¹solo si no hay usuarios) |
| POST | `/auth/login` | público (rate-limit) | login por email+contraseña |
| POST | `/auth/logout` | auth | cierra sesión |
| POST | `/auth/password` | session | cambia la contraseña (invalida otras sesiones); con `revocarAccesos: true`, también revoca los tokens de API, las llaves de acceso y los códigos de recuperación del usuario |
| GET | `/auth/recovery-codes` | session | estado de los códigos de recuperación propios (§4): `{ total, remaining, createdAt }` (ms; `null` sin códigos). Nunca los códigos |
| POST | `/auth/recovery-codes` | session | `{current}`: genera 8 códigos nuevos y sustituye los anteriores → `{ codes, createdAt }` (la única vez que se ven); `401` si la contraseña actual no es correcta, `400 validation`, `429 rate_limited` (10 por persona y 15 min) |
| DELETE | `/auth/recovery-codes` | session | elimina los códigos propios → `{ok}` |
| POST | `/auth/recover` | público (rate-limit) | `{email, code, password}`: recupera la cuenta con un código (§4), fija la contraseña y abre la sesión → `{ user, remaining }`; `401 invalid_recovery` (misma respuesta para cualquier fallo), `400 validation`, `429` tras 8 fallos por IP en 15 min (tope compartido con el inicio de sesión) |
| POST | `/auth/recovery-link` | público (rate-limit) | `{email}`: envía un enlace de restablecimiento a la propia persona si la cuenta existe, no es de administración y hay correo (§4). Siempre `{ok: true}`; `400 validation`, `429 rate_limited` (5 por IP y 15 min) |
| GET | `/auth/passkeys` | auth | lista passkeys propias |
| POST | `/auth/passkeys/options` | session | opciones de registro WebAuthn |
| POST | `/auth/passkeys` | session | registra una passkey (409 si ya estaba registrada) |
| DELETE | `/auth/passkeys/:id` | session | borra una passkey (solo desde el navegador: un token de API no puede desarmar el segundo factor) |
| POST | `/auth/passkey-login/options` | público (rate-limit) | opciones de login con passkey |
| POST | `/auth/passkey-login` | público (rate-limit) | login con passkey (sin email) |
| GET | `/auth/password-link/:token` | público (rate-limit) | comprueba un enlace de contraseña (§4): `{ valid: true, email, purpose }` (`invite` o `reset`); `404 invalid_link` si no existe, se usó, caducó o es de un administrador |
| POST | `/auth/password-link/:token` | público (rate-limit) | `{password}` (8 a 200 caracteres): canjea el enlace, fija la contraseña y revoca sesiones, tokens, llaves de acceso y códigos de recuperación → `{ok}`; `400 validation`, `404 invalid_link`, `429 rate_limited` (20 por IP y 15 min) |

### 7.2 Tokens de API y usuarios
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/tokens` | auth | lista tokens del usuario (`last_used_at` se actualiza como mucho cada 60 s) |
| POST | `/tokens` | session | crea token (`{name, expiresDays?}`) → devuelve el valor una vez |
| DELETE | `/tokens/:id` | session | revoca un token (solo desde el navegador: un token no puede revocar a otros) |
| GET | `/users` | admin | lista usuarios |
| POST | `/users` | admin (session) | crea usuario (`{email, password, role, projectIds, workspaceId?}`): un miembro puede nacer dentro de una cuenta de cliente (sus proyectos deben ser de esa cuenta; cuenta la cuota de usuarios); un administrador no admite cuenta (400) |
| PATCH | `/users/:id` | admin (session) | cambia rol / proyectos / contraseña / **cuenta** (`workspaceId`, `null` = sin cuenta). Es la única vía para mover un usuario de cuenta: se retiran sus proyectos salvo que lleguen los de la cuenta nueva en la misma petición; respeta la cuota de destino (409); un propietario no puede quedar sin cuenta; nadie cambia la suya propia. Auditado como `user_workspace_changed` |
| DELETE | `/users/:id` | admin (session) | elimina usuario (deja ≥1 admin) |
| POST | `/users/:id/password-link` | admin | envía por correo un enlace de restablecimiento a un usuario de cliente → `{ok, sent}`; nunca a un administrador (403 `forbidden`); `404 not_found`, `409 panel_url_missing` |

Desde la terminal del servidor, `tools/token.js` crea tokens iguales a los de `POST /tokens` (de un
administrador y con caducidad obligatoria) y los revoca, sin HTTP (§9).

### 7.2.1 Cuentas de cliente, planes y facturación
Niveles: **manage** = admin o propietario del workspace del recurso; **admin** = solo administrador de plataforma.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/modules` | auth | catálogo de módulos (capacidades) para las etiquetas de la UI |
| GET | `/workspaces` | auth | admin: todas; propietario: la suya; miembro: ninguna. Incluye cuota, asignación (lo **reservado**: suma de límites), `consumption` (modo de consumo, techos y `cap`, el tope real), `contracted` (servicios con una cuota sin cancelar: `[{service, category}]`, cada uno una vez) y módulos. Para el administrador, además, lo interno: notas, `tags` (etiquetas con las que clasifica a sus clientes), `ai_enabled`, exención de morosidad y servidor |
| POST | `/workspaces` | admin | crea una cuenta (`{name, planId?, billingEmail?, billingDay?}`); un plan archivado no se contrata (400), aquí ni en el PATCH |
| GET | `/workspaces/:id` | manage | cuenta + proyectos + sub-usuarios + `planHistory` (tramos de plan con su tarifa y sus fechas) |
| PATCH | `/workspaces/:id` | admin | **live resize**: cuota, plan, concesión de módulos, estado (suspender), facturación. **Modo de consumo**: `consumptionMode` (`cerrado`/`ampliable`/`sin_tope`/`null` = hereda), `cpuCeiling`, `memoryCeilingMb` y `forzar`; si el cambio pone o mueve el tope, reparte límites entre los servicios sin él y los aplica en caliente, o responde 409 `cap_conflict`/`cap_ram_risk` con el `reparto` y sin cambiar nada, o 409 `overage_product_required` ([CONSUMO-CUENTAS.md](CONSUMO-CUENTAS.md)). Cambiar de plan cierra el tramo vigente del historial y abre otro en la misma transacción. Cambiar el nombre renombra también, en segundo plano, el cliente de correo de la cuenta en Mailway (`PATCH /api/clients/:id`), si lo tiene; un fallo no deshace nada y se audita (`mailway_client_rename_failed`) `tags` (hasta 10 etiquetas de 30 caracteres; la lista entera sustituye a la anterior y `[]` las quita) se guarda sin repetidas aunque cambien las mayúsculas o las tildes; el propietario nunca las ve. **Sin facturación**: `billingExempt` (cuentas propias o personales) deja de generar facturas automáticas (ciclo, renovaciones de dominio y avisos de renovación), incluidos los periodos pasados, sin tocar plan, límites ni servicios; al quitarlo se factura desde ese día (un periodo ya facturado por delante se respeta) y el tramo eximido queda en «Periodos sin facturar». Aceptar un presupuesto con cuotas en una cuenta así avisa a la administración. Los dominios con cuota siguen pidiendo una factura pagada para renovarse |
| POST | `/workspaces/:id/overdue-notice/confirm` | admin (sesión) | Confirma que el cliente está avisado del impago por otra vía cuando su correo devolvió el aviso o es uno de los buzones suspendidos (`overdue_notice_issue` en la cuenta: `devuelto`, `buzon_cerrado` o `null`). `409 nothing_to_confirm` si no hay nada que confirmar |
| PUT | `/workspaces/:id/offers` | admin (sesión) | Anota que el cliente ha pedido dejar de recibir ofertas de otros servicios, o volver a recibirlas: `{ rejected, request }`, donde `request` dice cuándo y cómo lo pidió (queda en la auditoría). El estado se lee en `offers` de la cuenta ([PRESUPUESTOS.md](PRESUPUESTOS.md)) |
| DELETE | `/workspaces/:id` | admin | elimina la cuenta y sus sub-usuarios; sus proyectos quedan sin asignar. En segundo plano suelta en Mailway la referencia `skyway:workspace:<id>` de su cliente de correo, solo si todavía la lleva (el cliente y sus buzones siguen en Mailway) |
| PATCH | `/workspaces/:id/modules` | manage | el propietario **acota** (desactiva) módulos concedidos (`{disabled}`) |
| POST | `/workspaces/:id/consumption/preview` | admin | vista previa del reparto de límites si la cuenta pasara al modo, cuota, techo o plan indicados (`{consumptionMode?, cpuCeiling?, memoryCeilingMb?, cpuCores?, memoryMb?, planId?}`): `{consumption, reparto, error, requiereForzar}`. No cambia nada ([CONSUMO-CUENTAS.md](CONSUMO-CUENTAS.md) §6) |
| GET | `/workspaces/:id/usage?days=` | manage | uso agregado (núcleo·h, GB·h, picos) del periodo. Núcleo·h: 1 núcleo al 100 % durante 1 hora; se mide por el tiempo real de CPU (un servicio que corre 10 minutos a 1 núcleo son 0,17) |
| GET | `/workspaces/:id/usage/now` | manage | uso real de este momento: `{available, cpuCores, memoryMb, running}` (suma de los contenedores en marcha). Es otra cosa que lo reservado (`allocation`, la suma de límites) |
| GET | `/workspaces/:id/usage/series?days=` | manage | serie temporal de uso por cubos (para gráficas) + top de proyectos por consumo |
| POST | `/workspaces/:id/members` | manage (session) | crea un sub-usuario del workspace (el propietario solo crea miembros) |
| PATCH | `/workspaces/:id/members/:userId` | manage | cambia rol/proyectos/contraseña de un sub-usuario; el rol y la contraseña, solo con la sesión del navegador |
| DELETE | `/workspaces/:id/members/:userId` | manage | elimina un sub-usuario del workspace |
| POST | `/workspaces/:id/members/:userId/password-link` | manage | envía por correo al miembro un enlace de restablecimiento → `{ok, sent}` (`sent: false` sin correo configurado); 5 por persona y hora (`429 rate_limited`); `404 member_not_found` (otra cuenta o administrador), `403 forbidden` (un propietario no gestiona a otro), `409 panel_url_missing` |
| GET | `/workspaces/:id/services` | manage | «qué tiene» la cuenta (§6.4): `account`, `quota`, `usage`, `subscriptions`, `mrrCents`, `currency`, `mail`, `ai` (precio de venta), `openQuotes` y `pendingJobs`; un propietario no ve presupuestos en borrador |
| GET | `/workspaces/:id/legal` | admin | contrato de encargo y condiciones de dominios aceptados, con su prueba (versión, URL, fecha, IP, navegador, vía y presupuesto); de una cuenta suprimida, solo con la sesión del navegador; ver `docs/AREA-CLIENTES.md`, «Contrato de encargo» |
| GET | `/documentos` | admin | archivo de documentos y aceptaciones en línea: `q`, `tipo`, `estado`, `workspaceId`, `internos`, `desde`, `hasta`, `orden`, `sentido`, `pagina`, `porPagina` ([docs/DOCUMENTOS.md](DOCUMENTOS.md)) |
| GET | `/documentos/tipos` | admin | tipos, plantillas con sus campos (`alDia`: sus cláusulas son las de la última lectura de la web), casos y calidades del firmante |
| POST | `/documentos/generar` · `/documentos/subir` | admin + sesión | crear un borrador de una plantilla o subir un PDF |
| GET · PATCH · DELETE | `/documentos/:id` | admin (+ sesión para cambiar) | ficha con firmas y hechos; notas, `conservar` y `finUso` (autorización retirada o sin uso); eliminar (solo un borrador) |
| GET | `/documentos/:id/ficheros/:clase` | admin | descargar el PDF; queda registrado |
| POST | `/documentos/:id/enviar` · `/avisar` · `/anular` · `/archivar` · `/firmado` · `/revisar` | admin + sesión | firmar por Nubimio y enviar, avisar por correo, anular, archivar, guardar uno firmado fuera, revisar lo que sube el cliente |
| GET · PUT | `/workspaces/:id/documentos` · `/workspaces/:id/casos` | admin (+ sesión para cambiar) | documentos necesarios de la cuenta y los casos que los deciden |
| GET | `/workspaces/:id/timeline?limit=&before=` | manage | actividad de la cuenta (§6.7): `{ items: [{ id, ts, category, title, detail, actor, internal, link? }], nextBefore }`; `limit` 1 a 100 (30 por defecto), `before` es el cursor de `nextBefore`; la administración lo ve todo y el propietario solo lo de la lista blanca; `400 validation`, `404 workspace_not_found` |
| PUT | `/workspaces/:id/server` | admin | `{serverId}` (id de un servidor o `null`; `null` y `srv_local` dejan la cuenta en «Este servidor») → `{ok, serverId}`; `404 workspace_not_found`, `404 server_not_found`, `400 validation` |
| GET | `/workspaces/:id/mail` | manage | correo de la cuenta (§6.6): `{ enabled: false }` o `{ enabled: true, panelUrl, webmailUrl, plan, canManage, domains, mailboxes, aliases, limits, usage }`; `502 mail_unavailable` |
| POST | `/workspaces/:id/mail/enable` | admin | `{planId?}`: crea (o reutiliza) el cliente de correo de la cuenta → `{ok, clientId, created, mail}`; `409 mail_not_configured` |
| GET | `/workspaces/:id/mail/activity?limit=` | admin | últimas anotaciones del cliente en Mailway (1 a 200, 50 por defecto) → `{entries: [{id, ts, action, label, actor, detail}]}` (`label`: el nombre de la acción que envía Mailway, o `null`); `404 mail_not_enabled` |
| POST | `/workspaces/:id/mail/mailboxes` | manage (session) | `{domainId, localPart, displayName?, quotaMb?}` → `201 {mailbox, password}` (la contraseña, una sola vez); `404 domain_not_found`, `409 mail_limit`/`mail_exists`/`mail_reserved`/`mail_domain_not_ready` |
| POST | `/workspaces/:id/mail/mailboxes/:mailboxId/password` | manage (session) | genera una contraseña nueva → `{password}` (una sola vez); `404 mailbox_not_found` |
| POST | `/workspaces/:id/mail/mailboxes/:mailboxId/suspend` · `…/activate` | manage | → `{mailbox}` |
| POST | `/workspaces/:id/mail/mailboxes/:mailboxId/setup-link` | manage (session) | enlace de configuración del titular → `{url, expiresAt}` |
| DELETE | `/workspaces/:id/mail/mailboxes/:mailboxId` | manage | `{confirm}` con la dirección completa → `{ok}`; `400 confirm_mismatch`, `409 mail_in_use` |
| POST | `/workspaces/:id/mail/aliases` | manage | `{domainId, localPart, destinations[1..20]}` → `201 {alias}` |
| DELETE | `/workspaces/:id/mail/aliases/:aliasId` | manage | → `{ok}`; `404 alias_not_found` |

Las rutas de correo que escriben (buzones y alias), para un propietario, dependen de `selfService.mail`
(`403 self_service_disabled`); la administración no está sujeta. Errores de correo
con el contrato `{error, code}` de §6.6.
| GET | `/plans` | admin | lista de planes (con nº de cuentas que lo usan) |
| POST | `/plans` | admin | crea un plan (usos incluidos + precio + `discount_pct` opcional) |
| PATCH | `/plans/:id` | admin | edita un plan (409 al cambiar la moneda de uno contratado) |
| DELETE | `/plans/:id` | admin | borra un plan (bloqueado si alguna cuenta lo usa) |
| GET | `/workspaces/:id/invoices` | manage | facturas de la cuenta (con `due_at`, el vencimiento congelado; `emailed_at`, el último envío por correo al cliente que salió bien, o `null`; y `quote`, `{id, number}` del presupuesto del que nace, o `null`) + datos del emisor (perfil fiscal), del cliente y si Stripe está activo |
| POST | `/workspaces/:id/invoices/generate` | admin | genera la factura del ciclo (plan + uso) con el IVA del perfil. 409 si la cuenta está «Sin facturación» o el periodo se dejó sin facturar |
| POST | `/workspaces/:id/invoices` | admin | crea un borrador a medida (`{lines[], periodStart?, periodEnd?, taxRate?, irpfRate?, vatRegime?, operationDate?, notes?}`); cada línea admite su propio `taxRate`. Sin periodo es una factura **puntual** (fecha de hoy; no mueve el ancla ni cuenta como la factura del ciclo); con periodo, 400 si `periodEnd ≤ periodStart` |
| PATCH | `/invoices/:id` | admin | edita el borrador o transiciona el estado. **El contenido fiscal solo es editable en borrador**; una factura emitida es inmutable (409). Al emitir (`issued`/`paid`) congela emisor y destinatario, asigna nº de serie del ejercicio y bloquea (`locked`). Transiciones válidas: `draft→issued→paid`, `→void`; nunca vuelve a borrador. Anular una factura con rectificativa viva → 409 (sería un doble abono). Anular una de un trimestre ya terminado → 409 `closed_quarter`: puede estar declarada, y se corrige con una rectificativa. Al pasar a `paid` admite `paidAt` (ms): la fecha real del cobro, para registrar hoy una transferencia que llegó otro día; ni futura ni anterior a la emisión (400), y 409 si no es un paso a cobrada. Sin ella, hoy. Con la factura rectificada, `paidCents` dice qué importe se cobró (§6.13, «Cobro a mano»). |
| DELETE | `/invoices/:id` | admin | **solo borradores**; una factura emitida se conserva (409): debe anularse o rectificarse, nunca borrarse. Un borrador del ciclo (`cycle_draft`) se vuelve a calcular salvo con `?periodo=no_facturar&motivo=mes_regalo\|no_prestado\|error\|personal`, que deja ese periodo sin facturar y anota quién, cuándo, la base y el motivo (no quita el IVA de un servicio prestado y ya exigible). Los pagos sueltos quedan pendientes |
| DELETE | `/workspaces/:id/skipped-periods/:start` | admin | deshace lo anterior: el ciclo vuelve a calcular el borrador. Responde `warning` si el trimestre del periodo ya ha terminado. La lista está en `skipped` de `GET /workspaces/:id/invoices` |
| POST | `/invoices/:id/rectify` | admin | crea una **factura rectificativa** (borrador, serie REC) que corrige una emitida (`{reason, cause?, lines?, operationDate?}`; `cause` es la del libro registro: `R1` devolución, baja o descuento, por defecto; `R3` impagada; `R4` error en los datos); sin `lines` es anulación total, con `lines` correctas factura la diferencia; enlaza por `rectifies_invoice_id`. Una factura admite varias: cada una revierte lo que dejó la anterior, que tiene que estar emitida (409 si sigue en borrador), y 409 si ya está abonada por completo |
| POST | `/invoices/:id/stripe-link` | admin | emite la factura (alta antes del cobro) y crea/reutiliza el enlace de pago Stripe; 400 si el total es ≤ 0 (antes de emitir), 409 si ya se está generando; el enlace guardado se renueva solo si Stripe lo da por caducado (`reused: true` solo si sigue abierto); si Stripe la da por cerrada y cobrada, concilia el cobro como el webhook y responde 400 «ya está pagada»; cerrada con el cobro en curso, 409 sin crear otra. Con URL pública del Área de clientes, la vuelta es su `/clientes/facturas` (nunca el panel). La misma lógica (`enlaceStripeFactura`) la usa el Área de clientes (§6.3), que no emite borradores y crea sesiones solo con tarjeta |
| POST | `/invoices/:id/withdrawn-payment` | admin (sesión) | el banco ha devuelto al cliente el dinero de una factura pagada (`{reason: 'reclamacion'\|'transferencia_devuelta', amountCents, withdrawnOn: 'AAAA-MM-DD'}`): vuelve a estar pendiente con siete días de plazo (ver «Cobro retirado»). 409 si no está pagada (`invoice_not_paid`), es una rectificativa (`not_applicable`), se cobró de otra forma (`payment_method_mismatch`) o el importe no es el cobro entero (`amount_mismatch`); 400 con una fecha futura o anterior al cobro. Repetir la misma petición no hace nada más. Ni un token de API ni la clave de gestión la abren |

**Motor de factura conforme (RD 1619/2012).** El total se recomputa siempre en
servidor: la cuota de IVA se agrupa por tipo y se redondea **una vez por base de
tipo** (`tax_breakdown`), no por línea; el IRPF se retiene sobre la base
imponible; `total = base + IVA − retención`. La numeración es correlativa por
serie y ejercicio (`invoice_series`), asignada atómicamente al emitir. Una factura
emitida es **inmutable** y se **conserva** (no se borra ni se puede borrar su
cuenta si tiene facturas). El catálogo multimodular (productos web/IA/hosting/BBDD,
suscripciones y uso medido) está descrito en §7.2.2.

**Rectificativas y regímenes especiales (art. 15 RD 1619/2012).** Una factura
emitida solo se corrige emitiendo una **rectificativa** (`invoice_type =
'rectificativa'`, serie **REC** propia): revierte la original y aplica —si se
indican— las líneas correctas, de modo que el neto es la corrección (rectificación
por diferencias); sin líneas correctas, anula la original por completo. Queda
enlazada por `rectifies_invoice_id`, guarda el `rectify_reason` y una mención legal
con la factura rectificada; la original permanece intacta. Los **regímenes de IVA**
(`vat_regime`) aplican la mención legal obligatoria y ponen el IVA a cero cuando
corresponde: exención por exportación (art. 21) o entrega intracomunitaria
(art. 25), inversión del sujeto pasivo (art. 84), recargo de equivalencia, no
sujeción y otras exenciones. Reservado: la estructura Verifactu (cadena de hash,
QR, registros de alta/anulación y remisión a la AEAT — obligatoria desde el 6-10-2028,
RDL 43/2026).

**Cobro retirado** (`cobroretirado.ts`, tabla `cobros_retirados`). Cuando el banco
devuelve al cliente lo que pagó (reclamación de tarjeta perdida o transferencia
devuelta) y el servicio se ha prestado, la factura no cambia: conserva su número, su
contenido y el vencimiento de su PDF, y vuelve a estar pendiente. Emitir otra
declararía el IVA dos veces. Lo registra una persona en Contabilidad → Facturas →
«Registrar cobro retirado»; el aviso de Stripe («Reclamación perdida») solo lo pide, y
queda resuelto al registrarlo.
- Se debe otra vez lo que se cobró: las rectificativas saldadas con la factura vuelven
  a descontar de ella. El plazo nuevo son siete días y después sigue la regla de impago.
- El primer cobro y su devolución quedan en el historial de la cuenta (también en el
  Área de clientes) y en el cuadre de Stripe, con su comisión.
- La sesión de Stripe devuelta no vuelve a pagar la factura aunque Stripe repita su
  aviso: hace falta un pago nuevo, con tarjeta o por transferencia. La transferencia
  devuelta tampoco cuenta: ni paga la factura si Qonto la entrega tarde ni hace que
  el pago nuevo parezca un cobro duplicado (`transferencias.ts`).
- El presupuesto sigue cobrado y sus servicios no se inician otra vez, pero su página
  vuelve a pedir el pago.
- Solo admite el cobro entero. Uno retirado en parte se anota en el cierre del mes.
- Al enviar la factura al cliente, el correo lleva el texto de Legal: qué ha pasado, el
  pago por transferencia, qué hacer si no está de acuerdo y las fechas de suspensión y
  de fin de contrato, solo si ese impago suspende algo (`plazosDeImpago`). Si contesta
  que no está de acuerdo, se marca la cuenta como exenta hasta resolverlo.

### 7.2.1 Contabilidad de la empresa y facturación (nosotros como emisor)
Perfil fiscal, resumen contable y cobros con Stripe. **Solo admin.** Las claves
secretas de Stripe se guardan en `settings` y nunca se devuelven (se exponen como
booleanos, igual que el token de GitHub).

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/billing/profile` | admin | perfil fiscal del emisor (IVA/IRPF por defecto, modo Verifactu) + estado de Stripe (claves como booleanos y `secretKeyMode`: `test`, `live`, `unknown` o null, según el prefijo) |
| PUT | `/billing/profile` | admin | actualiza el perfil fiscal (incl. `defaultIrpfRate`, `sifMode`, `paymentTermsDays`); es parcial: solo cambia lo que se envía. Las claves de Stripe se guardan solo si se envían (`''` las borra). La cuenta bancaria, Stripe y el correo saliente solo se cambian con la sesión del navegador: con un token `sky_` responde `403 session_required` (y con la clave de gestión, `gestion_session_required`). Cada cambio queda en la auditoría y avisa (`cobro_destino`). Vaciar `smtpHost` desactiva `emailOnIssue` y `emailOnOverdue` únicamente si no queda otro correo saliente (`mailReady()`) |
| GET·PUT | `/billing/automation` | admin | automatización: `autoGenerate` (generar el borrador del ciclo), `autoIssue` (emitirlo automáticamente; opt-in, off por defecto), `emailOnIssue` (enviar la factura al cliente al emitirla), `emailOnOverdue` (avisar al cliente por correo en cada etapa de impago; opt-in, off por defecto), `emailOnRenewal` (recordar al cliente por correo, 30 y 7 días antes, cada renovación anual; opt-in, off por defecto), `emailOnPaid` (confirmar al cliente por correo cada pago recibido, con su factura; opt-in, off por defecto), `emailOnMailboxFull` (avisar al cliente de un buzón al 80 % y al 95 %; opt-in, off por defecto) y umbrales de morosidad (`dunningGraceDays` ≤ `dunningCancelDays`). El `PUT` es parcial. Activar `emailOnIssue`, `emailOnOverdue`, `emailOnRenewal`, `emailOnPaid` o `emailOnMailboxFull` sin correo saliente (`mailReady()`: Mailway o SMTP) da 400; la comprobación solo se hace al activarlos, así que el resto de ajustes se guarda aunque no haya correo |
| GET | `/accounting/summary?months=` | admin | `totals` en la moneda principal (facturado/cobrado/pendiente/borrador/anulado, más `draftCount`, `pendingCount`, `overdue`, `overdueCount`, `refund`, `refundCount` y lo facturado y cobrado en el mes en curso: `monthInvoiced`, `monthPaid`), `monthStart`, serie mensual de ingresos y `byClient` completo, sin recorte (`invoiced`, `paid`, `pending`, `overdue`, `count` por cliente y moneda) |
| GET | `/accounting/invoices?status=` | admin | todas las facturas de todos los clientes (nº, tipo, NIF, base, IVA, IRPF), cada una con `client_name` (el nombre del cliente guardado en la factura: lo que queda si la cuenta ya no existe), `created_at`, `effective_due_at` (el vencimiento guardado al emitir o, si falta, emisión + plazo de pago), `pending_cents` (lo que queda por cobrar tras sus rectificativas), `overdue` (emitida, con saldo por cobrar y fuera de plazo), `emailed_at` (último envío al cliente, o `null`) y `quote_id` y `quote_number` (el presupuesto del que nace, o `null`) |
| GET | `/accounting/export.csv` | admin | libro registro de facturas emitidas en CSV (nº, tipo, NIF receptor, base, IVA, IRPF, total; guardas anti-inyección de fórmulas) |
| GET | `/accounting/libros?year=&q=` | admin (y clave de gestión) | libros registro desde el 1 de enero hasta el final del trimestre `q`: `emitidas` y `recibidas` (`filas`, `total` y `trimestres`, con `baseCents`, `ivaCents`, `retencionCents` y `totalCents`), `actividad` y `comprobaciones` (`clave`, `detalle`, `factura` o `gasto`) |
| GET | `/accounting/libros.xlsx?year=&q=` | admin (y clave de gestión) | los mismos libros en el Excel oficial. Audita `accounting_books_exported` sin datos personales |
| GET·PUT | `/accounting/actividad` | admin (cambiarla, solo con la sesión del navegador) | actividad de cada asiento: `codigo` (`A` a `D`), `tipo` y `epigrafe` |
| GET | `/accounting/plazos?year=` | admin (y clave de gestión) | calendario fiscal: los plazos que terminan ese año y se aplican, y `regimenIva` |
| POST | `/accounting/plazos/:id/presentado` | admin (y clave de gestión) | `{ presentado }`: quita el aviso y guarda fecha y persona; con `false` se deshace |
| PUT | `/accounting/plazos/:id` | admin + sesión del navegador | `{ desde?, hasta?, domiciliarHasta?, estadoFecha?, nota? }` |
| PUT | `/accounting/regimen-iva` | admin + sesión del navegador | `{ regimen }`: `trimestral` (por defecto) o `anual` |
| GET | `/accounting/stripe?year=&month=` | admin (y clave de gestión) | cuadre de los cobros de Stripe del mes o del año: por cobro, bruto, comisión, neto, disponible e ingreso al banco (`payout`), y totales por moneda. Se rellena solo: al cobrar se pide a Stripe la balance transaction del cargo (en segundo plano, con repaso cada 15 min hasta 20 intentos) y `payout.paid` asigna el ingreso; `payout.failed` lanza una alerta crítica. Solo lee de Stripe (`stripecuadre.ts`, tabla `stripe_cobros`). En el endpoint de Stripe hay que añadir `payout.paid` y `payout.failed`. Un cobro que el banco devolvió lleva `withdrawnAt` y suma en `retirado`, sin descontarse del bruto |
| GET | `/accounting/gastos` | admin (y clave de gestión) | gastos y facturas recibidas: `desde`, `hasta` (AAAA-MM-DD, incluidos), `categoria`, `workspaceId`, `sinPdf=1`, `q`, `orden` (`fecha`, `proveedor`, `categoria`, `base` o `total`), `sentido` (`asc` o `desc`), `pagina`, `porPagina`. Devuelve `gastos`, el `orden` y el `sentido` aplicados, `totales` del filtro entero (`baseCents`, `cuotaIvaCents`, `retencionCents`, `totalCents`, `sinPdf`), `porCategoria`, `porRetencion` (lo retenido por clase: con las fechas de un trimestre, lo que se ingresa en los modelos 111 y 115) y las listas `categorias`, `clases` y `retenciones`. `totalCents` es lo que se paga: base más IVA menos retención |
| POST | `/accounting/gastos` | admin (y clave de gestión) | apunta un gasto, siempre en euros: `fecha`, `proveedor`, `nif`, `pais`, `numeroFactura`, `concepto`, `categoria`, `baseCents`, `tipoIva`, `cuotaIvaCents`, `clase` (`interior`, `inversion_sujeto_pasivo`, `exenta`, `no_deducible`), `deduciblePct`, `retencionPct`, `retencionCents` y `retencionClase` (`profesional` o `alquiler`; las tres o ninguna, sobre la base y sin reducir el gasto), `workspaceId`, `periodicidad` y `pdf` (`{ nombre, contenido }` en base64, 10 MB, opcional). Comprueba el NIF español, que la cuota y la retención cuadren con la base y su tipo (margen de 0,50 €) y que la factura no esté ya apuntada (409 `duplicate`). Una fecha de un año cerrado da 409 `year_closed`: el año se cierra el 1 de febrero siguiente |
| GET | `/accounting/gastos/:id` · `/accounting/gastos/:id/pdf` | admin (y clave de gestión) | ficha y descarga del justificante, siempre como adjunto; la descarga queda registrada |
| POST | `/accounting/gastos/:id/pdf` | admin (y clave de gestión) | `{ nombre, contenido }`: añade el justificante que faltaba. Uno ya guardado no se cambia (409 `pdf_exists`) |
| POST | `/accounting/gastos/:id/anular` | admin (y clave de gestión) | `{ motivo }`: otra fila con los importes en negativo. Lleva la fecha del gasto si es del mes en curso y, si no, la de hoy. Un gasto no se edita ni se borra (lo impiden dos disparadores) |
| GET | `/accounting/gastos.csv` | admin (y clave de gestión) | libro de gastos en CSV, con los filtros de la lista |
| POST | `/accounting/gastos/importar` | admin (y clave de gestión) | `{ csv }`: la hoja de Finanzas (`gastos-AAAA.csv`), en euros con punto decimal; las columnas `retencion_pct`, `retencion` y `retencion_clase` son opcionales. Entran todas las filas o ninguna, y el error dice cuál falla |
| GET | `/billing/qonto` | admin | estado de la conexión con Qonto (§6.13): identificador, `hasSecretKey`, organización, IBAN de la cuenta y si difiere del de las facturas, aviso activo y su URL, última lectura, último error y los 20 últimos ingresos con su resultado. Nunca devuelve la clave ni el secreto del aviso |
| PUT | `/billing/qonto` | admin + sesión del navegador | `{ login, secretKey? }`: prueba la conexión, elige la cuenta del IBAN de las facturas y la guarda (sin `secretKey` conserva la anterior). 502 `code: qonto` si Qonto no la acepta |
| DELETE | `/billing/qonto` | admin + sesión del navegador | quita la conexión y, si puede, el aviso en Qonto |
| POST | `/billing/qonto/aviso` | admin + sesión del navegador | da de alta (o renueva) el aviso `v1/transactions` en Qonto hacia `/api/webhooks/qonto`, con un secreto nuevo; exige la URL pública https de Skyway |
| POST | `/billing/qonto/leer` | admin (sesión o token, nunca `skg_`), 6 cada 10 min | lee los ingresos ahora, sin esperar a la vuelta de 10 minutos |

**Pantalla (`/accounting`, `web/src/pages/Accounting.tsx` y
`web/src/components/contabilidad/`).** Seis pestañas con URL propia
(`/accounting?tab=…`; sin `tab`, «Resumen»):

| Pestaña | `tab` | Contenido | Parámetros y anclas |
| --- | --- | --- | --- |
| Resumen | — | «Para hacer» (facturas vencidas, borradores por emitir y lo que falta por configurar, cada tarea con su enlace), lo facturado y cobrado en el mes, pendiente, vencido y borradores, ingresos por mes y lo que hace Skyway de forma automática | — |
| Facturas | `facturas` | todas las facturas, con búsqueda por número, cliente o NIF, filtro por estado y, en cada fila, emitir, marcar como pagada (con la forma de cobro), PDF, enviar por correo, crear enlace de pago y abrirla en su cuenta | `estado` (`draft`, `issued`, `overdue`, `paid`, `void`), `q` |
| Cobros | `cobros` | pendiente de cobro, vencido y dentro de plazo, y las facturas por cobrar ordenadas por vencimiento | `ver=vencidas` |
| Clientes | `clientes` | facturado, cobrado, pendiente y vencido por cliente | — |
| IA | `ia` | gateway de IA, beneficio por modelo y proveedores, fuera del día a día | `#gateway`, `#margen`, `#proveedores` |
| Ajustes | `ajustes` | datos de la empresa, numeración e impuestos, cobro por transferencia, Stripe, facturación automática, vencimiento e impago y servidor SMTP; cada sección se guarda por separado | `#empresa`, `#impuestos`, `#banco`, `#qonto`, `#stripe`, `#automatizacion`, `#impago`, `#correo` |

Un ancla sin `tab` abre su pestaña (`/accounting#correo` lleva a Ajustes →
«Servidor SMTP»; también valen `#smtp`, `#correo-saliente`, `#iban`, `#banco`,
`#gateway-ia`…), de modo que los enlaces antiguos a `/accounting` siguen
funcionando. La tabla de anclas está en `contabilidad.ts` (`destinoAncla`), junto
con el resto de la lógica sin React (estado visible de cada factura, filtros,
orden de los cobros, «Para hacer» y validación del IBAN), que cubre
`web/test/contabilidad.test.ts`. Ver, editar, rectificar y anular una factura
siguen en la ficha de su cuenta (Facturación).

**«Ajustes» y «Área de clientes», en pestañas.** «Ajustes» (`/settings`) tiene «Dominios»,
«Correo y avisos», «GitHub y claves», «Copias» y «Servidor»; «Área de clientes» (`/client-area`),
«General», «Claves», «Correos», «Contratos» y «Presupuestos». Un enlace nombra la sección
(`/settings#correo`, `/client-area#buzones`) y su pestaña sale de la tabla de
`web/src/components/ajustes/pestanas.ts`; `?tab=` abre una pestaña entera. Una sección nueva se
apunta en esa tabla. Una pestaña abierta no se desmonta al pasar a otra: lo escrito sin guardar sigue
ahí, su pestaña lleva un punto (`useSinGuardar`, que llama cada formulario con su botón de guardar) y
sus ventanas se retiran con ella; lo comprueba `scripts/pantallas/pestanas.mjs`. Un mensaje que envía a
un ajuste lo nombra por su título («Ajustes → Canal de avisos») y, si es de un servicio, «Ajustes del
servicio → Recursos»: lo comprueba `web/test/enlaces-internos.test.ts`.

**Libros registro** (`librosregistro.ts`). Un Excel con las hojas
`EXPEDIDAS_INGRESOS` y `RECIBIDAS_GASTOS` de la plantilla oficial de 2026, para
importarlo en los modelos 303 y 130. Siempre va desde el 1 de enero: la Agencia no
admite un trimestre suelto. Los días son los de Madrid; el trimestre de una factura
emitida sale de la operación (o de la expedición) y el de una recibida, del día en
que se apunta. Si el cobro llega un día antes que la factura, la operación es la del
cobro (`cobroAnterior`, art. 75.Dos de la Ley del IVA). Una rectificativa va al trimestre en que se emite, nunca al de la
factura que corrige (art. 89.cinco de la Ley del IVA); la columna «Fecha Operación»
conserva la de la original. Una fila por tipo de IVA; la retención, solo en la primera. No
entran borradores, anuladas ni facturas en otra moneda. Un gasto y su anulación en
el mismo trimestre se quitan los dos. En la inversión del sujeto pasivo, el 21 % se
calcula al escribir el libro. La cuota de autónomos va como justificante contable
(`F6`): el servicio de validación de la Agencia reserva `SF` para el ajuste de la
prorrata. Las comprobaciones no impiden descargar. Si cambias una columna, comprueba
un libro con datos inventados en el
[servicio de validación](https://www2.agenciatributaria.gob.es/wlpl/PACM-SERV/validarLLRs.html);
nunca con datos reales ni desde el servidor.

**Calendario fiscal** (`plazosfiscales.ts`). Skyway avisa; no presenta ni paga nada.
Cada plazo tiene una condición que se comprueba al leer (régimen de IVA, gastos con
retención, operaciones con otro país de la Unión, más de 3.005,06 € con un tercero).
Los avisos entran en «Pendiente» a 15, 7 y 2 días del límite (el de domiciliar, si
existe) y siguen hasta marcar el plazo como presentado. Cada escalón es un aviso
nuevo. Las fechas de `PLAZOS_SEMBRADOS` se añaden en cada arranque sin pisar las
cambiadas a mano; las de un año nuevo se añaden ahí. En diciembre se avisa si las del
año siguiente faltan o son provisionales.

### 7.2.2 Catálogo multimodular, suscripciones y uso
Facturación de servicios (web, correo, dominios, IA, aplicaciones, alojamiento,
bases de datos, soporte, a medida) con distintos modelos de precio. El catálogo lo
gestiona el admin; las suscripciones y cargos se contratan por cuenta y se
ensamblan en el borrador del ciclo (`/invoices/generate`).

**Un servicio, varios productos.** Un producto tiene una sola forma de cobro: un
servicio con pago único y cuota son dos productos. `service_group` guarda el nombre
del servicio que comparten («Solo correo Negocio») y con él se enseñan juntos en el
catálogo, en los desplegables de los presupuestos y de la cuenta y en el Área de
clientes. Null = el producto es un servicio por sí mismo. Solo sirve para mostrar y
ordenar: no cambia lo que se cobra ni lo que se activa. Una cuota aceptada en otras
condiciones (otro IVA, otra moneda) nace de un producto a medida que conserva el tipo
y el servicio del original.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/products` | auth | catálogo de productos (con sus tramos y si están en uso) |
| POST | `/products` | admin | crea un producto (`{name, category, serviceGroup?, billingModel, priceCents, meter?, tierMode?, tiers?, taxRate?, …}`; `serviceGroup`, hasta 80 caracteres, vacío o null = ninguno; `service_group` en la respuesta); `metered`/`tiered` exigen `meter` (400), también al editar |
| PATCH | `/products/:id` | admin | edita un producto y sus tramos; `POST` y `PATCH` aceptan además `provision` (qué activa al contratarse, §6.4: `{kind: 'none'}`, `{kind: 'hosting_plan', planId}`, `{kind: 'resources', cpuCores?, memoryMb?, diskMb?, projects?, services?, members?}`, `{kind: 'mail', mailPlanId?}` o `{kind: 'ai', budgetCentsMonth?}`) y `portalOffer` (se ofrece en el Área de clientes); un producto `metered` o `tiered` no admite ninguno de los dos (400 `validation`). La respuesta añade `provision` y `portal_offer`. `firstChargeMonths` (0–60, `first_charge_months` en la respuesta) aplaza la primera cuota de un producto `subscription` (ver PRESUPUESTOS, «Cuota con la primera aplazada»); en otro modelo, 400 `validation`, y un producto que deja de ser de cuota lo pierde. `mailboxes` (0–1000) y `extraMailboxProductId` (`extra_mailbox_product_id` en la respuesta) son los buzones que da cada unidad de una cuota y el producto con el que se contrata uno más (§6.6): solo en `subscription`, y el adicional tiene que estar a la venta con cuota anual, sin primera aplazada y dar un buzón; si no, 400 `validation`. `{archived: false}` **recupera** un producto archivado y lo vuelve a poner a la venta (`archived: true` se rechaza: archivar lo decide `DELETE`). |
| DELETE | `/products/:id` | admin | borra el producto; si está contratado se **archiva** (conserva el histórico) |
| GET | `/workspaces/:id/subscriptions` | manage | suscripciones y cargos pendientes de la cuenta, con el tipo (`category`) y el servicio (`service_group`) de su producto |
| POST | `/workspaces/:id/subscriptions` | admin | suscribe la cuenta a un producto recurrente/por uso (`{productId, qty?, unitCents?, firstChargeMonths?}`; sin `firstChargeMonths` se aplican los meses del producto, y la suscripción nace con `started_at` en la fecha de la primera cuota); **rechaza los de pago único** (`flat_one_off`), que se añaden como cargo |
| POST | `/workspaces/:id/dominios-trasladados` | admin | añade un dominio ya trasladado a Nubimio y su cuota anual (`{dominio, unitCents?}`; 0 = incluido en un plan). Solo lee el registrador. 409 con `sin_contrato`, `sin_producto`, `moneda`, `dominio_existente`, `no_trasladado`, `traslado_en_curso`, `caducidad_proxima`, `sin_renovar` (ya pagó el año y el registrador no lo ha renovado) o `cuotas_sin_cuadrar`; 502 `registrador_*` si no contesta |
| PATCH | `/subscriptions/:subId` | admin | cambia cantidad/precio/estado (pausar, cancelar). La que cobra el exceso de una cuenta `ampliable` con el techo sobre la cuota no se pausa, cancela ni elimina (409 `overage_product_required`) |
| DELETE | `/subscriptions/:subId` | admin | elimina la suscripción |
| GET | `/workspaces/:id/minutos` | admin | minutos de cambios y soporte por mes (`incluidos`, `gastados`, `sinCobro`, `deMas`, `tramosPorCobrar`), precio del tramo y anotaciones |
| POST | `/workspaces/:id/minutos` | admin | anota minutos (`{concepto: cambio\|soporte, minutos, referencia, quien?, motivo?: fallo\|duda, detalle?, dia?}`); repetir la `referencia` no suma dos veces |
| DELETE | `/workspaces/:id/minutos/:apunte` | admin | elimina una anotación; `409 minutes_charged` si su mes tiene un cargo |
| POST | `/workspaces/:id/minutos/cargo` | admin | pasa a un cargo pendiente los tramos por cobrar de un mes (`{mes, precioAvisado: true}`) |
| POST | `/workspaces/:id/charges` | admin | añade un pago único al próximo ciclo (`{label?, qty?, unitCents?, taxRate?, productId?}`); con `productId` de catálogo autocompleta concepto, precio e IVA (una sola vez, no recurrente) |
| DELETE | `/charges/:chargeId` | admin | cancela un cargo puntual pendiente |
| POST | `/usage` | +access | ingesta idempotente de consumo IA/lógico (`{idempotencyKey, subjectType, subjectId, meter, quantity, ts?}`); exige acceso al workspace del sujeto |

**Medición y generación.** Los medidores de infraestructura (`cpu_core_hour`,
`mem_gb_hour`) se derivan de `service_metrics_hourly` y cuentan el consumo real
en el tiempo: **núcleo·h** es 1 núcleo al 100 % durante 1 hora (un servicio que
corre 10 minutos a 1 núcleo son 0,17) y **GB·h**, 1 GB de RAM ocupado durante 1
hora. El monitor acumula por cubo los nanosegundos de CPU entre dos lecturas del
contador de Docker del mismo contenedor y los bytes × segundos de RAM; sin
línea base (primera lectura, contenedor recreado) el intervalo no se cobra. Los
cubos anteriores a 0.46.0 se leen con la fórmula antigua (media × 1 h) y no se
reescriben. Los de exceso (`cpu_core_hour_overage`, `mem_gb_hour_overage`)
cobran, hora a hora, lo que una cuenta `ampliable` consume por encima de la
cuota vigente en esa hora (`workspace_quota_hourly`); en `cerrado` y en
`sin_tope` son siempre cero, y su precio lo pone el operador en el catálogo
([CONSUMO-CUENTAS.md](CONSUMO-CUENTAS.md) §4 y §5). Los lógicos/IA
(`ai_tokens_in`, `ai_tokens_cache_in`, `ai_tokens_out`, `ai_requests`, `ai_bytes`,
`unit`) se ingieren por `/usage` o por el gateway. Al generar el borrador del
ciclo se suman: plan + suscripciones activas (recurrentes fijas, por uso medido y
por tramos graduated/volume) + cargos puntuales pendientes; el IVA se desglosa por
tipo y los cargos se marcan como facturados.

### 7.2.3 Gateway de IA (Gemini, Anthropic y OpenAI) — proxy con medición por cliente
En el panel, «IA de los clientes».

Skyway actúa de **proxy multiplexado** ante Gemini, Anthropic y OpenAI: guarda una
clave del operador por proveedor (en `settings`, nunca expuesta) y emite una clave
`skai_…` por cuenta que abre **solo** el proxy (jamás el panel) y sirve para
todos los proveedores con clave. Los proveedores se tratan igual: lo que distingue a
uno de otro (nombre, host, ajuste de la clave y qué modelos son suyos) está en una
sola tabla (`aiproviders.ts`), y la clave, la tarifa automática, la oferta de
modelos nuevos y el cobro siguen el mismo camino para los tres. Tras cada respuesta lee el uso y lo registra por petición y por
modelo en `ai_usage_hourly`. El corte (impago o manual) es inmediato y
reversible: se hace sobre la clave de Skyway, sin tocar al proveedor.

**Dos vías de cobro, una por petición.** `ai.billingMode` (global) y
`workspaces.ai_billing_mode` (excepción por cuenta) eligen la vía de Gemini:
`catalog` (como antes: medidores `ai_tokens_in`/`ai_tokens_cache_in`/`ai_tokens_out`/`ai_requests`
y productos del catálogo) o `cost_plus` (coste del proveedor del modelo + su margen,
sin tocar el catálogo). **Anthropic y OpenAI se cobran siempre por `cost_plus`.** La vía se
decide antes de reenviar y se congela al medir: lo de `cost_plus` no pasa por los
medidores, y lo de `catalog` no genera líneas por modelo, así que nada se cobra dos
veces. Precio de venta = coste / (1 − margen/100), la misma semántica de margen sobre
la venta que ya usaba `ai_model_prices` («Beneficio por modelo»): un 30 % deja 30 de
cada 100 de venta. Se guardan micro-céntimos por petición y se redondea a céntimos
**una vez por línea** de factura: `generateCycleDraft` añade una línea «IA · <modelo>
(N peticiones)» por modelo y moneda cobrados por `cost_plus` en el ciclo (sin descuento
comercial, para no vender por debajo del coste); regenerar el borrador lee lo medido y
no duplica.

**Medición.** Gemini: `promptTokenCount − cachedContentTokenCount +
toolUsePromptTokenCount` como entrada, la caché aparte y `candidates + thoughts` como
salida. Anthropic: `input_tokens` (sin caché), `cache_read_input_tokens`,
`cache_creation_input_tokens` (con el desglose `ephemeral_5m`/`ephemeral_1h` si viene)
y `output_tokens`; en streaming se combinan `message_start` y `message_delta`
(acumulado); con `usage.iterations` se suman todas las iteraciones, cada una con su
tramo de contexto largo. Un flujo cortado antes del uso final se cobra con lo medido
(la entrada llega en `message_start`) más una estimación de la salida reenviada
(≈ 4 caracteres por token), marcado `estimated`; la ruta compatible con OpenAI hace lo
mismo cuando falta el trozo final con el uso. OpenAI: en Responses, `input_tokens` y
`output_tokens`; en Chat Completions, `prompt_tokens` y `completion_tokens`. En las
dos la entrada total incluye lo leído de caché (`cached_tokens`) y lo escrito
(`cache_write_tokens`, con el desglose `ttl_30m_tokens`/`ttl_12h_tokens` si viene),
que se tarifan aparte y por eso se restan; la escritura de 30 min ocupa la columna
de la escritura corta y la de 12 h, la de la larga. En streaming el uso llega en el
último trozo (Chat Completions, que el gateway pide siempre con
`stream_options.include_usage`) o en `response.completed` (Responses). Como OpenAI
solo dice el uso al final, **su flujo no se corta cuando el cliente se va**: se deja
de reenviar y se lee hasta el final (con el tope de 10 minutos de una petición sin
streaming, que tampoco se interrumpe) para cobrar el uso exacto; cortándolo, la
entrada, el razonamiento y el contexto de una respuesta anterior se cobrarían por
debajo del coste. Los flujos de Gemini y de Anthropic sí se cortan con el cliente,
porque dan el uso por el camino. Si el uso no llega (OpenAI corta o vence el tope) se
registra una estimación marcada `estimated`: la entrada por el tamaño de lo enviado
(con las herramientas y sin el base64 de imágenes y ficheros) y la salida por lo
recibido. Una respuesta que falla sin uso no se cobra, tampoco un error a mitad de un
flujo de Chat Completions. Cada petición es idempotente por su id de respuesta. Un
401 de OpenAI es por la clave del operador y su mensaje trae parte de ella: el
cliente recibe un 502 propio.

**Falla cerrado.** No se reenvía una petición que no se pueda cobrar: en `catalog`,
si la cuenta no está suscrita a los tres medidores de tokens (402); en `cost_plus`, si
el modelo no tiene precio (402). Tampoco lo que cambia el precio sin que el uso lo
refleje (400): en Anthropic, `speed` distinto de `standard`, `fallbacks`,
`inference_geo` distinto de `global`, `service_tier` distinto de `standard_only`,
`container`, `mcp_servers`, herramientas del servidor (solo se admiten las del cliente:
sin `type`, `custom`, `bash_*`, `text_editor_*`, `computer_*`, `memory_*`) y betas fuera
de `ai.anthropicBetas` (por defecto `compact-2026-01-12` y
`thinking-display-updates-2026-08-18`); en Gemini, las herramientas cobradas por
consulta (`googleSearch`, `googleSearchRetrieval`, `urlContext`, `codeExecution`,
`googleMaps`, también por la ruta compatible con OpenAI y `extra_body`); en OpenAI,
`service_tier` distinto de `default` o `auto` (el gateway envía siempre `default`:
sin indicarlo, OpenAI aplica la velocidad del proyecto del operador, que puede ser
otra y con otro precio), el modo en segundo plano (`background`,
`background_options`), `prompt`, `conversation`, `access_programs`, `moderation` y
`storage_routing` en Responses, `web_search_options`, `audio`, `moderation` y
`modalities` que no sea texto en Chat Completions, y las herramientas que ejecuta
OpenAI (búsqueda web, búsqueda en archivos, intérprete de código, generación de
imágenes, MCP, shell con contenedor…). Se admiten las del cliente: `function`,
`custom`, `namespace` con herramientas del cliente dentro, `apply_patch`, `computer`,
`shell` con entorno `local` y `tool_search` con `execution: 'client'` (en Chat
Completions, solo `function` y `custom`). El mismo filtro se aplica a las
herramientas que llegan dentro de la entrada de Responses y no en `tools`
(`additional_tools`, `tool_search_output` y `configuration_update` con `add` o
`replace`; una referencia solo vale si es a una herramienta del cliente). Tampoco
pasan el audio ni el vídeo de entrada (`input_audio`, `input_video_reference`, la
herramienta `video_read`), que OpenAI cuenta con otra regla que el texto. La tarifa
leída es la estándar global: si el proyecto del operador tiene un recargo (residencia
de datos, FedRAMP…), el precio de esos modelos se fija a mano.

**IA por cuenta.** La IA se **activa por cuenta** (`ai_enabled`, solo la
administración; al actualizar se activó en las cuentas que ya tenían claves). Un
propietario solo crea claves si está activada y no puede fijar presupuesto, ritmo ni
modelos (se aplican los valores por defecto de `ai.accountDefaults`). Hay un tope de
claves sin revocar por cuenta (10 por defecto, configurable) y un **presupuesto y un
ritmo de cuenta** (suma de sus claves, también las revocadas) además de los de cada
clave. Todo se comprueba en cada petición, también con las claves ya emitidas.

**Tope total** (`topeia.ts`, `ai.topeTotalCents`, 50 € si no se cambia). Lo máximo que
se gasta al mes natural con las claves del operador, sumando el **coste** de todas las
cuentas, lo incluido en un servicio y la explicación de despliegues (que se apunta con la
cuenta `interno`). No se puede quitar, solo cambiar; `0` detiene la IA. Al alcanzarlo se
rechazan las peticiones de todas las cuentas (402) y se abre una alerta; al 80 % sale en
Pendientes. Las peticiones en marcha terminan y se cuentan, así que el gasto puede
pasarse un poco: conviene poner también un límite en la cuenta de cada proveedor. La IA
interna (§6.9.3) tiene su tope aparte, y su gasto entra en este solo si usa la misma clave.

**Claves de los proveedores.** Se guardan cifradas con la clave que está fuera de la base
de datos, como el resto de secretos de Ajustes (`ajustessecretos.ts`); las guardadas en
claro por una versión anterior se cifran al arrancar.

**Tarifa de Anthropic y de OpenAI.** Se actualizan solas, igual que la de Gemini
(«Autoactualización de la tarifa», más abajo): la página oficial de precios de cada
proveedor y, si no se puede leer, un catálogo interno fechado (`anthropicprices.ts`
y `openaiprices.ts`, USD/Mtok, ids exactos sin sufijo de fecha). Cada fila guarda la
tarifa de origen, su fuente y su fecha, con las dos escrituras de caché (5 min y 1 h
en Anthropic; 30 min y 12 h en OpenAI) y el tramo largo cuando el modelo lo tiene.
De la página de OpenAI se lee solo la tarifa **estándar** (ni Fast, ni Flex, ni
Batch) y, de los modelos especializados, su tabla estándar; un modelo que no cobra
aparte la caché o su escritura las lleva al precio de la entrada, y por encima de
272 000 tokens de entrada la petición entera va a la tarifa larga. Los modelos
nuevos de cualquier proveedor se permiten desde «Modelos disponibles». La ruta
`POST /ai/gateway/prices/anthropic/load` se conserva para quien ya la usa por la API
(el panel ya no la necesita): aplica ahora la tarifa de Anthropic y añade sus modelos
a los permitidos. Una fila cargada con una versión anterior (marcada `manual` sin
que nadie tocara su coste) pasa a `auto` en el primer pase; la que se editó a mano
se respeta.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| POST | `/gw/v1beta/models/<modelo>:generateContent` | clave `skai_` (auth propia) | proxya a Gemini con la clave del operador; valida modelo (allowlist fail-closed), herramientas y precio; mide `usageMetadata` |
| POST | `/gw/v1beta/models/<modelo>:streamGenerateContent` | clave `skai_` | igual, en **streaming SSE** (`?alt=sse` reenviado byte a byte); mide el último `usageMetadata` al cerrar |
| POST | `/gw/v1beta/openai/chat/completions` | clave `skai_` | Chat Completions sobre **Gemini** (la API de Google compatible con OpenAI; streaming y no-streaming); el `usage` se mapea a la medición; sin trozo final, estimación. Se conserva: la raíz recomendada para un SDK de OpenAI es `/gw/openai/v1` |
| POST | `/gw/openai/v1/responses` | clave `skai_` (`Bearer`) | Responses API de OpenAI con y sin `stream`; `service_tier` siempre `default`; errores propios en la forma de OpenAI (`{error: {message, type, param, code}}`) |
| POST | `/gw/openai/v1/chat/completions` | clave `skai_` (`Bearer`) | Chat Completions de OpenAI con y sin `stream`; si el modelo es de Gemini, lo sirve la API de Google compatible con OpenAI y se cobra como Gemini |
| GET | `/gw/openai/v1/models`, `/gw/openai/v1/models/:id` | clave `skai_` | lista **propia** (no se reenvía): modelos de OpenAI permitidos y con precio y, si hay clave de Gemini, los de Gemini permitidos |
| GET | `/gw/v1beta/models` | clave `skai_` | modelos de Gemini permitidos para esa clave |
| POST | `/gw/anthropic/v1/messages` | clave `skai_` (`x-api-key` o `Bearer`) | Messages API de Anthropic con y sin `stream`; `anthropic-version` del cliente (por defecto `2023-06-01`); errores propios en la forma de Anthropic |
| POST | `/gw/anthropic/v1/messages/count_tokens` | clave `skai_` | se reenvía y no se cobra; 60 por minuto y clave |
| GET | `/gw/anthropic/v1/models`, `/gw/anthropic/v1/models/:id` | clave `skai_` | lista **propia** (no se reenvía): modelos de Anthropic permitidos y con precio |
| GET | `/workspaces/:id/keys` | manage | claves de IA de la cuenta (prefijo, estado, uso; nunca el secreto), `aiEnabled`, `maxKeys` y qué proveedores están configurados |
| POST | `/workspaces/:id/keys` | manage (session) | emite una clave; el secreto `skai_…` se devuelve **una sola vez**. Antes refresca la tarifa si tiene más de una hora (espera 8 s como mucho). Propietario: solo con la IA activada y sin fijar límites (`403 ai_not_enabled`/`ai_key_limits_admin_only`); tope de claves (`409 ai_key_limit`; las claves de proyecto no cuentan) |
| PATCH | `/workspaces/:id/keys/:keyId` | admin | edita nombre/modelos/presupuesto/límite/caducidad |
| POST | `/workspaces/:id/keys/:keyId/block`·`/unblock` | admin | corte / reactivación manual (instantáneo) |
| DELETE | `/workspaces/:id/keys/:keyId` | manage | revoca la clave (irreversible); si es la de un proyecto, equivale a desactivar su IA |
| GET·PUT | `/workspaces/:id/ai/settings` | manage · admin | IA de la cuenta: `enabled`, `billingMode` (null = global), `budgetCentsMonth`, `rateLimitRpm`, y en lectura los efectivos, la venta del ciclo y las claves vivas |
| GET | `/workspaces/:id/ai/usage?from=&to=` | manage | consumo por modelo de la cuenta (forma de abajo) y, además, `byKey` (`keyId`, `name`, `requests`, `costCents`, `saleCents`) y `byDay` (`day`, `requests`, `costCents`, `saleCents`); ambas suman exactamente `totals`. Un propietario recibe solo precio de venta: `totals` con `requests` y `saleCents`, y ningún `costCents` |
| GET | `/ai/usage?from=&to=` | admin | consumo por modelo y por cuenta de todas las cuentas |
| GET·PUT | `/ai/gateway/config` | admin | claves de los proveedores (`geminiApiKey`, `anthropicApiKey`, `openaiApiKey` al guardar; en lectura solo `providers`: `id`, `label`, `hasKey`, `baseUrl`, y `hasGeminiKey`/`hasAnthropicKey`/`hasOpenaiKey`), host y modelos permitidos; `explainEnabled`/`explainModel`; `anthropicBetas`, `billingMode`, `topeTotalCents` (en lectura, `topeTotal`: `topeCents`, `gastoCents`, `alcanzado`) y `accountDefaults` (`maxKeys`, `accountBudgetCents`, `accountRateRpm`, `keyBudgetCents`, `keyRateRpm`) |
| GET | `/ai/gateway/prices` | admin | precios por modelo (`ai_model_prices`) con proveedor, escritura de caché, tramo largo y tarifa de origen; PVP sugerido, PVP de referencia del catálogo, estado de la autoactualización (`sync`, con `catalogDates` por proveedor), tarifa de lista de cada modelo (`list_usd`: los catálogos internos corregidos con la última lectura; `anthropic_list_usd` y `anthropic_list_date` se conservan), `providers` (qué proveedores tienen clave) y `available`: los modelos de cualquier proveedor con tarifa conocida que aún no están permitidos (`provider`, `model`, `usd`, `source`, `date`, `listed`) |
| PUT·DELETE | `/ai/gateway/prices/:model` | admin | fija/borra coste (€/M: entrada, caché leída, salida; opcionales: escritura de caché corta/larga y tramo largo) y `marginPct`. Tocar el coste marca la fila `manual`; cambiar solo el margen la deja en `auto`; borrarla la devuelve al automático (desde el panel la tarifa se repone en segundo plano; con un token o una clave de gestión, en el siguiente tic) |
| POST | `/ai/gateway/prices/anthropic/load` | admin | carga ahora la tarifa de Anthropic (se conserva por compatibilidad; en el panel se usa «Permitir»): `fxRate` opcional (vacío = BCE; 400 si no hay cambio fiable), `currency`, `marginPct` (modelos nuevos), `allow` (añadir a los permitidos, sí por defecto), `models`; responde también `source` (`propia`/`anthropic`/`catálogo`) |
| POST | `/ai/gateway/prices/sync` | admin (sesión o token, nunca `skg_`), 6 cada 10 min | refresca ahora la tarifa de todos los proveedores; `sources` (`gemini`, `anthropic`, `openai`) dice de dónde salió la de cada uno |
| POST | `/ai/gateway/prices/allow` | admin | «Permitir» modelos de `available` (`models`): guarda su coste con la tarifa conocida y el margen para modelos nuevos, y los añade a los permitidos. 400 si alguno no tiene tarifa o no hay cambio de divisa (no se permite ninguno); un coste fijado a mano se respeta |
| PUT | `/ai/gateway/prices/config` | admin | ajustes de la autoactualización: `auto`, `url` (fuente propia), `currency`, `fxRate`, `defaultMarginPct`, `autoAllow` |
| GET | `/workspaces/:id/alerts` | manage | avisos de la cuenta (facturación, uso, morosidad) |

**Automatización (scheduler, bucle de 10 min → `billingauto.ts`, ajustes en
`billingsettings.ts`).** Si `autoGenerate` está activo (por defecto), en el día de
facturación de cada cuenta se **genera el borrador** del ciclo completo anterior
(idempotente por `(workspace, period_start)`). Por defecto **no se emite** —la emisión
es un acto legal irreversible y la confirma un humano—; si el operador activa
`autoIssue` (opt-in, off por defecto) el borrador se **emite** solo (número de serie +
bloqueo) y se avisa por alerta. Todo es configurable desde Contabilidad →
Ajustes («Facturación automática» y «Vencimiento e impago»). Después se evalúa la **morosidad**: una factura
emitida y no cobrada pasa a
vencida a los `paymentTermsDays` (alerta en la cuenta), y a los `dunningGraceDays`
**suspende** las claves de IA, pausa las suscripciones, **para la web** (los
servicios que no son bases de datos de los proyectos de la cuenta, nunca el de
Mailway) y **suspende el cliente de Mailway** (los buzones no inician sesión ni
envían; el correo que llega se sigue recibiendo) —alerta crítica—, y a los
`dunningCancelDays` las **revoca**/cancela (la web y el correo siguen
suspendidos). La web y el correo los lleva `corteimpago.ts` en segundo plano:
el objetivo se guarda en `cortes_impago` antes de tocar nada y el ciclo lo
reintenta mientras Docker o Mailway no respondan (alerta `dunning_cut_failed`).
Solo se deshace lo que hizo el impago: los servicios parados quedan en
`cortes_impago_servicios` y al pagar se arrancan esos (uno parado a mano antes,
o arrancado a mano durante la suspensión, no se toca), y solo se reactiva un
cliente de Mailway que suspendió el impago. Si el contenedor ya no existe (alguien
ha limpiado Docker mientras tanto), se vuelve a crear con la versión que había
(despliegue `sin-contenedor`, desde su imagen o, si también falta, desde su
commit) antes de lanzar los retenidos, y consta como `dunning_service_recreated`.
Cuando ya ha vuelto todo, el cliente recibe un correo que se lo dice (con
`emailOnOverdue`, como los avisos que cierra; `cortes_impago.vuelta_at`): si no
sale, se repite cada hora durante un día. Tras una cancelación no se envía, porque
el contrato ha terminado y lo que sigue lo acuerda una persona. **Mientras dura el corte nada vuelve
a poner en marcha la web** (`cortado.ts`, una sola comprobación): Iniciar y
Reiniciar responden 409 `suspended_for_nonpayment` al propietario y a sus claves
(`contract_ended` si el corte es por fin de contrato, §3.3; la administración sí puede iniciar un servicio), y ningún despliegue se ejecuta,
venga de donde venga. Los que pide una persona (`deploy`, `deploy-all`,
`rollback`, una pila o plantilla nueva) responden ese mismo 409; los demás (un
aviso de GitHub, la consulta periódica, una web subida, las variables de correo)
quedan **retenidos** en el historial (`deployments.interrupted = 3`) sin borrar la
parada, y al pagar se lanza uno por servicio, después de volver a arrancar la
versión que había. Un despliegue que estuviera a medias al llegar el corte se
interrumpe antes de parar el servicio y queda también retenido. Todo es
idempotente (solo avanza de etapa) y se aísla por cuenta. El ciclo mira también las cuentas con una etapa de
impago abierta y sin facturas pendientes: si pagaron y no se pudieron reactivar en
ese momento, se reactivan entonces (las que se están suprimiendo, no).

**Skyway puede apagarse en cualquier punto del cobro.** `performEmission`
(`routes/billing.ts`) guarda en una sola transacción la factura cobrada, el
presupuesto, el inicio de sus servicios y la reactivación de la cuenta; una
transferencia y el cobro que produce, también, igual que la anulación con sus
cargos y la factura automática con su emisión. Lo que sale de la base (Docker,
Mailway, Stripe, alertas a los canales) se pide con `trasGuardar` (`db.ts`), que
espera al final de la transacción. La factura que se emite con envío queda
anotada (`workspace_invoices.envio_pendiente`) hasta que sale el correo.
`server/test/cobro-apagados.test.ts` repite cada caso cortándolo tras cada
escritura; con `server/test/apagados.ts` se puede probar así cualquier otra
operación. Lo único que puede repetirse es un correo.

**Qué se cuenta al llegar un pago** (`pagorecibido.ts`):

- A la administración, un «Pago recibido» por correo y como alerta cuando el
  cobro de un presupuesto lo registra el sistema (tarjeta, o transferencia leída
  de Qonto). La alerta pasa al historial al día siguiente. Quien registra el
  cobro a mano no lo recibe.
- En «Pendiente», el **trabajo pagado pendiente**: las líneas de pago único sin
  activación automática (una página más, una web a medida), salvo el traslado de
  un dominio, que tiene su propia fila. Es la alerta `trabajo_pagado`, interna, y
  sigue ahí hasta que alguien la resuelve.
- Al cliente, con `emailOnPaid` (Contabilidad → Ajustes → «Facturación
  automática» → «Confirmar al cliente cada pago»; apagado por defecto), «Hemos
  recibido tu pago» con la factura en PDF (`invoice_paid` en `mail_log`). No sale
  con una web o un correo nuevos, porque el primer mensaje de su alta ya lo dice.

Ese correo y el de la factura (`emailOnIssue`) comparten la anotación de
`workspace_invoices` (`envio_pendiente`, `envio_motivo`, `envio_intento_at`): la
confirmación lleva la factura, así que sustituye a la que no hubiera salido. Si el
correo no responde se repite, la primera hora en cada pasada del planificador
(10 minutos) y después cada hora, durante un día. Al tercer intento se abre
`invoice_email_failed`, que se cierra al salir. Sin correo de facturación no se
repite: la alerta se abre a la primera.

Con `emailOnOverdue` activado (Contabilidad →
Ajustes → «Vencimiento e impago» → «Avisar al cliente por correo»; apagado por
defecto), cada etapa escribe además **una vez** al correo de facturación de la
cuenta (`avisosimpago.ts`, tipo `invoice_overdue` en `mail_log`): importe
pendiente, vencimiento, datos de la transferencia, la fecha del paso siguiente
y el enlace a sus facturas en el Área de clientes. Un aviso que no sale (sin
correo de facturación o con el correo caído) deja la alerta interna
`overdue_notice_failed`, que el cliente no ve, y se reintenta cada 6 horas.
**Antes de reclamar o de cortar se leen los cobros** (`lecturaDeCobros`, en
`cobroporconfirmar.ts`): cada ciclo empieza leyendo Qonto y las sesiones de
Stripe, y una etapa, también la primera, solo avanza con una lectura completa
hecha **después de arrancar** y hace menos de 15 minutos (30 en la sesión de
Stripe de sus facturas). Si el servidor ha estado parado, o ha fallado la red, el
cliente pudo pagar mientras tanto; sin esa lectura se espera al ciclo siguiente,
sin alerta. Lo mismo vale para la cancelación de un pedido sin pagar y para sus
recordatorios de pago.
**Con un pago por confirmar no hay corte** (`cobroporconfirmar.ts`): antes de
suspender o cancelar se comprueba si hace más de un día que no se leen los
ingresos de Qonto o que Stripe no contesta, si Stripe tiene un pago de esas facturas en curso, si ha
llegado una transferencia que no cuadra pero cubre lo pendiente, o si el
cliente ha notificado la suya hace menos de siete días. En esos casos espera y
lanza la alerta interna `overdue_unconfirmed`. Un pago de menos no detiene el
corte. **Sin aviso no hay corte**: las etapas avanzan de una en una y solo con el aviso
de la anterior enviado para la factura vencida más antigua (tabla
`avisos_impago`) y con la fecha que ese aviso comunica ya cumplida, que nunca es
antes de 7 días desde el envío. Si el plazo se cumple sin aviso, también con
`emailOnOverdue` desactivado, no se suspende y queda la alerta interna
`overdue_held`. **Un aviso devuelto no ha avisado a nadie** (Legal, 23-12-2026):
la suspensión y el fin del contrato esperan. `avisos_impago.correo_id` une cada
aviso con su envío en `mail_log`, donde `correosdevueltos.ts` anota la
devolución. El aviso sale de nuevo cuando la cuenta tiene otro correo de
facturación (a la dirección que lo devolvió no se insiste), o una persona
confirma en la ficha que el cliente está avisado
(`POST /workspaces/:id/overdue-notice/confirm`). Desde entonces pasan al menos 7
días hasta la suspensión y 30 hasta el fin del contrato. Con la cuenta suspendida
tampoco se avisa a **uno de sus buzones**, porque están cerrados: el aviso va a la
otra dirección de la cuenta y, si no hay, espera igual que uno devuelto
(`avisos_impago.buzon_cerrado`). Siete días antes de la suspensión sale un **segundo aviso** con
la misma fecha (tabla `recordatorios_impago`): una vez por factura, al menos 3
días después del primero y con más de uno por delante. No es condición del
corte: si falla, se reintenta cada 6 horas, queda la alerta interna y la fecha no
cambia. Al quitar la exención (`dunning_exempt`), el corte queda como mínimo a 7
días y sale otro aviso con la fecha nueva. La factura de un pedido que espera al
cobro para empezar no entra en la morosidad: sigue su propio recorrido
(`docs/PRESUPUESTOS.md`). La del pago al aceptar de un pedido de **inicio manual**
tampoco hasta que se entrega, es decir, hasta que se inician sus cuotas o
servicios o se emite la factura del resto: antes se revisa a mano en cada cierre. Su
abono tampoco, para que no tape otra deuda vencida, salvo que la factura se
hubiera cobrado. Las
cuentas exentas (`dunning_exempt`) no entran en ninguna etapa ni reciben avisos. Al **cobrarse** (webhook de Stripe o marca manual)
se **reactiva** automáticamente si ya no queda ninguna factura vencida (tras
una cancelación vuelven la web y el correo; las claves y las suscripciones
requieren un alta manual). Las alertas por cuenta reutilizan `alerts` (con `workspace_id`).

**Seguridad del gateway.** La clave de cliente usa una vía de autenticación
separada (`requireProxyKey`, en un hook `onRequest` **antes** de leer el cuerpo,
nunca `requireAuth`) y un prefijo que **no** empieza por `sky_`, de modo que no
puede alcanzar el panel ni el `docker.sock` del host; se valida en cada petición
(sin caché → suspender surte efecto al instante). La clave del operador en cada
proveedor nunca se registra ni se devuelve, y las cabeceras del proveedor no se
propagan al cliente. La URL upstream se construye en servidor a partir del modelo validado (no
se refleja el path del cliente → anti-SSRF).

**Presupuesto y límite por clave y por cuenta.** Cada clave admite
`budget_cents_month` (tope de gasto del ciclo) y `rate_limit_rpm` (peticiones por
minuto, token-bucket en memoria); la cuenta, `ai_budget_cents_month` y
`ai_rate_limit_rpm` (suma de sus claves). El proxy acumula en `spend_cents_cycle` el
**precio de venta** de cada petición (el de `cost_plus`, o el del catálogo en
`catalog`; sumando fracciones de céntimo) y **rechaza** con 402 al superar un
presupuesto y con 429 al superar un ritmo; el gasto de la cuenta sale de
`ai_usage_hourly` desde el inicio del ciclo. En `catalog` es un guardarraíl (importe
aproximado con el primer tramo); el importe final lo fija el catálogo al cerrar el ciclo.

**Consumo de IA (lectura).** `aiUsageSummary(workspaceId, fromMs, toMs)`
(`aiusage.ts`) devuelve `{ from, to, currency, totals: { requests, costCents,
saleCents }, byModel: [{ provider, model, requests, tokensIn, tokensCached,
tokensCacheWrite, tokensOut, costCents, saleCents, billing }], byWorkspace? }`
(`byWorkspace` solo en la vista global). La página «Consumo de IA» (Negocio) y la
ficha de la cuenta lo enseñan con rango de fechas, coste, venta y margen.

**Streaming y compatibilidad.** Además de `generateContent`, el proxy admite
`streamGenerateContent` (SSE nativo de Gemini, `?alt=sse`, reenviado tal cual al
cliente) y una **API compatible con OpenAI** (`/gw/v1beta/openai/chat/completions`,
streaming y no-streaming) para reutilizar SDKs existentes apuntando el `baseURL` al
gateway. Un SDK de OpenAI usa `<panel>/gw/openai/v1` como `baseURL`: sirve los
modelos de OpenAI (Responses y Chat Completions) y, por Chat Completions, los de
Gemini. En ambos casos se lee el **último** bloque de uso del flujo y se factura
igual que en la vía no-streaming; el presupuesto/límite se comprueban antes de abrir
el flujo. La `usage` de OpenAI se traduce a un `usageMetadata` sintético
(`prompt_tokens`→entrada, `cached_tokens`→cache, `completion_tokens`→salida).

**Precios de IA por cliente.** En la ficha del cliente, el panel «Precios de IA de
este cliente» da de alta en un clic las suscripciones a los productos de IA del
catálogo (al precio global) y permite fijar un **precio propio por medidor**. Se
apoya en el override `unit_cents` de la suscripción (vacío = precio global del
catálogo; restablecer lo vuelve a vaciar). Un precio propio queda excluido del
descuento por cuenta (ya es un precio pactado). No cambia la lógica de facturación.

**Coste y margen.** `ai_model_prices` guarda el **coste del operador** por modelo
(lo que cobra su proveedor, en micro-céntimos por millón de tokens: entrada, caché
y salida, más las escrituras de caché y el tramo largo donde existen) y un **margen**
sobre venta (`margin_pct`). «Beneficio por modelo» (Contabilidad) enseña con la
misma tarjeta los modelos permitidos de todos los proveedores, agrupados por
proveedor: su coste, el **precio de venta** = coste/(1−margen/100) y el beneficio.
Con `cost_plus` (siempre en Anthropic y OpenAI) ese margen es el que se factura; con
`catalog` (Gemini) es una guía de precios y el PVP real lo fija el catálogo por
medidor. Las claves de los tres proveedores se guardan en «IA de los clientes».

**Autoactualización de la tarifa (`aiprices.ts`).** El coste no se teclea: Skyway lo
trae de la tarifa vigente de **Google, Anthropic y OpenAI** y recalcula el precio de venta
con el margen que ya tuviera cada modelo. Cuándo se ejecuta el pase:

- **Una vez al día** (tic del `scheduler`) y con «Actualizar ahora» en Contabilidad.
- **Antes de emitir una clave** (de cuenta, del Área de clientes o de un proyecto), si
  la tarifa tiene más de una hora: la clave nace con los precios vigentes. La emisión
  espera 8 s como mucho; si la lectura tarda más, sigue en segundo plano y la clave
  sale con la tarifa guardada. Tras un pase fallido no se reintenta hasta 5 minutos después.
- **Al cambiar los modelos permitidos o la clave de un proveedor** en la
  configuración del gateway, y en el siguiente tic si un modelo permitido sigue sin precio
  o si falta la lectura con la que se ofrecen los modelos nuevos (instalación recién
  actualizada).

Detalles del pase:

- **Fuentes, por orden y por proveedor**: la que configure el operador
  (`ai.prices.url`, un JSON `{modelo: {in, cache, out}}` en USD/Mtok, con
  `cacheWrite5m`, `cacheWrite1h` y `long` opcionales), la **página oficial** de precios
  (la versión en Markdown de la de Google, la de Anthropic y la de OpenAI) y el **catálogo
  interno** con fecha (red de seguridad sin conexión). El catálogo solo rellena huecos
  de una lectura parcial; nunca la pisa. De la página se toma la tarifa *estándar* (no
  batch); el tramo de contexto largo se guarda aparte cuando el modelo lo tiene y, si
  la página anuncia un cambio de precio con fecha, vale el del día del pase.
- **Nunca inventa un precio**: el modelo sin tarifa en ninguna fuente se deja como
  esté y se reporta en `missing` (p. ej. un modelo permitido que Google no tarifa
  por token). Una lectura de la página con menos de tres modelos se descarta entera.
- **Moneda**: los proveedores tarifan en USD y el coste se guarda en `ai.prices.currency`
  (EUR por defecto) usando la referencia del BCE, cacheada en `ai.prices.fx`. Sin
  cambio fiable la sincronización **falla con aviso** en vez de guardar dólares como
  si fueran euros; el operador puede fijar el cambio a mano. Cambiar de moneda
  descarta el cambio guardado.
- **El margen es del operador**: se conserva intacto en cada pase y solo se estrena
  (`ai.prices.defaultMarginPct`) en un modelo que aparece por primera vez.
- **Manual manda**: editar el coste de un modelo marca su fila `manual` y la
  sincronización deja de tocarla (borrarla la devuelve al automático). Cambiar solo
  el margen la mantiene en `auto`.
- **Altas de los proveedores**: se listan los modelos que la clave del operador ya
  puede usar en cada proveedor y tienen tarifa conocida, pero **no** se permiten solos
  salvo que se active `ai.prices.autoAllow` (fail-closed: permitir un modelo sin tarifa
  sería tarifar a ciegas). La lista de modelos de Google se recorre entera (viene
  paginada); de la de OpenAI se toman los modelos de texto y el id sin la fecha de
  la versión (`gpt-5.5-2026-04-23` es `gpt-5.5`). Cada pase queda en auditoría
  (`ai_prices_synced`).
- **Modelos disponibles**: «Beneficio por modelo» ofrece, con su precio de lista y
  su coste convertido, los modelos de **cualquier proveedor** con tarifa conocida que
  aún no están permitidos, agrupados por proveedor, con un botón «Permitir» por
  modelo y otro por proveedor (`POST /ai/gateway/prices/allow`). De un proveedor sin
  clave el panel solo dice cuántos hay e indica añadir su clave. La oferta sale de la
  **tarifa publicada**, no de la lista de modelos de la clave: no depende de que el
  proveedor la deje listar. Con lectura remota se ofrece lo que el proveedor publica
  ese día (un modelo que solo queda en el catálogo interno se ofrece si la clave lo
  sigue listando); sin ella, el catálogo entero. Algunos modelos se ofrecen
  únicamente si la clave los lista: en Gemini, el nombre estable que solo hereda la
  tarifa de su «preview»; en OpenAI, los especializados (no todas las claves tienen
  acceso). `listed` dice si la clave lista el modelo (`null`: no se ha podido
  comprobar). Permitir sigue siendo decisión del operador.
- **Dirección de la página de OpenAI**: `developers.openai.com/api/docs/pricing.md`.
- **Dirección de la página de Google**: se lee la de siempre
  (`ai.google.dev/gemini-api/docs/pricing.md.txt`, que hoy redirige a AI Studio) y, si
  no responde, `aistudio.google.com/docs/pricing.md`.
- **Sin red**: con `SKYWAY_AI_PRICES_SYNC=off` (§8) Skyway no sale a internet por
  tarifas: no hay pases automáticos y las acciones explícitas usan solo el catálogo
  interno y el tipo de cambio guardado o escrito.

**IA del proyecto (`projectai.ts`, `routes/projectai.ts`).** Un proyecto puede tener
su propia clave del gateway: se activa con la opción «Activar la IA en este proyecto»
al crearlo o con el botón «IA» del proyecto. Skyway emite una clave `skai_…` ligada
al proyecto (`workspace_api_keys.project_id`), la entrega a sus servicios como
variables de entorno en cada despliegue (§5.5) y mide su consumo aparte: el del
proyecto es el de sus claves, también las revocadas, dentro del ciclo de facturación
de la cuenta, que es quien lo paga.

**Sin la sesión de una persona.** En los proyectos de la empresa (`esProyectoPropio`), el token
`sky_` de un administrador también activa la IA y cambia su presupuesto:

- Siempre incluida (`409 included_only`: no se factura) y con presupuesto (`400 budget_required`).
- Hasta 30 € al mes entre toda la IA de la empresa (`TOPE_SIN_SESION_CENTS`, `409 budget_over_cap`).
  Cuentan las claves creadas con sesión y lo gastado este mes por las revocadas; una clave sin
  presupuesto ocupa el tope entero. Subirlo es un cambio de código que revisa Ciberseguridad.
- La respuesta no lleva el secreto (`key: null`) y la administración recibe un aviso cada vez.
- Con un token, una clave (`PATCH /workspaces/:id/keys/:keyId`) solo se restringe: menos modelos,
  menos ritmo o antes su caducidad. Su presupuesto se sube solo en la cuenta de la empresa y dentro
  del tope. Tampoco amplía `PUT /workspaces/:id/ai/settings` ni cambia el modo de cobro
  (`403 session_required`), y en la cuenta de un cliente no desbloquea una clave ni activa la IA.
  Cada cambio queda en auditoría y en un aviso con el valor anterior y el nuevo.
- `PUT /ai/gateway/config` exige la sesión para las claves de los proveedores, `baseUrl`,
  `topeTotalCents`, `accountDefaults`, `billingMode` y `anthropicBetas`. Con un token,
  `allowedModels` solo quita modelos.
- Lo que decide cuánto cuenta cada petición no se cambia con un token: costes, margen, cambio del
  dólar, moneda y fuente (`/ai/gateway/prices/*`, salvo `prices/sync`), la moneda de la empresa ni
  el día de facturación de una cuenta, que pone el gasto a cero.
- La cuenta de la empresa está fijada en el ajuste `cuentaPropia` (`cuentapropia.ts`): se anota una
  vez, al arrancar con la primera versión que lo tiene, y después solo cuando una persona cambia
  con su sesión la dirección de la web en Área de clientes. Un token no cambia esa dirección ni la
  del panel. Sin cuenta fijada, ninguna es de la empresa.

En los proyectos de clientes, y para renovar la clave, sigue haciendo falta la sesión.

**Otros ajustes que admite un token (`sinsesion.ts`).** Solo lo que se deshace, no lleva claves y
no mueve dinero. Cada cambio avisa a la administración (`cambio_sin_sesion`) con el valor anterior
y el nuevo; lo demás de cada ruta responde `403 session_required`:

| Ruta | Con un token |
|---|---|
| `PUT /accounting/actividad`, `/accounting/plazos/:id`, `/accounting/regimen-iva` | todo |
| `PUT /legal/web` | activar la lectura; desactivarla o escribir un documento legal, no |
| `PUT /whatsapp/ajustes` | silencio, versión de la API y topes a la baja |
| `PATCH /registrador/ajustes`, `PUT /registrador/limites` | bajar el tope de compra |
| `PUT /workspaces/:id/offers` | anotar un rechazo, no retirarlo |
| `PUT /quotes/settings` | todo |
| `PATCH /servers/:id` | el nombre |
| `GET /system/registros`, `POST /system/registros/contar`, `GET /system/orphans` | consultar |
| `POST`, `DELETE /projects/:id/asistente`, `PUT …/tope` | en proyectos de la empresa, si su IA cabe en los 30 € |
| `POST /workspaces/:id/mail/mailboxes` | en la cuenta de la empresa; Mailway envía la configuración al administrador dueño del token y la respuesta no lleva la contraseña |

Con un token, un presupuesto para una cuenta sin propietario responde `403 session_required`: al
aceptarlo, su correo recibiría acceso a la cuenta.

Lo que un token no puede hacer aunque sea de un administrador: crear, cambiar o eliminar usuarios
(con otro administrador se abriría una sesión sin estos límites), cambiar los canales y los umbrales
de las alertas, cerrar los avisos de lo que él mismo ha hecho, ni obtener la contraseña o el enlace
de configuración de un buzón. Los valores de las variables que lee van tapados salvo los de una
lista corta de nombres de ajuste (`NODE_ENV`, `PORT`, `*_URL`…), y los que salen de una referencia,
siempre (`valorestapados.ts`); también en el plan de un cambio de dominio.

**«Por aprobar» (`aprobaciones.ts`, página `/approvals`).** Lo que necesita el sí de una persona lo
prepara un agente con su token, y la persona lo lee y pulsa **Aprobar**. Entonces lo hace Skyway.

- **Lista cerrada** (`ACCIONES`, en `aprobacionesacciones.ts`): enviar un correo preparado, publicar
  una web a medida, cambiar un documento legal y avisar a los clientes, activar la IA de un proyecto
  o el asistente de una web, subir su tope, subir el máximo por dominio, confirmar que un cliente está
  avisado de un impago, registrar un cobro devuelto, cambiar las recomendaciones, activar el recorte de
  registros, cambiar la contraseña de un buzón, borrar los restos de servicios eliminados y lo que un
  token de administrador no puede hacer. El token de un cliente sigue valiendo para lo suyo.
- **Con un token de administrador, `403 approval_required`** con la acción que hay que pedir
  (`borradosintoken.ts`): borrar un proyecto, un servicio, una cuenta, un buzón, una solicitud, archivos de
  una web, una copia de una base o una de Skyway; restaurar una copia; cambiar un proyecto de cuenta;
  dar de baja el dominio anterior en un cambio de dominio, y quitar de un servicio direcciones,
  carpetas de datos o copias guardadas (`quitar_de_servicio`).
- **Con un token de administrador, `403 session_required`**: eliminar a un usuario de una cuenta, copiar
  datos sobre una base en uso (la dirección de origen lleva una contraseña y no puede quedar guardada)
  y crear, enviar o aceptar un presupuesto de una cuenta sin propietario. Al aceptarlo por el enlace,
  una cuenta que ya existía solo da acceso al correo si una persona envió ese presupuesto con su sesión
  (`quotes.acceso_confirmado`); si no, se acepta igual y la administración recibe el aviso.
- **Webs de prueba de la empresa**: se borran y se cambian con el token, con aviso. Solo webs subidas, en el
  proyecto sin cuenta que tiene asignado una clave de agentes o que se anotó al arrancar, con al
  menos una dirección y ninguna fuera del dominio base.
- **Siguen abiertos con el token**: ejecutar una orden en un contenedor, la consola SQL, los ficheros de un
  servicio y subir una versión de una web. Son el trabajo diario de mantenimiento: sin ellos no se
  puede arreglar una web ni una base. Con ellos se pueden borrar datos dentro de un servicio, así que
  «Por aprobar» no protege de un token robado: evita los errores y deja constancia. Cada uso queda en la
  actividad con el nombre del token.
- **Lo que se lee lo escribe Skyway** con lo que tiene guardado: qué va a pasar, a quién afecta, cuánto
  cuesta y si se puede deshacer. La nota del agente va aparte y nunca se mezcla con ello. Un nombre lo
  puede cambiar o repetir un token: la ficha lleva también el identificador, la fecha de alta y el
  correo del propietario, y se le quitan los caracteres invisibles.
- **La huella** cubre todo lo que se lee y la petición exacta (en un correo, destinatario, asunto y
  cuerpo). Se calcula otra vez al abrir y al aprobar: si algo ha cambiado, `409 changed` y no se hace.
- **Una sola vez.** Al aprobar se marca antes de ejecutar; si Skyway se apaga en medio queda «Sin
  confirmar» y no se repite. Caduca a las 72 horas y hay 20 pendientes como mucho.
- **Solo con la sesión del navegador.** El aviso (`por_aprobar`) lleva a la página y no aprueba. La
  acción pasa por la misma ruta que usa el panel, con la sesión de quien aprueba y todos sus controles.
- Lo que solo se puede ver una vez, como una contraseña nueva, sale en esa respuesta y no se guarda.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/aprobaciones` | admin | `{pendientes, decididas, acciones}` |
| POST | `/aprobaciones` | admin | `{accion, datos, nota?}` → 201 con su `id`. 400 `unknown_action` o `validation`, 409 `duplicate` |
| GET | `/aprobaciones/:id` | admin | la ficha y la `huella` (null y `motivo` si ya no se puede aprobar) |
| POST | `/aprobaciones/:id/aprobar` | admin (session) | `{huella}` → el resultado. 409 `changed` o `already_decided`, 410 `expired` |
| POST | `/aprobaciones/:id/rechazar` | admin (session) | la cierra sin hacer nada |
| DELETE | `/aprobaciones/:id` | admin | la retira quien la preparó |

- **Quién**: quien gestiona el proyecto. Emitir o renovar la clave exige **sesión de
  navegador** (crea una credencial); desactivar también vale con un token. Un
  propietario necesita la IA activada en su cuenta, el autoservicio de IA abierto y la
  cuenta al corriente, y no fija presupuesto ni ritmo (valen los de
  `ai.accountDefaults`). Un administrador que la activa en una cuenta sin IA la
  activa también en la cuenta y, si la vía `catalog` no puede cobrarla (faltan
  suscripciones a los medidores) pero `cost_plus` sí, pasa la cuenta a `cost_plus`;
  los dos cambios se devuelven en `notices` y quedan en auditoría
  (`ws_ai_enabled`, `ws_ai_billing_mode_set`).
- **Requisitos**: proyecto con cuenta, algún proveedor configurado, dirección pública
  del panel conocida y al menos un modelo que se pueda cobrar. Si falta algo, la
  respuesta lleva un `reason` (`no_workspace`, `no_gateway`, `no_panel_url`,
  `not_enabled`, `suspended`, `self_service_disabled`, `account_inactive`,
  `forbidden`, `not_billable`) y su texto.
- **Secreto**: se devuelve una sola vez, al emitirlo. Skyway guarda además una copia
  cifrada con `ai-keys.key` (§4) para entregarla a los servicios; nunca sale por la
  API ni por los registros, y se borra al revocar.
- **Renovar** revoca la clave anterior al instante y emite otra con el mismo
  presupuesto, ritmo y gasto del ciclo (renovar no reinicia el presupuesto).
  **Desactivar** la revoca; las variables desaparecen de cada servicio en su siguiente
  despliegue. Cambiar el proyecto de cuenta o eliminarlo también la revoca.
- **Incluida en el servicio** (`workspace_api_keys.incluida`): la administración marca
  que el consumo del proyecto va en la cuota de un servicio contratado, para no
  cobrarlo dos veces. Cada petición se mide igual, con su coste, y gasta solo el
  presupuesto de la clave, no el de la cuenta (que es de lo que el cliente paga), pero va a su propio cubo de
  `ai_usage_hourly` (`billing = 'included'`): ni `aiCostPlusLines` ni los medidores
  del catálogo lo leen, así que no genera líneas de factura, y en los informes cuenta
  como coste sin venta. Se decide al empezar la petición; cambiar la marca no
  altera lo ya medido. Exige un presupuesto mensual, porque ese consumo lo paga el operador.
  Se conserva al renovar la clave y al desactivar y volver a activar la IA. El
  cliente ve que está incluida, sin presupuesto ni tarifas.
- **Despliegue**: activar, renovar o desactivar deja los servicios con cambios sin
  desplegar. Con `redeploy: true` se vuelven a desplegar los que ya estaban en marcha
  (origen `ia`), reutilizando la imagen en uso si no tenían otros cambios pendientes.
- **Lo que ve cada uno**: el administrador ve coste, venta y margen; el propietario,
  solo el precio de venta.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/ai/availability?workspaceId=` | auth | si se puede ofrecer la IA al crear un proyecto → `{available, canActivate, reason, reasonText}` |
| PATCH | `/projects/:id/ai` | admin (session; en un proyecto de la empresa, también con token) | `{ included, budgetCentsMonth? }`: marca el consumo del proyecto como incluido en el servicio o como facturado. 409 `included_needs_budget` si queda sin presupuesto mensual. No está abierta a la clave de gestión |
| GET | `/projects/:id/ai` | +access | estado de la IA del proyecto: `enabled`, `canManage`, `canActivate`, `reason`, `account`, `key` (prefijo, estado, presupuesto, gasto; nunca el secreto), `variables` (la clave sale con `value: null`), `endpoints`, `providers`, `prices` (venta por modelo), `services` (`deployed`, `pending`) y `usage` del ciclo (`byModel`, `byDay`; `costCents` solo para la administración) |
| POST | `/projects/:id/ai` | manage (session; en un proyecto de la empresa, también un token de administrador) | activa la IA: `{budgetCentsMonth?, rateLimitRpm?, redeploy?}` (los límites, solo la administración: `403 ai_key_limits_admin_only`) → 201 `{key, notices, redeployed, ai}`; `key` es el secreto, **una sola vez**. 409 `already_enabled` si ya tiene clave |
| POST | `/projects/:id/ai/rotate` | manage (session) | renueva la clave: `{redeploy?}` → `{key, redeployed, ai}` |
| DELETE | `/projects/:id/ai` | manage | desactiva la IA: revoca la clave → `{ok, redeployed, ai}` |

**Descuento comercial por plan y por cuenta.** Los planes llevan un `discount_pct`
que rebaja las facturas de todas sus cuentas; cada cuenta puede fijar su propio
`discount_pct` (null = hereda el del plan). Al generar el borrador del ciclo, el
descuento efectivo (`cuenta ?? plan ?? 0`) se aplica **sobre la base antes del IVA**
empujando una línea de descuento **por cada tipo impositivo** presente, de modo que
el desglose de IVA sigue cuadrando (la cuota se redondea una vez sobre la base ya
descontada) y ninguna base queda negativa. Se excluyen del descuento las líneas con
**precio negociado por cliente** (`unit_cents` de la suscripción), para no rebajar
dos veces un precio ya pactado. En una factura a medida el descuento se añade a mano
como línea negativa; una factura emitida es inmutable y conserva su descuento.

### 7.3 Proyectos, variables compartidas y GitHub
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/projects` | auth | proyectos accesibles (con meta); la `config` de cada servicio sale sin `webhookSecret` y con los valores de `buildArgs` tapados. Con `?resumen=1` (el panel, que la sondea cada 8 s), solo `repoUrl`, `image`, `template`, `icon` y si es una web estática (`staticSite: true`) |
| POST | `/projects` | admin/owner | crea proyecto (`{name, client?, workspaceId?, ai?}`); el propietario en su workspace, dentro de la cuota (409 si su cuenta ya no existe). Con `ai: true` activa además la IA del proyecto (§7.2.3) y la respuesta añade `ai`: `{ok: true, key, notices}` con el secreto una sola vez, o `{ok: false, error, code}`; el proyecto se crea igualmente (`code: session_required` con un token, que no puede emitir claves) |
| GET | `/projects/:id` | +access | proyecto + servicios con runtime y `pendingChanges` (cambios sin desplegar) + `activeDeploys` (despliegues vivos por servicio); `config` sin `webhookSecret` y con `buildArgs` tapados |
| PATCH | `/projects/:id` | manage | renombra; el admin además reasigna de workspace (la IA del proyecto se desactiva: su clave era de la cuenta anterior) |
| DELETE | `/projects/:id?confirm=<nombre>` | manage | elimina el proyecto con **todos sus datos** (§3.1): contenedores, volúmenes de todos sus servicios, imágenes construidas, copias de seguridad, red y alertas abiertas; libera sus reservas de dominio. `confirm` es el nombre visible exacto o el slug; sin él o si no coincide, 400 sin borrar nada. Sin Docker, 503 sin borrar nada; 409 si ya se está borrando; 409 `migration_open` con un cambio de dominio abierto que incluye el correo (§6.1); y 409 con `{error, warnings}` sin borrar volúmenes ni filas si un contenedor no se pudo retirar o un despliegue no terminó de cancelarse (reintentar es seguro). Lo que no se pudo retirar después va en `warnings` → `{ok, warnings, removed: {services, volumes[], images, backups}}`. Ya no existe la opción `volumes` |
| POST | `/projects/:id/deploy-all` | +access | despliega repos e imágenes del proyecto |
| GET | `/projects/:id/vars` | +access | variables compartidas; sin la sesión del navegador, los secretos van tapados con `•••` |
| PUT | `/projects/:id/vars` | +access | reemplaza variables compartidas; responde `affected` |
| PATCH | `/projects/:id/vars` | +access | aplica solo los cambios `{set, unset}` sobre las actuales (lo que usa el panel); responde `{vars, needsRedeploy, affected}` con los servicios que hay que volver a desplegar (cada uno con su `type`: el panel ofrece desplegar las apps y deja las bases de datos aparte, sin marcar, porque reiniciarlas corta el servicio y las variables compartidas rara vez les afectan) |
| GET | `/projects/:id/connectors` | +access | conectores del proyecto (sin tokens) + `hasGlobalToken` |
| POST | `/projects/:id/connectors` | +access | conecta un token (`{name, token}`; se verifica contra GitHub) |
| DELETE | `/connectors/:id` | +access | elimina un conector (sus servicios vuelven al token global) |
| POST | `/connectors/:id/test` | +access | revalida el token guardado contra GitHub |
| GET | `/connectors/:id/repos` | +access | repos visibles con ese token (para el selector; hasta 1000, propios, de colaborador y de organización) |
| GET | `/connectors/:id/repos/lookup?repo=` | +access | comprueba UN repo escrito a mano (`owner/repo` o URL) con ese token → `{repo}`; 404 con explicación si el token no lo ve |
| GET | `/connectors/:id/branches?repo=owner/repo` | +access | ramas del repo (hasta 500, la por defecto primero) |
| GET | `/connectors` | admin | todos los conectores de todos los proyectos (control central) |

**GitHub App** (§5.4). Es el camino recomendado y convive con los conectores:

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/github/app` | auth | estado de la App (`configured`, slug, `webhookUrl` con el dominio del panel, `panelReachable`); nombre y slug refrescados desde GitHub (≤ 1 vez/5 min). Para el admin, `webhookUrlActual`: la URL que tiene la App en GitHub (`GET /app/hook/config`, ≤ 1 vez/min) o `webhookUrlError` |
| POST | `/github/app/webhook-url` | admin (sesión o token, nunca `skg_`) | apunta el webhook de la App en GitHub al dominio del panel (`PATCH /app/hook/config`); la URL la decide el servidor. 400 `panel_not_public` si el panel no tiene dominio público; con un token, siempre que falte `SKYWAY_DOMAIN`. Audita `github_app_webhook_updated` |
| POST | `/github/app/manifest` | admin+sesión | manifiesto y URL de acción para crear la App desde el navegador (`{org?}`) |
| GET | `/github/app/setup?code&state` | admin+sesión | retorno de GitHub: canjea el código y guarda las credenciales |
| POST | `/github/app/disconnect` | admin+sesión | olvida las credenciales (la App sigue existiendo en GitHub) |
| GET | `/github/app/install?projectId=` | +access | 302 a GitHub para instalar la App (sin `projectId`, instalación global; solo admin) |
| GET | `/github/app/installed?installation_id&state` | auth | retorno de la instalación: registra la cuenta conectada. Sin `state` válido, un administrador con sesión la registra como global; una instalación ya conectada a otro proyecto o al servidor la reasigna solo el admin (`?github=instalacion_ajena`) |
| GET | `/projects/:id/github/installations` | +access | instalaciones usables desde el proyecto (las suyas y las globales) |
| GET | `/projects/:id/github/lookup?repo=` | +access | comprueba un repo sin cuenta elegida: con el token global si lo hay (solo para el administrador o en un proyecto sin cuenta), si no como anónimo → `{repo, credential: 'global'|'public'}`; 404 con explicación |
| GET | `/github/installations` | admin | todas las instalaciones (vista central) |
| POST | `/github/installations/:rowId/sync` | +access\* | refresca desde GitHub (repos elegidos, suspensión) |
| DELETE | `/github/installations/:rowId` | +access\* | quita la conexión (la App sigue instalada en GitHub) |
| GET | `/github/installations/:rowId/repos` | +access | repos que la instalación deja ver (`?projectId=` opcional: con una instalación global, acota el permiso a ese proyecto) |
| GET | `/github/installations/:rowId/repos/lookup?repo=` | +access | comprueba UN repo escrito a mano (`owner/repo` o URL) con la instalación → `{repo}`; 404 con explicación si la App no lo ve (`?projectId=` opcional) |
| GET | `/github/installations/:rowId/branches?repo=owner/repo` | +access | ramas del repo (hasta 500; `?projectId=` opcional, igual que arriba) |

\* Las instalaciones **globales** solo las gestiona el administrador.

**Conectores con token personal**: cualquier usuario con acceso al workspace
(clientes incluidos) conecta un token de su cuenta; al crear o editar un servicio
`git` elige la cuenta y el repo/rama. El token se guarda en el servidor, nunca se
devuelve, y solo se usa para listar repos y clonar. Todo queda auditado
(`connector_created`/`connector_deleted`, `github_installation_connected`/
`github_installation_removed`) y el admin lo controla desde Ajustes.

### 7.4 Servicios
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/templates` | auth | plantillas de BBDD disponibles, con sus variables de conexión (`conn`) |
| GET | `/stacks` | auth | catálogo de pilas de aplicaciones (§5.1) |
| POST | `/projects/:projectId/stacks` | +access | crea una pila entera: `{stack, prefix?, domain?}` → `{stack, prefix, publicUrl, services[], dns?}`; atómica (409 si choca un nombre); `domain` como en crear servicio (409 si ya lo usa otro servicio o está reservado), con su pareja con o sin www (§5.5) y la pila configurada con el principal (`publicUrl`); `services[].config` sin `webhookSecret`. `dns`: DNS automático del dominio (§7.13, solo admin con token) |
| POST | `/railway-templates/preview` | auth | vista previa de una plantilla pública de Railway: `{template, prefix?}` → `{plan}` (no crea nada); 20 por minuto y usuario, después 429 |
| POST | `/projects/:projectId/railway-templates` | +access | instala la plantilla en el proyecto: `{template, prefix?, domain?}` (§5.2); mismas garantías que las pilas, también `dns?` |
| POST | `/projects/:projectId/services` | +access | crea servicio (git/database/image, o `static`: una web estática subida a Skyway, §5.8 y §7.15, con `{name, domains?, spa?, cleanUrls?, deploy?, autoDomain?}`; `deploy: false` la crea sin desplegar y responde `deployment: null`, y `autoDomain: true` sin `domains` le da `<slug>.<dominio raíz>`); cada dominio debe ser un nombre de host válido (RFC 1123, se guarda en minúsculas y en el orden del dominio principal, §5.5), aquí y en el PATCH; se admiten acentos y «ñ» (se guardan en ASCII, *punycode*: `panadería.es` → `xn--panadera-i2a.es`, como en Mailway) y la URL pegada (se quitan esquema, ruta, puerto y punto final); cada dominio registrable o con www se guarda con su pareja con o sin www salvo los de `dominiosSinPareja` (opcional, máx. 200; la pareja que no se puede asignar se omite sin error, §5.5), y **no puede estar asignado a otro servicio** ni ser el del panel (`SKYWAY_DOMAIN`); fuera del proyecto de Mailway y salvo para el admin, tampoco uno de Mailway (su URL pública, panel, webmail, servidor de correo, los de las rutas de Traefik de sus contenedores, los que fueron suyos y el administrador no ha liberado, un dominio que publica en Traefik o un nombre de marca blanca de cualquier cliente, también esperando DNS) → 409 (`domainguard.ts`); en `git`, `env` opcional: variables con las que nace, antes del primer despliegue (§5.5), y `plan: {skip?, expect?, confirmMailboxAccess?}` opcional: aplica el plan de integraciones del repositorio antes del primer despliegue (§5.7; `skip` ⊂ `postgres`, `redis`, `mysql`, `mongo`, `minio`, `mail`, `empty`, validado antes de crear nada; `expect` es la huella del plan de `github/needs`: sin ella, o si el repositorio ya pide otra cosa, lo privilegiado queda pendiente) y la respuesta añade `plan: {result, plan, error}`. Para un administrador con el token de Cloudflare configurado, la respuesta añade `dns` con el resultado del DNS automático de cada dominio (§7.13). El nombre (aquí y en el PATCH, como el del proyecto) no admite saltos de línea ni caracteres de control → 400 |
| GET | `/services/:id` | +access | servicio + runtime + último deploy; `webhookSecret`, solo con la sesión del navegador; los valores de `buildArgs` salen tapados (`•••`). Añade `pendingChanges`, `autoDeploy` (servicios git con auto-deploy: `{pollSeconds, checkedAt, okAt, error, failingSince, lastSeenSha}`), `webhook` (`{url, coveredByApp}`: URL del webhook manual con el dominio del panel y si ya lo cubre la GitHub App) y `deploy` (`ServiceDeployInfo`: `{strategy: 'overlap'\|'recreate', reason: 'elegida'\|'base_de_datos'\|'estado'\|'sin_trafico'\|'con_trafico', automatic, calledByOthers, stopGraceSeconds, stopGraceSource: 'servicio'\|'railway'\|'defecto'}`: estrategia efectiva y su motivo, si otro servicio lo llama por la red interna y la gracia de parada efectiva con su origen, calculada con el entorno resuelto; §2) |
| PATCH | `/services/:id` | +access | edita `name`/`config` (recursos en caliente, en todas las réplicas); cada dominio **nuevo** registrable o con www llega con su pareja con o sin www salvo que esté en `config.dominiosSinPareja` (§5.5; la lista de renuncias se guarda limpia y, enviada sin `domains`, solo se filtra contra los actuales); los dominios **nuevos** pasan la misma comprobación que al crear (409), los que ya tenía el servicio se conservan; `domainsBase` opcional (lista de los dominios de los que parte quien edita): si no coincide con los actuales, unos `config.domains` iguales a la base se ignoran (se conservan los actuales) y unos distintos dan 409 («han cambiado mientras los editabas»); solo los nuevos pasan por el DNS automático, y solo con `domainsBase` (`dns`, §7.13, solo admin); la lista se guarda en el orden del dominio principal (§5.5), y un cambio solo de orden no cuenta como dominio nuevo (ni pide volver a desplegar si, ordenada, la lista queda igual); responde con `buildArgs` tapados, y un valor `•••` recibido conserva el build arg que ya había. `config` admite además `deployStrategy` (`'auto'`\|`'overlap'`\|`'recreate'`; `'auto'` lo deja sin fijar; se ignora en bases de datos), `stopGraceSeconds` (entero 0–600, también como cifras en texto; `null` o `""` lo dejan sin fijar; otro tipo da 400; en una base de datos, de 10 a 600: un valor menor da 400) y `stopCommand` (texto de hasta 1000 caracteres o `null`; vacío o `null` lo quita; se ignora en bases de datos; guardar uno nuevo exige el módulo «Terminal de comandos» y un workspace no suspendido, 403 si no, salvo a la administración, y queda en la auditoría como `service_stop_command` con los primeros 120 caracteres): ninguno pide volver a desplegar (la estrategia vale desde el siguiente despliegue y las paradas leen siempre la configuración actual). Al guardar `domains` o `port`, los demás servicios del proyecto cuyo entorno resuelto cambia (los que lo referencian con `${{<servicio>.PUBLIC_URL}}`, `INTERNAL_URL`…) quedan con cambios sin desplegar (`bumpConfigRev`) |
| DELETE | `/services/:id?confirm=<nombre>` | +access | elimina el servicio con **todos sus datos** (§3.1), salvo los volúmenes que comparta con otro servicio del proyecto; `confirm` (nombre o slug), 503 y los dos 409 como en proyectos → `{ok, warnings, removed: {volumes[], images, backups}}` |
| POST | `/services/:id/deploy` | +access | dispara despliegue manual (`{force: true}` recompila sin reutilizar imagen; `{commit: <SHA de 40>}` reconstruye ese commit, solo git); 409 `suspended_for_nonpayment` si la cuenta está suspendida por impago |
| POST | `/services/:id/{start,stop,restart}` | +access | acciones sobre el contenedor. Si el servicio no tiene un despliegue en cola o en marcha, antes retiran (o devuelven a su nombre) los restos de intercambios `--next`/`--prev` con parada limpia (un error ahí se registra y no impide la acción). `stop` detiene todas las réplicas en paralelo con parada limpia (comando al parar, SIGTERM y la gracia, después SIGKILL; §2), archiva su registro después de pararlas y responde además `forced: string[]`, las copias que no terminaron con SIGTERM a tiempo y se detuvieron con SIGKILL (el panel lo avisa). `restart` detiene a la vez todas las copias con la misma parada limpia y vuelve a arrancar cada contenedor (el mismo: conserva su identidad, §2), y también responde `forced`. Las dos responden además `initOnRedeploy: boolean`: alguna copia forzada se creó sin el init que llevan las nuevas (§2), y el panel pide volver a desplegar una vez en lugar de cambiar la aplicación. Tras «Reiniciar», el panel avisa «Servicio reiniciado» (el estado que se ve no cambia). Las dos responden cuando termina la parada: con un comando al parar y una gracia largos puede tardar hasta el doble de la gracia. Si un proxy corta antes la conexión (el de Cloudflare espera 100 s), la parada sigue en el servidor hasta el final; el estado se ve al recargar |
| GET | `/services/:id/env` | +access | (sin la sesión del navegador, los secretos van tapados con `•••`, `valorestapados.ts`) variables (crudas, resueltas, referencias con `vars`/`auto`/`connect`) y propuestas de la detección de dependencias (`needs`, `suggestions`, `missing`, `mail`, `manifest`, §5.5), más `repoPending`: lo que el `.env` del repositorio dejó sin valor en el último despliegue y sigue sin cubrir (sin lo definido en el servicio o compartido, lo que Skyway pone a ese servicio y lo que proponen el manifiesto o, sin él, el correo). El asistente de ayuda (`env:pending`) usa la misma lista |
| GET | `/services/:id/shares` | +access | compartir con otros proyectos (§5.5) → `{alias, port, reference, canManage, projects: [{id, name, slug, shared}]}`: los demás proyectos de la misma empresa a los que el usuario tiene acceso |
| PUT | `/services/:id/shares` | **manage** | `{projectIds}` deja el servicio compartido exactamente con esos proyectos → `{ok, shared, warnings}`. **manage** también sobre cada destino; 400 `invalid_project` si no existe, es el propio o es de otra empresa. Conecta o desconecta las copias en marcha (sin Docker queda para el próximo despliegue). Audita `service_shares_updated` |
| GET | `/services/:id/integrations` | +access | plan de integraciones del servicio sin efectos (§5.7) → `{plan, pending}`; `plan` null si no es de repositorio. `plan.fingerprint` es la huella que exige aprobar; cada recurso trae `canApprove` y `confirmation` |
| POST | `/services/:id/integrations/apply` | +access | `{skip?, expect?, confirmMailboxAccess?, redeploy?}` → `{result: {applied, pending, kept, blocked, created, errors}, plan, needsRedeploy, deploymentId}`. Lo inofensivo lo aplica cualquiera con acceso; las bases también; el correo solo **manage** (si no, `pending`). Lo privilegiado exige `expect` = `plan.fingerprint` del plan revisado (sin él, `pending`; si no coincide, **409** `{error, plan}` sin aplicar nada); reutilizar en SMTP un buzón existente exige además `confirmMailboxAccess`. Nunca pisa variables puestas a mano. 409 si ya se está aplicando. 10/min. Audita `service_integrations_applied` (nombres, nunca valores) |
| PUT | `/services/:id/env` | +access | reemplaza variables del servicio (la lista entera) |
| PATCH | `/services/:id/env` | +access | aplica solo los cambios `{set, unset}` sobre las variables actuales: lo que otro haya escrito entretanto (importación del `.env`, secretos del manifiesto, credenciales de Correo) se conserva. 400 `invalid_key` con un nombre no válido; un valor `•••` conserva el guardado, también en el PUT (400 `masked_value` si la variable no existe); responde `{vars, needsRedeploy}`, con los secretos tapados sin la sesión del navegador |
| POST | `/services/:id/env/import-repo` | +access | importa el `.env`/`.env.example` del repositorio de GitHub sin clonar: `{apply?: boolean}`; sin `apply` es vista previa (`report.imported[].value` relleno, nada se escribe); con `apply: true` crea las variables válidas, persiste el informe sin valores en `config.envImport` y devuelve `needsRedeploy`. Solo servicios git de GitHub (400 en el resto); 10 por minuto y usuario; auditado como `service_env_imported` |

### 7.5 Despliegues (logs por SSE)
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/services/:id/deployments` | +access | historial (25); en los servicios git, cada despliegue correcto lleva `imageAvailable` (si su imagen sigue en el servidor; ausente si Docker no responde) |
| GET | `/deployments/:id` | +access | detalle (incluye logs) |
| POST | `/deployments/:id/cancel` | +access | cancela uno en curso |
| POST | `/deployments/:id/rollback` | +access | redespliega una imagen anterior (solo git); 409 `image_purged` (con `commit`) si la imagen ya no está en el servidor, sin crear despliegue ni alerta |
| GET | `/deployments/:id/logs/stream` | +access | **SSE** de build/deploy |
| GET | `/deployments/:id/logs` | +access | registro de compilación y despliegue (`buildLogs`) y salida de la aplicación (`runtimeLogs`: del contenedor de esa versión si sigue vivo, si no la archivada). Con `?runtime=0` solo el de compilación y despliegue, sin consultar a Docker: es lo que pide la lista de despliegues |
| GET | `/deployments/:id/logs/download` | +access | registro completo del despliegue (compilación, despliegue y aplicación) como adjunto de texto |
| GET | `/deployments/:id/diagnostico` | +access | solo fallidos (400 `not_failed`). `{diagnostico: {id, title, cause, fix, evidence?, arreglos: [{id, titulo, cambios}]}, ia: {disponible, modelo, explicacion}}`. El diagnóstico se recalcula con las reglas actuales sobre el registro guardado y los arreglos con la configuración actual del servicio |
| POST | `/deployments/:id/arreglos` | +access | `{ids: string[] (1-10), desplegar?: boolean = true}` → `{aplicados, noDisponibles, deployment}`. Cada arreglo se recalcula en el servidor: los que ya no hacen falta van a `noDisponibles` sin tocar nada; si no se aplica ninguno, **409** `nothing_to_apply`. Las variables solo se añaden si faltan (nunca se pisan). Con `desplegar`, 202 y un despliegue nuevo. Audita `service_fix_applied` (títulos, nunca valores) |
| POST | `/deployments/:id/explicacion-ia` | +access | `{rehacer?: boolean}` → `{explicacion: {resumen, causa, pasos, modelo, creada}}`. Envía a Gemini (clave del operador, modelo `ai.explainModel`, por defecto `gemini-4-hydrogen`) el error, el diagnóstico, nombres de variables y un extracto del registro con los valores de las variables y lo que parece un secreto tachados. Se guarda en `deployments.ai_explanation`: sin `rehacer` devuelve la guardada sin otra llamada. 409 `ai_unavailable` sin clave o desactivada; 502 `ai_failed` con mensaje legible. 10 cada 10 min por usuario. Audita `deployment_ai_explained` |
| GET | `/projects/:id/deploys/stream` | +access | **SSE** del feed de despliegues del proyecto (evento `snapshot` + un `deploy` por cambio de fase). Independiente: pensado para agentes y automatizaciones que solo quieren los despliegues |
| GET | `/services/:id/logs/stream` | +access | **SSE** de logs de ejecución de todas las réplicas (cada línea con su cursor de tiempo, que viaja también como `id` del evento; las réplicas 2..n llevan prefijo `[rN]`). Si el contenedor se sustituye o se para, avisa (`notice`) y se vuelve a enganchar solo. Al reconectar, `Last-Event-ID` reanuda desde ese cursor |
| GET | `/services/:id/logs/tail` | +access | páginado hacia atrás: solo líneas **estrictamente** anteriores a un cursor (`?limit=&before=`) para cargar historial al subir. Docker filtra por segundos enteros: se pide de más y se recorta, y `hasMore` dice si queda historial |
| GET | `/services/:id/logs/download` | +access | descarga íntegra del log del contenedor como adjunto de texto (`?timestamps=1` para incluir sellos) |
| GET | `/projects/:id/metrics/stream` | +access | **SSE** de métricas en vivo del proyecto: `metrics` cada 2,5 s y, por la misma conexión, los despliegues (`deploys` al conectar + un `deploy` por cambio de fase). El panel abre solo esta, no las dos |
| GET | `/services/:id/metrics/history` | +access | histórico de consumo del servicio (`?hours=`): CPU/RAM (media y pico), red y disco |

**Consola de logs** (`web/src/components/LogViewer.tsx`, la misma en Logs,
Despliegues y la copia de datos; la lectura de cada línea, la búsqueda y qué se
pinta, en `components/registros/`). La lista de Despliegues enseña solo
compilación y despliegue; la salida de la aplicación está en Logs («Aplicación»)
y se llega desde cada versión con «Ver la salida de la aplicación de esta
versión».

- **Fecha y hora** en cada línea (`12 oct 14:03:22`, hora local), o solo la
  hora, UTC o tiempo transcurrido. Tocar una línea abre su detalle: fecha
  completa, ISO en UTC, JSON legible si la línea lo es, «Copiar línea» y, con
  filtros, «Ver en contexto» (quita los filtros y salta a esa línea).
- **Búsqueda** sin distinguir mayúsculas: palabras (todas), `"frase exacta"`,
  `-excluir`, `a OR b`, `/expresión regular/` y `level:error` / `level:warn`;
  más los botones Todo / Errores / Avisos. El nivel sale del propio log cuando
  lo declara (JSON, `level=`, etiqueta `ERROR`/`[warn]`, escala de pino) y, si
  no, de palabras completas (`TypeError`, `Traceback`, `✖`, `⚠`…).
- **En vivo**: al subir a leer, o con «En vivo» → pausa, la vista se congela y
  las líneas nuevas se cuentan en «Reanudar +N» sin mover lo que se lee. Las
  líneas de los streams se pintan por tandas de 60 ms (`web/src/logbatch.ts`).
- La vista (fecha, ajuste de línea, numeración) se recuerda en el navegador; en
  el móvil la numeración arranca apagada.

### 7.5.1 Copia de datos desde una base externa (§5.6)
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/services/:id/data-migration` | manage | si el motor lo admite y estado de la copia en curso |
| POST | `/services/:id/data-migration/test` | manage | comprueba que el origen responde (`{sourceUrl}`, máximo 2048 caracteres) |
| POST | `/services/:id/data-migration` | manage | lanza la copia (`{sourceUrl}`, máximo 2048 caracteres); el destino se sobrescribe |
| POST | `/services/:id/data-migration/cancel` | manage | corta la copia en marcha |
| GET | `/services/:id/data-migration/stream` | manage | **SSE** del log de la copia |

### 7.6 Consola de base de datos
La tienen las bases que crea Skyway (postgres, mysql, mongo, redis) y, además,
los servicios de tipo imagen que **son** un PostgreSQL —el `db` de la pila
Supabase, un `postgres:16` suelto, una plantilla de Railway—, reconocidos por el
icono que declara la pila o por el nombre de la imagen. El detalle del servicio
(`GET /services/:id`) lo dice en `dbConsole`, y el panel enseña la pestaña según
eso.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/services/:id/db/overview` | +access | esquema, tamaños y snippets |
| POST | `/services/:id/db/query` | +access | ejecuta (`{query, allowWrite}`); 60 por minuto y usuario, después 429 |
| GET | `/services/:id/db/browse-query` | +access | consulta sugerida (`?object=&mode=data\|describe`) |

### 7.7 Explorador de archivos (gestor tipo FTP)
Sin FTP ni credenciales: va por el socket de Docker con la sesión del panel. El
contenedor debe existir y estar en ejecución. Rutas absolutas; los `..` se
resuelven contra la raíz. Cada escritura queda auditada.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/services/:id/files?path=/` | +access | lista un directorio del contenedor |
| GET | `/services/:id/files/download?path=/abs/fichero` | +access | descarga un archivo (máx. 50 MB) |
| POST | `/services/:id/files/upload?path=/dir&name=fichero` | +access | sube binario `octet-stream` (máx. 100 MB) |
| POST | `/services/:id/files/mkdir` | +access | crea carpeta (`{path}`) |
| POST | `/services/:id/files/delete` | +access | borra (`{path, recursive?}`) |

Implementación: listar/crear/borrar usan `ls`/`mkdir`/`rm` vía exec; descargar y
subir usan la API de archivos de Docker (`getArchive`/`putArchive`) con un códec
tar mínimo propio (sin dependencias). Si la imagen no tiene shell (scratch/
distroless), el explorador lo indica y no está disponible.

### 7.8 Operaciones, backups y sistema
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| POST | `/services/:id/exec` | +access | ejecuta un comando (`sh -c`) en el contenedor (60 s; 20 por minuto y usuario, después 429) |
| GET | `/services/:id/backups` | +access | lista backups |
| POST | `/services/:id/backups` | +access | crea backup (dump dentro del contenedor) |
| GET | `/services/:id/backups/:file/download` | +access | descarga un backup |
| POST | `/services/:id/backups/:file/restore` | +access | restaura (`{confirm:true}`). Con el token de un administrador, 403 `approval_required` |
| DELETE | `/services/:id/backups/:file` | +access | borra un backup |
| GET | `/health` | público | `{ok, version, instancia, enEspera}`: `instancia` cambia en cada arranque y dice qué servidor contesta (§9.3) |
| GET | `/espera` | admin | servidor en espera (§9.3): `{espera: {motivo, desde, copia} \| null, dominio, atiende: {quien: 'este'\|'otro'\|'desconocido'\|'sin_nombre'}, impedimento}` |
| POST | `/espera/activar` | admin + session | `{sinComprobar?}`: el servidor empieza a cobrar, facturar y enviar correos. 409 `otro_servidor` si el nombre del panel lo atiende otro, o `sin_comprobar` si no se ha podido saber y no se envía `sinComprobar`. Audita `servidor_activado` |
| GET | `/system` | auth | versión, docker, nixpacks, host, disco (`dataDir` solo para admin) |
| GET | `/system/docker-usage` | admin | uso de Docker (imágenes/volúmenes/caché), del mismo `df` cacheado 60 s que Monitor |
| POST | `/system/prune` | admin | libera imágenes colgantes y caché de build |
| GET | `/system/red` | admin | aislamiento de red (§2) → `{docker, activo, traefik: {contenedor, encontrado, redes, sinConectar, sinReenvio} \| null, servicios: [{serviceId, service, projectId, project, red: 'propia'\|'compartida'\|'mixta', pendiente, enMarcha, plataforma}], plataforma: [{projectId, project, motivo: 'mailway'\|'elegido'\|'usa_mailway'}], pendientes, detenidos, avisos, migracion: {enCurso, total, hechos, actual, resultados: [{serviceId, service, project, estado: 'ok'\|'fallo'\|'omitido', detalle, deploymentId}], iniciada, terminada}}`. `servicios` son los que tienen dominio y alguna copia |
| PUT | `/system/red` | admin + session | `{aislamiento?: boolean, plataforma?: string[]}` (al menos uno; `plataforma` es la lista entera de proyectos elegidos; un id que no existe → 400 `invalid_project`). No recrea ningún contenedor: lo desplegado cambia con «aplicar» o al desplegarse; a un proyecto recién marcado se le conecta ya a `skyway-edge`. Un token de API recibe 403. Auditado (`network_isolation_changed`, `network_platform_projects_changed`). Devuelve el estado |
| POST | `/system/red/aplicar` | admin | `{serviceIds?: string[]}`: vuelve a desplegar, de uno en uno y en segundo plano, los servicios pendientes y en marcha (todos o los indicados) con la imagen que tienen → 202 `{total, estado}`; 200 con `total: 0` si no hay nada que cambiar; 409 si ya hay un cambio en curso; 503 sin Docker. Auditado (`network_isolation_applied`) |
| POST | `/system/red/conciliar` | admin | vuelve a conectar Traefik a las redes de borde y retira las huérfanas ahora → `{resultado: {traefik, conectadas, retiradas, plataforma, errores}, estado}`; 503 sin Docker |
| GET | `/system/orphans` | admin + session | datos sin proyecto (§3.1) → `{docker, volumes: [{name, sizeBytes, createdAt}], volumesError, backups: [{serviceId, files, sizeBytes, updatedAt}], confirmWord}`. Un token de API, aunque sea de administrador, recibe 403 |
| POST | `/system/orphans/purge` | admin + session | `{confirm: "eliminar", volumes?: string[], backups?: string[]}`: recalcula y borra solo lo que sigue siendo huérfano → `{deleted: {volumes, backups}, skipped: [{kind, name, reason}], failed: [{kind, name, error}]}`. 400 sin la palabra o sin nada que borrar; 503 si hay volúmenes y Docker no responde. Audita cada borrado |
| GET | `/system/backups` | admin | snapshots del propio skyway.db (+ retención) |
| POST | `/system/backups` | admin | crea un snapshot ahora (VACUUM INTO en otro hilo); si ya hay uno en marcha, devuelve ese |
| GET | `/system/backups/:file/download` | admin + session | descarga un snapshot (.db restaurable). Exige sesión de navegador: lleva en claro los secretos que la API nunca devuelve (token de Cloudflare, de Mailway, de GitHub…) |
| DELETE | `/system/backups/:file` | admin | borra un snapshot |
| GET | `/system/ordenes` | admin | órdenes del servidor (§9.2): `{activas, instaladas, enCurso, pendientes, historial, versiones, actualizado, accesos}` (`accesos`: última comprobación de SSH y de los puertos abiertos, o null; [ESCUDO.md](ESCUDO.md), «SSH y puertos»). Lee lo que deja el host en `DATA_DIR/ordenes/estado.json` con tolerancia: un fichero roto no rompe la respuesta y una orden en curso con más de 3 h no cuenta |
| POST | `/system/ordenes` | admin | `{accion: 'actualizar', pieza: 'skyway'\|'mailway', motivo}`, `{accion: 'reiniciar', pieza: 'skyway'\|'traefik'\|'mailway', motivo}`, `{accion: 'activar', pieza: 'parches'\|'traslado', motivo}` o `{accion: 'desactivar', pieza: 'traslado', motivo}` → 202 `{ok, orden}`. Sin más campos: ni rama, ni commit, ni opciones. 400 `orden_no_valida`; 409 `ordenes_no_instaladas`, `ordenes_desactivadas` u `ordenes_ocupadas`; 429 `ordenes_demasiadas` (6 por hora) u `ordenes_en_pausa` (2 minutos, con `Retry-After`); 500 `orden_no_registrada`. Audita `orden_servidor` con el motivo. Fuera de `RUTAS_GESTION` |
| GET | `/system/copias-externas` | admin | copias externas (docs/COPIAS.md): `{instalada, estado, estadoIlegible, ejecuciones, kit, kitDisponible, kitPreparando, kitInterrumpido, peticiones, peticionesPendientes, enCurso, enCursoInterrumpido, ocupada, receptor, huellaClave, repositorios}` (`huellaClave`: SHA-256 de la clave pública del host, la misma que da `sudo skyway copias huella`). Lee lo que deja el host en `DATA_DIR/copias` (estado.json, ejecuciones.json, kit.json) con tolerancia: un fichero roto o ausente no rompe la respuesta; una operación en curso con más de 12 h cuenta como interrumpida. Cada proyecto de una copia lleva `enPanel` |
| POST | `/system/copias-externas/peticiones` | admin | `{accion: 'copia'\|'comprobar'}`, `{accion: 'ensayo', proyecto?, buzon?, web?, documento?, ejecucion?}` (al menos uno de los cuatro primeros; docs/COPIAS.md §8.2) o `{accion: 'kit', alcance: 'todo'\|'skyway'\|'correo'\|'proyecto', proyecto?, ejecucion?}` → 202 `{ok, peticion}`: escribe la petición (temporal en `copias/` y renombrado a `copias/peticiones/`), que atiende la unidad `skyway-copias-peticiones` del host; el panel nunca ejecuta nada en el host. 400 `peticion_no_valida`; 404 `proyecto_no_encontrado` o `web_no_encontrada`; 409 `copias_no_instaladas`, `copias_desactivadas` (sin la copia diaria activa no hay quien atienda) o `copias_ocupadas` (una petición pendiente o una operación en curso); 500 `peticion_no_registrada`. Audita `copias_externas_peticion` |
| GET | `/system/copias-externas/kit` | admin + session | descarga el kit (ZIP con los datos cifrados de la copia: exige sesión de navegador, como `/system/backups/:file/download`). Solo el nombre de `kit.json` con su patrón, sin enlaces simbólicos. 404 `kit_no_disponible`. Audita `copias_externas_kit_descargado` |
| POST | `/system/copias-externas/configuracion` | admin + session | destino de las copias desde el panel (docs/COPIAS.md §1.0): `{proveedor: 'drive'\|'backblaze'\|'otro', endpoint?, region?, bucket?, prefijo?, hora?, retencion?, claveId?, claveSecreta?, driveToken?, driveClienteId?, driveClienteSecreto?, contrasena?, avisoUrl?}` → 202. Cada secreto se cifra al momento con `copias/clave-publica.pem` (RSA-OAEP SHA-256, en bloques) y solo viaja cifrado en la petición; nunca se guarda en claro ni se devuelve. Con `drive`, `driveToken`, `driveClienteId` y `driveClienteSecreto` son obligatorios (cliente de Google propio, docs/COPIAS.md §1.6). La contraseña es obligatoria si el host no tiene una y se rechaza si ya la tiene (400 `contrasena_obligatoria`, `contrasena_guardada`). 400 `peticion_no_valida`; 409 `copias_no_preparadas` (sin clave pública del host: `sudo skyway copias preparar`) o `copias_ocupadas`. Audita `copias_externas_configuracion` (proveedor, bucket y carpeta) |
| POST | `/system/copias-externas/ajustes` | admin + session | `{hora?, retencion?, avisoUrl? \| quitarAviso?, borradoCorreo?}` → 202; el vigilante externo va cifrado igual. 409 `copias_no_instaladas`, `copias_no_preparadas`, `copias_ocupadas`. Audita `copias_externas_ajustes` |
| POST | `/system/copias-externas/segunda-contrasena` | admin + session | `{operacion: 'anadir'\|'cambiar', contrasena, etiqueta, actual}` o `{operacion: 'quitar', actual}` → 202 `{ok, peticion}`: otra contraseña que abre las mismas copias (docs/COPIAS.md §9.4). `actual` es la de la cuenta de quien lo pide; `contrasena`, de 20 a 128 caracteres, viaja cifrada para el host, que no la guarda. El resultado, en `estado.segundaContrasena` (`{otras, etiqueta, desde}`) y en `estado.ultimaPeticion`. Límite de 10 cada 15 minutos. 400 `peticion_no_valida` o `invalid_password`; 409 `segunda_contrasena` (ya hay una, o no hay ninguna), `copias_no_instaladas`, `copias_no_preparadas` o `copias_ocupadas`. Audita `copias_externas_segunda_contrasena` (o `…_segunda_rechazada`) y crea la alerta `copias_externas_contrasena` |
| PUT | `/system/copias-externas/repositorios` | admin + session | `{repositorios: ['propietario/repositorio', …]}` (20 como máximo) → `{ok, repositorios}`: los que guarda la copia diaria además de los que se despliegan (docs/COPIAS.md §2.4). Los nuevos se comprueban con la conexión de GitHub del operador. 400 `repositorios_no_validos` o `repositorio_sin_acceso`. Audita `copias_externas_repositorios` |
| DELETE | `/system/copias-externas/kit` | admin | borra el kit y `kit.json` (si el nombre de `kit.json` no es válido, solo `kit.json`). 404 `kit_no_disponible`, 409 `kit_en_preparacion`, 500 `kit_no_eliminado`. Audita `copias_externas_kit_eliminado` |
| GET | `/settings` | admin | ajustes (secretos como booleanos; sin la sesión del navegador, las direcciones del webhook y de Discord, tapadas) + `traefikAcme: {status: ok/missing/invalid/unknown, email}` (correo real de Traefik) + `defaults.keepImages` |
| PUT | `/settings` | admin | guarda ajustes (dominio, TLS, token GitHub, alertas, `keepImages` 1–50 o vacío → 400 `invalid_keep_images`); con un token, ningún `alert*` (403 `session_required`); `rootDomain` debe ser un nombre de host válido o vacío; `serverIpv6`, una IPv6 sin identificador de zona (`fe80::1%eth0` da 400: ningún DNS la publica) o vacía |
| POST | `/settings/github/test` | admin | valida el token de GitHub |
| DELETE | `/settings/github` | admin | borra el token de GitHub |
| POST | `/settings/alerts/test` | admin | envía notificación de prueba |

### 7.9 Seguridad, alertas y monitor
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/security` | admin | hallazgos, nota y logins fallidos 24 h |
| GET | `/audit` | admin | registro de auditoría (`?limit=&action=`, `action` de hasta 80 caracteres) |
| POST | `/security/rotate-sessions` | admin | invalida todas las sesiones |
| GET | `/alerts` | auth | alertas del ámbito del usuario (`?open=&limit=`); `enlace` es la pantalla del panel donde se arregla cada una, o `null` |
| POST | `/alerts/read-all` | auth | marca todas como leídas; con un token, salvo los avisos de lo hecho con un token. `unread` no cuenta las resueltas. Un `cambio_sin_sesion` idéntico al último abierto con su título no crea otro: sube ese y vuelve a contar como no leído |
| POST | `/alerts/:id/resolve` | auth | resuelve una alerta accesible; los avisos de lo hecho con un token (`AVISOS_DE_TOKEN`), solo con la sesión del navegador |
| GET | `/monitor/overview` | auth | todos los servicios accesibles con estado/consumo |
| GET | `/monitor/logs/search` | auth | busca texto en logs (`?q=&tail=&projectId=`); 4 contenedores a la vez y 15 s en total (`timedOut`, `truncated`); 10 por minuto y usuario, después 429 |
| GET | `/monitor/disk` | auth | disco por servicio (+ host/Docker si admin) |
| GET | `/monitor/host-history` | auth | histórico de carga, RAM y disco del host (`?hours=`) |
| GET | `/websites` | auth | vista de sitios web (servicios con dominio) |
| GET | `/visits?days=` | auth | visitas de las webs accesibles (`days` 1 a 366, 30 por defecto) → `{period, recording, count, sites}` ([VISITAS.md](VISITAS.md)). `recording: false`: Traefik no escribe el registro y los ceros no significan nada |
| GET | `/visits/:id?days=` | auth | visitas de una web, por día, con sus páginas y procedencias → `{period, recording, site}`; 404 si no se mide |
| GET | `/analytics?days=`, `/analytics/:id?days=` | auth | analítica completa de las webs propias: resumen y detalle ([ANALITICA.md](ANALITICA.md)); 404 si la web no la tiene |
| GET, PUT, DELETE | `/google-reviews`, `/google-reviews/:id/key` | admin (la clave, con sesión) | reseñas de Google: usos de hoy, webs y la clave de cada una, que nunca se devuelve ([RESENAS-GOOGLE.md](RESENAS-GOOGLE.md)) |
| GET | `/analytics/:id/visits?days=&page=&contact=1&path=`, `/analytics/:id/visits.csv?days=` | auth | visitas una a una, con sus pasos, y su descarga |
| GET, DELETE | `/analytics/:id/visitors/:number` | admin | datos de un número de visitante y su borrado (solicitudes de acceso y supresión) |
| GET | `/analytics/:id/consents?number=` | admin | prueba del permiso de cookies de una web (`config.pruebaCookies`), con el texto de cada versión del aviso; con `number`, la de un número; responde aunque la web ya no exista |

### 7.10 Dominios, estado público, importación y webhooks
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/domains/server-ip` | auth | `{ip, source, ipv6}`: IP del servidor (configurada o detectada) y la IPv6 de Ajustes (`null` si no se ha indicado) |
| GET | `/domains/config` | auth | `{rootDomain, tls, tlsBlocked}`: lo que necesita el editor de dominios de cualquier usuario (los ajustes completos siguen siendo solo admin). `tls` es el TLS efectivo; `tlsBlocked`, que está activado en el panel pero Traefik tiene un correo que Let's Encrypt rechaza (vacío no cuenta) |
| GET | `/projects/:id/github/needs` | +access | dependencias del repo antes de crearlo (`repo`, `branch`, `rootDir?`, `source?`, `name?`): `needs`, `suggestions`, `missing`, `mail`, `manifest`, `envFile` (§5.5) y `plan`, el plan de integraciones sin efectos (§5.7) |
| POST | `/domains/check` | auth | verifica DNS de un dominio (`{domain, sinCache?}`) → `{check: {domain, status, resolvedIps, resolvedIpv6, expectedIp, zone, name, caa, message, viaCloudflare?, sinCache?}}`. Con `sinCache: true` (botón «Volver a comprobar» del editor) los A y AAAA se preguntan a los servidores DNS del propio dominio —sus NS, del proveedor que sea— en vez de al resolutor del servidor, que guarda la respuesta anterior lo que diga su TTL; un CNAME que sale de la zona se sigue hasta 8 saltos, y si no se puede preguntar a esos servidores (o no dan ningún A: un subdominio delegado) se comprueba como siempre, sin `sinCache` en la respuesta. Lo que dijeron se usa también en las comprobaciones normales de ese dominio durante 30 minutos, para que la repetición automática no vuelva a la IP de la caché. Entre dos comprobaciones sin caché del mismo dominio hay que esperar 60 s: antes, 429 con `Retry-After`, `code: 'espera_sin_cache'` y `retryAfter` (segundos), sin preguntar a nadie; `status`: `ok`, `wrong_ip` (el A no es el del servidor, hay **otro A además del suyo** —el del hosting anterior, que un importador de zona no sustituye— o, sin el proxy de Cloudflare, un **AAAA que no es la IPv6 del servidor**: los visitantes con IPv6 y Let's Encrypt irían allí), `cloudflare_proxy` (resuelve solo a IP del proxy de Cloudflare y no se ha podido ver a dónde lleva), `cloudflare_flexible` (con el proxy apunta aquí, pero Cloudflare entra en el bucle de redirecciones del modo SSL/TLS «Flexible»), `caa` (apunta aquí, pero el CAA más cercano —el del nombre o el de su padre más próximo que tenga— no autoriza a `letsencrypt.org`; solo con HTTPS configurado; `caa = {name, issuers}` y el mensaje da el registro exacto, `0 issue "letsencrypt.org"`; un CAA que no se pudo consultar no lo impide), `no_record` o `unknown`; `message` es siempre una sola frase. `zone`/`name`: la zona del dominio y el nombre del registro según la lista de sufijos públicos (`www.panaderia.com.es` → zona `panaderia.com.es`, nombre `www`; `@` para el propio dominio; `null` si no se sabe); el editor los usa en las instrucciones. Solo para el administrador, un nombre con el proxy se comprueba con la API de Cloudflare (solo lectura, `verificarEnCloudflare`: sigue un CNAME hasta tres saltos y el comodín más cercano) y, si apunta aquí, sale `ok` con `viaCloudflare: true` (o `cloudflare_flexible`, si con HTTPS la portada pedida a través de Cloudflare redirige a sí misma); si apunta a otro sitio, `wrong_ip`. La API manda sobre el proxy mientras el DNS público se pone al día: un nombre que aún resuelve a la IP del servidor pero ya tiene el proxy sale con `viaCloudflare: true`, y uno que aún resuelve a Cloudflare pero ya no lo tiene, `ok` sin él. Para cualquier otro no sale ninguna petición a Cloudflare ni a la web; 30 por minuto y usuario, después 429 (el editor repite sola la comprobación de los dominios pendientes por debajo de ese tope) |
| GET | `/public/status/:token` | público | página de estado pública (cacheada) |
| GET | `/public/error/:codigo` | público | página de error de las webs alojadas (§2, «Páginas de error») para un código de 400 a 599, con ese código de estado: HTML, `{error}` en JSON o texto según `Accept`. La pide Traefik cuando un contenedor no contesta; no lee nada más de la petición. Otro valor responde 404 |
| GET | `/public/error/sin-web`, `/public/error/parada` | público | las de las rutas de último recurso: 404 «Web no encontrada» (el dominio no es de ningún servicio) y 503 «Servicio no disponible» (es de un servicio que no está en marcha) |
| GET | `/projects/:id/status-page` | +access | config de la página de estado |
| POST | `/projects/:id/status-page` | admin | activa/desactiva y aviso |
| POST | `/projects/:id/status-page/rotate` | admin | rota el token del enlace |
| GET | `/projects/:id/import-report` | +access | informe de importación de Railway |
| DELETE | `/projects/:id/import-report` | +access | borra el informe (auditado como `import_report_deleted`) |
| POST | `/import/railway/projects` | admin | lista proyectos de Railway (`{token}`) |
| POST | `/import/railway/analyze` | admin | plan de importación (sin valores de variables) |
| POST | `/import/railway/run` | admin | ejecuta la importación; los dominios propios que ya usa otro servicio (o el panel) se omiten con una nota en el informe. `dnsDomains` (opcional): los dominios que el admin marca en la vista previa para el DNS automático (§7.13); solo esos, y solo si el proyecto importado los sirve, reciben su registro (los demás los eligió quien los puso en Railway, que no exige demostrar la propiedad) y la respuesta añade `dns`. Los que aún apuntan a Railway son conflictos y no se tocan |
| POST | `/webhooks/github/app` | público (HMAC de la App) | webhook **único** de la GitHub App: reparte cada push entre los servicios que apuntan a ese repo y esa rama y cuyo proyecto tenga conectada esa instalación; también sincroniza altas, bajas y suspensiones de instalaciones |
| POST | `/webhooks/github/:serviceId` | público (HMAC) | auto-deploy por servicio en push (firma verificada); respeta `autoDeploy` y deduplica como el de la App: commit ya desplegado o en curso, o un despliegue vivo que aún no ha clonado → `ignored`; complementa al sondeo interno de `autodeploy.ts` |
| POST | `/webhooks/stripe` | público (firma Stripe) | marca la factura como pagada al confirmarse el cobro (`checkout.session.completed` y `checkout.session.async_payment_succeeded`, con la misma conciliación que el enlace de pago, `conciliarCobroStripe`); firma `Stripe-Signature` verificada (HMAC-SHA256 con tolerancia temporal anti-replay); exige `payment_status == paid`; idempotente. `completed` sin cobrar marca la factura con el cobro en curso y `async_payment_failed` quita la marca. `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`, `payment_intent.partially_funded` y `cash_balance.funds_available` solo avisan (alerta crítica `stripe_…`, sin tocar la factura; `stripeavisos.ts`). La de una reclamación dice de qué factura y cuenta es (por el cargo apuntado en `stripe_cobros`) y hasta cuándo se responde; al cerrarse se resuelve y, si se ha perdido, sale otra. Las peticiones a Stripe fijan `Stripe-Version` (`STRIPE_API_VERSION`, en `stripe.ts`): crea el endpoint con esa misma versión y esos eventos |
| POST | `/webhooks/qonto` | público (firma Qonto) | aviso de Qonto (`v1/transactions`); comprueba `X-Qonto-Signature` con el secreto guardado (401 si no cuadra, 400 sin aviso activo) y solo programa una lectura de los ingresos por la API (§6.13); el cuerpo no se usa como dato |

### 7.11 Ayuda y asistente
| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/help/faq` | auth | `{categories, entries}`: preguntas frecuentes en español con categoría, palabras clave y enlaces internos |
| POST | `/help/ask` | auth | `{question, serviceId?}` → `{answer, matches, issues, links}`. Determinista: busca en la FAQ (acentos y plurales normalizados) y, si la pregunta indica un fallo, revisa el servicio indicado (o el que nombre la pregunta) a fondo; sin servicio, revisa en ligero todos los accesibles. 30 por minuto y usuario; 404 si el servicio no es accesible |
| GET | `/help/issues?serviceId=` | auth | `{issues, scanned}`: con `serviceId`, revisión profunda (incluye la cola de logs de la app); sin él, revisión ligera de hasta 60 servicios accesibles (despliegue fallido, contenedor caído o reiniciándose, referencias sin resolver, variables pendientes) |

### 7.12 Correo (Mailway)
Los errores de Mailway se devuelven con su mensaje: 400/404/409/429 tal cual y el
resto como **502** (nunca 401, que la interfaz interpretaría como sesión caducada).
Sin Mailway configurado o sin correo activado en el proyecto: **409**. Las rutas
de proyecto exigen además el módulo `mail` en la cuenta (los administradores lo
traspasan). «manage» = administrador o propietario de la cuenta del proyecto.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/traefik/mailway` | público¹ | configuración dinámica **saneada** para el proveedor HTTP de Traefik, más la prepublicación y las redirecciones del cambio de dominio, los routers de `SKYWAY_DOMAIN_EXTRA` y las rutas de último recurso de las páginas de error (§2; `{}` si no hay nada, también sin Mailway). ¹Responde 404 si la petición trae `X-Forwarded-*`/`X-Real-IP`/`Forwarded` (llegó desde internet a través de Traefik). Siempre 200: si Mailway falla, la última buena (memoria → `settings`), vuelta a sanear. En cada lectura obtiene también, en paralelo y con plazo de 5 s, todos los nombres de marca blanca de la instancia (`GET /api/whitelabel/domains`), que ningún servicio de un cliente puede asignarse; si falla, se conserva la lista anterior |
| GET | `/mailway/status` | auth | `{configured, panelUrl}` (la interfaz decide si muestra «Correo») |
| GET | `/mailway/config` | admin | `{configured, baseUrl, serviceId, serviceName, internalUrl, hasToken, panelUrl, defaultPlanId, traefik:{routers, dropped, syncedAt, error}, previousHosts:[{host, lastSeen}]}`. Nunca devuelve el token. `previousHosts`: nombres que fueron de la instancia y siguen reservados |
| DELETE | `/mailway/previous-hosts/:host` | admin + session | libera un nombre anterior de Mailway (un servidor de correo o un webmail que ya no se usan): desde entonces, cualquier servicio puede asignárselo → `{ok, config}`; 404 si no estaba. Audita `mailway_host_released` |
| PUT | `/mailway/config` | admin + session | `{baseUrl?, token?, serviceId?, defaultPlanId?}` (`''` borra). `token` debe empezar por `mwt_`. Si cambian la URL o el servicio, 400 cuando el dominio de la URL lo sirve un servicio de Skyway que no es del proyecto de Mailway (el token viajaría hasta él). Quitar el token **no** retira las rutas de Traefik. Audita `mailway_config_updated` (campos, sin valores). Desde la terminal del servidor hace lo mismo `tools/mailway.js conectar` (§9), con el actor `sistema` |
| POST | `/mailway/disconnect` | admin + session | borra dirección, token, servicio, plan predeterminado y hosts, **retira las rutas de Mailway de Traefik** (y su copia guardada) y libera los nombres de marca blanca reservados. Los hosts de la instancia (y el de la URL) pasan a `previousHosts`: su DNS sigue apuntando aquí. Los vínculos de los proyectos se conservan. Audita `mailway_disconnected` |
| GET | `/mailway/plans` | admin | `{plans, defaultPlanId}` para elegir el plan predeterminado |
| POST | `/mailway/test` | admin | `{baseUrl?, token?, serviceId?}` opcionales (probar sin guardar) → `{ok, info:{version, brandName, mailHostname, webmailUrl, panelUrl, role, email, features}, warnings}`; avisa si el token no es de administrador. Las URLs que no son http(s) llegan como `null`. 12/min |
| GET | `/projects/:id/mail` | auth + access | `{moduleEnabled, configured, canManage, isAdmin, accountSuspended, linked, notice?, panelUrl, features, link?, summary?, account?, suggestedDomains, renewals?}`. Recupera el vínculo si Mailway tiene un cliente con la referencia propia del proyecto (con la de su cuenta no: la comparten todos sus proyectos); si el cliente ya no existe o ya no lleva exactamente esa referencia, `notice` lo explica (sin `summary`) y se puede desactivar. `summary.apiKeys[]` incluye `senderMailboxId` y `createdBySkyway`; `summary.appPasswords[]`, `invalidatedAt` (la invalidó un cambio de motor de Mailway; `null` si no o con un Mailway anterior). `renewals` = `{[serviceId]: {status:'renewed'\|'waiting'\|'failed', reason, renewedAt, mailbox, deployment:{id, status}\|null}}`: renovaciones automáticas de las contraseñas de aplicación de sus servicios (ver «Correo (Mailway)»). Si quien la pide gestiona el proyecto, antes renueva las invalidadas de los servicios del proyecto (espera como mucho 8 s; si Mailway tarda, sigue en segundo plano) y devuelve el resumen de después; un intento fallido no se repite en esta ruta hasta pasado un minuto. `features.webmailAutomatico` = interruptor global del webmail automático de Mailway (`null` si no lo tiene) y `summary.webmail` = `{automatico, domains:[{hostname, status, detail, automatico, isPrimary, url, conflict}]}` (`null` con un Mailway sin la función; solo nombres que cuelgan de un dominio del cliente, sin identificadores de Mailway; `url` solo en servicio y sin conflicto). En un proyecto de una cuenta, `account` = `{workspaceName, shared, projects, ownClient}`: si el cliente es el de la cuenta, los otros proyectos de la cuenta que lo usan (solo los que el usuario puede ver) y, si el proyecto conserva su propio cliente porque la cuenta ya tenía otro, `ownClient.workspaceClientName`; al leerlo, el vínculo de antes pasa al cliente de la cuenta y el nombre del cliente se alinea con el de la cuenta (ver «Correo (Mailway)»). `suggestedDomains` (máx. 8): dominios registrables de los dominios de los servicios del proyecto según la lista de sufijos públicos (`api.empresa.com` → `empresa.com`; nada bajo sufijos privados como `github.io`), sin los que ya tiene el cliente, el origen de un cambio de dominio con correo que no esté cancelado (§6.1) ni los de la plataforma (registrables de `SKYWAY_DOMAIN`, del `rootDomain` y de los hosts de Mailway); `[]` sin módulo, sin Mailway o con `notice` |
| GET | `/projects/:id/mail/options` | manage | `{plans, clients, defaultPlanId, canChoosePlan, defaultName, previous, workspace}`: el administrador ve todos los planes y los clientes (con `available`/`linkedTo`: no se puede elegir uno vinculado a un proyecto de otra cuenta ni con la referencia de otro proyecto, otra cuenta u otra integración); el propietario, solo el plan que se le asignará. `previous` = `{clientName, available, reason}` del cliente anterior del proyecto. En un proyecto de una cuenta, `workspace` = `{name, client}`: `defaultName` es el nombre de la cuenta y, si la cuenta ya tiene cliente (`client` = `{name, planName}`), no hay clientes que elegir, ni plan, ni cliente anterior |
| POST | `/projects/:id/mail/link` | manage | `{mode:'create', name?(2-80), planId?, contactEmail?}` (ensure por referencia externa; `planId` distinto del predeterminado → 403 salvo admin; sin nombre, el del proyecto o «Proyecto X» si tiene 1 carácter), `{mode:'previous'}` (recupera el cliente anterior si su referencia está libre; 409 si otra integración lo tiene) o `{mode:'existing', clientId}` (solo admin; 409 si está vinculado a un proyecto de otra cuenta o lleva la referencia de otro proyecto, otra cuenta u otra integración). En un proyecto de una cuenta: si la cuenta ya tiene cliente (`skyway:workspace:<id>`), el proyecto se vincula a él (`created: false`, sin crear nada; otro `clientId` o cliente anterior → 409); si no, el cliente creado, recuperado o vinculado pasa a ser el de la cuenta (referencia de la cuenta con `PUT …/link` y nombre de la cuenta; el `name` del cuerpo no cuenta). Si otro cliente ya tiene la referencia de la cuenta, el `409 external_ref_in_use` de Mailway se traslada con su mensaje. 403 con la cuenta suspendida |
| DELETE | `/projects/:id/mail/link` | manage | retira solo el vínculo de este proyecto → `{ok, released, workspaceClient}`. El cliente de una cuenta conserva la referencia de la cuenta (`workspaceClient: true`), aunque fuera el último proyecto: al volver a activar el correo, el proyecto se vincula al mismo cliente. Un cliente propio, como siempre: suelta su referencia en Mailway **solo si todavía la lleva** (si es de otra integración no se toca) y se recuerda para recuperarlo. Skyway deja de renovar las contraseñas de aplicación de sus servicios: olvida lo anotado y resuelve sus avisos. 409 `migration_open` con un cambio de dominio abierto que incluye el correo (§6.1) |
| GET | `/projects/:id/mail/domain-check` | auth + access | `?domain=`: dónde recibe hoy el correo un dominio, **antes** de darlo de alta (no da de alta nada) → `{domain, recepcion: 'otro'\|'aqui'\|'sin_mx'\|'desconocido', mx[], dnsAutomatico}`. Lo mide Skyway (MX públicos frente al servidor de correo de Mailway). `dnsAutomatico`: al administrador se le ofrece el DNS automático. La interfaz pide confirmación con `otro` (añadirlo no mueve el correo, pero el DNS automático, el fichero de zona y lo que se envía al dominio desde aquí sí le afectan). 30/min |
| POST | `/projects/:id/mail/domains` | auth + access | `{domain, autoDns?}` → `{domain, cloudflare, cloudflareReason}` (201). `autoDns` solo cuenta para el administrador: `true` lo pide, `false` no; **sin él, si el MX del dominio apunta a otro proveedor —o no se puede saber, porque el DNS no responde o no se conoce el servidor de correo— no se pide** y `cloudflareReason` lo explica (un Mailway hasta la 1.2 crearía su SPF y un DMARC `p=reject` que rompen el correo saliente del proveedor actual, de la web en otro hosting y de herramientas como Mailchimp). Comprueba la referencia del cliente; 403 con la cuenta suspendida, 409 con el cliente suspendido en Mailway. Para un administrador se envía `autoDns: true` solo si Mailway tiene Cloudflare (`features.cloudflare`) y declara `features.cloudflareSoloCrear` (1.1 o posterior): Mailway crea en Cloudflare los registros que faltan (también con las cuentas de la instancia) sin modificar ninguno existente (ni el SPF, ni un proxy), y `cloudflare` = `{applied, errors, skipped}` o `cloudflareReason` explica por qué no. Con un Mailway anterior no se pide y `cloudflareReason` dice que hay que actualizarlo; sin Cloudflare en Mailway no se pide ni se avisa. Para quien no es admin va con `autoDns: false` y `?soloCliente=1` (`cloudflare: null`): el alta de un cliente nunca escribe en las zonas del operador. Cada dominio incluye `recepcionExterna` (`true`/`false` con Mailway posterior a la 1.2; `null` con uno anterior) y, en cada comprobación DNS, `suggested`: el valor con el que **sustituir** el registro existente (el SPF actual con lo que le falta, el que calcula Mailway o, con uno anterior, Skyway: los mecanismos del propuesto que faltan, delante de su `all`, con `a:<servidor de correo>` en lugar de `mx` mientras la comprobación del MX de ese nombre no sea correcta, porque con el MX en otro proveedor `mx` autorizaría a ese proveedor y no a este servidor). Con un Mailway que ya lo calcula (el que informa `recepcionExterna`), Skyway no inventa ninguno si no lo manda. La tarjeta copia en cada fila SPF el valor de su nombre en lugar del SPF del motor. Cada dominio incluye también `ownershipVerifiedAt`, `ownershipPending` y `ownershipRecord` (`{type, name, content}`, el TXT que prueba la propiedad): mientras la propiedad esté pendiente, Mailway responde 409 `domain_ownership_pending` al crear buzones y la interfaz muestra «Propiedad pendiente» con el TXT. A quien no es administrador, Mailway (desde su #244) le pide ese TXT antes de crear el dominio: 409 `{error, code, propiedad: {domain, record}}` con `code` `domain_ownership_required` (no está publicado) o `domain_ownership_unchecked` (el DNS no contesta); no se ha creado nada y se repite la misma petición |
| POST | `/projects/:id/mail/domains/:domainId/verify` | auth + access | vuelve a comprobar el DNS |
| GET | `/projects/:id/mail/domains/:domainId/dns` | auth + access | `{records:[{type,name,content}]}` |
| GET | `/projects/:id/mail/domains/:domainId/conflicto` | auth + access | ¿recibe ya el correo en otro proveedor? (lo mide Mailway, `GET /api/domains/:id/conflicto`) → `{hayOtroProveedor, mxActuales[], spfActual, dmarcPolitica, avisoMtaSts}`, solo campos conocidos y acotados. La tarjeta del dominio lo consulta mientras no está verificado y avisa de qué pasa con lo que se envía a ese dominio desde este servidor: con `recepcionExterna: true` (Mailway posterior a la 1.2), se entrega en el proveedor actual; con `false` (MX de los dos proveedores, o aún sin medir) o con un Mailway anterior (`null`), se queda en los buzones de aquí o se rechaza. Actualizar Mailway solo se le propone al administrador. También pide confirmación antes de descargar el fichero de zona. 60/min |
| GET | `/projects/:id/mail/domains/:domainId/cloudflare` | auth + access | plan de cambios `{available, reason, account, zone, changes[], summary, porRegistro, copia}`. Con Mailway posterior a la 1.2 cada conflicto trae `reemplazable` y `alCambiar` (el MX ajeno y el SPF y el DMARC que se crean con él), `porRegistro: true` y `copia` (`{createdAt, borrados[]}` o `null`: lo que borró el último cambio); con uno anterior, `porRegistro: false`, `reemplazable: null` y `copia: null`. Si quien pide no es admin, se envía `?soloCliente=1`: Mailway solo usa las cuentas de Cloudflare del cliente, nunca las de la instancia. Además, si el dominio quedó asociado en Mailway a una cuenta que no es del cliente (la de la instancia, tras el DNS automático del admin), Skyway responde `available: false` con el motivo **sin pedir el plan** (solo consulta `GET /api/cloudflare/accounts?clientId=` del propio cliente), salvo que el cliente tenga alguna cuenta propia y Mailway declare `cloudflareSoloCrear`: entonces Mailway ignora la de la instancia y prueba las del cliente. Con un Mailway anterior, el motivo remite al administrador (conectar una cuenta propia no lo resolvería) |
| POST | `/projects/:id/mail/domains/:domainId/cloudflare/apply` | manage | `{replaceConflicts?, replace?}` → `{applied, errors, domain}`. `replace` (`["MX:empresa.com", …]`, Mailway posterior a la 1.2) elige uno a uno los conflictos que se reemplazan; la interfaz lo usa con `porRegistro` y ofrece «Hacer el cambio de proveedor» (solo el MX y lo que va con él; autodiscover o el `mail.` del hosting se conservan). Un Mailway anterior lo ignora y no reemplaza nada (con `?soloCliente=1` para quien no es admin; 409 sin llamar a Mailway si el dominio está asociado a una cuenta que no es del cliente, con la misma excepción que el plan) |
| POST | `/projects/:id/mail/domains/:domainId/cloudflare/undo` | manage | deshace el último cambio en Cloudflare (Mailway posterior a la 1.2, `POST /api/domains/:id/cloudflare/undo`): recrea lo reemplazado y retira lo creado en su lugar → `{restaurados, retirados, domain}`. Mismas reglas que aplicar (`?soloCliente=1` y bloqueo por cuenta ajena para quien no es admin). Audita `mailway_dns_undone`. 10/min |
| GET | `/projects/:id/mail/domains/:domainId/zonefile` | auth + access | fichero de zona BIND de Mailway (`?nivel=obligatorios\|recomendados\|completo`, recomendados por defecto; otro valor → 400) como `text/plain` adjunto `<dominio>-mailway-<nivel>.txt`, para importarlo en Cloudflare (DNS → Registros → Importar y exportar). Skyway **retira los registros A, AAAA, CNAME, HTTPS y SVCB del dominio raíz y de `www`** que pudiera traer Mailway (nombres absolutos, relativos, `@`, `$ORIGIN`, líneas sin propietario y paréntesis) y, si retira alguno, lo indica en un comentario al principio. Después **añade, en secciones propias**, los registros web de los servicios del **mismo proyecto** cuyos dominios cuelgan de la zona (A hacia la IP pública configurada en Ajustes; sin ella se omiten y un comentario lo dice), **comentados** (`; nombre. 3600 IN A ip`) con la instrucción de borrar antes el A/AAAA/CNAME actual de ese nombre y quitar el `; `: el importador de Cloudflare añade y no sustituye, y sobre el A del hosting anterior dejaría dos y el tráfico se repartiría, y el del **webmail del cliente** si está dado de alta (el registro recomendado que indica Mailway; si el nombre no se puede utilizar, un comentario explica por qué con el motivo genérico, también si lo descarga un administrador: el fichero se entrega al cliente). Nunca menciona dominios, servicios ni proyectos de otros, ni repite un nombre que el fichero ya trae; todo texto libre de un comentario va en una sola línea (sin saltos ni caracteres de control). 20/min |
| GET | `/projects/:id/mail/domains/:domainId/webmail` | auth + access | `{hostname, webmail, conflict}`: el webmail del dominio en `webmail.<dominio>` (marca blanca de Mailway). `webmail` = `null` o `{hostname, kind, status:'pending_dns'\|'issuing'\|'active'\|'error', detail, lastCheckedAt, activatedAt, createdAt, isPrimary, url, instructions[]}` (`url` solo en servicio, formada por Skyway; `instructions` = registro CNAME recomendado o A que indica Mailway). `conflict` = motivo por el que el nombre no se puede utilizar (`webmailHostError`) o `null`. El dominio propio se busca entre los del cliente vinculado (`GET /api/whitelabel/domains?clientId=`, filtrados también por cliente en Skyway) |
| POST | `/projects/:id/mail/domains/:domainId/webmail` | manage | da de alta `webmail.<dominio>` (nombre fijado por Skyway, no por quien llama) para el cliente vinculado (`POST /api/whitelabel/domains {hostname, clientId, kind:'webmail'}`) → 201 `{webmail}`. 403 con la cuenta suspendida, 409 con el cliente suspendido, 409 si el nombre lo sirve **cualquier servicio de Skyway** (solo el admin ve cuál), es el del panel (`SKYWAY_DOMAIN`) o de la instancia de Mailway, 409 si ya existe. La propiedad del dominio la exige Mailway: 400 `domain_not_verified` con su mensaje (también `whitelabel_limit`, 5 por cliente). El nombre queda reservado al momento (sin esperar a la lectura del puente): ningún servicio de un cliente puede asignárselo. Audita `mailway_webmail_created`. Si lo configura un **administrador** y Mailway tiene Cloudflare (`features.cloudflare`) y declara `features.cloudflareSoloCrear`, crea además su registro como `/webmail/cloudflare` (sin `soloCliente` y con `soloCrear`: no reemplaza ni modifica un registro existente, ni le quita el proxy) y la respuesta añade `cloudflare`/`cloudflareReason`; con un Mailway anterior no se pide y `cloudflareReason` lo explica; para los demás, nunca. 10/min |
| POST | `/projects/:id/mail/domains/:domainId/webmail/verify` | auth + access | comprueba DNS y HTTPS en Mailway y avanza el estado (Esperando DNS → Emitiendo certificado → En servicio) → `{webmail, conflict}`. 404 si no está configurado. 30/min |
| POST | `/projects/:id/mail/domains/:domainId/webmail/cloudflare` | manage | crea en Cloudflare el registro del webmail (`?soloCliente=1` para quien no es admin, como en los dominios) → `{applied, errors, skipped, webmail}`; nunca sustituye un registro existente con otro valor (`skipped`). 409 si el nombre lo sirve un servicio de Skyway. Audita `mailway_webmail_dns_applied`. 10/min |
| POST | `/projects/:id/mail/domains/:domainId/webmail/primary` | manage | lo marca como webmail principal del cliente (el que usan sus enlaces y datos de conexión) → `{webmail}`; 400 `webmail_not_active` de Mailway si no está en servicio. Audita `mailway_webmail_primary` |
| PUT | `/projects/:id/mail/webmail-automatico` | manage | `{activo: boolean}` → `{automatico, global, domains}` (`domains` con la forma de `summary.webmail.domains`). Interruptor del webmail automático del cliente vinculado (`PUT /api/clients/:id/webmail-automatico`): encendido, Mailway prepara al momento `webmail.<dominio>` de cada dominio con la propiedad comprobada (y Skyway reserva esos nombres sin esperar al puente); apagado, retira los que creó solo, con su registro DNS. Con el interruptor global apagado se guarda sin efecto (`global: false`). Encenderlo exige la cuenta y el cliente activos (403/409); apagarlo, no. 409 sin llamar a Mailway si no declara `features.webmailAutomatico`. Audita `mailway_webmail_automatico`. 10/min |
| GET | `/projects/:id/mail/invites` | manage | `{invites:[{id, email, name, createdAt, expiresAt, openedAt, acceptedAt, revokedAt, status:'pending'\|'accepted'\|'expired'\|'revoked', recoverable}], suggestedEmail, clientName}`: enlaces de bienvenida del cliente (los 50 más recientes, sin URL) y el correo que se propone para uno nuevo (el de contacto del cliente en Mailway o, si no tiene, el del propietario de la cuenta). Esta ruta y las tres siguientes responden 409 sin llamar a Mailway si el Mailway conectado no declara `features.invites` |
| POST | `/projects/:id/mail/invites` | manage | `{email, name?(≤80), ttlHours?(1-720, 168 por defecto)}` → 201 `{invite:{id, url, email, name, expiresAt, existingUser}}`: enlace de bienvenida de la persona de contacto (crea su acceso al panel de Mailway y entra en la puesta en marcha); sirve una vez y sustituye al pendiente de ese correo. La URL se devuelve aquí y nunca se audita. 403 con la cuenta suspendida; 409 con el cliente suspendido o si el correo ya es de otra cuenta de Mailway (`user_exists`, sin decir de cuál), y 409 si Mailway exige la cuenta Nubimio a quien administra ese cliente (su `nubimio_account_required`: no hay acceso que crear). Audita `mailway_invite_created`. 10/min |
| GET | `/projects/:id/mail/invites/:inviteId/url` | manage | `{invite:{id, url, email, name, expiresAt, existingUser:null}}` de un enlace pendiente; 404 si ya no es válido (`invite_invalid`), 409 si Mailway ya no conserva la URL (`invite_not_recoverable`). Audita `mailway_invite_viewed`. 20/min |
| DELETE | `/projects/:id/mail/invites/:inviteId` | manage | revoca un enlace pendiente → `{ok, revoked:true}`; uno caducado o ya revocado → `{ok, revoked:false}` sin llamar a Mailway; uno aceptado → 409. Audita `mailway_invite_revoked` |
| POST | `/projects/:id/mail/mailboxes` | manage (session) | `{domainId, localPart, displayName?(≤80)}` → `{mailbox, password}` (la contraseña, **una sola vez**). `localPart` como en Mailway: `a-z0-9._-`, sin `+`. Los nombres reservados (abuse, admin, administrator, hostmaster, postmaster, root, security, ssladmin, webmaster) solo los crea un admin (403) |
| POST | `/projects/:id/mail/mailboxes/:mailboxId/password` | manage (session) | nueva contraseña (una vez); los dispositivos deben reconfigurarse |
| POST | `/projects/:id/mail/mailboxes/:mailboxId/setup-link` | access (session) | `{includePassword?, password?}` → `{url, expiresAt, hasPassword}`; la contraseña solo se incluye si se aporta, y entonces exige **manage** y un tope de 5 cada 10 min por usuario (Mailway la comprueba). La URL no se audita |
| DELETE | `/projects/:id/mail/mailboxes/:mailboxId` | manage | revoca antes las claves de API `Skyway · …` con ese buzón como remitente y elimina el buzón → `{ok, revokedApiKeys}`; si queda otra clave activa, 409 de Mailway |
| DELETE | `/projects/:id/mail/app-passwords/:appId` | manage | revoca una contraseña de aplicación del cliente (404 si no es suya). Audita `mailway_app_password_revoked` |
| DELETE | `/projects/:id/mail/api-keys/:keyId` | manage | revoca una clave de API del cliente (404 si no es suya). Audita `mailway_api_key_revoked` |
| GET | `/projects/:id/mail/connect/preview` | auth + access | `?serviceId&mode` → `{mode, suggestedMode, keys, kept, secretPlaced, conflicts, credentialNames, sinDominio, roleNames}`: con qué nombres recibiría el servicio el correo (los de su `skyway.json` o su `.env.example` por alias; los de siempre para lo que no nombra), cuáles se conservarían por tener un valor puesto a mano y, en `conflicts`, las de conexión (servidor, puerto, URL de la API) puestas a mano con otro valor, que harían responder 409 a la conexión. `credentialNames`: los nombres con los que Skyway reconoce la credencial de ese servicio en ese modo (en SMTP, `skyway:<slug>`; en API, `Skyway · <slug>`; en un proyecto de una cuenta, con `<proyecto>/<slug>`; con un vínculo anterior a compartir el cliente, también el nombre de antes): una credencial vigente con uno de ellos se revocará al conectar, y la pestaña marca entonces «Volver a desplegar ahora». `sinDominio`: el servicio no tiene dominios ni ruta de healthcheck (casi siempre un bot o un worker), y la pestaña recomienda el modo API. `roleNames`: qué variable lleva cada papel (`api_url`, `api_key`, `from`…; la primera si hay varias): la ayuda y el ejemplo del modo API usan esos nombres. Sin crear nada; 404 si el servicio es de otro proyecto |
| POST | `/projects/:id/mail/connect` | manage | `{serviceId, mailboxId, mode:'smtp'\|'api', redeploy?}` → `{ok, keys, kept, needsRedeploy, deploymentId, revoked, rebuild}` (`rebuild`: había otros cambios sin desplegar al conectar; `…/mail/redeploy` lo recibe). El servicio debe ser del proyecto y no de base de datos. Escribe con los nombres de la vista previa y **nunca pisa una variable puesta a mano** (van en `kept`); si la credencial no cabe en ninguna variable, o si el servidor, el puerto, el usuario o la URL de la API están puestos a mano con otro valor (conexión a medias), 409 sin crearla. Revoca antes la credencial del mismo tipo que Skyway creó para el servicio (`skyway:<slug>` o `Skyway · <slug>`; en un proyecto de una cuenta, cuyo cliente comparten sus proyectos, `skyway:<proyecto>/<slug>` o `Skyway · <proyecto>/<slug>`, y también la del nombre de antes si el vínculo es anterior a compartirlo; ≤ 60 caracteres, con un sufijo de los identificadores si hay que recortar). Nunca devuelve ni audita los valores. Con `redeploy`, despliegue con disparador `mailway`: de la imagen en marcha, sin compilar, si el servicio es de repositorio, tiene un despliegue correcto cuya imagen sigue en el disco, no tenía cambios sin desplegar antes de conectar y no hay otro despliegue en cola o en curso; si no, un despliegue normal (auditado «con la versión en marcha» cuando la fija; un reinicio de Skyway a mitad lo reintenta con la misma imagen) (sin él, `false` por defecto en la API, el servicio sigue con la credencial anterior, ya revocada, hasta el siguiente despliegue: `needsRedeploy` y `revoked` lo indican). En modo API, `MAILWAY_API_URL` es la dirección base de Mailway: el servicio envía con `POST {MAILWAY_API_URL}/v1/send`, cabecera `Authorization: Bearer {MAILWAY_API_KEY}` y JSON `{to, subject, text\|html}` (`Idempotency-Key` opcional para reintentar sin duplicar; referencia en `docs/API.md` de Mailway). Va con el turno de las credenciales del servicio (`withMailCredentialLock`): si la renovación automática está cambiando la suya, espera a que termine y lee el resumen después. Por SMTP, borra lo anotado de una renovación anterior y resuelve su alerta |
| POST | `/projects/:id/mail/redeploy` | manage | `{serviceId, rebuild?}` → **202** `{deployment, imagenEnMarcha}`. «Desplegar ahora» del resultado de conectar sin volver a desplegar: lo mismo que la casilla, un despliegue con disparador `mailway` de la imagen en marcha (las mismas condiciones que `…/mail/connect` con `redeploy`); con `rebuild` (lo que devolvió conectar: había otros cambios sin desplegar) o sin imagen en marcha, un despliegue normal. 404 si el servicio es de otro proyecto; 403 con la cuenta suspendida. Audita `mailway_service_redeploy`. 20/min |

Todas las rutas con `:domainId`/`:mailboxId`/`:appId`/`:keyId` comprueban antes,
con el resumen del cliente vinculado, que el recurso es de ese cliente: si no,
**404** sin llamar a Mailway (tampoco a la marca blanca ni al fichero de zona).
Las de `:inviteId`, con la lista de enlaces del cliente vinculado: un enlace de
otro cliente responde 404 sin llegar a su ruta. El cliente sale siempre del
vínculo del proyecto (el interruptor del webmail y los enlaces de bienvenida
son del cliente: en una cuenta, de todos sus proyectos).
Las rutas del webmail no reciben identificadores de marca blanca: el nombre se
deriva del dominio y el dominio propio se busca entre los del cliente
vinculado, y lo que devuelve Mailway tiene que ser de ese cliente y ese nombre
(502 si no). Si la referencia externa del cliente no es
exactamente una de las del proyecto —la de su cuenta, `skyway:workspace:<id>`,
o la suya, `skyway:project:<id>`— (vacía incluida), **409** en todas las rutas
de proyecto (también si el proyecto ha pasado a otra cuenta). El 401 de Mailway se traslada como 502 con su motivo (token
revocado, caducado o de un usuario desactivado). Las URLs que llegan de Mailway
(panel, webmail, enlaces) solo se devuelven si son http(s). Borrar un proyecto
suelta en segundo plano la referencia de su cliente en Mailway (solo si todavía
es la suya).

### 7.13 Cloudflare (DNS automático del administrador)
El operador conecta **una vez** su token de API de Cloudflare (permisos «Zone ·
Zone · Read» y «Zone · DNS · Edit»; la clave global se rechaza). Se guarda en
`settings` (`cloudflare.token`), cifrado (§4), y **nunca se devuelve**: solo su pista (últimos
4 caracteres) y las zonas que ve. El instalador de Mailway lo deja puesto con
`tools/cloudflare.js conectar` (§9).

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/cloudflare/config` | admin | `{configured, hint, zones: {names (máx. 100), total, checkedAt} \| null, lastError: {message, at} \| null, createTokenUrl}` |
| PUT | `/cloudflare/config` | admin + session | `{token}`: lo verifica en Cloudflare (usuario o cuenta `cfat_`; activo y con al menos una zona) **antes** de guardarlo; si falla, 400 con el motivo y no se guarda nada → `{ok, config}`. Audita `cloudflare_token_saved` o `cloudflare_token_replaced` (número de zonas, sin el token); guardar el mismo token no deja otra entrada |
| DELETE | `/cloudflare/config` | admin + session | borra el token, las zonas y el último fallo → `{ok, config}`. Audita `cloudflare_token_removed`. Los registros ya creados se conservan |
| POST | `/cloudflare/test` | admin | `{token?}`: prueba el indicado sin guardarlo o, sin él, el guardado (y refresca sus zonas y `lastError`) → `{ok, zones}`. 12/min |
| GET | `/cloudflare/records` | admin | registros que ha creado el DNS automático → `{records: [{domain, zone, content, project: {id, name} \| null, usedBy: {id, name, project} \| null, createdAt, replaced: [{type, content, proxied}] \| null, replacedCreated: boolean \| null}]}` (`replaced`: lo que sustituyó un reemplazo y se puede restaurar; `replacedCreated`: si el A lo creó el reemplazo y restaurar lo retira, o ya estaba y se conserva) |
| GET | `/services/:id/cloudflare-dns/replace` | admin | `?domain=`: revisión del reemplazo del registro de la web del hosting anterior (no toca nada) → `{plan: {domain, zone, ip, actuales: [{id, type, content, proxied, ttl}], conservaA, proxied, avisos[], motivo}}` (`proxied`: el A nuevo lleva el proxy de Cloudflare); `motivo` dice por qué no se puede (nombre de la plataforma, reservado a otro proyecto, nada que reemplazar). 404 si el dominio no está guardado en el servicio. 30/min |
| POST | `/services/:id/cloudflare-dns/replace` | admin + session | `{domain, records: [{id, type: A\|AAAA\|CNAME, content}]}` (los de la revisión) → `{dns: [{domain, action: 'created', message}]}`. 409 si los registros del nombre ya no son exactamente esos o si el nombre no se puede reemplazar. Un lote atómico; guarda copia. Audita `cloudflare_dns_replaced`. 10/min |
| POST | `/cloudflare/records/:domain/restore` | admin + session | deshace un reemplazo: recrea los registros anteriores (proxy, TTL y comentario) y retira el A de Skyway si lo creó el reemplazo, en un lote → `{ok, result: {restaurados, retirado}, records}`. 404 sin copia, 409 si el nombre tiene otros registros de dirección (no cuenta un AAAA hacia `serverIpv6`, que ya estaba y se conserva) o el A se ha modificado. Libera la reserva si el A era de Skyway. Audita `cloudflare_dns_restored`. 10/min |
| POST | `/services/:id/cloudflare-dns` | admin | `{domain}`: repite el DNS automático de **ese** dominio del servicio (tras un `error`, un `conflict` resuelto a mano o un `skipped` por zona o IP) → `{dns}`. 404 si el dominio no está en el servicio, 400 sin token. Nunca recorre los demás dominios del servicio. 30/min |
| POST | `/services/:id/cloudflare-proxy` | admin + session | `{domain, proxied?}`: «Activar proxy en Cloudflare» (`proxied: true`) o «Desactivar proxy en Cloudflare» (sin `proxied` o `false`). Pone o quita el proxy de los registros **A** de **ese** nombre exacto que apuntan a la IP del servidor, enviando solo `proxied` (ni el destino ni el tipo cambian), y vuelve a comprobar el DNS con la API de Cloudflare → `{result: {domain, changed, message}, check}`. Al activarlo, si algún A/AAAA de ese nombre apunta a otro sitio (otra IP, o un AAAA), 409 sin modificar ninguno (con el proxy, Cloudflare repartiría el tráfico entre ellos); al desactivarlo, lo mismo con los que tienen proxy. Activarlo sin HTTPS configurado (correo de Let's Encrypt), 409: Cloudflare solo podría entregar la web en el modo «Flexible». Activarlo en un nombre que no cubre el certificado gratuito de Cloudflare (más de un nivel por debajo de la zona), 409: los visitantes verían un error de certificado. Un CNAME, 409; sin zona en el Cloudflare del token o sin registro A, 404; sin token o sin IP del servidor, 400; 404 si el dominio no está guardado en el servicio. `changed: 0` si ya estaban así. Audita `cloudflare_proxy_enabled` o `cloudflare_proxy_disabled` («dominio: N registro(s)»). Son las únicas modificaciones de un registro existente y siempre son un clic expreso: el DNS automático al guardar sigue sin tocar lo que existe. 10/min |
| DELETE | `/cloudflare/records/:domain` | admin | borra en Cloudflare el registro creado y libera el nombre → `{ok, result: 'deleted'\|'gone'\|'released', records}`. 409 si el dominio sigue asignado a un servicio o si el registro se ha modificado en Cloudflare y sigue apuntando a la IP (no se toca y sigue reservado); si ya no existe (`gone`) o apunta a otro sitio (`released`), solo se libera el nombre. Audita `cloudflare_dns_record_deleted`. 30/min |

**DNS automático** (`cloudflaredns.ts`). Tras dar de alta dominios **nuevos**
(crear un servicio con `domains`, añadirlos con el PATCH, una pila o una
plantilla de Railway con `domain`, los que marca el administrador en la
importación de Railway; la pareja con o sin www que añade el servidor, §5.5,
cuenta como un dominio nuevo más de esa petición), y **solo si
quien hace la petición es administrador** (cookie o token `sky_` de un admin) y
hay token, para cada dominio que **escribe esa petición**:

- Al crear un servicio, los de su cuerpo (no los que tenga el servicio al
  releerlo tras aplicar el plan: mientras se consulta GitHub, el cliente del
  proyecto podría añadirle un nombre de las zonas del operador).
- En el PATCH, solo con `domainsBase` (los dominios de los que parte quien
  edita; Ajustes los envía siempre): son nuevos los que no estaban ni en la
  base de datos ni en esa base. Sin `domainsBase` no se usa el token y cada
  dominio nuevo vuelve como `skipped` explicándolo: no se puede distinguir un
  dominio que escribe el administrador de uno que el cliente quitó entre su
  lectura y el guardado.

1. `findZoneFor`: sin zona en ese Cloudflare → `skipped` («Sin zona en tu Cloudflare»).
2. Registros A/AAAA/CNAME con ese nombre: alguno que no sea un A hacia la IP del
   servidor (o un AAAA hacia `serverIpv6`, si está indicada) → `conflict`, no
   se toca nada (el mensaje remite a «Reemplazar en Cloudflare»); solo A hacia
   la IP → `kept`.
3. Si el nombre no tiene **ningún** registro (de cualquier tipo: con un TXT o
   un MX, un comodín ya no se le aplica), manda el comodín más cercano de la
   zona (`*.padre`, luego `*.abuelo`…): si alguno de sus A/AAAA/CNAME apunta a
   otro sitio → `conflict` (crear el A cambiaría a dónde va hoy el tráfico);
   si es el del padre y ya apunta a la IP → `kept`.
4. Si no, se crea un A hacia la IP (TTL automático, comentario «Skyway») →
   `created`. Siempre sin el proxy de Cloudflare (`proxied: false`,
   `PROXY_AL_CREAR`): los bloqueos de LaLiga en España tumban las IP de
   Cloudflare, que comparten muchas webs. La protección la pone el escudo de
   Traefik (`docs/ESCUDO.md`) y el proxy se activa a mano en un dominio durante
   un ataque. Un A que ya existía no se toca, tenga o no el proxy
   (`kept` lo dice).

Sin IP del servidor (Ajustes o autodetectada) → `skipped` sin llamar a
Cloudflare. Un error del token (no válido o revocado —Cloudflare responde
403/9109 «Invalid access token» en `/zones`—, desactivado o restringido a
otras IP) corta el resto con `error` y se anota en `lastError`; el plazo
agotado también corta el resto, pero no se anota (no es un fallo del token). Plazo total de 20 s
(8 s por petición): **nunca** hace fallar ni bloquea la petición, que añade
`dns: [{domain, action: 'created'|'kept'|'conflict'|'skipped'|'error',
message}]`. Audita `cloudflare_dns_applied` (`servicio`/`proyecto`, «dominio:
resultado», sin el token). Para propietarios y miembros **no se llama a
Cloudflare** ni a la detección de IP, y la respuesta no lleva `dns`. Los
dominios de correo los configura Mailway con sus propias cuentas (`autoDns`,
§7.12).

**Reserva de los nombres creados.** Cada registro creado se anota
(`cloudflare_dns_records`: dominio, zona, id del registro, IP, proyecto y, tras un reemplazo, la copia de lo sustituido en `replaced`). El
registro sigue apuntando al servidor aunque el dominio se quite del servicio o
se borre el proyecto, y Let's Encrypt valida por HTTP: sin reserva, otro
cliente podría asignarse ese nombre del operador y obtener su certificado. Por
eso `domainClaimError` rechaza (409) ese nombre para propietarios y miembros de
cualquier otro proyecto; el administrador puede asignarlo a otro proyecto y la
reserva pasa a ese proyecto. La reserva dura hasta que el administrador borra
el registro en Ajustes → Cloudflare (`DELETE /cloudflare/records/:domain`).

**Reemplazo del registro del hosting anterior** (traer una web a Skyway). El
alta automática nunca toca un registro existente, pero el administrador puede
sustituir, tras revisarlos, los A/AAAA/CNAME **de ese nombre exacto** que no
apuntan aquí por el A hacia la IP del servidor (botón «Reemplazar en
Cloudflare» junto al dominio: tras un conflicto del DNS automático o, para un
dominio ya guardado sin ese resultado —añadido otro día o con el asistente—,
cuando la comprobación del DNS dice que apunta a otra IP; un dominio guardado
sin registro ofrece «Crear en Cloudflare»). En dos pasos: la revisión
(`GET /services/:id/cloudflare-dns/replace?domain=`) no toca nada y enseña los
registros, el proxy y los avisos; la confirmación
(`POST …/replace`, con sesión de navegador) repite los registros revisados
(`{domain, records: [{id, type, content}]}`) y, si la zona ya no coincide,
responde 409 sin tocar nada. El cambio va en **un solo lote atómico** de
Cloudflare (`/dns_records/batch`: borrados y alta, o nada). También se retiran
los AAAA del hosting anterior (con ellos, los visitantes con IPv6 y Let's
Encrypt seguirían llegando allí); el A nuevo va sin el proxy de
Cloudflare, como el del DNS automático (`proxied` en la revisión), y la
revisión avisa si el anterior lo tenía. Nunca se reemplazan el
dominio del panel (`SKYWAY_DOMAIN`), el `rootDomain`, los nombres de Mailway
(actuales, anteriores, publicados o de marca blanca) ni un nombre reservado a
otro proyecto; nunca MX, TXT ni otros nombres. Lo borrado se guarda en
`cloudflare_dns_records.replaced` (tipo, contenido, proxy, TTL y comentario);
un segundo reemplazo del mismo nombre (otro AAAA o CNAME añadido después) se
suma a esa copia en lugar de sustituirla, para no perder el registro del
hosting original. **Restaurar** en Ajustes → Cloudflare
(`POST /cloudflare/records/:domain/restore`) lo vuelve a crear y retira el A de
Skyway (si lo creó el reemplazo) en otro lote, solo si el nombre sigue como lo
dejó el reemplazo; un AAAA hacia `serverIpv6`, que el reemplazo conservó, se
queda. Audita `cloudflare_dns_replaced` y
`cloudflare_dns_restored` (con los valores, que son direcciones públicas).

### 7.14 Cambio de dominio (§6.1)
Todas bajo `/projects/:id/domain-migrations`, con acceso y **gestión** del
proyecto (administración o propietario del workspace; un miembro → 403).
Errores `{error, code}`, también los de las guardas, zod y el límite de
peticiones (`forbidden`, `invalid_request`, `rate_limited`…); los de Mailway
(400, 404, 409, 429 y 503) se trasladan con su código (`migration_new_mx_here`,
`migration_old_mx_here`, `dns_unknown`…). Cerrar el cambio con un servicio sin
desplegar: 409 `migration_services_pending`.

| Método | Ruta | Descripción |
| --- | --- | --- |
| POST | `/plan` | `{fromDomain, toDomain, soloWeb?, hosts?, excluidas?}` → `PlanSkyway {hosts[{serviceId, from, to, modo, serviceName, error}], dnsWeb, correoDisponible: si/no_vinculado/sin_dominio/mailway_antiguo, correo, variables{cambios, notas, wordpress, huella}, servicios[{serviceId, nombre, reinicio, motivos}], webhooks, avisos, bloqueos, expect}`. `motivos` ⊂ `dominios`, `variables`, `compartidas`, `remitente`, `referencias`; `reinicio` = se despliega con una sola copia. `webhooks` = `WebhookEnRiesgo[]` (`{serviceId, serviceName, proveedores, evidencias, hosts[{serviceId, from, to}]}`; proveedores `telegram`, `discord`, `slack`, `whatsapp`, `twilio`, `stripe` o `webhook`): servicios con webhooks en nombres que redirigen; «Servir también» vuelve a pedir el plan con esos nombres en `hosts` con `modo: 'servir'`. Con un Mailway que lo informa, cada buzón de `correo` trae `appsManuales`. Sin efectos. 30/min |
| POST | `/projects/:id/domain-migrations` | (sin la sesión del navegador, `antes` y `despues` de cada variable van tapados como en `/env`) `{fromDomain, toDomain, soloWeb?, hosts, excluidas, expect}` → 201 `MigracionSkyway` (+ `dns` del DNS automático), o 200 si ya estaba abierto con el mismo origen y destino. 409 `plan_changed` si `expect` no es la huella del plan, `migration_blocked` con el primer bloqueo, `migration_exists` con otro cambio abierto (también si Mailway devuelve uno que no abrió este proyecto) |
| GET | `/projects/:id/domain-migrations` | `{abierta, anteriores (últimas 5), dominios}`; `?ligera=1` sin consultar a Mailway (el aviso de la página del proyecto) |
| GET | `/:mid` | `MigracionSkyway {estado, paso, error, hosts[{…, dns, certificado}], compuertas[dns_web, certificados, correo], servicios[{despliegue, estado, error}], redirecciones, correo (vista de Mailway en vivo, caché de 10 s), variables (antes de pasar), alPasar (con `motivos`), webhooks, usuariosSinGestionar, appsManuales, ipServidor, avisos, puede*, fechas}`. `webhooks` como en el plan (en `preparando` y `lista`; en `pasada`, solo los nombres que siguen redirigiendo). `usuariosSinGestionar` (en `pasada` y `dando_de_baja`; vacío en el resto) = `[{mailboxId, email, login, pendiente, usos[{ambito: 'service'\|'project', serviceId, serviceName, key, usuario, estado: 'cambiara'\|'no_entra'}]}]`. `appsManuales` = `[{mailboxId, email, apps, usadoEnProyecto}]`: buzones pendientes con contraseñas de aplicación creadas a mano; `usadoEnProyecto` si además lo usa algún servicio del proyecto (§6.1). El error de un servicio cuyo despliegue de correo ha fallado dos veces lo explica (alerta `mail_login_deploy_failed`) |
| POST | `/:mid/check` | vuelve a medir (DNS, certificados y correo) y deja `lista` o `preparando`; con un alta en Mailway sin confirmar, la busca y la vincula. 60/min |
| POST | `/:mid/mx` | cambia el MX del dominio nuevo a este servidor en su zona de Cloudflare (Mailway `POST /:id/mx`, con `soloCliente` fuera de la administración). Solo en `preparando`/`lista`, con la pre-recepción hecha (409 `migration_state`) y la zona en Cloudflare (400 `cloudflare_unavailable`). 10/min |
| POST | `/:mid/switch` | `{expect}` (huella de `variables`) → 202. 409 `migration_not_ready`, `plan_changed` |
| POST | `/:mid/rollback` | → 202 |
| POST | `/:mid/cancel` | → 200 (tras un «Volver», pone al día las aplicaciones que envían con los buzones que recuperan su usuario de `dominio.es`) |
| POST | `/:mid/retire` | `{confirm}` → 202 (la baja sigue en segundo plano). 400 `confirm_mismatch`; 409 `migration_old_mx_here` antes de tocar las aplicaciones si el MX anterior apunta al servidor de correo; 409 `migration_shared_mail` si otro proyecto de la cuenta envía con el dominio anterior (§6.1) |
| POST | `/:mid/finish` | `{confirm}` → 200 (solo la web) |
| POST | `/:mid/redirects/remove` | `{confirm}` → 200 (en `terminada`) |
| POST | `/:mid/hosts/mode` | `{serviceId (1–100), from, modo: 'servir'\|'redirigir'}` → la vista, **202** si lanzó un despliegue y 200 si no. `from` es un nombre o una lista de 1 a 50 nombres del mismo servicio (una transacción y un solo despliegue). «Servir también» de nombres del cambio: en `preparando`/`lista` cambia su modo en los dos sentidos (se admite servir el nombre que seguirá siendo el principal, con aviso); en `pasada`, solo de `redirigir` a `servir` (añade los nombres anteriores al final de los dominios del servicio, borra sus redirecciones, los prepublica, sube `config_rev` y despliega el servicio con la imagen en marcha). 409 `migration_state` (estado que no lo admite, un nombre que no cambia o `redirigir` tras pasar), 409 `host_principal` (solo tras pasar: el nombre anterior pasaría a ser el principal del servicio), 409 `migration_services_pending` (el servicio se está desplegando), 409 `domain_in_use` (el nombre lo usa otro proyecto), 403 `account_suspended` (solo tras pasar: la cuenta está suspendida y el despliegue fallaría con la redirección ya quitada), 404 `not_found` (el nombre no está en el cambio o el servicio no existe). Con el cerrojo del proyecto. Audita `domain_migration_host_mode`. 20/min |
| POST | `/:mid/services/:sid/retry` | → 202 (servicio con el despliegue fallido; con la imagen en marcha si el fallido la reutilizaba; también en un cambio cancelado si no hay otro abierto) |
| POST | `/:mid/mailboxes/:mbid/login-update` | → 200 («Actualizar ahora» y «Actualizar y desplegar»; con aplicaciones del proyecto —credenciales `skyway:*` o usos sin gestionar del buzón, también en variables compartidas—, también sus variables y un despliegue con la imagen en marcha, con un reintento automático si falla y la alerta `mail_login_deploy_failed` si vuelve a fallar). 409 `migration_shared_mail` como la baja |
| GET | `/:mid/zonefile` | `text/plain`: fichero de zona de Mailway del dominio nuevo (nivel `recomendados`: incluye el TXT de propiedad) más los registros A de la web, comentados; si el dominio nuevo recibe en otro proveedor, su MX también va comentado; solo la web, solo los A |

### 7.15 Webs estáticas (§5.8)

Contenido de una web estática subida a Skyway. Todas responden 400 con
`code: 'no_es_web'` si el servicio no lo es. Las rutas son relativas a la raíz
de la web, con `/`.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/services/:id/site` | +access | estado: `{files[{path,size,mtime}], dirs[], bytes, index, pending, published, scheduled, limits{siteBytes,fileBytes,zipBytes,files}, access{username,createdAt,lastUsedAt}\|null, endpoints{dav,deploy}}`. `index`: página de inicio o null; `pending`: el contenido o las opciones no son los publicados; `scheduled`: hay cambios hechos con credenciales que se publican solos |
| PUT | `/services/:id/site/files?path=` | +access | sube o sustituye un archivo; el cuerpo es el archivo tal cual (cualquier `Content-Type`). Crea las carpetas de la ruta. 201 si es nuevo, 200 si sustituye; 409 si la ruta choca con una carpeta o un archivo; 413 si supera el tope del archivo o de la web |
| POST | `/services/:id/site/zip?replace=1&publish=1` | +access | sube un ZIP y lo extrae. `replace=1` sustituye todo el contenido; sin él, añade y sobrescribe lo que se llame igual. `publish=1` publica al terminar. → `{files, bytes, skipped, strippedRoot, deployment}` |
| POST | `/services/:id/site/delete` | +access | `{paths[]}` (hasta 1000): archivos o carpetas con su contenido → `{deleted}` |
| POST | `/services/:id/site/move` | +access | `{from, to, overwrite?}`: mueve o cambia el nombre; 409 si el destino existe y no se pide sobrescribir |
| POST | `/services/:id/site/mkdir` | +access | `{path}`: crea una carpeta |
| GET | `/services/:id/site/file?path=` | +access | contenido de un archivo, siempre como adjunto (`application/octet-stream`) |
| GET | `/services/:id/site/download` | +access | toda la web en un ZIP |
| POST | `/services/:id/site/publish` | +access | publica el contenido actual: un despliegue normal → 202 `{deployment}` |
| POST | `/services/:id/site/access` | +access | crea las credenciales de la web o le pone una contraseña nueva (el usuario se conserva) → `{username, password}`; la contraseña solo viaja en esta respuesta |
| DELETE | `/services/:id/site/access` | +access | retira las credenciales |
| POST / PUT | `/hosting/deploy?merge=1` | credenciales de la web (`Authorization: Basic`) | un ZIP que sustituye el contenido (con `merge=1`, se añade) y publica → 201 `{files, bytes, skipped, deploymentId}`; 401 con `WWW-Authenticate` sin credenciales válidas, 429 con la IP bloqueada |

Fuera de `/api`: **`/dav/`** es el WebDAV de las webs (credenciales de la web;
`OPTIONS`, `PROPFIND`, `GET`, `HEAD`, `PUT`, `DELETE`, `MKCOL`, `MOVE`, `COPY`,
`LOCK`, `UNLOCK`, `PROPPATCH`). `OPTIONS` responde sin credenciales (Windows
pregunta qué es antes de pedir la contraseña); una web sin espacio responde 507.

Ejemplos:

```bash
# Con un token de API: crear la web, subir un ZIP y publicarla
curl -H "Authorization: Bearer $SKYWAY_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"static","name":"Mi web","domains":["www.midominio.com"],"deploy":false}' \
  https://panel.midominio.com/api/projects/$PROYECTO/services
curl -H "Authorization: Bearer $SKYWAY_TOKEN" --data-binary @web.zip \
  "https://panel.midominio.com/api/services/$SERVICIO/site/zip?replace=1&publish=1"

# Con las credenciales de la web: publicar un ZIP, o subir un archivo por WebDAV
curl -u mi-web-a1b2c:CONTRASEÑA --data-binary @web.zip https://panel.midominio.com/api/hosting/deploy
curl -u mi-web-a1b2c:CONTRASEÑA -T index.html https://panel.midominio.com/dav/index.html
```

### 7.16 Lanzar cliente y aprovisionamiento (§6.4)
Rutas de `routes/launch.ts`. Errores `{error, code}` y, en `400 validation`, `errors`
por campo (`items.0.productId`, `workspaceId`…). Sin sesión: `401`; sin ser
administrador: `403`.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/launch/options` | admin | lo que necesita la pantalla: `products` (activos, con `provision` y `portal_offer`), `plans`, `mail` (`configured`, `plans` de Mailway, `error?`; plazo de 6 s), `ai` (`geminiConfigured`, `anthropicConfigured`), `quoteDefaults` (`validDays`, `intro`, `terms`), `canSendMail` y `portalUrl` |
| POST | `/launch` | admin | crea el presupuesto de un cliente: `{workspaceId}` **o** `{customer: {name, email, contactName?, phone?, taxId?, address?, country?}}` (uno de los dos), `items: [{productId, qty, unitCents?, label?, description?}]` (hasta 50), `extraLines?` (líneas a medida), `title?`, `intro?`, `terms?`, `notesInternal?`, `discountPct?`, `depositPct?`, `recurringStart?`, `validUntil?`, `planId?`, `mode` (`draft`, `send` o `activate`), `acceptedBy?` y `note?` (solo con `activate`). → `{quote, url, sent, accepted, account, warnings}` (`account` = `{created, accessEmailSent}` al activar). `400 validation` (también si no hay ninguna línea, o el producto no existe, está archivado, no tiene precio fijo o es de otra moneda) |
| GET | `/provision/jobs?workspaceId=&quoteId=&status=` | admin | trabajos de aprovisionamiento, los 500 más recientes: `{jobs: [{id, workspaceId, workspaceName, quoteId, quoteNumber, kind, label, detail, status, attempts, lastError, result, createdAt, doneAt, nextAttemptAt}]}`; `status`: `pending`, `done`, `failed` o `cancelled` |
| POST | `/provision/jobs/:id/retry` | admin | reinicia los intentos de un trabajo `failed` (o adelanta uno `pending`) y lo ejecuta ya → `{job}`; `404 provision_job_not_found`, `409 provision_job_not_retryable` (hecho o cancelado) |
| POST | `/provision/jobs/:id/cancel` | admin | cancela un trabajo pendiente o fallido → `{job}` (idempotente si ya estaba cancelado); `404 provision_job_not_found`, `409 provision_job_done` |

Con `mode: 'send'` un fallo al enviar deja el presupuesto en borrador y lo cuenta en
`warnings`; con `activate`, si no se puede aceptar, el presupuesto queda creado y
congelado (sin enviarlo por correo), también con su aviso. Para activar o enviar hace falta un correo
de contacto (`400 validation` en `workspaceId`). `recurringStart` admite `on_payment`
(al cobrar, por defecto), `on_accept` y `manual`; con `mode: 'activate'` se inicia en el
momento salvo que sea `manual`, y `GET /launch/options` devuelve el valor por defecto en
`quoteDefaults.recurringStart`. Además, `GET/PUT /quotes/settings`
admiten `autoQuoteUpgrades` (booleano, por defecto `false`), `defaultStart` (`on_payment`
por defecto) y `paymentReminderDays` (0-60, 3 por defecto). Los presupuestos llevan
`awaitingPayment` (aceptado y con las cuotas y los servicios a la espera del cobro). Ver
[PRESUPUESTOS.md](PRESUPUESTOS.md).

### 7.17 Correo saliente (§6.5)
Rutas de `routes/correo.ts`. Todas **admin**; conectar y desconectar exigen además
**session**. Errores `{error, code}`.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/mail/settings` | admin | `{transport, fallbackSmtp, smtpConfigured, ready, mailway: {configured, connected, clientId, clientName, senderEmail, keyPrefix}}` (nunca la clave de envío) |
| PUT | `/mail/settings` | admin | `{transport?: 'smtp'\|'mailway', fallbackSmtp?}` → igual que el GET; `409 mailway_not_connected` si se elige `mailway` sin conexión |
| GET | `/mail/mailway/senders?clientId=` | admin | sin `clientId`, `{clients: [{id, name}]}`; con él, `{mailboxes: [{id, email, status}]}`; `409 mailway_not_configured`, `502 mailway_error` |
| POST | `/mail/mailway/connect` | admin + session | `{clientId, mailboxId}`: comprueba que el buzón es de ese cliente y está activo, crea la clave de envío, la guarda cifrada y pasa el transporte a `mailway` → igual que el GET de ajustes; `404 mailbox_not_found`, `409 mailbox_suspended`, `409 conflict` (ya hay una conexión en curso), `409 mailway_not_configured`, `500 secret_store_failed`, `502 mailway_error` |
| POST | `/mail/mailway/disconnect` | admin + session | revoca la clave en Mailway, borra la conexión y vuelve a `smtp` → ajustes y `revoked` |
| POST | `/mail/test` | admin | `{to?}` (por defecto, el correo de quien lo pide): correo de prueba → `{ok: true, to, transport}`; si falla, también `200` con `{ok: false, to, error}` |
| GET | `/mail/log?workspaceId=&status=&limit=` | admin | `{items: [{id, ts, workspaceId, workspaceName, kind, to, subject, transport, status, error, errorOriginal}]}`, los más recientes primero; `error`, el motivo en español, y `errorOriginal`, el texto del servidor de correo; `status`: `sent` o `failed`; `limit` 1 a 500 (100 por defecto) |
| GET | `/mail/preparados` | admin | `{items: [{id, estado, para, huella, adjunto, creadoAt, enviadoAt, error, messageId, disponible}]}`, los 20 últimos; `estado`: `borrador`, `enviando`, `enviado`, `fallido` o `descartado` |
| POST | `/mail/preparados` | admin | `{para, asunto, titulo, parrafos[], etiqueta?, resumen?, sinFirma?, pieBreve?, adjunto?: {nombre, contenido (base64)}}` → `201` con el borrador; no envía nada. `409 mailway_not_connected`, `409 duplicate`, `400 invalid_pdf` |
| GET | `/mail/preparados/:id` | admin | el borrador con `de`, `asunto`, `html` (imágenes incluidas) y `texto`, tal como sale; `410 expired` si ya se ha borrado |
| GET | `/mail/preparados/:id/pdf` | admin | el adjunto, como descarga |
| POST | `/mail/preparados/:id/enviar` | admin + session | `{huella}` → el correo con su estado final (`enviado` o `fallido`); `409 changed`, `409 already_used`, `429 daily_limit` |
| DELETE | `/mail/preparados/:id` | admin | descarta un borrador y borra su contenido |

Ninguna ruta de `/mail/preparados` está en `RUTAS_GESTION`.

### 7.18 Portal: gestión, actividad y ampliaciones (§6.4, §6.6, §6.7)
Rutas de `routes/portalgestion.ts`, `portalactividad.ts` y `portalservicios.ts`. Mismas
reglas que el resto del portal: clave `skp_`, `X-Portal-User` y propietario de la
cuenta `:ws` en cada petición; errores `{error, code}` y `errors` por campo en
`400 validation`. Ejemplos en [AREA-CLIENTES.md](AREA-CLIENTES.md).

| Método | Ruta | Descripción |
| --- | --- | --- |
| GET | `/portal/accounts/:ws/ai` | estado de la IA, claves, consumo del ciclo por modelo, clave y día, y `endpoints` |
| POST | `/portal/accounts/:ws/ai/keys` | `{name}` (1 a 60) → `201 {key, apiKey}` (el secreto, una vez). `403 self_service_disabled`, `403 ai_not_enabled`, `409 ai_suspended`, `409 ai_key_name` (ya hay una sin revocar con ese nombre), `409 ai_key_limit` |
| DELETE | `/portal/accounts/:ws/ai/keys/:keyId` | revoca una clave de la cuenta → `{ok}` (no depende del autoservicio); `404 ai_key_not_found` |
| GET | `/portal/accounts/:ws/mail` | (ya existía) ahora con ids, alias, `limits.maxAliases`, `usage` y `canManage` |
| POST | `/portal/accounts/:ws/mail/mailboxes` | `{domainId, localPart, displayName?, quotaMb?}` → `201 {mailbox, password}` |
| POST | `/portal/accounts/:ws/mail/mailboxes/:id/password` | → `{password}` (una vez) |
| POST | `/portal/accounts/:ws/mail/mailboxes/:id/suspend` · `…/activate` | → `{mailbox}` |
| POST | `/portal/accounts/:ws/mail/mailboxes/:id/setup-link` | → `{url, expiresAt}` |
| DELETE | `/portal/accounts/:ws/mail/mailboxes/:id` | `{confirm}` con la dirección completa → `{ok}`; `400 confirm_mismatch` |
| POST | `/portal/accounts/:ws/mail/aliases` | `{domainId, localPart, destinations}` → `201 {alias}` |
| DELETE | `/portal/accounts/:ws/mail/aliases/:id` | → `{ok}` |
| GET | `/portal/accounts/:ws/team` | `{selfService, maxMembers, members, projects}` |
| POST | `/portal/accounts/:ws/team` | `{email, projectIds?}` → `201 {member, inviteSent}`; `409 email_in_use`, `409 member_limit`, `409 panel_url_missing` |
| PATCH | `/portal/accounts/:ws/team/:userId` | `{projectIds}` → `{member}`; `404 member_not_found`, `403 forbidden` |
| DELETE | `/portal/accounts/:ws/team/:userId` | → `{ok}`; mismas guardas que el PATCH |
| POST | `/portal/accounts/:ws/team/:userId/password-link` | enlace de restablecimiento por correo → `{ok, sent}`; para uno mismo, siempre; para otro, con `team` activo; 5 por persona y hora |
| GET | `/portal/accounts/:ws/activity?limit=&before=` | `{items: [{id, ts, category, title, detail}], nextBefore}`, solo la lista blanca |
| GET | `/portal/accounts/:ws/visits?days=` | visitas de las webs de la cuenta → `{period, recording, sites}` ([VISITAS.md](VISITAS.md)) |
| GET, PUT, DELETE | `/portal/accounts/:ws/reviews`, `/:id` | negocio de Google de cada web ([RESENAS-GOOGLE.md](RESENAS-GOOGLE.md)) |
| GET | `/portal/tarifa` | precios del catálogo que enseña la web pública (sin `X-Portal-User`): `{items: [{slug, name, priceCents, currency, interval}]}`, solo productos activos a precio fijo; `slug` no cambia al renombrar el producto. No devuelve descripción, impuestos ni qué activa cada producto |
| GET | `/portal/accounts/:ws/catalog` | productos ofrecidos: `{currency, autoQuote, items: [{id, name, description, category, kind, priceCents, interval, unit, taxRate}]}` |
| POST | `/portal/accounts/:ws/upgrades` | `{externalId, items: [{productId, qty}], message?}` → `{requestId, created, quote}` |

Todas las escrituras de IA, correo y equipo (salvo revocar una clave y el enlace
de uno mismo) devuelven `403 self_service_disabled` si su interruptor de
`selfService` está apagado.

### 7.19 Servidores (§6.8)
Rutas de `routes/servers.ts`. Todas **admin**; crear, cambiar y borrar exigen además
**session**. Errores `{error, code}`.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/servers` | admin | `{servers: [{id, name, kind, baseUrl, region, notes, isLocal, hasToken, status, lastCheckedAt, lastOkAt, lastError, version, stats, accounts, createdAt}]}` (el local primero; nunca el token) |
| POST | `/servers` | admin + session | `{name, kind: 'skyway'\|'mailway', baseUrl, token, region?, notes?}` → `201 {server}`; `400 invalid_base_url` (http/https, sin credenciales, parámetros ni fragmento), `400 invalid_token` (`sky_` o `mwt_` según el tipo), `409 server_exists`, `400 validation` |
| PATCH | `/servers/:id` | admin + session | `{name?, baseUrl?, token?, region?, notes?}` → `{server}`; cambiar dirección o token deja el estado en `unknown`; `404 server_not_found`, `400 server_local` (el local no tiene dirección ni token), `409 server_exists` |
| DELETE | `/servers/:id` | admin + session | → `{ok}`; `400 server_local`, `409 server_in_use` (tiene cuentas), `404 server_not_found` |
| POST | `/servers/:id/check` | admin | comprueba ya el servidor → `{server}`; `404 server_not_found` |

La asignación de una cuenta a un servidor es `PUT /workspaces/:id/server` (§7.2.1).

### 7.20 Pendiente y conexiones (§6.10)
Rutas de `routes/pendientes.ts` y `routes/conexiones.ts`. Todas **admin**. Errores `{error, code}`.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/pendientes` | admin | `{pendientes: [{id, tipo, grupo, gravedad: 'urgente'\|'atencion'\|'info', titulo, detalle, cuenta: {id, nombre}\|null, enlace, accion, desde, omitible, omitido}], totales: {urgente, atencion, info, total}, omitidos, hayMas, incompleta, generadoEn}`, ordenados por gravedad. `enlace` es una ruta del panel. `?omitidos=1` incluye lo omitido (los totales no lo cuentan) |
| POST | `/pendientes/omitir` | admin | `{id, omitido}` → `{ok}`; `409 pendiente_no_omitible` (no existe o no se puede omitir), `400 validation` |
| GET | `/pendientes/resumen` | admin | `{resumen: {activado, hora, ultimoEnvio, destino, correoListo}}` |
| PUT | `/pendientes/resumen` | admin | `{activado?, hora?}` (hora 0–23) → `{resumen}`; `400 validation` |
| GET | `/conexiones` | admin | `{conexiones: [{id, grupo: 'ia'\|'cobros'\|'correo'\|'dominios'\|'plataforma', nombre, para, estado: 'conectada'\|'pruebas'\|'sin_comprobar'\|'error'\|'falta'\|'opcional', detalle, comprobadaEn, enlace}]}` (§6.10.1). `enlace` es la ruta del panel con su sección |
| POST | `/conexiones/comprobar` | admin | pregunta ahora a todos los servicios configurados → `{conexiones}`; `429 rate_limited` (6/min) |
| POST | `/pendientes/resumen/enviar` | admin | envía el resumen ahora, sin contar para el del día → `{enviado: true, asuntos, destino}` o `{enviado: false, mensaje}` si no hay nada pendiente; `409 resumen_sin_destino`, `409 resumen_fallo` |

### 7.21 Panel de Nubimio: claves de gestión (§6.9.1)
Rutas de `routes/gestion.ts` y `routes/cuenta.ts`. Errores `{error, code}`.
«gestión» = `Authorization: Bearer skg_<48 hex>` con
`X-Gestion-Session: sgs_<64 hex>` (salvo el canje, que es quien la entrega);
ni la cookie del panel ni un token `sky_`
abren `/gestion/*`. Todas las respuestas de `/gestion/*` llevan
`Cache-Control: no-store`.

| Método | Ruta | Nivel | Descripción |
| --- | --- | --- | --- |
| GET | `/gestion-admin/keys` | admin | `{keys: [{id, name, prefix, status: 'active'\|'revoked', createdAt, lastUsedAt}]}` (nunca el secreto) |
| POST | `/gestion-admin/keys` | admin + session | `{name}` (1 a 80) → `201 {key, secret}` (el secreto, una sola vez); `409 too_many_keys` (5 activas), `400 validation`. Audita `gestion_key_created` |
| DELETE | `/gestion-admin/keys/:id` | admin + session | revoca la clave → `{ok}`; `404 not_found`. Audita `gestion_key_revoked` |
| GET | `/cuenta` | session | `{correo, panel}`: `panel` es `<web>/panel` para un administrador con la dirección de la web indicada y una clave de gestión activa; si no, `null` |
| POST | `/cuenta/panel` | session (administrador) | `{state}` (16 a 128 de `A-Za-z0-9_-`) → `{url, expiresAt}` con `url = <web>/panel/acceso?ticket=…&estado=<state>` (60 s, un uso); `403 admin_only`, `400 validation`, `409 panel_unavailable`, `429 rate_limited` (12/min). Audita `cuenta_panel`, sin el acceso |
| POST | `/gestion/acceso` | gestión (sin persona) | `{ticket}` → `{user: {id, email, name}, epoch, session, sessionExpiresAt}` (`session`: `sgs_` + 64 hex, 12 h, se muestra solo aquí); `401 invalid_ticket` (no existe, caducado, ya usado o la persona ya no es administradora); 30/min por clave. Audita `login_gestion` |
| POST | `/gestion/salir` | gestión | cierra la sesión del panel con la que llega la petición → `{ok: true}` |
| GET | `/gestion/ping` | gestión | `{ok: true, version, brand, user: {id, email, name}, urls: {skyway, mailway}, features: {mailway, ai, mail}}`. `urls.*` es la dirección pública de cada panel o `null`; `features`: Mailway conectado, alguna clave de proveedor de IA y correo saliente listo |
| GET | `/gestion/resumen` | gestión | `{accounts: {total, suspended}, quotes: {draft, sent, accepted, awaitingPaymentCents}, invoices: {draft, issuedUnpaid: {count, cents}, overdue: {count, cents}, toRefund: {count, cents}, paidThisMonthCents}, requests: {new}, currency}`. Los importes son de la moneda del perfil fiscal; lo que está en otra divisa cuenta en su número, no en la suma. Con `?cuadro=1` añade el cuadro de mando (`cuadro.ts`): `cuadro: {dinero: {cobradoAnioCents, gastadoMesCents, gastadoAnioCents}, captacion: {presentadas, respondieron, aceptadas, sinAtender}, altas: {enCurso, atencion}, renovaciones: {dias, total, importeCents, proxima: {workspaceId, nombre, venceMs}\|null}, servicios: {activos, caidos, sinPublicar, servidoresCaidos}, copias: {estado: 'al_dia'\|'atrasada'\|'fallida'\|'sin_configurar'\|'sin_datos', ultimaAt}}`. `cobradoAnioCents` suma solo facturas pagadas, por su fecha de cobro; lo gastado es base más IVA, sin restar la retención de IRPF. `sinAtender` cuenta lo mismo que Captación → Respuestas del panel: los mensajes automáticos no esperan respuesta. En `servicios`, `activos` son los publicados alguna vez y sin parar; `sinPublicar`, los que solo tienen publicaciones fallidas. `issuedUnpaid`, `overdue` y `toRefund` salen de `saldofacturas.ts`, como Contabilidad. Un bloque que no se puede leer vale `null` |
| GET | `/gestion/correo` | gestión | `{configured, status: 'ok'\|'not_configured'\|'unavailable', error?, plans: [{id, name, maxDomains, maxMailboxes, maxAliases, mailboxQuotaMb}], accounts: [{workspaceId, workspaceName, clientId, plan: {id, name}\|null, suspended, domains, mailboxes, aliases, messagesLast30d}], unlinked}`. Siempre `200`: sin Mailway o si no responde en 6 s, listas vacías y el estado (`error` solo con `unavailable`). `unlinked`: clientes de Mailway que no son de ninguna cuenta |
| GET | `/gestion/alojamiento` | gestión | `{accounts: [{workspaceId, workspaceName, status, plan: {id, name, contracted, priceCents, currency, interval}\|null, quota, usage, over, projects: [{id, name, services: [{id, name, type: 'web'\|'app'\|'database', status: 'running'\|'stopped'\|'failed'\|'deploying'\|'unknown', domains}]}]}], unassigned: [{id, name, services}]}`. `quota`: `{cpuCores, memoryMb, diskMb, maxProjects, maxServices, maxMembers}`; cada cuenta lleva además `consumption` (modo de consumo, techos y `cap`, [CONSUMO-CUENTAS.md](CONSUMO-CUENTAS.md) §6); `usage`: `{cpuCores, memoryMb, diskMb, projects, services, members}` (lo reservado por sus servicios); `over`: `{cpu, memory, disk, projects, services, members}`, qué supera la cuota. `plan.contracted` es `false` cuando la cuenta no tiene plan y el que sale es el predeterminado, que solo pone los límites. `unassigned`: proyectos sin cuenta. Solo metadatos: nunca variables, tokens, cadenas de conexión ni rutas de ficheros |

Errores comunes de una petición con clave de gestión, en cualquier ruta:
`401 gestion_key_invalid` (clave mal formada, desconocida o revocada),
`401 gestion_session_expired` (falta la sesión del panel, no es de esa clave,
ha caducado, o la persona ya no es administradora o su `session_epoch` ha
cambiado), `403 gestion_route_forbidden`
(la ruta no está en la lista cerrada), `403 gestion_session_required` (la
acción se hace en Skyway, con la sesión iniciada) y `429 rate_limited` (1200
por minuto y clave, con `Retry-After`).

---

## 8. Configuración por entorno

| Variable | Por defecto | Descripción |
| --- | --- | --- |
| `PORT` | `4000` | puerto de la UI/API (un valor no numérico cae a 4000) |
| `HOST` | `0.0.0.0` | interfaz de escucha |
| `DATA_DIR` | `./data` | SQLite, builds, backups y el contenido de las webs estáticas (`sites/`) |
| `WEB_DIST` | `web/dist` | web compilada a servir |
| `JWT_SECRET` | generado | secreto de firma de sesiones (si no, se genera y persiste) |
| `BUILD_CONCURRENCY` | núcleos − 1, en [2, 4] | builds simultáneos |
| `TRUST_PROXY` | loopback y Traefik | confianza en `X-Forwarded-*` (`true`/`false`/número/CIDRs); sin ella, loopback y las IP del contenedor de Traefik (`SKYWAY_TRAEFIK_CONTAINER`), leídas de Docker cada minuto |
| `CSRF_ORIGIN_CHECK` | `true` | guarda CSRF de las peticiones mutantes con cookie (`Sec-Fetch-Site`/`Origin` frente al host); `false` la desactiva si un proxy raro estorba |
| `DOCKER_SOCK` | socket estándar | ruta alternativa al socket de Docker |
| `LOG_LEVEL` | `info` | nivel de log de Fastify |
| `SKYWAY_DOMAIN` | — | dominio del panel, **un solo nombre** (docker-compose lo pone tal cual en la regla `Host()` del panel: una lista con comas no coincidiría nunca y Skyway lo avisa al arrancar). Ningún servicio puede asignárselo y el puente de Traefik de Mailway nunca acepta una ruta para él; es también el dominio de las URL de webhook que se dan a GitHub |
| `SKYWAY_DOMAIN_EXTRA` | — | nombres adicionales del panel, separados por comas (p. ej. el anterior mientras se cambia de dominio). Mismas reservas que `SKYWAY_DOMAIN`; sus routers (HTTP con redirección y HTTPS con certificado propio, hacia `skyway@docker`) los publica Skyway en el proveedor dinámico que Traefik ya lee (`/api/traefik/mailway`) |
| `SKYWAY_TRAEFIK_CONTAINER` | `skyway-traefik` | contenedor de Traefik: de él se lee el correo de Let's Encrypt (`tls.ts`) y sus IP de confianza (`proxyconfianza.ts`), y es el que Skyway conecta a las redes de borde (`redesborde.ts`) |
| `SKYWAY_EDGE_SUBNET_BITS` | `25` | tamaño de la subred de cada red de borde de proyecto, de 22 a 28 (§2). Solo cuenta al crear una red |
| `SKYWAY_PROJECT_SUBNET_BITS` | `23` | tamaño de la subred de la red privada de cada proyecto, de 20 a 28 (§2). Solo cuenta al crear una red |
| `SKYWAY_RELEVO_TRAEFIK_MS` | `4500` | lo que Skyway espera a Traefik en el relevo de un servicio con dominio (§2): desde que para una copia hasta retirar la ruta temporal y, si no hay ruta temporal, entre que la copia nueva atiende y la parada de la anterior; `0` quita la espera y la ruta temporal, tope de 60000 |
| `SKYWAY_ERROR_PAGES` | — | `off` (o `false`, `0`) desactiva las páginas de error de las webs alojadas (§2): las rutas de último recurso, al momento; el middleware de cada servicio, en su siguiente despliegue. Sin definir, se activan solas con Traefik 3.7.0 o posterior. El `docker-compose.yml` la lee del `.env` |
| `SKYWAY_ERROR_PAGES_URL` | `http://skyway:<PORT>` | dirección por la que Traefik llega a Skyway para pedir esas páginas (`http://host[:puerto]`, sin ruta). Solo hace falta si el contenedor del panel no se llama `skyway` en la red de Traefik; otro formato se ignora |
| `SKYWAY_AI_PRICES_SYNC` | — | `off` impide que Skyway salga a internet por las tarifas de IA (§7.2.3): sin pases automáticos, y las acciones explícitas usan el catálogo interno y el tipo de cambio guardado. Para instalaciones sin salida a internet y para las pruebas |
| `STATIC_SERVER_IMAGE` | `nginx:stable-alpine` | imagen del servidor web de las webs estáticas (§5.8). Tiene que ser una imagen oficial de nginx (o derivada) que procese `/etc/nginx/templates`; fijar una versión exacta hace que todas las webs partan de la misma |

Aislamiento de red (tabla `settings`, lo escribe `PUT /api/system/red`):
`red.aislamiento` (`off` lo desactiva; ausente, activo) y `red.plataforma`
(JSON con los ids de los proyectos que un administrador mantiene en
`skyway-edge`).

Ajustes en la UI (tabla `settings`, solo admin): `rootDomain`, `letsencryptEmail`,
`serverIp`, `githubToken`, umbrales de alerta y canales (Discord/Telegram/webhook)
y `keepImages` (versiones por servicio cuya imagen se conserva, 1–50; por
defecto 5). `letsencryptEmail` solo activa las etiquetas HTTPS: los certificados
los pide Traefik con `LETSENCRYPT_EMAIL` del `.env` (vacío o sin definir,
`secure@nubimio.com`, el valor por defecto de docker-compose; Traefik conserva
en `acme.json` la cuenta ya registrada y solo usa el correo nuevo si no había
cuenta o se registró sin correo). Skyway lee el correo real de Traefik
(`docker inspect`, `tls.ts`) y, si es de un dominio que Let's Encrypt rechaza
(`example.com`, `.test`, `.local`…), no pone el router HTTPS ni la redirección
(los dominios siguen por HTTP), `GET /domains/config` devuelve
`tlsBlocked: true` y el informe de seguridad añade el hallazgo `tls-blocked`.
Un Traefik sin correo (iniciado antes de ese valor por defecto o con otra
configuración) no bloquea: registra la cuenta sin contacto, que Let's Encrypt
acepta, y Ajustes solo lo informa. `GET /settings` devuelve
`traefikAcme: {status, email}` en todos los casos. Si no se puede leer, se
confía en el ajuste.
Ajustes → Cloudflare guarda `cloudflare.token` (secreto, nunca se devuelve),
`cloudflare.zones` y `cloudflare.lastError` con su propio botón (§7.13).
La GitHub App guarda ahí sus credenciales (`githubAppId`, `githubAppSlug`,
`githubAppName`, `githubAppPrivateKey`, `githubAppClientId`,
`githubAppClientSecret`, `githubAppWebhookSecret`, `githubAppHtmlUrl`); las crea y
las borra el propio flujo de la App, no se editan a mano.
Opcional: `autoDeployPollSeconds` afina el intervalo del sondeo de auto-deploy
(por defecto 60 s, mínimo 15).

---

## 9. Comandos

```bash
npm install
npm run dev          # server :4000 (tsx watch) + web :5173 (vite, proxy /api)
npm run build        # compila web y server
npm start            # sirve todo en :4000 (producción)
npm run typecheck    # server + web (incluye server/test)
npm run lint         # reglas de hooks de React en la web
npm test             # vitest: server/test (base SQLite temporal, sin Docker) y web/test

# Prueba real con Docker de «una sola copia», la parada limpia, la identidad por copia y
# los restos de intercambios (no la ejecuta la CI; necesita Docker y busybox:stable en local):
node scripts/prueba-real-bots.mjs                                   # todo (unos 8 min)
SECCIONES=despliegue,web node scripts/prueba-real-bots.mjs           # solo algunas secciones
SKYWAY_DIR=/ruta/a/otra/copia MODO=actual node scripts/prueba-real-bots.mjs   # versión anterior: mide el solape

# Prueba real del aislamiento de red y del relevo sin corte con Docker y Traefik (no la ejecuta la CI; necesita Docker y las
# imágenes traefik:v3.7.22, busybox:stable y redis:7-alpine en local; se niega a arrancar si existen
# los contenedores skyway, skyway-traefik, mailway-mail o mailway-webmail):
node scripts/prueba-real-redes.mjs                                  # todo (unos 14 min)
HASTA=4 node scripts/prueba-real-redes.mjs                          # solo hasta la sección 4
PETICIONES_POR_SEGUNDO=50 node scripts/prueba-real-redes.mjs        # los relevos, con cinco veces más tráfico
CONSERVAR=1 node scripts/prueba-real-redes.mjs                      # no retira lo que crea

# Restablecer contraseña desde el servidor (último recurso; antes: código de recuperación, passkey u otro administrador):
docker exec -it skyway node server/dist/tools/reset-password.js <email> [nueva]
npm run reset-password -w server -- <email> [nueva]

# Token de API de corta duración (stdout: {"id":"tok_…","token":"sky_…"}) y su revocación:
docker exec skyway node server/dist/tools/token.js crear --nombre "Instalador" --caduca-min 60 [--email admin@…]
docker exec skyway node server/dist/tools/token.js revocar --id tok_…

# Conectar Mailway como Ajustes → Correo (Mailway); el token mwt_ SOLO por la entrada estándar
# (stdout: {"ok":true,"version":"…","brandName":"…"}):
printf '%s' "$TOKEN_MWT" | docker exec -i skyway node server/dist/tools/mailway.js \
  conectar --servicio panel --proyecto mailway --url https://mail-panel.tudominio.com

# Token de Cloudflare del administrador como Ajustes → Cloudflare; SOLO por la entrada estándar
# (stdout: {"ok":true,"zones":N}; un token en los argumentos se rechaza sin leer nada):
printf '%s' "$CF_TOKEN" | docker exec -i skyway node server/dist/tools/cloudflare.js conectar

# Aviso por los canales de Ajustes → Canal de avisos, como «Enviar notificación de prueba»; el texto
# va como argumento (stdout: {"ok":true,"channels":["discord"],"failures":[]}; sin canales, código 0):
docker exec skyway node server/dist/tools/aviso.js --nivel error --titulo "Actualización automática" --mensaje "…"

# Actualizar Skyway (en el servidor; detalle en §9.1):
skyway update                    # con vuelta atrás automática si algo falla
sudo skyway auto-update on --sistema

# Copias externas en S3 (en el servidor, con sudo; guía completa en docs/COPIAS.md):
sudo skyway copias preparar        # una vez (lo hace también skyway update); el destino y las claves, en Ajustes → Copias externas
sudo skyway copias horaria         # copia de Skyway y del correo ahora (automáticas cada hora; «on» y «off» las activan o desactivan)
sudo skyway copias huella          # huella de la clave del panel, para compararla con la de Ajustes → Copias externas
sudo skyway copias facturas-anuales  # sube los paquetes anuales de facturas con bloqueo COMPLIANCE (lo hace cada copia)
sudo skyway copias lista
sudo skyway copias restaurar proyecto <slug> [--ejecucion AAAAMMDD-HHMMSS | --fecha AAAA-MM-DD]
sudo bash scripts/copias/restaurar.sh            # en un servidor nuevo, sin nada instalado

# Inventario para las copias externas y cambio de IP tras restaurar en otro servidor
# (stdout: una línea JSON; formato en docs/COPIAS.md):
docker exec skyway node server/dist/tools/copias.js inventario
docker exec skyway node server/dist/tools/copias.js repuntar --ip-anterior 1.2.3.4 --ip-nueva 5.6.7.8 [--aplicar si]

# Servidor en espera (detalle en §9.3): consultarlo y, si no se puede entrar en el panel, activarlo:
docker exec skyway node server/dist/tools/espera.js estado
docker exec skyway node server/dist/tools/espera.js activar [--sin-comprobar si]

# Restaurar la BD del panel desde un snapshot (proceso manual a propósito):
docker compose stop skyway
docker run --rm -v skyway_skyway-data:/data alpine \
  sh -c 'cp /data/backups/skyway/<snapshot>.db /data/skyway.db'
docker compose start skyway
```

**Herramientas de terminal.** Viven en `server/src/tools/` y se compilan con el
resto a `server/dist/tools/`; en la imagen, el directorio de trabajo es `/app`
y el contenedor se llama `skyway`. No tienen endpoint HTTP a propósito: quien
puede ejecutarlas ya administra la máquina. Abren la misma base de datos que el
panel en marcha (SQLite en WAL) y terminan con código 0 si todo ha ido bien o
con código 1 y el motivo en stderr; el resultado, cuando lo hay, es una sola
línea JSON en stdout. Las opciones son `--clave valor`; un argumento suelto, una
opción desconocida o repetida es un error.

- `token.js crear --nombre <texto> --caduca-min <N> [--email <admin>]`: token
  de API igual que los de Mi perfil → Tokens de API (`apitokens.ts`), para el
  primer administrador o el indicado (tiene que ser administrador), con
  caducidad obligatoria de 1 minuto a 3650 días. Audita `token_created` con el
  actor `sistema` y el correo del dueño, nunca el valor.
  `token.js revocar --id <tok_…>` lo borra y audita `token_deleted`; si ya no
  existe, también termina con código 0 (`{"ok":true,"revoked":false}`).
- `mailway.js conectar --servicio <id|slug> [--proyecto <id|slug>] [--url <URL>] [--cuenta no|si]`:
  lee el token de gestión `mwt_…` de la **entrada estándar** (un argumento
  quedaría en el historial y en `ps`: cualquier argumento con `mwt_` o la opción
  `--token` se rechaza antes de leer nada, y desde un terminal no se espera).
  Sin `--proyecto`, el slug del servicio tiene que ser único en todo Skyway.
  Prueba la conexión con esos valores (`probarConexionMailway`, lo mismo que
  «Probar conexión») y, solo si responde, los guarda con `guardarConfigMailway`
  (lo mismo que «Guardar» en Ajustes → Correo (Mailway): misma validación,
  incluido el 400 si la URL pública la sirve otro servicio, y misma auditoría
  `mailway_config_updated`, con el actor `sistema`). Sin `--url` conserva la URL
  guardada. Los avisos de la prueba (por ejemplo, un token que no es de
  administrador) van a stderr con el prefijo `Aviso:` y no impiden guardar. El
  panel en marcha es otro proceso: lee la configuración de la base en cada
  petición y vuelve a pedir el token de Traefik en la siguiente lectura del
  puente; lo que tuviera en caché de la instancia anterior caduca en 5 minutos.
  `--cuenta no` es para el Skyway que solo cuida el servidor de correo: con dos
  Skyway conectados al mismo Mailway, la cuenta Nubimio la lleva uno. Se guarda
  en `mailway.cuenta` y se conserva al volver a emparejar, al cambiar el token o
  la dirección en el panel, al desconectar y al restaurar; solo `--cuenta si` la
  devuelve.
- `aviso.js --nivel <info|error> --mensaje <texto> [--titulo <texto>]`: envía
  el texto por los canales de alertas configurados (Discord, Telegram,
  webhook) con `dispatchToChannelsDetailed`, lo mismo que «Enviar notificación
  de prueba»; `error` sale como alerta crítica y, sin `--titulo`, el título es
  «Aviso del servidor». No crea alertas en el panel ni audita. El resultado
  nombra los canales y, si alguno falla, el estado HTTP o el código de red
  (nunca la URL ni el token de Telegram), con código 1. Sin ningún canal
  configurado no envía nada, lo indica en stderr y termina con código 0.
  Mensaje de hasta 1500 caracteres y título de hasta 100; los caracteres de
  control (salvo el salto de línea y el tabulador) se cambian por espacios. La
  usa `skyway update --auto` (§9.1), que le pasa el texto como argumento de
  `docker exec`, sin un shell de por medio.

- `copias.js inventario`: lo que hay que copiar, para `scripts/copias/copias.sh`
  (docs/COPIAS.md): cada proyecto con sus servicios y, de cada uno, `tipo`,
  `plantilla` y `versionPlantilla` de las bases, `detenido`, `contenedores`
  (réplicas incluidas), `volumenes` (`serviceVolumeNames`: lo que se añada ahí
  entra solo en las copias), `volcado` (`{orden, restaurar, extension}`, las
  órdenes de `backups.ts`, que corren dentro del contenedor) y `despliegue`
  (`{id, imagen, commit}`: el último correcto con imagen de los servicios de
  repositorio) o `imagen` (la configurada en los de imagen), y `repositorio`
  (`propietario/repositorio` en GitHub, sin credenciales); `ajustes`
  (`serverIp`, `serverIpv6`, `rootDomain`, `cloudflare`); y `repositorios`, los
  añadidos en Ajustes → Copias externas. Solo lee la base y no
  usa Docker: con el panel parado, el orquestador la lanza con la imagen de
  Skyway sobre el volumen de datos, sin el socket. Nunca devuelve secretos.
- `copias.js repositorio <svc_… | propietario/repositorio>`: el repositorio entero
  como paquete de git, por la salida estándar (docs/COPIAS.md §2.4). Solo con la
  conexión de GitHub del operador; código 3 si no se guarda a propósito.
- `copias.js repuntar --ip-anterior <IPv4> --ip-nueva <IPv4> [--ipv6-anterior <IPv6>] [--ipv6-nueva <IPv6>|ninguna] [--nombres ninguno] [--aplicar si]`:
  tras restaurar en otro servidor, cambia `serverIp` (y `serverIpv6`, con
  `--ipv6-nueva`) si era la anterior y, con el token de Ajustes → Cloudflare, el
  destino (solo el contenido: proxy, TTL y comentario se conservan) de los
  registros A y AAAA que apuntaban exactamente al servidor anterior en todas las
  zonas que ve el token, y la IP anotada de los creados por el DNS automático.
  `--nombres ninguno` cambia solo Ajustes. Sin `--aplicar si`, simula. Salida
  `{ok, aplicado, serverIp: {antes, despues, cambia}, serverIpv6?, cloudflare: {configurado, error, registros: [{zona, nombre, tipo, accion: cambiar|eliminar, proxied, estado: pendiente|cambiado|error, error?}]}, aMano: [{nombre, motivo}], cambio}`.
  Rechaza IP iguales, con ceros a la izquierda o reservadas; sin token de
  Cloudflare, con la IP de Ajustes distinta, con AAAA que se quedarían en el
  servidor anterior o con la IP escrita en un TXT, avisa (`Aviso:`) y termina con
  0; un fallo de alguna zona da código 1 y no impide cambiar las demás. Repetirla
  no vuelve a tocar lo que ya apunta a la dirección nueva. Audita
  `server_ip_repointed` (actor `sistema`) al aplicar. `cambio` es la referencia
  con la que se deshace (siguiente punto).
- `mudanza.js nombres --pieza <pieza>`, `mudanza.js dns --pieza <pieza> --ip-nueva <IPv4> [--ip-anterior <IPv4>] [--ipv6-nueva <IPv6>|ninguna] [--aplicar si]`
  y `mudanza.js deshacer --cambio <referencia>`: el DNS de un traslado por
  piezas (`dnsservidor.ts`, [MUDANZA.md](MUDANZA.md)). La pieza es `todo`,
  `correo`, `skyway` (todo menos el correo) o `proyecto:<slug>`. Un nombre
  cubierto por un comodín que comparte con otros recibe su propio registro; un
  CNAME sigue a su destino; lo que no se puede cambiar sale en `aMano` con su
  motivo. Con una zona sin leer no aplica nada. Lo que había se guarda antes de
  aplicar en `<datos>/dns/dns_….json`; `deshacer` lo devuelve, sin pisar lo que
  alguien haya cambiado después. Audita `server_dns_moved` y
  `server_dns_restored`. Una vez al día el planificador guarda además todas las
  zonas en `<datos>/dns/zonas/<fecha>/` (14 días), y así van en las copias
  externas.
- `mudanza.js exportar --pieza proyecto:<slug> | mudanza.js importar`: el proyecto,
  de la base de la copia a la de este servidor, con sus identificadores
  (`trasladoproyecto.ts`). La salida de `exportar` lleva secretos: se niega a
  escribir en una pantalla. No exporta un proyecto con un cambio de dominio sin
  terminar. `cerrar --pieza … [--servidor <IPv4>]` y `abrir --pieza …` ponen y
  quitan la marca de «en otro servidor» (`enotroservidor.ts`); `avisos` dice lo que
  el proyecto deja atrás; `certificados` une los de una pieza en `acme.json`
  (`trasladocertificados.ts`); `puertos --nombre <servidor de correo> [--ip <IPv4>]`
  dice qué contestan los del correo (`puertoscorreo.ts`), para comparar los dos
  servidores.
- `mudanza.js conexiones`: pregunta ahora a cada servicio conectado (§6.10.1) y dice
  si contesta y si funcionaba la última vez. No guarda el resultado ni avisa: sirve
  en un servidor en espera, que comparte los canales de aviso con el anterior.
  `mudanza.js canales` da los canales de aviso de ese panel, sin sus datos: el del
  servidor de correo necesita el suyo.

`token.js` y `mailway.js` las usa el instalador de Mailway (modo junto a
Skyway) para emparejar los paneles sin pasos manuales: crea un token de Skyway
de 60 minutos si no se le ha dado uno, despliega el panel de Mailway, conecta
con el token de gestión que le devuelve Mailway y revoca el token de Skyway al
terminar.

Despliegue con Docker: ver el `README.md` y el `docker-compose.yml` (incluye
Traefik y publica la UI solo en `127.0.0.1:4000`).

### 9.1 Actualizar Skyway y actualizaciones automáticas

`scripts/skyway` (enlazado como `/usr/local/bin/skyway`, ver
[CONTROL-REMOTO.md](CONTROL-REMOTO.md)) actualiza el propio Skyway en el
servidor, sin API ni token:

```bash
skyway update                     # pregunta antes; -y no pregunta; --forzar reconstruye aunque no haya nada nuevo
skyway update --auto              # sin preguntas y con aviso por los canales de alertas (lo usa el temporizador)
sudo skyway auto-update on [--hora HH:MM] [--sistema]   # cada día a las 04:30 o a la hora indicada
sudo skyway auto-update status    # si está activa, próxima ejecución, último resultado y registro
sudo skyway auto-update off [--sistema]
```

**Qué hace `skyway update`.** Se ejecuta desde una copia temporal del script,
para que actualizar el código no lo reescriba a mitad de ejecución.

1. Consulta la rama remota que sigue la copia del servidor (normalmente
   `origin/main`). Sin nada nuevo termina con código 0 sin reconstruir ni
   reiniciar nada: la ejecución nocturna no reinicia el panel ni Traefik cada
   día.
2. Anota el estado de partida: el commit actual, si el panel responde en
   `http://localhost:4000/api/health` (o `SKYWAY_HEALTH_URL`), si el contenedor
   `skyway-traefik` está en marcha y, si el `.env` del repositorio tiene un
   `SKYWAY_DOMAIN` público (no `*.localhost`), si el panel responde por HTTPS a
   través de Traefik con un certificado válido
   (`curl --resolve <dominio>:443:127.0.0.1`). Con las copias externas
   configuradas (docs/COPIAS.md §1.5), hace además una copia del panel
   (`skyway copias copia --alcance skyway --motivo antes-de-actualizar`) antes
   de tocar nada: si la versión nueva estropeara algo, se vuelve a ese momento
   con `skyway copias restaurar skyway`. Si esa copia falla, la actualización
   nocturna sigue (la copia de esa noche existe) y a mano se pregunta.
3. Avanza el código solo en limpio (`git merge --ff-only`): con commits locales,
   o con cambios sin confirmar en ficheros que la actualización modifica, no
   aplica nada (código 1).
4. Construye la imagen nueva con el panel aún en marcha (`docker compose
   build`): si falla, el panel no se ha tocado y se vuelve al commit anterior.
   Antes de recrear el contenedor mira si hay despliegues en cola o en marcha
   (leyendo la base del panel desde el propio contenedor, en solo lectura): si
   los hay, los enumera y espera a que terminen (con `-y` o `--auto`, sin
   preguntar; como mucho 30 minutos). Un despliegue cortado por el reinicio se
   reintenta una vez al arrancar, con su alerta. A mano, quien actualiza puede
   no esperar y no reiniciar: el código vuelve a la versión que corre y termina
   con código 1 sin cambiar nada. Justo antes de recrear, que es cuando la
   versión nueva aplica sus migraciones, copia la base del panel
   (`skyway.db`, con `VACUUM INTO` desde el contenedor, o con la imagen nueva
   si el panel está parado) a `backups/skyway/skyway-<fecha>.db`, la carpeta
   que enseña Ajustes → Copias de seguridad. Vale por la diaria y sigue su
   misma retención: las 7 más recientes y la última de cada uno de los 7 días
   anteriores. Esta copia no depende de las copias externas. **Si falla, no se migra**: el código vuelve a la versión
   que corre, se avisa y termina con código 1. Después recrea los contenedores (`docker
   compose up -d --build`, que ya no compila nada). Si esa orden recrea
   Traefik (una versión nueva, un cambio en sus opciones), el contenedor nuevo
   nace solo en `skyway-edge`: acto seguido se le vuelve a conectar a cada red
   de borde (las que llevan la etiqueta `skyway.edge=true`), sin esperar a que
   el panel arranque. Lo mismo al volver atrás.
5. Durante unos 3 minutos comprueba que el panel responde con la versión del
   `package.json` y que lo que funcionaba antes sigue funcionando: Traefik en
   marcha sin reiniciarse (la misma hora de inicio en dos comprobaciones
   seguidas) y el panel por HTTPS. Lo que ya fallaba antes de actualizar (un
   certificado todavía sin emitir, un Traefik retirado en favor de un proxy
   propio) no se exige.
6. Si la compilación o una comprobación falla, vuelve automáticamente al
   commit anterior con `git reset --keep` (deshace solo lo que trajo la
   actualización y conserva los cambios locales de otros ficheros, por ejemplo
   un `docker-compose.yml` retocado), lo reconstruye (la imagen base y la caché
   de compilación de la versión anterior siguen en Docker) y lo comprueba
   igual.
7. Si todo ha ido bien, avisa si la imagen se quedó sin Nixpacks (se descarga
   al construir y, si falla, la imagen se construye igual: los repositorios sin
   Dockerfile dejarían de compilar) con la orden para reconstruirla sin caché y,
   solo a mano, ofrece borrar las imágenes sin etiqueta que deja cada
   actualización (`docker image prune -f`).

Nunca toca volúmenes ni datos, y nunca restaura nada por su cuenta. Las
migraciones de la base de datos del panel solo añaden tablas y columnas, así que
la versión anterior funciona con una base ya migrada; si alguna vez hiciera
falta volver atrás también los datos, la copia diaria del panel (hacia las
04:00, en Ajustes → Copias de seguridad del panel) se restaura a mano con el
procedimiento de §9.

Códigos de salida: **0**, actualizado y comprobado, o nada que actualizar;
**1**, no se ha actualizado y el servidor sigue con la versión que tenía (ha
fallado y se ha vuelto atrás, o no se podía aplicar sin riesgo); **2**, ha
fallado y la vuelta atrás también: hay que revisar el servidor
(`docker compose logs skyway`).

Una sola actualización a la vez (cerrojo `flock` en `.git/skyway-update.lock`).
Dos marcadores en `.git/`: `skyway-update-en-curso`, si una ejecución se cortó a
medias o su vuelta atrás falló (la siguiente reconstruye y comprueba aunque no
haya nada nuevo, y vuelve, si hace falta, a la versión que funcionaba antes), y
`skyway-update-fallida`, el commit que falló y se deshizo: `--auto` no lo
reintenta hasta que haya otro commit nuevo; `skyway update` a mano sí.

**Modo `--auto`.** Es el del temporizador: no pregunta y solo actualiza desde un
estado sano. Si antes de empezar el panel no responde o Traefik está detenido,
no aplica nada ni arranca nada (alguien puede haberlo detenido a propósito, por
ejemplo para restaurar la base de datos) y termina con código 1; si lo detuvo
una actualización cortada, sí sigue. Avisa por los canales de Ajustes → Canal de avisos
con `aviso.js` (sin canales, no envía nada): un aviso breve de información al
actualizar («Skyway se ha actualizado a la versión X (commit abc1234).») y uno
de error, con el motivo, cuando no se aplica, cuando se vuelve atrás y cuando la
vuelta atrás falla. Sin nada nuevo no avisa, y un fallo al avisar nunca cambia
el resultado.

**Temporizador.** `auto-update on` (con sudo) escribe
`/etc/systemd/system/skyway-auto-update.service` (`Type=oneshot`, como root,
`skyway update --auto` con la ruta real del script, tope de 1 hora) y
`skyway-auto-update.timer` (`OnCalendar=*-*-* 04:30:00` o la hora de `--hora`,
en la hora local del servidor,
`RandomizedDelaySec=10min`, `Persistent=true`: si el servidor estaba apagado,
se ejecuta al encenderlo), y lo activa (`systemctl daemon-reload` y `enable
--now`). Antes comprueba que git puede leer el repositorio como root y que la
copia sigue una rama remota. Repetirlo con otra `--hora` cambia la hora. `status`
muestra si está activo, la próxima ejecución, el resultado de la última (desde
el último arranque) y las 30 últimas líneas del registro; el historial
completo está en `journalctl -u skyway-auto-update`. `off` detiene el
temporizador (una actualización en marcha termina) y borra las unidades.

**Parches del sistema (`--sistema`, Debian y Ubuntu).** Instala
`unattended-upgrades` si falta y escribe
`/etc/apt/apt.conf.d/52skyway-actualizaciones`: vacía las listas de orígenes de
`50unattended-upgrades` (`#clear`) y deja solo los archivos de seguridad de
Debian y Ubuntu (también los de Ubuntu Pro/ESM, si están activos). Si un parche
exige reiniciar (núcleo, libc), `skyway-reinicio-parches.timer` avisa a las 05:30, o
una hora después de `--hora`, por los canales de Ajustes → Alertas, y lo recuerda una
vez por semana. **El servidor no se reinicia automáticamente**: el 23-12-2026 no volvió
a arrancar de madrugada, y encenderlo solo es posible en el panel del proveedor.

El reinicio se pide en el servidor con `sudo skyway reiniciar servidor`, a una hora en
la que haya alguien con acceso a ese panel y en los 14 días siguientes al aviso.
`scripts/parches/reiniciar.sh` exige una copia externa completa de menos de dos horas
(si las copias están activas), lo programa aparte y espera hasta diez minutos a que no haya copias, órdenes, actualizaciones ni instalaciones de parches en marcha, ni
una copia externa a menos de 45 minutos. Conserva sus cerrojos hasta el apagado y, si no
es posible, avisa. `sudo skyway parches on` activa solo esto, sin tocar la actualización
de Skyway; repetirlo conserva la hora, y es lo que ejecuta la orden «activar
parches» del panel. `sudo skyway parches off` lo retira.
Crea `20auto-upgrades` (listas y parches cada día) solo si no existe. Ni las
versiones nuevas de la distribución ni los repositorios de terceros (Docker
incluido) se actualizan solos. `off --sistema` retira el fichero de Skyway (y
`20auto-upgrades`, si lo creó Skyway); `unattended-upgrades` queda instalado con
la configuración de la distribución. En otros sistemas, `--sistema` se rechaza
sin instalar nada.

**Qué llega al servidor.** Lo que esté en la rama principal, que el servidor
sigue: también lo que fusiona una persona, con las mismas comprobaciones y la
misma vuelta atrás. Dependabot (`.github/dependabot.yml`) abre cada semana, por
ecosistema, un PR con los parches (`x.y.Z`) agrupados (`parches-npm`,
`parches-imagenes` del `Dockerfile`, `parches-compose` de `docker-compose.yml`,
`parches-acciones`) y, con las alertas de seguridad de npm, otro con las
correcciones que son parche o versión menor (`seguridad-npm`). Cada ecosistema tiene su día
(de lunes a jueves, a las 04:00, hora de Madrid), para que no haya dos PR de
parches abiertos a la vez. Las demás versiones menores llegan en PR sueltos
que revisa una persona; un salto mayor de las imágenes (Node 24, Traefik 4) ni
siquiera se propone. Las imágenes llevan versión exacta
(`node:22.24.0-alpine` en las tres etapas del `Dockerfile`, `traefik:v3.7.20`
en `docker-compose.yml`): una etiqueta flotante nunca se renovaría, porque
`docker compose up` solo descarga las imágenes que faltan, y si lo hiciera
sería sin pasar por la CI.

**Fusión automática (`.github/workflows/parches-automaticos.yml`).** Al terminar
la CI de un PR (`workflow_run`) cuya rama empieza por `dependabot/`, el flujo,
solo con `gh` y sin descargar ni ejecutar el código del PR, busca el único PR
abierto desde esa rama en el propio repositorio y exige: que su autor sea
Dependabot (`app/dependabot`), que vaya contra la rama principal, que su
último commit sea el que probó la CI y que todos sus commits sean de Dependabot
y estén firmados por GitHub; que el título sea de un grupo
`parches-…` o `seguridad-…` y que no modifique `.github/workflows` (GitHub no
deja que el token de un flujo lo haga, así que los parches de las acciones de
la CI, que no llegan al servidor, los fusiona una persona); que todas las
comprobaciones de ese commit hayan terminado bien (`success`, `skipped` o
`neutral`); y que la rama incluya todo lo que hay en la principal
(`behind_by` = 0), para que lo fusionado sea exactamente lo probado.
Entonces lo fusiona con un commit de fusión
(`gh pr merge --merge --delete-branch --match-head-commit <sha>`). Si algo no
se cumple, termina sin error y deja el motivo en su registro. Las ejecuciones
esperan en fila (`concurrency` con `queue: max`), una fusión cada vez y sin que
GitHub descarte ninguna cuando la CI de varios PR termina a la vez. Si la rama
principal avanza antes de la fusión, el PR se queda sin fusionar: Dependabot lo
pone al día solo si hay conflictos, así que sin ellos hay que comentar
`@dependabot rebase` en el PR, y al terminar su CI el flujo lo vuelve a evaluar.
La fusión la hace el token del propio flujo, que no vuelve a lanzar la CI en la
rama principal: no hace falta, porque el árbol fusionado es el que probó la CI
del PR. En GitHub hay que activar las alertas y las actualizaciones de seguridad
de Dependabot (Settings → Code security), y la protección de la rama principal,
si la hay, no debe exigir revisiones: con ellas, la fusión falla y el PR espera
a una persona.

### 9.2 Órdenes del panel: actualizar y reiniciar sin entrar en el servidor

`POST /api/system/ordenes` (guía de uso en
[CONTROL-REMOTO.md](CONTROL-REMOTO.md)) deja una petición en
`DATA_DIR/ordenes/peticiones/`. La unidad `skyway-ordenes.path` del host la
detecta y `scripts/ordenes/ordenes.sh` la ejecuta como root con su propia lista
cerrada: el panel no ejecuta nada en el host y nada de la petición llega a una
línea de órdenes.

```bash
sudo skyway ordenes on        # se instalan desactivadas: activarlas es una decisión en el servidor
sudo skyway ordenes estado    # si están activas y las últimas órdenes
sudo skyway ordenes off
```

- **Actualizar** lanza `skyway update --auto` o `mailway update --auto`, con sus
  comprobaciones y su vuelta atrás. Antes, el host exige que la copia siga
  `main` del repositorio de NkrowOne y que todas las comprobaciones de la CI de
  ese commit hayan terminado bien; si no lo puede saber, no actualiza. El commit
  queda fijado (`ACTUALIZAR_SOLO`): si `main` avanza entre medias, no se aplica.
- **Reiniciar** lanza `skyway reiniciar panel|traefik --auto` (espera a los
  despliegues y a las copias de bases de datos en curso, reinicia el contenedor sin recrearlo y lo comprueba) o
  `mailway reiniciar --auto`. También se pueden usar a mano. No depende de GitHub.
  La máquina entera no se puede reiniciar con una orden, ni con la sesión ni con
  ninguna clave: solo en su consola (§9.1, «Parches del sistema»).
- **Activar** `parches` lanza `skyway parches on`. **Activar y desactivar**
  `traslado` lanzan `mailway traslado on|off` y después `mailway traslado
  status`: la orden solo consta como correcta si los contenedores han quedado
  como se pide. Conservan el cerrojo de las copias, como un reinicio.
- **Una cosa a la vez.** Una orden se rechaza si hay una copia, una restauración
  o una tarea programada en marcha; al revés, las tareas programadas esperan a
  que termine la orden (`Before=` en la unidad).
- **Estado.** El de verdad está en `/var/lib/skyway-ordenes` (root, 700) y el
  volumen del panel solo tiene una copia, así que el resultado sobrevive a un
  reinicio del propio panel. La activación no entra en las copias externas: un
  servidor nuevo empieza con las órdenes desactivadas.

Una orden nueva se añade en `ORDENES` (`server/src/ordenes.ts`) y en `orden_de`
(`ordenes.sh`); `server/test/ordenes.test.ts` falla si no coinciden.

### 9.3 Servidor en espera

Con dos copias de Skyway en marcha a la vez, las dos emitirían la misma factura, renovarían el
mismo dominio y escribirían al mismo cliente. Ocurre al restaurar una copia en otro servidor con el
primero todavía en marcha, y cuando el servidor anterior vuelve después de una avería. Por eso solo
trabaja uno: **el que atiende el nombre público del panel** (`SKYWAY_DOMAIN`).

Un servidor en espera enseña el panel y sigue sirviendo las webs, las bases y el correo. No cobra, no
factura, no renueva, no despliega por un commit nuevo y no envía correos ni avisos. La API contesta
`503 en_espera` (con `Retry-After`, así que Stripe repite su aviso) a todo cambio que no sea entrar en
el panel o, para un administrador, el trabajo técnico de comprobar la restauración: servicios,
despliegues, ajustes del servidor, copias y conexiones. La lista está en `espera.ts` y es cerrada: una
ruta nueva queda fuera.

**Cuándo entra en espera:**

- Al restaurar en un servidor nuevo: `restaurar.sh` deja la marca `en-espera.json` en la carpeta de
  datos antes de arrancar Skyway (`tools/espera.js poner --motivo restauracion --copia <ejecución>`).
- Al cerrar un servidor para mudarlo (`--motivo mudanza`). La marca viaja en la copia final.
- Cuando otro servidor atiende el nombre del panel. Skyway pregunta por `https://<panel>/api/health`
  al arrancar y cada cuatro minutos, y compara `instancia` con la suya, que cambia en cada arranque. Si
  contesta otro Skyway tres veces seguidas, pasa a espera y lo avisa por los canales de alertas. Si no
  contesta nadie, o contesta otro programa (también Mailway), sigue trabajando, salvo en los cinco minutos siguientes a un arranque.

**Cómo sale:** una persona lo activa con el botón de la barra del panel, con su sesión del navegador. Un
token no puede. El orden es siempre el mismo: primero el DNS del panel, después activar. Mientras el
nombre lo atienda otro servidor, no se activa (409). Volver al servidor anterior es lo mismo en sentido
contrario: se devuelve el DNS, se activa allí y el otro pasa a espera. Si no se puede entrar en el
panel, `tools/espera.js activar` hace la misma comprobación desde la terminal; ningún programa la usa.

**Al añadir un trabajo programado** que hable con clientes, bancos, registradores, GitHub o Mailway: va
detrás de `siActivo` (los que se repiten) o de `cuandoActivo` (los del arranque). La prueba
`server/test/espera.test.ts` falla si aparece un temporizador sin clasificar.

### 9.4 Tras un reinicio del servidor

Al reiniciar, Docker vuelve a encender lo que estaba en marcha, salvo lo que tiene por parado a
propósito. Esa marca no solo la pone `docker stop`: también cualquier señal enviada con `docker kill`
o con su API. El 23-12-2026 Traefik la llevaba (Skyway le pedía así un registro nuevo cada minuto) y
el servidor volvió sin él: ninguna web respondió durante más de dos horas.

`trasreinicio.ts` no depende de esa marca:

- **40 segundos y 3 minutos después de arrancar** compara cada contenedor parado con la última parada
  del propio Skyway. Los que se pararon a la vez (hasta tres minutos antes) y tienen la política `always` o
  `unless-stopped` se encienden, Traefik el primero. Los que ya estaban parados no se tocan, ni lo que
  se detiene más de un minuto después de volver Skyway (por ejemplo, el motor en `mailway migrar-motor`),
  ni un servicio que alguien detuvo en el panel o por impago (`services.stopped_at`), ni lo que se está
  trasladando a otro servidor (`enotroservidor.ts`, [MUDANZA.md](MUDANZA.md)): con un corte durante la
  copia final, estaría en marcha en los dos.
- **Cada 20 segundos** mira Traefik. Si lleva parado más de 45, lo enciende. Para mantenerlo parado
  hay que detener antes Skyway: `docker stop skyway` y después `docker stop skyway-traefik`.
- **No enciende nada** con el servidor en espera (§9.3) ni con una restauración a medias. Con una copia
  externa en marcha espera a que termine.

Lo que enciende queda en Actividad y en Alertas (`tras_reinicio`, `traefik_parado`). Si algo no
arranca, la alerta es crítica y sigue abierta. Con Traefik parado, ningún aviso puede salir por
correo: por eso hace falta además una vigilancia externa.

A un contenedor que deba seguir en marcha **nunca se le envía una señal con la API de Docker**: se
envía desde dentro, con `execInContainer`. `scripts/reinicio/prueba-real.sh` reinicia Docker con
Skyway y Traefik en marcha y comprueba que vuelve todo; la CI la ejecuta en cada cambio.
