# CLAUDE.md — guía del repositorio para agentes/LLM

Punto de entrada para navegar Skyway. Para el detalle completo (modelo de datos,
modelo de seguridad y **toda la API REST**), consulta
**[docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md)**. Para el estado de seguridad,
**[docs/AUDITORIA.md](docs/AUDITORIA.md)**; para el de clientes y facturación
(devengo, IVA/IRPF, series, morosidad, Stripe),
**[docs/AUDITORIA-FACTURACION.md](docs/AUDITORIA-FACTURACION.md)**; para el de
rendimiento y calidad del código (hallazgos, cambios aplicados y pendientes),
**[docs/AUDITORIA-RENDIMIENTO.md](docs/AUDITORIA-RENDIMIENTO.md)**. Las copias
externas en S3 (orquestador `scripts/copias/copias.sh`, `skyway copias`,
restauración en un servidor nuevo y kit) están en
**[docs/COPIAS.md](docs/COPIAS.md)**. Para control
remoto por API/agentes, **[docs/CONTROL-REMOTO.md](docs/CONTROL-REMOTO.md)**. El
manifiesto `skyway.json` de las webs (plan de integraciones con bases y correo)
está en **[docs/MANIFIESTO.md](docs/MANIFIESTO.md)**. Los presupuestos, las
solicitudes y el alta de cliente en un paso están en
**[docs/PRESUPUESTOS.md](docs/PRESUPUESTOS.md)**; la API del Área de clientes
(claves `skp_`, acceso del cliente y saltos de un solo uso), en
**[docs/AREA-CLIENTES.md](docs/AREA-CLIENTES.md)**. El asistente «Cambiar de
dominio» (web, variables y correo de Mailway; redirecciones y prepublicación en
el proveedor HTTP de Traefik) está en
**[docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.1**. Para configurar y
desplegar bots, aplicaciones y webs (desde un repositorio o por la API), con la
integración opcional de Skyway webtools, la guía para agentes es
**[docs/DESPLIEGUE-IA.md](docs/DESPLIEGUE-IA.md)**; lo que puede hacer la clave
de los agentes de Nubimio, en **[docs/AGENTES.md](docs/AGENTES.md)**.

El modo de consumo de las cuentas (la cuota como tope real, el reparto de
límites, el exceso facturable y la medida «núcleo·h»), con su contrato de API
para el panel de Nubimio, está en
**[docs/CONSUMO-CUENTAS.md](docs/CONSUMO-CUENTAS.md)**.

El diseño común a todos los productos de Nubimio (web, Área de clientes, paneles, correos y PDF)
está en `docs/DISENO.md` del repositorio `NkrowOne/Nubimio`; lo propio de Skyway, en
**[docs/DISENO.md](docs/DISENO.md)**.

Skyway es el registro único del negocio de Nubimio. Qué pieza es dueña de cada
dato, las uniones con la web de Nubimio y con Mailway y las reglas para
cambiarlas (compatibles hacia atrás, lista cerrada, los dos lados en el mismo
cambio) están en `docs/PLATAFORMA.md` del repositorio `NkrowOne/Nubimio`. Léelo
antes de cambiar una ruta de `/api/portal/*`, de `RUTAS_GESTION` o del cliente
de Mailway (`mailway.ts`).

## Qué es

Plataforma de despliegue auto-alojada estilo Railway: despliega repos de GitHub
y bases de datos (Postgres/Redis/MySQL/Mongo/MinIO) sobre Docker en un único
servidor, con panel web, métricas en vivo, dominios con TLS (Traefik + Let's
Encrypt), backups, alertas, multi-empresa y roles. Un binario Node + SQLite.

## Estructura

- `server/` — Node 22+/TypeScript/Fastify 5. Estado en SQLite. Orquesta Docker con
  `dockerode` + CLI. Una ruta por área en `server/src/routes/`. Ver el mapa de
  módulos en `docs/FUNCIONALIDAD.md` §1.
- `web/` — React + Vite + Tailwind. El servidor sirve `web/dist` en producción.
- `docs/` — documentación consultable.
- `Dockerfile`, `docker-compose.yml` — imagen y despliegue (incluye Traefik).

## Comandos

```bash
npm install
npm run dev         # server :4000 + web :5173 (proxy /api)
npm run build       # compila web y server
npm run typecheck   # SIEMPRE antes de dar por terminado un cambio
npm run lint        # reglas de hooks de React en la web (orden de hooks, dependencias)
npm test            # pruebas del servidor (vitest, base SQLite temporal por fichero)
npm run pantallas   # cada pantalla en el móvil y la tableta, con datos largos (antes, build -w web; Chromium o CHROMIUM_PATH)
npm start           # producción, todo en :4000
sudo bash scripts/copias/prueba-real.sh   # copias externas con Docker, restic y un S3 local (unos minutos)
sudo bash scripts/copias/prueba-pausa.sh  # que la pausa de las copias no corta ninguna web (un minuto)
sudo bash scripts/copias/prueba-arranque.sh # el correo vuelve si el servidor se apaga a mitad de una copia (reinicia Docker; pide systemd)
sudo bash scripts/copias/prueba-ensayo.sh # ensayo de restauración con PostgreSQL y Stalwart (un minuto)
sudo bash scripts/copias/prueba-servidor-nuevo.sh [--mailway <carpeta>] # restauración completa con Skyway y Mailway de verdad
```

**`npm run typecheck` y `npm test` son la verificación mínima obligatoria** tras
tocar código, y `npm run build` para validar la web. Si tocas componentes
React, pasa también `npm run lint`: un hook después de un `return` temprano
compila sin quejas y rompe la página en producción. La CI de GitHub
(`.github/workflows/ci.yml`) ejecuta los cuatro en cada PR.

Las pruebas viven en `server/test/*.test.ts`. Cada fichero arranca con una
carpeta de datos temporal propia (`test/setup.ts`), llama a `initDb()` en
`beforeAll` y prueba las rutas con `buildApp()` + `app.inject()` sin Docker.
Si arreglas un fallo con una prueba que lo reproduce, mejor.
`circuito-contable.test.ts` recorre el dinero (presupuesto, factura, PDF, cobro, abono
y libro) y `circuito.test.ts` recorre el camino entero de un cliente, de la oportunidad a
la renovación: si cambias cómo se une un paso con el siguiente, amplíala.
`aislamiento-rutas.test.ts` pide cada ruta con la sesión de un cliente y los
identificadores de otro: una ruta nueva se prueba sin añadirla, pero un tipo de
identificador nuevo se apunta en `SEGMENTOS`.

## Convenciones

- **Acciones sin la sesión de una persona** (`sinsesion.ts`, `docs/FUNCIONALIDAD.md` §7.2.3): lo que
  se abre a un token se deshace, no lleva claves ni mueve dinero, y avisa con el valor anterior.
  Abrir algo más pasa por Ciberseguridad.
- **Por aprobar** (`aprobaciones.ts`, `aprobacionesacciones.ts`, §7.2.3): lo que exige a una persona lo
  prepara un token y lo aprueba ella con su sesión. La lista es cerrada, el texto lo escribe Skyway y nunca
  el agente, y la acción va por la ruta que ya usa el panel. Una acción nueva pasa por Ciberseguridad.
- **Idioma**: código, comentarios, mensajes de UI y de error en **español**.
  Los comentarios explican el *porqué*, no el *qué*.
- **Registro de los textos de usuario**: profesional y neutro, como el software
  actual en español (tuteo, construcciones impersonales cuando encajen,
  botones en infinitivo, sin coloquialismos ni metáforas ni humor). La guía
  completa, con terminología y ejemplos, está en
  **[docs/ESTILO-TEXTOS.md](docs/ESTILO-TEXTOS.md)**; se aplica a interfaz,
  errores, avisos, líneas de registro, FAQ y asistente.
- **Estilo**: sigue el patrón del fichero que tocas (nombres, formato, altura de
  abstracción). TypeScript estricto; sin `any` salvo fronteras con Docker/HTTP.
- **Rutas**: usa `requireAuth`/`requireSession`/`requireAdmin` + `assertProjectAccess`
  según el recurso. Valida el cuerpo con **zod**. Audita las acciones sensibles
  con `audit(req, 'accion', {...})`.
- **Cambio de dominio** (`domainmigration.ts`): terminología fija — cambio de
  dominio, dominio actual / dominio anterior y dominio nuevo, nombre nuevo,
  preparar, pasar, volver, cancelar, dar de baja (con correo) o terminar (solo
  la web), redirección (temporal los 7 primeros días, después permanente),
  prepublicación, «Actualizar mis dispositivos» y usuario para entrar en el
  correo. Las acciones toman el cerrojo del proyecto (`withLockProyecto`),
  guardan el estado intermedio antes de empezar y son idempotentes; el estado
  del correo vive solo en Mailway. Los routers de los servicios llevan la
  huella de sus hosts en el nombre (`traefikRouter`): no lo cambies a un
  nombre fijo.
- **Copias externas** (`docs/COPIAS.md`): todo estado nuevo tiene que quedar
  en las copias. Un volumen de un servicio, en `serviceVolumeNames`
  (`docker/containers.ts`), que es lo que lee el inventario; uno nuevo del
  `docker-compose.yml`, en `scripts/copias/copias.sh` (la prueba
  `server/test/copias-cobertura.test.ts` lo exige); un fichero del host fuera
  de los volúmenes (como `.env`), en `elemento_config`. Si cambias el
  manifiesto o algo que una copia antigua necesite para restaurarse, sube
  `FORMATO` en `copias.sh`: cada copia se restaura con el `copias.sh` que
  viaja dentro de ella, y `restaurar.sh` debe seguir sabiendo arrancar
  cualquiera. Un servidor en espera no sube copias (`espera.sh`): toda copia
  nueva pasa antes por `exigir_servidor_activo`. Si tocas `scripts/copias/`,
  pasa `shellcheck -S warning` y
  `sudo bash scripts/copias/prueba-real.sh` (la CI la ejecuta en
  `.github/workflows/copias.yml`). Las claves del destino se ponen en el
  panel (Ajustes → Copias externas) y solo viajan cifradas con la clave
  pública del host (`copias/clave-publica.pem`): nunca las guardes en claro
  en el panel ni las pidas por chat. Un fichero de claves nuevo en `/data`
  se llama `*.key`: así la restauración de prueba comprueba que va en la copia.
- **Pasar piezas a otro servidor** (`scripts/copias/mudanza*.sh`, `tools/mudanza.ts`,
  [docs/MUDANZA.md](docs/MUDANZA.md)): una pieza nunca está en marcha en los dos
  sitios; en la duda queda detenida y se dice cómo seguir. Un dato nuevo de un proyecto
  se añade a `trasladoproyecto.ts` (su prueba falla si una tabla no está clasificada).
  Si tocas esos ficheros, pasa `sudo bash scripts/copias/prueba-mudanza.sh`.
- **Código de las webs en las copias** (`copiasrepositorios.ts`, `docs/COPIAS.md` §2.4):
  solo con la conexión de GitHub del operador, nunca con la cuenta que conectó un
  cliente; ampliarlo lo decide Legal. La credencial va a git por su entorno, nunca en la
  orden, un mensaje de error ni el registro.
- **Escudo de las webs** ([docs/ESCUDO.md](docs/ESCUDO.md)): las webs van sin
  el proxy de Cloudflare (los bloqueos de LaLiga lo tumban) y las protegen un
  tope de visitas por IP y CrowdSec, en `escudo/` y `docker-compose.yml`. Se
  aplica a todo el 443: nada de lo que falle en él puede cerrar la entrada
  de las webs (`escudo/arranque-traefik.sh`). Si lo tocas, pasa `bash scripts/escudo/prueba-real.sh`.
  SSH y los puertos abiertos los lee el servidor cada día (`scripts/accesos/accesos.sh`) y avisa
  `vigiaaccesos.ts`: solo leen, nunca cambian SSH ni un cortafuegos.
- **Segunda contraseña de las copias** (`scripts/copias/segunda-contrasena.sh`,
  `docs/COPIAS.md` §9.4): solo con la sesión del navegador y la contraseña de la cuenta,
  nunca con una clave; se audita y se avisa siempre. El servidor no la guarda, y va a
  restic por la entrada estándar. La que usa el servidor no se quita desde ahí.
- **Registros de los contenedores** (`tools/recortar-registros.ts`): lo vencido
  se sobrescribe, el fichero nunca encoge (Docker se quedaría bloqueado). Si lo
  tocas, pasa `bash scripts/registros/prueba-real.sh` (la CI, `registros.yml`).
- **Puertos públicos adicionales** (`puertospublicos.ts`, [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §5,
  «Puertos adicionales»): solo un administrador y solo por IPv4. La lista de UDP que no se admite evita que el
  servidor sirva para atacar a terceros: no retires ninguno. Quien lea `hostPort` para saber qué puertos abre un
  servicio lee también `extraPorts`. Si lo tocas, pasa `node scripts/prueba-real-puertos.mjs`.
- **Órdenes del servidor** (`ordenes.ts`, `scripts/ordenes/ordenes.sh`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §9.2): el panel nunca ejecuta
  nada en el host, deja una petición. La lista de órdenes está en los dos
  ficheros y coincide; ninguna lleva parámetros. Una actualización nunca las
  activa, y la ruta nunca entra en `RUTAS_GESTION`.
- **Servidor en espera** (`espera.ts`, `esperavigia.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §9.3): solo trabaja el servidor que
  atiende el nombre del panel. Todo trabajo programado que cobre, renueve, escriba a
  alguien o hable con otro servicio va detrás de `siActivo` o `cuandoActivo`. Activar un
  servidor lo hace una persona con su sesión: nunca un token, una clave ni un script.
- **Tras un reinicio** (`trasreinicio.ts`, [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §9.4):
  a un contenedor que deba seguir en marcha nunca se le envía una señal con `docker kill` ni
  con la API de Docker: queda como parado a propósito y no vuelve al reiniciar. Se envía desde
  dentro (`execInContainer`). Si tocas el arranque o `docker-compose.yml`, la prueba es
  `scripts/reinicio/prueba-real.sh` (la CI, en `ci.yml`).
- **Listas del panel** (`web/src/components/listas.tsx`, `orden.ts`,
  `busqueda.ts`): toda lista usa `BarraLista` con `FilaFiltros`, `Buscador` y
  `SelectorOrden`, y `ColumnaOrden` donde hay columnas. El filtro, la búsqueda
  y el orden van en la dirección (`?orden=-fecha`, como en el panel de
  Nubimio). En el móvil, una fila son dos líneas y sus acciones van en el menú
  «…». Sin párrafos que expliquen la pantalla. Cómo se ve una fila (quién
  primero, el estado siempre en cápsula, nada repetido), en
  [docs/DISENO.md](docs/DISENO.md), «Listas» y «Estados». Las cifras, con `fmtNum`, `fmtPct`,
  `fmtBytes` y `fmtCores`; nunca `toFixed` en un texto.
- **Ajustes y Área de clientes** (`web/src/components/ajustes/pestanas.ts`): una
  sección nueva se apunta en esa tabla, que dice en qué pestaña está; un enlace
  solo nombra la sección (`/settings#correo`). Un formulario con su propio botón de
  guardar llama a `useSinGuardar`: su pestaña lleva un punto mientras falte guardar.
  Un mensaje que envía a un ajuste lo nombra por su título («Ajustes → Canal de
  avisos») y, si es de un servicio, «Ajustes del servicio → Recursos». Lo comprueban
  dos pruebas de `web/test/`.
- **Docker/BBDD/archivos**: nunca interpoles entrada del usuario en un shell;
  pásala como variable de entorno del `exec` (patrón en `dbconsole.ts` y
  `files.ts`). Nunca envíes una señal a un contenedor con `kill` de Docker
  (salvo para pararlo): lo marca como parado a mano y no vuelve tras un reinicio.
- **Área de clientes** (`routes/portal.ts`, `portalauth.ts`): una clave `skp_`
  solo abre `/api/portal/*`, y cada ruta comprueba que el recurso es de la
  cuenta del propietario (`requirePortalOwner`). El cliente nunca ve costes ni
  notas internas: el consumo de IA sale a precio de venta (`portalai.ts`) y los
  avisos internos se filtran con `esAvisoInterno`. Los saltos al panel
  (`sso.ts`) son de un solo uso y nunca para un administrador.
- **Archivos de la web para el cliente** (`archivosweb.ts`, `routes/portalarchivos.ts`, `sftp.ts`,
  [docs/AREA-CLIENTES.md](docs/AREA-CLIENTES.md), «Archivos de la web»): nada se cambia sin el aviso aceptado ni sin
  copia previa, y toda vía del cliente pasa por `escribirComoCliente` (una nueva, también). `sftp.ts` da a Internet: no
  importa nada de Skyway, no le des Docker, `/data` ni secretos, y todo pasa por el WebDAV, donde están las
  comprobaciones. El gestor (`web/src/components/archivos/gestor.ts` y su CSS) se copia igual en Nubimio: un cambio,
  en los dos; nombres solo con `textContent`.
- **Ver como el cliente** (`vistacliente.ts`, [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.9.6):
  solo `GET`, solo un administrador con la sesión del navegador, y nunca en nombre del cliente. Cada dato se copia
  campo a campo; correo, mensajes, documentos, enlaces y claves no salen. Ampliarlo pasa por Ciberseguridad y Legal.
- **Control del cliente** (`routes/portalcontrol.ts`, `alojamientocliente.ts`,
  `dnscliente.ts`, `codigotraslado.ts`, [docs/AREA-CLIENTES.md](docs/AREA-CLIENTES.md),
  «El control del cliente»): la clave `skl_` que crea un cliente solo abre
  `RUTAS_ALOJAMIENTO` y su cuenta sale de la clave. El DNS solo se escribe en la zona
  que se llama como el dominio, y solo se elimina lo que lleva `COMENTARIO_CLIENTE`. El
  código de traslado va por correo al titular, nunca en una respuesta, y nada lo retiene.
  Al traer un dominio (`trasladoentrada.ts`), el código del cliente va al registrador y no
  se guarda; se añade a la cuenta sin una persona solo lo que el registrador aceptó con él.
- **IA del proyecto** (`projectai.ts`, `routes/projectai.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §7.2.3): la clave `skai_` de
  un proyecto se emite y se renueva solo con sesión de navegador
  (`requireSession`; en los proyectos de la empresa, un token de administrador la activa
  hasta `TOPE_SIN_SESION_CENTS`, que solo sube un PR con Ciberseguridad); su secreto se guarda cifrado con `ai-keys.key` para
  entregarlo a los servicios al desplegar y nunca se devuelve ni se registra.
  Una variable del servicio gana siempre a la que pone Skyway. Las tarifas
  de IA (`aiprices.ts`) nunca se inventan: página oficial o catálogo fechado;
  en las pruebas, `SKYWAY_AI_PRICES_SYNC=off` evita salir a internet.
- **Asistente con IA de una web** (`asistente.ts`, `routes/asistente.ts`,
  [docs/ASISTENTE.md](docs/ASISTENTE.md)): qué cuenta como conversación, los
  avisos y cuándo no se cobra son una condición del contrato (Legal): no se
  cambian solo aquí. Nunca se guarda el texto, la IP ni nada del visitante. El
  proyecto sale de la clave `skai_`, nunca del cuerpo. Apagado de fábrica.
- **Proveedores de IA** (`aiproviders.ts`, `aigateway.ts`, `aiprices.ts`):
  Gemini, Anthropic y OpenAI se tratan igual. Lo propio de cada uno (nombre,
  host, ajuste de la clave del operador, qué modelos son suyos y el recargo
  de la escritura de caché) está en la tabla de `aiproviders.ts`, y su tarifa (página oficial y catálogo fechado),
  en `FUENTES` de `aiprices.ts`: el resto del código recorre `AI_PROVIDERS`,
  no añadas condiciones por proveedor fuera de ahí. La clave del operador
  nunca se devuelve ni se registra (hacia fuera solo sale `hasKey`). Una
  ruta nueva del gateway falla cerrada: se rechaza todo lo que cambie el
  precio sin que el uso devuelto lo refleje (otra velocidad, herramientas
  que ejecuta el proveedor, modos con descuento, audio y vídeo), también si
  llega dentro de la entrada y no en `tools`, y no se envía nada que no se
  pueda cobrar. El flujo de un proveedor que solo da el uso al final
  (OpenAI) no se corta cuando el cliente se va: se lee entero para cobrar
  el uso exacto.
- **Modelos de IA retirados** (`aisustitutos.ts`, `aialias.ts`,
  [docs/VIGILANCIA-CICLO-IA.md](docs/VIGILANCIA-CICLO-IA.md)): se cambian automáticamente,
  siempre por otro del mismo proveedor (otro sería otro encargado de datos: Legal). Todo
  código que use un modelo pasa por `modeloVigente()`. Una variable nueva que nombre un
  modelo se apunta en `VARIABLES_MODELO`. Una subida de precio no se cobra antes de su plazo.
- **Cuenta Nubimio** (`cuentanubimio.ts`, `routes/cuenta.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.9): la sesión del panel
  abre también el correo. El salto solo lo pide la sesión del navegador
  (`requireSession`), nunca un token `sky_` ni una clave `skp_`. Un
  administrador entra en la administración de Mailway con su mismo correo
  (nunca se crea uno) y con una sesión delegada allí; un propietario, en el
  correo de su cuenta. La URL que devuelve Mailway para la administración
  solo se entrega si es de su panel. Mailway nunca llama a Skyway.
- **Panel de Nubimio** (`gestionauth.ts`, `routes/gestion.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.9.1): la web pública lleva
  el negocio con una clave de gestión `skg_`, que solo abre la lista cerrada
  `RUTAS_GESTION` (método y patrón de la ruta); todo lo demás se deniega, y
  una ruta nueva no se abre sola. Nunca añadas a la lista una ruta que
  controle Docker o el servidor, cree credenciales, devuelva un secreto o
  cambie a dónde va el dinero: lee antes su manejador. La clave sola no abre
  nada: cada petición lleva la sesión del panel (`X-Gestion-Session`, un
  secreto que solo sale del canje del acceso de un administrador), y con ella
  se comprueban la persona y su `session_epoch`. Una clave `skg_` nunca
  cuenta como sesión (`requireSession` la rechaza) ni abre `/api/portal/*` o
  `/gw/*`; crearla y revocarla exige la sesión del navegador. Si tocas la
  lista, actualiza `server/test/gestion.test.ts`. Un `POST` repetido con el mismo
  `Idempotency-Key` no se ejecuta otra vez (`enviosgestion.ts`): si una ruta
  nueva solo calcula, apúntala en `SOLO_CALCULAN`.
- **Captación** (`captacionauth.ts`, `routes/captacion.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.9.2): la clave `skc_` de
  la herramienta de prospección solo abre `RUTAS_CAPTACION`, no es una persona
  y caduca siempre. Una baja no se borra ni se lista por ninguna ruta. Un «no»
  a una propuesta lo corta todo automáticamente (baja, presupuesto y maqueta) y
  no se le escribe ni para confirmarlo; solo se sigue con un interés claro. El freno
  del envío (`enviocomercial.ts`) falla cerrado: lo que no se puede comprobar es un
  «no», reanudar es de una persona y subir un tope, de un PR con Ciberseguridad. Si tocas
  la lista, actualiza `server/test/captacion.test.ts`. La Lista Robinson
  (`listarobinson.ts`) cuenta cada consulta (30.000 al año en la tarifa gratuita): no añadas ninguna periódica ni reintentos, y
  lo que no se sabe es `null`, nunca «no inscrito».
- **Lectura del correo propio por los agentes** (`correoagentes.ts`,
  `textocorreo.ts`, [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.9.2): solo
  los buzones de la empresa. Ningún texto de una persona sale sin pasar por la copia y su
  comprobación, y lo reservado no sale nunca. Las reglas son de Legal y de
  Ciberseguridad: no añadas un proveedor a la lista ni una excepción sin su visto bueno.
  Nunca registres ni guardes el texto, el asunto o el remitente. Un cambio de la web y sus
  fotografías (`cambiosweb.ts`) siguen las mismas reglas y comparten el tope.
- **Encargos web** (`encargosweb.ts`, `encargoswebauth.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.9.4): el registro de cada web
  a medida. La clave `ske_` de los agentes solo abre `RUTAS_ENCARGOS` y nunca ve
  al cliente ni aprueba. La conformidad del cliente y la aprobación para publicar
  son dos «sí» distintos y van con el commit. Una clave de lista cerrada nueva se
  hace con `clavecerrada.ts`. Todo tiempo dedicado va a `minutos_trabajo`.
- **Clave de los agentes** (`agentesauth.ts`, `routes/agentes.ts`,
  [docs/AGENTES.md](docs/AGENTES.md)): la clave `ska_` de las sesiones de IA que
  operan la plataforma solo abre `RUTAS_AGENTES`, todas en ese fichero y cada una
  con su clase, y las listas de captación y de encargos (`TODAS_LAS_RUTAS`), donde ve
  lo mismo que la clave de cada una; quien construye un encargo no anota ninguna de
  sus revisiones. Lo que se dice de un cliente se monta campo a campo en
  `agentesvistas.ts` (códigos, estados, fechas e importes): nunca una fila, un
  nombre ni el texto de un error. En los proyectos de clientes solo despliega la
  rama configurada, vuelve atrás y reinicia. Una ruta o un campo nuevo pasa por
  `aislamiento-rutas.test.ts` y por Ciberseguridad.
- **WhatsApp** (`whatsappauth.ts`, `whatsapp.ts`, `routes/whatsapp.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.13): la clave `skw_` del
  bot solo abre `RUTAS_WHATSAPP`. Ningún cuerpo del bot lleva el id de la
  cuenta: sale del `waId` verificado, que puede ser un identificador sin teléfono
  (`whatsappidentidad.ts`). Toda acción con dinero o buzón se guarda
  en el servidor con un id de un solo uso (10 min) y comprueba la pertenencia
  antes de llamar a Mailway. Lo que se ofrece para contratar está en
  `whatsappservicios.ts`, siempre con el precio del catálogo. A un negocio que contesta a
  una propuesta le atiende una persona y el bot no le escribe (`whatsappnegocios.ts`): ante
  la duda, una persona. Lo que se solicita por ahí (`whatsappgestiones.ts`) no ejecuta nada y se
  avisa al correo de la cuenta. Si tocas la lista, actualiza `server/test/whatsapp.test.ts`.
- **Bandeja de WhatsApp** (`whatsappbandeja.ts`, `routes/whatsappbandeja.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.13): solo con la sesión de una persona;
  nunca la abras a un token, a `RUTAS_GESTION` ni a `RUTAS_AGENTES`. A quién no se le envía el
  recordatorio, su texto y los de `PLANTILLAS_MENSAJE` son de Legal. Pasadas 24 horas solo sale una
  plantilla que Meta tenga hoy como de servicio (`plantillaUtil`): su texto va cerrado, y uno nuevo es otro nombre.
  Los archivos que llegan (`whatsapparchivos.ts`) se admiten por su contenido, caducan a los 30 días y
  nunca van a la IA: un formato, un servidor de Meta o un tope nuevo pasa por Ciberseguridad.
- **Contrato de encargo** (`legal.ts`, `routes/legal.ts`,
  [docs/AREA-CLIENTES.md](docs/AREA-CLIENTES.md), «Contrato de encargo»):
  ningún alta sin el contrato de encargo y las condiciones de dominios
  aceptados por el cliente (casilla al aceptar el presupuesto o en el Área de
  clientes). Falla cerrado: sin versión configurada no se acepta un
  presupuesto, y los trabajos `mail`, `web` y `domain` esperan a que la cuenta
  los acepte. La aceptación del administrador nunca cuenta como la del
  cliente. `aceptaciones_legales` es la prueba: no se edita ni se borra.
- **Buzones contratados** (`buzonescontratados.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.6): un cliente crea los buzones
  que paga. El número sale siempre de sus cuotas (`buzonesContratados()`); `null` es
  «nunca ha contratado por unidades» y manda su plan, y 0 es un límite de verdad. Sube
  con el cobro y baja en la renovación. Nunca se elimina ni se suspende un buzón por
  esto. El buzón adicional de cada cuenta lo dice el catálogo, nunca un precio escrito.
- **Documentos y contratos** (`documentos.ts`, `routes/documentos.ts`,
  [docs/DOCUMENTOS.md](docs/DOCUMENTOS.md)): lo firmado no cambia; firmas y
  hechos solo se añaden (lo impide un disparador). La administración nunca firma
  por el cliente y un token de API no firma ni envía nada. Los PDF van cifrados
  con `documentos.key` y toda lectura pasa por `leerFichero`, que comprueba la
  huella. Nunca llames «avanzada» ni «cualificada» a la firma con código. Los
  textos de `plantillasdocumentos.ts` son de Legal: no se redactan aquí.
- **Recomendaciones** (`recomendaciones.ts`, `premiosrecomendacion.ts`,
  [docs/RECOMENDACIONES.md](docs/RECOMENDACIONES.md)): apagadas por defecto, y se
  activan solo con la sesión del navegador. «Utilizado» sale de la línea de la
  factura o del presupuesto (`recomendacionId`), nunca de una marca. Quien recomienda no ve el
  nombre ni el importe del recomendado. No envían correos.
- **Respuestas del panel** (`respuestamarca.ts`): lo que una persona contesta desde el
  panel (Respuestas, Solicitudes) lleva siempre la plantilla de Nubimio y tiene vista
  previa (Eduardo, 23-12-2026). Una pantalla nueva usa `respuestaDeMarca` y
  `vistaDeRespuesta`, nunca un `mailto:` ni un HTML propio.
- **Correos preparados** (`correospreparados.ts`, [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md)
  §6.5): un correo suelto se envía solo con la sesión del navegador, con la huella de
  lo revisado y una sola vez. No abras el envío a un token ni a `RUTAS_GESTION`, y no
  repitas uno fallido o sin confirmar.
- **Gastos** (`gastos.ts`, `routes/gastos.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §7.2.1): un gasto apuntado no se
  edita ni se borra (lo impiden dos disparadores): se anula con otra fila en
  negativo. Los importes van en céntimos de euro. Un PDF guardado se cifra
  siempre con `archivocifrado.ts`, nunca con código propio, y su clave es un
  `*.key`. El año se cierra el 1 de febrero (`cierreDelAnio`), el mismo día en
  que sale su paquete de seis años: no muevas una fecha sin la otra.
- **Cobros y cortes** (`routes/billing.ts`, `quotes.ts`, `transferencias.ts`,
  `billingauto.ts`): un cobro y todo lo que depende de él van en una sola
  `transaction`, y lo que sale de la base (Docker, Mailway, Stripe), en
  `trasGuardar`. Lo que siga en segundo plano se anota antes en la base y lo
  retoma una tarea periódica. Si añades un paso, añade su caso a
  `server/test/cobro-apagados.test.ts`, que apaga Skyway tras cada escritura.
- **Tarjeta guardada** (`tarjetaguardada.ts`, `avisorenovacion.ts`, `cobrotarjeta.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.11.2): con tarjeta o por
  domiciliación, solo cobra renovaciones anuales avisadas 30 días antes y facturas del mes
  enviadas 5 días antes (`cargocuota.ts`), y nunca más de lo avisado. `cobroPrevisto()` es la única
  comprobación: no cobres por otra vía. Los textos y los plazos son de Legal.
- **Tienda del alta** (`altatienda.ts`, [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §6.11): un paso
  nuevo tiene que poder repetirse y se prueba con cortes en `altatienda.test.ts`. El enlace de acceso
  del cliente nunca sale de su tienda, y `TIENDA_MUESTRA` nunca se pone (aceptaría pedidos sin cobrar).
- **Recuperación de la cuenta** (`recoverycodes.ts`, `routes/auth.ts`,
  [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §4): códigos de recuperación
  para cualquier cuenta (se generan con la sesión del navegador y la
  contraseña actual) y enlace por correo que pide la propia persona, nunca
  para un administrador. Las rutas públicas responden igual exista o no la
  cuenta. No añadas un bloqueo por cuenta a los códigos (cualquiera le
  cerraría la vía a otra persona): el freno es por IP.
  `revocarCredencialesDeUsuario` borra también los códigos.
- **Tope de la cuenta** (`tope.ts`, `quota.ts`,
  [docs/CONSUMO-CUENTAS.md](docs/CONSUMO-CUENTAS.md)): en una cuenta `cerrado`
  o `ampliable` todo servicio lleva límite de CPU y de RAM y la suma no pasa
  del tope. Las guardas van en `createService` y `updateService`: crea y cambia
  servicios siempre por ahí, nunca con SQL directo. Las cuentas anteriores
  quedan en `sin_tope` y no se tocan solas. `ampliable` falla cerrado: sin una
  suscripción activa a un producto con el medidor de exceso de una dimensión,
  su tope es la cuota. Los precios del exceso los pone el operador en el
  catálogo: no siembres productos con precio. Núcleo·h y GB·h se leen siempre
  con `CPU_PCT_HORAS_SQL` y `MEM_BYTE_HORAS_SQL` (`db.ts`); los cubos antiguos
  no se reescriben.
- **Visitas de las webs** (`visitas.ts`, `visitasregla.ts`,
  [docs/VISITAS.md](docs/VISITAS.md)): se cuentan con el registro de accesos de
  Traefik, en memoria y borrado cada minuto. Nunca añadas al registro la IP, las
  cookies, `Authorization` ni los parámetros de la dirección, ni lo enciendas en
  un punto de entrada. Una web con enlaces secretos en la ruta solo mide con
  `visitasSolo`. Solo se guardan totales por día, y el texto nunca dice
  «visitantes» ni «usuarios».
- **Analítica completa** (`medidor.ts`, `medicion/`,
  [docs/ANALITICA.md](docs/ANALITICA.md)): visitantes únicos y recorridos, solo
  de quien acepta las cookies y solo en webs propias (`config.analitica`). Sin
  permiso no se guarda nada; la web sale del `Host`, nunca del envío. El medidor
  es un proceso aparte sin docker.sock, `/data` ni secretos: no le des ninguno
  ni importes en él algo que los necesite. `recorridos.db` nunca entra en las
  copias. Nunca muestres la hora de una visita ni el número del visitante.
  `medir.js` se cambia en `skyway-tools`, no aquí.
- **Reseñas de Google** (`resenasgoogle.ts`, `enlacegoogle.ts`,
  [docs/RESENAS-GOOGLE.md](docs/RESENAS-GOOGLE.md)): el recuadro es el de Google.
  Solo se guarda el identificador de la ficha, nunca el nombre, la nota ni las
  reseñas. `TOPE_DIARIO` impide los usos de pago: no lo subas de 300 sin Finanzas.
- **Secretos**: nunca los registres ni los devuelvas en claro (las variables, sin la
  sesión del navegador, pasan por `valorestapados.ts`; los tokens se
  guardan hasheados; el token de GitHub se enmascara en los logs de build).
- **Versión**: **un PR no la cambia** (la CI lo rechaza): si cada uno la sube,
  los PR abiertos chocan siempre en las mismas líneas. Se pone al publicar, con
  todo lo del lote ya en `main`, en un PR que no lleva nada más: `npm run
  version:poner -- siguiente`, que la cambia en todos los sitios
  (`scripts/version.mjs`). Para decir desde cuándo existe algo, el número del
  PR («desde #293»), nunca la versión que se espera.
- **Dependencias congeladas**: ninguna versión mayor de npm se sube salvo
  por algo crítico (un fallo de seguridad grave que solo arregla la versión
  nueva); Dependabot no las propone. Las que más pesan, con su motivo en
  `.github/dependabot.yml`: TypeScript 6/7, React 19, Tailwind 4, zod 4,
  ESLint 10 y vite 8 con `@vitejs/plugin-react` 5/6. El aviso de zod 3
  GHSA-mrhx-c7xc-m3w5 lo cubre el tope de elementos del cuerpo de `app.ts`
  (`superaTopeElementos`, en `topecuerpo.ts`).

## Seguridad (imprescindible)

Skyway monta `/var/run/docker.sock`: **quien accede controla el Docker del host**.
Antes de exponer una ruta nueva, piensa en el nivel de acceso. Cabeceras de
seguridad, hashing scrypt, sesiones JWT HS256 con `session_epoch`, tokens
hasheados, rate-limit de login y webhooks HMAC ya están implementados
(`server/src/app.ts`, `auth.ts`, `util.ts`). Detalle y hallazgos en
`docs/AUDITORIA.md`.

## Git

Desarrolla en la rama indicada por la tarea; **no** hagas push a otra rama sin
permiso explícito. No crees PRs salvo que se pida. No incluyas identificadores
internos de modelo en commits ni artefactos.
