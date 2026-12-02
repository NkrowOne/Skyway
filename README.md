# Skyway

Plataforma de despliegue al estilo de [Railway](https://railway.app) que se instala en tu propio servidor dedicado.

Despliega repositorios de GitHub y bases de datos (PostgreSQL, Redis, MySQL, MongoDB, MinIO) sobre el Docker de tu servidor, con una interfaz visual, red privada por proyecto, variables compartidas entre servicios, métricas en vivo y dominios con TLS automático.

## Características

- El importador de Railway lee tu cuenta por la API oficial de Railway y recrea servicios, variables (con sus referencias), dominios propios y volúmenes; además copia los datos de las bases de datos desde el propio panel, con el registro en vivo. También lee la configuración del repositorio (`railway.json` / `railway.toml`) y rellena las variables `RAILWAY_*` en tiempo de ejecución, para que la aplicación migrada siga funcionando sin cambios. Ver [Migrar desde Railway](#migrar-desde-railway).
- Los repositorios de GitHub se despliegan con la GitHub App de tu servidor, que no usa tokens que caduquen: eliges el repositorio de una lista y Skyway lo clona, lo construye y lo despliega. Usa el `Dockerfile` del repositorio o, si no lo hay, [Nixpacks](https://nixpacks.com) (el mismo builder que usa Railway).
- Las webs estáticas (páginas HTML sin servidor) se publican como en un hosting: arrastras la carpeta de la web, sus archivos o un ZIP y queda publicada, con dominio y TLS, o se publica desde un repositorio de GitHub en cada push. No necesitan Dockerfile ni puertos: Skyway pone el servidor web y la despliega como un contenedor más (réplicas, relevo sin corte, vuelta a una publicación anterior). Incluyen gestor de archivos con editor en el panel, direcciones sin extensión, modo de aplicación de una sola página y protección con contraseña. Cada web puede tener credenciales propias, como la cuenta de FTP de un hosting pero por HTTPS y sin abrir puertos: quien mantiene la web la monta como carpeta de red (WebDAV) en Windows, macOS o Linux, o la publica con un ZIP desde un script, sin cuenta en el panel. Para quien no es técnico está Skyway Web (`/web`), un panel aparte con lenguaje sencillo y sin vocabulario de despliegues, donde cada web es una ventana con su dirección: se sube, se publica sola y recibe una dirección automática.
- Cualquier imagen pública de Docker (n8n, Plausible, Uptime Kuma...) se despliega como un servicio más, con dominio, volúmenes y límites.
- El despliegue automático no necesita configuración: con la GitHub App, cada `git push` a la rama configurada vuelve a desplegar el servicio, porque el webhook viene configurado de serie. Sin la App también funciona, con un webhook por servicio o sondeando la rama. Si el commit ya estaba construido, se reutiliza su imagen en vez de compilar otra vez.
- Mientras se despliega una versión nueva, la tarjeta del servicio, la cabecera del proyecto y el panel general lo indican con una cinta en movimiento; en el historial, el despliegue en curso aparece encima del activo.
- Las bases de datos PostgreSQL, Redis, MySQL, MongoDB y MinIO se crean con credenciales generadas, volumen persistente y variables de conexión listas para usar.
- Cada proyecto tiene una red privada: sus servicios comparten una red Docker y se resuelven entre sí por nombre (`postgres:5432`, `redis:6379`...), sin exponer nada al exterior.
- Las variables conectan servicios con referencias como `${{Postgres.DATABASE_URL}}`, igual que en Railway, y se resuelven al desplegar.
- Los límites de CPU y RAM por servicio se aplican en caliente, sin reiniciar el contenedor. Hay métricas en vivo (CPU, memoria, red) por servicio y del host.
- El asistente de dominios, como el de Railway, genera un subdominio (con un comodín configurado una sola vez) o, para un dominio propio, muestra la tabla exacta de registros DNS que hay que crear (tipo, nombre y la IP de tu servidor, detectada automáticamente) y comprueba el DNS en vivo («correcto ✓ / esperando propagación / apunta a otra IP»). Traefik enruta y el certificado de Let's Encrypt se emite automáticamente.
- Los despliegues no cortan el servicio: la versión nueva arranca y se valida (healthcheck HTTP o periodo de gracia) antes de retirar la anterior. Sin volúmenes ni puertos fijos, las dos versiones conviven unos segundos detrás del proxy y no hay corte; con estado, el intercambio restaura automáticamente la versión anterior si la nueva falla.
- El registro de compilación y de ejecución se ve en tiempo real (SSE) y se puede descargar, junto con el historial de despliegues, la cancelación de un despliegue en curso y la vuelta (rollback) a cualquier versión anterior.
- El monitor global reúne en una página todos los servicios del servidor: estado en vivo, CPU, RAM, disco, uptime de 24 h, reinicios y alertas, con filtros, ordenación por consumo (para localizar qué servicio consume más CPU), reinicio con un botón y explicación del error cuando algo está caído. Incluye un buscador en el registro de todos los contenedores (filtrable por proyecto): al buscar «ECONNREFUSED» o «500» indica en qué servicio aparece y cuándo, con un enlace directo.
- La pestaña «Consultas» de cada PostgreSQL, MySQL, MongoDB y Redis es una consola de consultas: explorador de tablas, colecciones o claves con sus tamaños (al pulsar un elemento se ve su contenido y con el botón de columnas, su estructura; en Redis detecta el tipo de la clave y usa GET, HGETALL, LRANGE... según corresponda), resultados en tabla exportables a CSV o JSON, consultas de ejemplo, historial y modo de solo lectura por defecto (las escrituras se activan expresamente). Todo se ejecuta dentro del contenedor con su cliente oficial, sin exponer puertos ni credenciales.
- La pestaña «Archivos» de cada servicio (aplicación, módulo o base de datos) es un gestor de archivos tipo FTP: recorre el sistema de ficheros del contenedor, descarga, sube (hasta 100 MB), crea carpetas y borra sin abrir un servidor FTP ni gestionar credenciales, porque va por el socket de Docker con tu sesión del panel. Cada cambio queda en la auditoría.
- Cada servicio puede tener una cuota de disco orientativa (MB) que vigila el monitor, con aviso previo al 90 % y alerta al superarla. La vista «Monitor → Espacio» muestra qué ocupa cada servicio (volúmenes, contenedor, cuota con barra) y qué ocupa Docker (imágenes, caché de build...), con un botón para liberar espacio que no toca los volúmenes. El registro json de cada contenedor rota automáticamente (10 MB × 3) para no llenar el disco.
- Cada proyecto puede publicar una página de estado para sus clientes, con enlace para compartir y sin iniciar sesión: estado en vivo de los servicios, disponibilidad de los últimos 90 días en barras diarias, uptime de 24 h, 7 d y 90 d, incidencias y un aviso de mantenimiento que se edita desde el panel. El enlace se puede regenerar si se filtra.
- El correo de los proyectos se gestiona con [Mailway](https://github.com/NkrowOne/Mailway): Skyway se conecta con tu servicio de correo y, desde el botón «Correo» de cada proyecto, activa el correo del cliente (un cliente de correo por cuenta, que comparten sus proyectos), añade sus dominios (registros DNS listos para copiar y aplicación directa en Cloudflare), gestiona el webmail propio de cada dominio, envía la configuración inicial a la persona de contacto del cliente, crea buzones con enlace de configuración para los dispositivos y conecta un servicio: crea una contraseña de aplicación (SMTP) o una clave de la API de envío y añade las variables `SMTP_*` o `MAILWAY_*` al servicio. Los dominios de marca blanca de Mailway se publican automáticamente en Traefik, filtrados para que nunca puedan ocupar un dominio de Skyway, y ningún servicio de un cliente puede ocupar los de Mailway.
- La vista de sitios web reúne todas las webs y aplicaciones desplegadas: dominio con enlace y candado TLS, estado, réplicas, último despliegue y acciones rápidas (abrir, desplegar, reiniciar), con filtro por cliente o dominio.
- Las copias de seguridad de PostgreSQL, MySQL y MongoDB son volcados comprimidos, manuales o programados (diarios o semanales, hacia las 04:00) con retención automática; se descargan, restauran y borran desde el panel, y hay alerta si falla una copia programada. Skyway hace además una copia diaria de su propia base de datos (usuarios, proyectos, variables…) con retención, descargable desde Ajustes, y comprueba su integridad en cada arranque.
- Las réplicas de un servicio se reparten el tráfico (Traefik + DNS interno) y se actualizan una a una, de modo que siempre queda alguna atendiendo. La monitorización y las métricas se agregan por réplica.
- La terminal de un comando (`sh -c`) en el contenedor sirve para migraciones y diagnóstico, con la salida capturada y registro en la auditoría.
- Los volúmenes persistentes se montan desde la interfaz en los servicios de repositorio o imagen; los nombres de volumen se conservan al editar para no perder datos.
- El mantenimiento del servidor muestra el uso de disco del host y de Docker (imágenes, volúmenes, caché), con un botón para liberar espacio que nunca toca volúmenes y un aviso de seguridad si el disco se agota. Eliminar un proyecto o un servicio borra también sus datos (tras escribir su nombre), y «Ajustes → Datos sin proyecto» limpia los volúmenes y copias que dejaron los borrados anteriores.
- Cuando un despliegue falla, Skyway diagnostica la causa (repositorio privado sin token, OOM, puerto ocupado, rama inexistente, build roto...) y muestra en español la causa y la solución recomendada.
- Un monitor vigila caídas, bucles de reinicio, consumo sostenido de CPU o RAM y despliegues fallidos, con recuperación automática. Las alertas llegan por Discord, Telegram o webhook (n8n, Zapier...), además de a la campana del panel.
- El panel de seguridad da una puntuación y una lista de hallazgos con su explicación y solución (bases de datos expuestas, servicios sin límites, dominios sin TLS, intentos de inicio de sesión sospechosos), e incluye el registro de auditoría de toda la actividad, el cambio de contraseña y el cierre de sesiones en remoto. El inicio de sesión tiene un límite de intentos por IP.
- Cada proyecto se puede asignar a una empresa o cliente, y el panel los agrupa y filtra. Las variables compartidas por proyecto (SMTP, claves S3, TZ...) las heredan todos sus servicios y se referencian con `${{shared.VAR}}`.
- Los usuarios son administradores (control total del servidor) o miembros limitados a los workspaces de su cliente: solo ven y gestionan sus proyectos, sin ajustes del servidor, seguridad ni otros clientes. El alta, la baja, el cambio de rol y la asignación de workspaces se hacen desde el panel.
- Las passkeys (WebAuthn) permiten entrar con huella, cara o llave de seguridad, sin contraseña y con resistencia al phishing. Cada usuario puede tener varias, gestionadas desde «Mi cuenta».
- Los tokens de API (`Authorization: Bearer sky_…`) dan control programático completo a automatizaciones, CI/CD o agentes como Claude; cada token hereda los permisos de su usuario, se puede revocar y queda auditado. Ver [docs/CONTROL-REMOTO.md](docs/CONTROL-REMOTO.md).
- Todo es un solo binario Node + SQLite, sin Kubernetes ni dependencias pesadas, pensado para un único servidor dedicado.

## Requisitos

- Un servidor Linux con **Docker** (y `docker compose`).
- Puertos 80/443 libres (Traefik). El 4000 **no** hay que abrirlo: la UI solo escucha en `127.0.0.1:4000` del servidor.
- Un dominio para el panel apuntando a la IP del servidor (recomendado) y, si quieres, un correo de contacto para Let's Encrypt.

## Instalación rápida (producción)

```bash
git clone https://github.com/NkrowOne/Skyway.git
cd Skyway
cp .env.example .env      # SKYWAY_DOMAIN (dominio del panel) y LETSENCRYPT_EMAIL
docker compose up -d --build
```

`LETSENCRYPT_EMAIL` es el correo de contacto con el que Traefik se registra en Let's Encrypt. Puede quedar vacío (la cuenta se registra sin contacto y los certificados se emiten igual), pero **no puede ser de ejemplo** (`example.com`, `.test`, `.local`…): Let's Encrypt rechaza la cuenta y no se emite ningún certificado. Skyway lo comprueba: en ese caso, Ajustes → Dominios y TLS lo avisa y los dominios se sirven por HTTP en vez de redirigir a un HTTPS sin certificado válido. Si lo cambias después, `docker compose up -d traefik`.

Después, crea la cuenta de administrador:

- Con dominio, abre `https://SKYWAY_DOMAIN`.
- Si aún no tienes dominio, la UI solo escucha en el propio servidor: ábrela por un túnel SSH desde tu equipo con `ssh -L 4000:127.0.0.1:4000 usuario@IP-DEL-SERVIDOR` y entra en `http://localhost:4000`.

Crea la GitHub App (Ajustes → GitHub) cuando el panel ya tenga su dominio definitivo: es la dirección a la que GitHub enviará los push. Si la creas por el túnel o cambias de dominio después, Ajustes → GitHub muestra la dirección que tiene GitHub y permite actualizarla con un botón.

`SKYWAY_DOMAIN` es **un solo nombre**. Para servir el panel también por otros (el anterior, mientras cambias de dominio), añádelos separados por comas en `SKYWAY_DOMAIN_EXTRA`.

> El contenedor de Skyway monta `/var/run/docker.sock` para orquestar los contenedores de tus aplicaciones directamente sobre el Docker del host. Eso implica que quien tenga acceso a Skyway controla el Docker del servidor: usa una contraseña fuerte y entra por el dominio con TLS, un túnel SSH o una VPN; no publiques el puerto 4000.

## Actualizaciones

Skyway se actualiza desde el propio servidor con el comando `skyway` (`scripts/skyway`). Enlázalo una vez desde la carpeta de Skyway y activa la actualización automática:

```bash
sudo ln -s "$PWD/scripts/skyway" /usr/local/bin/skyway
sudo skyway auto-update on --sistema   # cada noche, y parches de seguridad del sistema (Debian y Ubuntu)
sudo skyway auto-update status         # próxima ejecución, último resultado y registro
skyway update                          # actualizar ahora, a mano
```

Se actualizan automáticamente los parches de las dependencias y de las imágenes (Node, Traefik): Dependabot los propone cada semana y, si la CI pasa entera, se fusionan solos. Cada noche, a las 04:30, el servidor aplica lo que haya en `main` (también lo que fusiona una persona): reconstruye, comprueba que el panel, Traefik y el HTTPS del panel responden y, si algo falla, vuelve automáticamente a la versión anterior. Si no hay nada nuevo, no reinicia nada. Con `--sistema`, unattended-upgrades instala los parches de seguridad del sistema y, solo si uno lo exige (núcleo, libc), reinicia el servidor a las 05:30, una hora después de la actualización.

No son automáticas las versiones menores y mayores (llegan en PR que revisa una persona), las versiones nuevas de la distribución o de Docker ni la restauración de datos: una actualización nunca toca los volúmenes, las migraciones de la base de datos del panel solo añaden tablas y columnas y, si alguna vez hiciera falta, la copia diaria del panel se restaura a mano.

`skyway update` termina con **0** (actualizado, o sin nada nuevo), **1** (no se ha actualizado: el servidor sigue con la versión anterior) o **2** (también ha fallado la vuelta atrás: hay que revisar el servidor). El resultado de cada noche está en `sudo skyway auto-update status` y en `journalctl -u skyway-auto-update`, y llega por los canales de Ajustes → Alertas: un aviso breve al actualizar y otro, con el motivo, si algo falla. Detalle en [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §9.1.

## Primeros pasos

1. Crea un proyecto, por ejemplo `mi-saas`. Cada proyecto tiene su red privada `skyway-mi-saas`.
2. Añade una base de datos con «Nuevo servicio → Base de datos → PostgreSQL». Se crea con credenciales generadas y variables (`DATABASE_URL`, `PGHOST`...) listas para referenciar.
3. Conecta GitHub: en Ajustes → GitHub, pulsa «Crear la App en GitHub». Skyway envía a GitHub un formulario ya relleno y vuelve conectado. Después, en cada proyecto, «GitHub → Conectar con GitHub» elige qué repositorios ve Skyway.
4. Despliega tu aplicación con «Nuevo servicio → Repositorio de GitHub». Elige el repositorio de la lista, la rama y el puerto interno. La compilación se ve en directo en la pestaña «Despliegues».
5. Conecta la aplicación con la base de datos: en la pestaña «Variables» de tu aplicación añade
   ```
   DATABASE_URL=${{PostgreSQL.DATABASE_URL}}
   ```
   y vuelve a desplegar. La aplicación llega a la base de datos por la red privada del proyecto.

   Para lo común de una empresa (SMTP, claves de API, `TZ`...), usa las variables compartidas del proyecto: las heredan todos sus servicios (las del servicio tienen prioridad si repiten clave) y se referencian con `${{shared.VAR}}`.
6. Añade un dominio: en los ajustes del servicio añade `app.midominio.com` (con el DNS apuntando a tu servidor). Con el correo de Let's Encrypt configurado en Ajustes y en el `.env` del servidor, el TLS es automático.
7. Revisa el despliegue automático, activado por defecto: con la GitHub App, cada push despliega en el momento; sin ella, Skyway comprueba la rama cada minuto. Ajustes del servicio → Despliegue automático muestra la última comprobación y, si no puede leer la rama (token caducado, App sin acceso), lo indica y lanza una alerta.
8. Activa las notificaciones: en Ajustes → Alertas configura Discord, Telegram o un webhook y pulsa «Enviar notificación de prueba». Si un servicio de un cliente se cae, recibes el aviso en el momento con la explicación del código de salida.
9. Revisa el panel de seguridad (icono del escudo) y corrige los hallazgos para subir la nota: límites de recursos en todos los servicios, TLS activado, sin puertos de bases de datos expuestos.
10. Supervisa los servicios desde el monitor (icono de actividad, o `g m`): muestra todos los servicios con su consumo y espacio y, si algo falla, permite buscar el texto del error en el registro de todos los contenedores a la vez.
11. Comparte el estado con tu cliente: en el proyecto, activa la página de estado con el botón «Página de estado» y envíale el enlace. Verá la disponibilidad y las incidencias sin entrar en el panel.

## Añadir el correo (Mailway)

[Mailway](https://github.com/NkrowOne/Mailway) es el servicio de correo que se integra con Skyway (botón «Correo» de cada proyecto). Se instala en el mismo servidor, con Skyway ya en marcha y su cuenta de administrador creada:

```bash
git clone https://github.com/NkrowOne/Mailway.git
sudo bash Mailway/deploy/instalar.sh
```

El emparejado es automático: el instalador despliega el panel de Mailway como un proyecto de Skyway (con un token de Skyway de corta duración que crea desde el servidor y revoca al terminar), crea el administrador de Mailway y deja hecha la conexión de Ajustes → Correo (Mailway). Al final muestra el correo de ese administrador y, si lo acaba de crear, su contraseña (una sola vez). Si el emparejado falla, la instalación no se interrumpe: se repite solo ese paso con `sudo bash deploy/instalar.sh --emparejar` desde la carpeta de Mailway. Los requisitos (DNS del servidor de correo, puertos) están en la [guía de despliegue de Mailway](https://github.com/NkrowOne/Mailway/blob/main/docs/DESPLIEGUE-SKYWAY.md); las herramientas de terminal que usa, en [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §9.

## Migrar desde Railway

1. Crea un token de cuenta en Railway (Account Settings → Tokens). No selecciones equipo si también quieres ver tus proyectos personales.
2. En Skyway, abre «Dashboard → Importar de Railway», pega el token (se usa solo en memoria durante la importación y nunca se guarda) y elige proyecto y entorno.
3. Revisa la vista previa: qué servicio se convierte en qué (repositorio → servicio git; Postgres, Redis, MySQL, Mongo o MinIO → plantilla con credenciales nuevas; otras imágenes → servicio de imagen), con avisos de lo que conviene revisar.
4. Importa. Las bases de datos y las imágenes se despliegan solas; los repositorios quedan listos para pulsar «Desplegar» (conecta antes la cuenta de GitHub si son privados).
5. Copia los datos: en el informe (accesible después desde el banner del proyecto), pulsa «Copiar datos ahora» en cada base de datos. Skyway comprueba el origen, vuelca y restaura desde el servidor y muestra el registro en vivo. Necesita el TCP proxy público activo en Railway. Si prefieres hacerlo a mano, el comando equivalente sigue en el informe.
6. Cuando quieras hacer el cambio, apunta el DNS de tus dominios a la IP del servidor, verifícalo y pausa el proyecto en Railway.

Se trasladan los servicios con su configuración (rama, directorio raíz, comando de arranque, puerto si estaba en `PORT`), las variables por servicio con sus referencias `${{Servicio.VAR}}` funcionando (misma sintaxis), las variables compartidas del entorno, los dominios propios y los volúmenes. No se trasladan los dominios `*.up.railway.app` (genera los tuyos), el build command (Skyway construye con Dockerfile o Nixpacks) ni los datos (un comando por base de datos, incluido en el informe).

## Desarrollo local

```bash
npm install
npm run dev        # servidor en :4000 (tsx watch) + web en :5173 (vite)
```

La UI de desarrollo (`http://localhost:5173`) reenvía `/api` al servidor. Para producción: `npm run build && npm start` (el servidor sirve la web compilada en `:4000`).

## Arquitectura

```
┌─────────────────────────────── tu servidor ───────────────────────────────┐
│                                                                           │
│  ┌───────────┐     ┌──────────────────────────────────────────────┐       │
│  │  Traefik  │────▶│  skyway-edge (red compartida)                │       │
│  │  :80/:443 │     │   └─ contenedores con dominio                │       │
│  └───────────┘     └──────────────────────────────────────────────┘       │
│        ▲                                                                  │
│        │ labels     ┌──────────────────────────────────────────────┐      │
│  ┌───────────┐      │  skyway-<proyecto> (red privada por proyecto)│      │
│  │  Skyway   │─────▶│   ├─ app        (skyway-proy-app)            │      │
│  │  UI + API │ sock │   ├─ postgres   (skyway-proy-postgres)       │      │
│  │  :4000    │      │   └─ redis      (skyway-proy-redis)          │      │
│  └───────────┘      └──────────────────────────────────────────────┘      │
│    SQLite (/data)      volúmenes: skyway-<proyecto>-<servicio>-data       │
└───────────────────────────────────────────────────────────────────────────┘
```

- Servidor: Node 22+ / TypeScript / Fastify. Estado en SQLite (`/data/skyway.db`). Habla con Docker vía `dockerode` + CLI (builds).
- Pipeline de despliegue: clone superficial → build (Dockerfile o Nixpacks) → recrear contenedor con env resuelto, límites de recursos, red y labels de Traefik → verificación (healthcheck HTTP o, con dominio, que el puerto acepte conexiones; la versión anterior no se retira hasta que la nueva atiende) → purga de imágenes antiguas (se conservan las de las últimas 5 versiones correctas por servicio para volver a ellas; configurable en Ajustes → Sistema).
- Web: React + Vite + Tailwind. Registro y métricas por SSE.
- Un build concurrente por servicio; en paralelo, tantos como núcleos − 1 (entre 2 y 4, configurable con `BUILD_CONCURRENCY`).

### Estructura del código

```
server/src/
  index.ts, app.ts        arranque y ensamblado de Fastify
  db.ts                   esquema y acceso SQLite (incl. histórico de uptime)
  auth.ts                 sesiones JWT (cookie httpOnly)
  templates.ts            plantillas de bases de datos
  variables.ts            resolución de ${{Servicio.VAR}}
  dbconsole.ts            consola de consultas (psql/mysql/mongosh/redis-cli vía exec)
  files.ts                explorador de archivos por contenedor (tar sobre el socket)
  disk.ts                 uso de disco por servicio (volúmenes + contenedor)
  docker/                 contenedores, redes, stats, logs
  deploy/                 builder (git+docker/nixpacks), orquestador, cola
  routes/                 API REST + SSE + webhooks (+ monitor, websites, status público)
  tools/                  herramientas de terminal: contraseña, tokens de API, conexión con Mailway y avisos
scripts/skyway            CLI: despliegues por la API y actualización del propio Skyway en el servidor
scripts/prueba-real-bots.mjs  prueba real con Docker de una sola copia, parada limpia y restos de intercambios
web/src/
  pages/                  Dashboard, Proyecto, Monitor, Sitios, Estado público...
  components/             canvas de servicios, drawer con pestañas, gráficas
```

### Documentación

- [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md): referencia completa (módulos, modelo de datos, seguridad y toda la API REST), pensada también para que la consulte un LLM.
- [docs/AUDITORIA.md](docs/AUDITORIA.md): informe de auditoría de seguridad y backend, con correcciones y recomendaciones.
- [docs/CONTROL-REMOTO.md](docs/CONTROL-REMOTO.md): control por API y tokens (`Authorization: Bearer sky_…`) para automatizaciones y agentes.
- [docs/DESPLIEGUE-IA.md](docs/DESPLIEGUE-IA.md): guía para agentes de IA para preparar y desplegar bots, aplicaciones y webs (plantillas, lista de comprobación, errores frecuentes) y, de forma opcional, la integración con Skyway webtools.
- [CLAUDE.md](CLAUDE.md): guía breve del repositorio para agentes y LLM.

## Configuración

| Variable (servidor)   | Por defecto | Descripción                                    |
| --------------------- | ----------- | ---------------------------------------------- |
| `PORT`                | `4000`      | Puerto de la UI/API                            |
| `DATA_DIR`            | `./data`    | SQLite, builds temporales                      |
| `JWT_SECRET`          | generado    | Secreto de sesiones (persiste en la BD si no)  |
| `BUILD_CONCURRENCY`   | núcleos − 1 | Builds simultáneos (por defecto entre 2 y 4)   |
| `TRUST_PROXY`         | privadas    | Confianza en `X-Forwarded-*` para la IP real (rangos privados/loopback por defecto; `true`/`false`/nº/CIDRs) |
| `DOCKER_SOCK`         | socket std  | Ruta alternativa al socket de Docker           |

En Ajustes (UI) se configuran el dominio raíz para subdominios generados, el correo de Let's Encrypt, la GitHub App del servidor (o, como alternativa, un token global de GitHub para repositorios privados) y la conexión con Mailway (Ajustes → Correo: URL del panel o su servicio en Skyway y un token de gestión de administrador `mwt_…`).

## Kubernetes

Kubernetes es un orquestador pensado para repartir contenedores entre flotas de servidores: decide en qué máquina corre cada cosa, mueve cargas cuando un nodo cae y escala horizontalmente. En un único servidor dedicado eso no aporta nada, y su plano de control consume cientos de MB de RAM (que dejarían de tener tus aplicaciones) y añade mucha complejidad operativa (pods, ingresses, PVCs, RBAC...).

Por eso Skyway usa Docker directamente, sin orquestador, e incorpora lo que de Kubernetes sí tiene sentido en una máquina: despliegues validados sin corte, con healthchecks y vuelta atrás automática (ver arriba). Si en algún momento pasas a 2-3 servidores o más, la capa de orquestación de Skyway está aislada en `server/src/docker/` y se podría añadir un driver de Kubernetes (k3s) manteniendo el mismo panel.

## Notas y límites actuales

- Los servicios con volúmenes o puerto de host fijo (y las bases de datos) tienen un corte breve al volver a desplegar, porque no pueden convivir dos instancias escribiendo en el mismo volumen. Aun así, el intercambio valida la versión nueva y restaura la anterior si falla.
- La cuota de disco por servicio es orientativa: Docker no corta la escritura al llegar al límite (haría falta un driver de almacenamiento con cuotas). Skyway mide el uso real, lo muestra y avisa al superarla, lo que basta para detectar a tiempo una base de datos o unas subidas de archivos que crecen sin control.
- La rotación del registro (10 MB × 3 por contenedor) se aplica a los contenedores creados a partir de v0.10; los anteriores la adoptan en su próximo despliegue.
- Las credenciales de una base de datos se fijan al crearla (viven en su volumen); cambiar las variables después no cambia la contraseña real.
- El rollback reutiliza imágenes construidas: solo funciona hacia despliegues que sigan entre los 5 conservados.
- `docker compose` incluye Traefik; si ya tienes un proxy propio, elimina ese servicio y publica los puertos que necesites.

## Hoja de ruta

- Cron jobs y comandos one-off (`skyway run`)
- Backups de volúmenes de aplicaciones (uploads, etc.)
- Plantillas de la comunidad (one-click apps)
- Incidencias manuales y avisos de mantenimiento en la página de estado
