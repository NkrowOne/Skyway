# 🚀 Skyway

**Tu propia plataforma de despliegue estilo [Railway](https://railway.app), corriendo en tu servidor dedicado.**

Despliega repositorios de GitHub y bases de datos (PostgreSQL, Redis, MySQL, MongoDB, MinIO) con una interfaz visual, red privada por proyecto, variables compartidas entre servicios, métricas en vivo y dominios con TLS automático — todo auto-alojado sobre Docker.

## Características

- **Importador de Railway** — migra tus proyectos existentes en minutos: un asistente lee tu cuenta por la API oficial de Railway y recrea servicios, variables (con sus referencias), dominios propios y volúmenes, y **copia los datos de las bases de datos desde el propio panel**, con el log en vivo. Lee además la configuración del repositorio (`railway.json` / `railway.toml`) y rellena las variables `RAILWAY_*` en tiempo de ejecución, para que una aplicación migrada siga funcionando tal cual. Ver [Migrar desde Railway](#migrar-desde-railway).
- **Despliegue desde GitHub** — conecta tu cuenta con la **GitHub App** de tu servidor (un clic, sin tokens que caduquen), elige el repo de una lista y Skyway clona, construye y despliega. Usa el `Dockerfile` del repo o, si no hay, [Nixpacks](https://nixpacks.com) (el mismo builder que usa Railway).
- **Webs estáticas, como un hosting** — para páginas HTML sin servidor: arrastra la carpeta de la web, sus archivos o un ZIP y queda publicada, con dominio y TLS; o publícala desde un repositorio de GitHub en cada push. Sin Dockerfile ni puertos: Skyway pone el servidor web y la despliega como un contenedor más (réplicas, relevo sin corte, vuelta a una publicación anterior). Gestor de archivos con editor en el panel, direcciones sin extensión, modo de aplicación de una sola página y **protección con contraseña**. Y **credenciales propias por web**, como la cuenta de FTP de un hosting pero por HTTPS y sin abrir puertos: quien mantiene la web la monta como carpeta de red (WebDAV) en Windows, macOS o Linux, o la publica con un ZIP desde un script, sin cuenta en el panel. Para quien no es técnico, **Skyway Web** (`/web`): un panel aparte, en claro y sin vocabulario de despliegues, donde cada web es una ventana con su dirección; se sube, se publica sola y recibe una dirección automática.
- **Imágenes Docker** — despliega cualquier imagen pública (n8n, Plausible, Uptime Kuma...) como un servicio más, con dominio, volúmenes y límites.
- **Auto-deploy sin configurar nada** — con la GitHub App, cada `git push` a la rama configurada redespliega al momento: el webhook viene puesto de fábrica. Sin App también funciona, por webhook por servicio o por sondeo de la rama. Y si el commit ya estaba construido, se reutiliza su imagen en vez de compilar otra vez.
- **Ves lo que está saliendo** — cuando hay una versión nueva en camino, la tarjeta del servicio, la cabecera del proyecto y el panel general lo anuncian con una cinta en movimiento; en el historial, el despliegue en curso va por encima del activo.
- **Bases de datos en un clic** — PostgreSQL, Redis, MySQL, MongoDB y MinIO con credenciales generadas, volumen persistente y variables de conexión listas.
- **Proyectos con red privada** — los servicios de un proyecto comparten una red Docker y se resuelven entre sí por nombre (`postgres:5432`, `redis:6379`...), sin exponer nada al exterior.
- **Variables con referencias** — conecta servicios con `${{Postgres.DATABASE_URL}}`, igual que en Railway. Se resuelven al desplegar.
- **Gestión dinámica de recursos** — límites de CPU y RAM por servicio, aplicados **en caliente** sin reiniciar el contenedor. Métricas en vivo (CPU, memoria, red) por servicio y del host.
- **Dominios y TLS sin saber de DNS** — asistente estilo Railway: subdominio generado en un clic (con un comodín configurado una sola vez), o dominio propio con la tabla exacta de registros DNS a crear (tipo, nombre y la IP de tu servidor autodetectada) y **verificación en vivo** del DNS ("correcto ✓ / esperando propagación / apunta a otra IP"). Traefik enruta y, con Let's Encrypt, el certificado se emite solo.
- **Despliegues sin corte** — la versión nueva se arranca y se **valida** (healthcheck HTTP o periodo de gracia) antes de retirar la anterior. Sin volúmenes ni puertos fijos el intercambio es de **corte cero** (ambas conviven unos segundos tras el proxy); con estado, intercambio con **restauración automática**: si la nueva falla, la anterior vuelve sola. Un deploy roto ya no puede tumbar un servicio en producción.
- **Páginas de error propias** — cuando una web alojada no carga, quien la visita ve una página clara con el código del error (502, 503, 504 o «Web no encontrada»), en claro y en oscuro, en lugar del texto de Traefik. Las webs estáticas la usan también para su 404. Sin configurar nada; `SKYWAY_ERROR_PAGES=off` las desactiva.
- **Logs en tiempo real** — logs de build y de ejecución en streaming (SSE) y descargables, historial de despliegues, **cancelación** de despliegues en curso y **rollback** a cualquier versión anterior.
- **Monitor global** — una página con **todos los servicios del servidor**: estado en vivo, CPU, RAM, disco, uptime 24 h, reinicios y alertas, con filtros, **ordenación por consumo** (para localizar qué servicio consume más CPU), reinicio en un clic y explicación del error cuando algo está caído. Incluye un **buscador de logs entre todos los contenedores** (filtrable por proyecto): escribe "ECONNREFUSED" o "500" y te dice en qué servicio y cuándo, con enlace directo.
- **Consola de consultas a las bases de datos** — pestaña **Consultas** en cada PostgreSQL, MySQL, MongoDB y Redis: explorador de tablas/colecciones/claves con tamaños (clic = ver contenido, botón de columnas = ver estructura; en Redis detecta el tipo de la clave y usa GET/HGETALL/LRANGE... según toque), resultados en tabla **exportables a CSV/JSON**, snippets típicos, historial y **modo solo lectura por defecto** (las escrituras requieren activarlas a propósito). Todo corre dentro del contenedor con su cliente oficial: sin exponer puertos ni credenciales.
- **Explorador de archivos (gestor tipo FTP)** — pestaña **Archivos** en cada servicio (app, módulo o base de datos): navega el sistema de ficheros del contenedor, **descarga**, **sube** (hasta 100 MB), **crea carpetas** y **borra**, sin abrir un servidor FTP ni gestionar credenciales — va por el socket de Docker con tu sesión del panel. Cada cambio queda en la auditoría.
- **Asignación de espacio en disco** — cuota orientativa por servicio (MB) vigilada por el monitor con **aviso previo al 90 % y alerta al superarla**, y la vista **Monitor → Espacio**: qué ocupa cada servicio (volúmenes, contenedor, cuota con barra), qué ocupa Docker (imágenes, caché de build...) y el botón de **liberar espacio** sin tocar volúmenes. Los logs json de cada contenedor rotan solos (10 MB × 3) para que no se coman el disco.
- **Página de estado para clientes** — activa en cada proyecto un **dashboard público con enlace compartible** (sin login): estado en vivo de los servicios, disponibilidad de los últimos 90 días con barras diarias, uptime 24 h/7 d/90 d, incidencias y un **aviso de mantenimiento** editable desde el panel. El enlace se puede rotar si se filtra.
- **Correo de tus proyectos con Mailway** — conecta Skyway con tu servicio de correo [Mailway](https://github.com/NkrowOne/Mailway) y, desde el botón **Correo** de cada proyecto, activa el correo del cliente (un cliente de correo por cuenta, que comparten sus proyectos), añade sus dominios (registros DNS listos para copiar y aplicación directa en **Cloudflare**), gestiona el **webmail propio** de cada dominio, envía la **configuración inicial** a la persona de contacto del cliente, crea buzones con **enlace de configuración** para los dispositivos y **conecta un servicio** en un clic: Skyway crea una contraseña de aplicación (SMTP) o una clave de la API de envío y añade las variables `SMTP_*` o `MAILWAY_*` al servicio. Los dominios de marca blanca de Mailway se publican solos en Traefik, filtrados para que nunca puedan ocupar un dominio de Skyway, y ningún servicio de un cliente puede ocupar los de Mailway.
- **Vista de sitios web** — todas las webs y apps desplegadas en un solo sitio: dominio clicable con candado TLS, estado, réplicas, último deploy y acciones rápidas (abrir, desplegar, reiniciar), filtrables por cliente o dominio.
- **Backups de bases de datos** — volcado comprimido de PostgreSQL/MySQL/MongoDB en un clic o **programado (diario/semanal, ~04:00) con retención automática**; descarga, restauración y borrado desde el panel, y alerta si un backup programado falla. Además, Skyway hace un **snapshot diario de su propia base de datos** (usuarios, proyectos, variables…) con retención, descargable desde Ajustes, y **verifica la integridad** de su BD en cada arranque.
- **Copias externas de todo el servidor** — cada noche, una copia **cifrada** en un almacenamiento S3 externo (Backblaze B2, Cubbit, Wasabi, AWS…) de **todo**: el panel, cada proyecto con sus volúmenes (bases, subidas, WordPress…), volcados SQL e imágenes de las webs, y Mailway con todo el correo. Se restaura todo o solo un proyecto, un servicio o el correo, de cualquier fecha guardada, aunque el panel no arranque; en un servidor nuevo, una sola orden (`restaurar.sh`) lo vuelve a montar entero y cambia la IP en Cloudflare. Desde Ajustes → Copias externas se ve el estado y se descarga un **kit ZIP** para guardar en local, que se abre con la contraseña en Windows, macOS o Linux. Ver [docs/COPIAS.md](docs/COPIAS.md).
- **Réplicas con balanceo** — varias copias de un servicio repartiéndose el tráfico (Traefik + DNS interno) con **actualización rodante** réplica a réplica: siempre queda alguna sirviendo. Monitorización y métricas agregadas por réplica.
- **Comandos en el contenedor** — terminal de un comando (`sh -c`) para migraciones y diagnóstico, con salida capturada y registro en auditoría.
- **Volúmenes persistentes** — monta rutas de datos en servicios de repo/imagen desde la UI; los nombres de volumen se conservan al editar para no perder datos.
- **Mantenimiento del servidor** — uso de disco del host y de Docker (imágenes, volúmenes, caché) y botón de liberar espacio que nunca toca volúmenes; aviso de seguridad si el disco se agota. Eliminar un proyecto o un servicio borra también sus datos (tras escribir su nombre), y **Ajustes → Datos sin proyecto** limpia los volúmenes y copias que dejaron los borrados anteriores.
- **Errores explicados** — cuando un despliegue falla, Skyway diagnostica la causa (repo privado sin token, OOM, puerto ocupado, rama inexistente, build roto...) y te dice **qué pasó y cómo arreglarlo**, en español.
- **Alertas** — un monitor vigila caídas, bucles de reinicio, CPU/RAM sostenidas y despliegues fallidos, con recuperación automática. Notificaciones por **Discord, Telegram o webhook** (n8n, Zapier...), además de la campana del panel.
- **Panel de seguridad** — puntuación y hallazgos con explicación y solución (bases de datos expuestas, servicios sin límites, dominios sin TLS, intentos de login sospechosos), registro de auditoría de toda la actividad, cambio de contraseña y cierre de sesiones remoto. Login con límite de intentos por IP.
- **Multi-empresa** — asigna cada proyecto a una empresa/cliente y el panel los agrupa y filtra. **Variables compartidas por proyecto** (SMTP, claves S3, TZ...) heredadas por todos sus servicios y referenciables con `${{shared.VAR}}`.
- **Usuarios y roles** — crea usuarios **administradores** (control total del servidor) o **miembros** limitados a los workspaces de su cliente: solo ven y operan sus proyectos, sin ajustes del servidor, seguridad ni otros clientes. Alta, baja, cambio de rol y asignación de workspaces desde el panel.
- **Passkeys (WebAuthn)** — entra con huella, cara o llave de seguridad, sin contraseña y resistente a phishing. Varias passkeys por usuario, gestionadas desde «Mi cuenta».
- **Tokens de API** — control programático total (`Authorization: Bearer sky_…`) para automatizaciones, CI/CD o agentes como **Claude**; cada token hereda los permisos de su usuario, es revocable y queda auditado. Ver [docs/CONTROL-REMOTO.md](docs/CONTROL-REMOTO.md).
- **Ligero** — un solo binario Node + SQLite. Sin Kubernetes, sin dependencias pesadas: pensado para un único servidor dedicado.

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

`LETSENCRYPT_EMAIL` es el correo de contacto con el que Traefik se registra en Let's Encrypt. Vacío o sin definir, se usa `secure@nubimio.com` (el valor por defecto de `docker-compose.yml`). **No puede ser de ejemplo** (`example.com`, `.test`, `.local`…): Let's Encrypt rechaza la cuenta y no se emite ningún certificado. Skyway lo comprueba: en ese caso, Ajustes → Dominios y TLS lo avisa y los dominios se sirven por HTTP en vez de redirigir a un HTTPS sin certificado válido. Si lo cambias después, `docker compose up -d traefik`. Traefik conserva en `acme.json` la cuenta que ya tenga registrada: el correo nuevo solo se aplica si no había cuenta o si se registró sin correo.

Después, crea la cuenta de administrador:

- **Con dominio**: abre `https://SKYWAY_DOMAIN`.
- **Sin dominio todavía**: la UI solo escucha en el propio servidor; ábrela por un túnel SSH desde tu equipo con `ssh -L 4000:127.0.0.1:4000 usuario@IP-DEL-SERVIDOR` y entra en `http://localhost:4000`.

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

**Qué es automático.** Los parches de las dependencias y de las imágenes (Node, Traefik): Dependabot los propone cada semana y, si la CI pasa entera, se fusionan solos. Cada noche, a las 04:30, el servidor aplica lo que haya en `main` (también lo que fusiona una persona): reconstruye, comprueba que el panel, Traefik y el HTTPS del panel responden y, si algo falla, vuelve automáticamente a la versión anterior. Sin nada nuevo no reinicia nada. Con `--sistema`, unattended-upgrades instala los parches de seguridad del sistema. Si uno exige reiniciar (núcleo, libc), llega un aviso: el servidor no se reinicia automáticamente, se pide con `sudo skyway reiniciar servidor` a una hora en la que alguien pueda encenderlo en el panel del proveedor.

**Qué no lo es.** Las versiones menores y mayores (llegan en PR que revisa una persona), las versiones nuevas de la distribución o de Docker y restaurar datos: una actualización nunca toca los volúmenes, las migraciones de la base de datos del panel solo añaden tablas y columnas y, si alguna vez hiciera falta, la copia diaria del panel se restaura a mano. Con las [copias externas](#copias-externas) activas, cada actualización hace antes una copia del panel, y se vuelve a ese momento con `sudo skyway copias restaurar skyway`.

`skyway update` termina con **0** (actualizado, o sin nada nuevo), **1** (no se ha actualizado: el servidor sigue con la versión anterior) o **2** (también ha fallado la vuelta atrás: hay que revisar el servidor). El resultado de cada noche está en `sudo skyway auto-update status` y en `journalctl -u skyway-auto-update`, y llega por los canales de Ajustes → Canal de avisos: un aviso breve al actualizar y otro, con el motivo, si algo falla. Detalle en [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §9.1.

## Copias externas

Copia cifrada de todo el servidor fuera de él, cada noche, en un S3 (la guía usa [Backblaze B2](https://www.backblaze.com/cloud-storage)). Con el comando `skyway` ya enlazado:

```bash
sudo skyway copias preparar       # una vez: el destino y sus claves se ponen en Ajustes → Copias externas
sudo skyway copias activar        # copia diaria a las 03:30
sudo skyway copias                # menú: ver copias, restaurar todo o por partes, preparar un kit…
```

En un servidor nuevo, sin nada instalado: `sudo bash restaurar.sh` (de `scripts/copias/` o del kit) pide los datos de recuperación y vuelve a montarlo todo. Guía completa, con lo que se copia, cómo se restaura y la compatibilidad entre versiones, en [docs/COPIAS.md](docs/COPIAS.md).

## Primeros pasos

1. **Crea un proyecto** — por ejemplo `mi-saas`. Cada proyecto tiene su red privada `skyway-mi-saas`.
2. **Añade una base de datos** — "Nuevo servicio → Base de datos → PostgreSQL". Se crea con credenciales generadas y variables (`DATABASE_URL`, `PGHOST`...) listas para referenciar.
3. **Conecta GitHub** — en Ajustes → GitHub, pulsa "Crear la App en GitHub": Skyway envía a GitHub un formulario ya relleno y vuelve conectado. Después, en cada proyecto, "GitHub → Conectar con GitHub" elige qué repositorios ve Skyway.
4. **Despliega tu app** — "Nuevo servicio → Repositorio de GitHub". Elige el repo de la lista, la rama y el puerto interno. Verás el build en directo en la pestaña **Despliegues**.
5. **Conéctalos** — en la pestaña **Variables** de tu app añade:
   ```
   DATABASE_URL=${{PostgreSQL.DATABASE_URL}}
   ```
   y redespliega. La app llega a la base de datos por la red privada del proyecto.

   Para lo común de una empresa (SMTP, claves de API, `TZ`...), usa **Variables compartidas** del proyecto: se heredan en todos sus servicios (las del servicio ganan si repiten clave) y se referencian con `${{shared.VAR}}`.
6. **Ponle dominio** — en **Ajustes** del servicio añade `app.midominio.com` (con el DNS apuntando a tu servidor). Con el correo de Let's Encrypt configurado en Ajustes y en el `.env` del servidor, TLS automático.
7. **Auto-deploy** — activado por defecto: con la GitHub App cada push despliega al instante; sin ella, Skyway comprueba la rama cada minuto. Ajustes del servicio → Despliegue automático muestra la última comprobación y, si no puede leer la rama (token caducado, App sin acceso), lo dice y lanza una alerta.
8. **Activa las notificaciones** — en Ajustes → Canal de avisos configura Discord, Telegram o un webhook y pulsa "Enviar notificación de prueba". Si un servicio de un cliente se cae, te llega al momento con la explicación del código de salida.
9. **Revisa el panel de seguridad** (icono del escudo) — corrige los hallazgos hasta subir la nota: límites de recursos en todos los servicios, TLS activado, sin puertos de bases de datos expuestos.
10. **Vigila y depura desde el Monitor** (icono de actividad, o `g m`) — todos los servicios con su consumo y espacio; si algo falla, busca el texto del error en los logs de todos los contenedores a la vez.
11. **Comparte el estado con tu cliente** — en el proyecto, botón **Página de estado**: actívala y pásale el enlace. Verá disponibilidad e incidencias sin entrar al panel.

## Añadir el correo (Mailway)

[Mailway](https://github.com/NkrowOne/Mailway) es el servicio de correo que se integra con Skyway (botón **Correo** de cada proyecto). Se instala en el mismo servidor, con Skyway ya en marcha y su cuenta de administrador creada:

```bash
git clone https://github.com/NkrowOne/Mailway.git
sudo bash Mailway/deploy/instalar.sh
```

El emparejado es automático: el instalador despliega el panel de Mailway como un proyecto de Skyway (con un token de Skyway de corta duración que crea desde el servidor y revoca al terminar), crea el administrador de Mailway y deja hecha la conexión de **Ajustes → Correo (Mailway)**. Al final muestra el correo de ese administrador y, si lo acaba de crear, su contraseña (una sola vez). Si el emparejado falla, la instalación no se interrumpe: se repite solo ese paso con `sudo bash deploy/instalar.sh --emparejar` desde la carpeta de Mailway. Requisitos (DNS del servidor de correo, puertos) en la [guía de despliegue de Mailway](https://github.com/NkrowOne/Mailway/blob/main/docs/DESPLIEGUE-SKYWAY.md); las herramientas de terminal que usa están en [docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md) §9.

## Migrar desde Railway

1. Crea un **token de cuenta** en Railway (Account Settings → Tokens). No selecciones equipo si también quieres ver tus proyectos personales.
2. En Skyway: **Dashboard → Importar de Railway**, pega el token (se usa solo en memoria durante la importación, nunca se guarda) y elige proyecto y entorno.
3. Revisa la **vista previa**: qué servicio se convierte en qué (repo → servicio git, Postgres/Redis/MySQL/Mongo/MinIO → plantilla con credenciales nuevas, otras imágenes → servicio de imagen), con avisos de todo lo que conviene revisar.
4. Importa. Las bases de datos e imágenes se despliegan solas; los repos quedan listos para pulsar **Desplegar** (conecta antes la cuenta de GitHub si son privados).
5. **Copia los datos**: en el informe (accesible después desde el banner del proyecto), pulsa **Copiar datos ahora** en cada base de datos. Skyway comprueba el origen, vuelca y restaura desde el servidor y te enseña el log en vivo. Necesita el TCP proxy público activo en Railway. Si prefieres hacerlo a mano, el comando equivalente sigue en el informe.
6. Apunta el **DNS** de tus dominios a la IP del servidor cuando quieras hacer el cambio, verifica, y pausa el proyecto en Railway.

Qué se traslada: servicios con su configuración (rama, directorio raíz, comando de arranque, puerto si estaba en `PORT`), variables por servicio **con referencias `${{Servicio.VAR}}` funcionando** (misma sintaxis), variables compartidas del entorno, dominios propios y volúmenes. Qué no: los dominios `*.up.railway.app` (genera los tuyos), el build command (Skyway construye con Dockerfile/Nixpacks) y los datos (un comando por base de datos, incluido en el informe).

## Desarrollo local

```bash
npm install
npm run dev        # servidor en :4000 (tsx watch) + web en :5173 (vite)
```

La UI de desarrollo (`http://localhost:5173`) proxya `/api` al servidor. Para producción: `npm run build && npm start` (el servidor sirve la web compilada en `:4000`).

## Arquitectura

```
┌─────────────────────────────── tu servidor ───────────────────────────────┐
│                                                                           │
│  ┌───────────┐     ┌──────────────────────────────────────────────┐       │
│  │  Traefik  │────▶│  skyway_edge_<proyecto> (red de borde)       │       │
│  │  :80/:443 │     │   └─ sus contenedores con dominio y Traefik  │       │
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

- **Servidor**: Node 22+ / TypeScript / Fastify. Estado en SQLite (`/data/skyway.db`). Habla con Docker vía `dockerode` + CLI (builds).
- **Pipeline de despliegue**: clone superficial → build (Dockerfile o Nixpacks) → recrear contenedor con env resuelto, límites de recursos, red y labels de Traefik → verificación (healthcheck HTTP o, con dominio, que el puerto acepte conexiones; la versión anterior no se retira hasta que la nueva atiende) → purga de imágenes antiguas (se conservan las de las últimas 5 versiones correctas por servicio para volver a ellas; configurable en Ajustes → Sistema).
- **Redes**: cada proyecto tiene su red privada y, para sus servicios con dominio, una red de borde que solo comparte con Traefik: el contenedor de un proyecto no alcanza los de otro ni el panel. `skyway-edge` es la red de la plataforma (panel, Traefik y Mailway). Los servicios desplegados antes de este cambio se pasan desde Ajustes → Aislamiento de red.
- **Web**: React + Vite + Tailwind. Logs y métricas por SSE.
- **Un build concurrente por servicio**; en paralelo, tantos como núcleos − 1 (entre 2 y 4, configurable con `BUILD_CONCURRENCY`).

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
  tools/                  herramientas de terminal: contraseña, tokens de API, conexión con Mailway, avisos y copias
scripts/skyway            CLI: despliegues por la API, actualización del propio Skyway y copias externas en el servidor
scripts/copias/           copias externas en S3: copias.sh, restaurar.sh (servidor nuevo), kit y su prueba real
scripts/prueba-real-bots.mjs  prueba real con Docker de una sola copia, parada limpia y restos de intercambios
scripts/prueba-real-redes.mjs prueba real con Docker y Traefik del aislamiento de red entre proyectos y del relevo sin corte
web/src/
  pages/                  Dashboard, Proyecto, Monitor, Sitios, Estado público...
  components/             canvas de servicios, drawer con pestañas, gráficas
```

### Documentación

- **[docs/FUNCIONALIDAD.md](docs/FUNCIONALIDAD.md)** — referencia completa (módulos, modelo de datos, seguridad y **toda la API REST**), consultable fácilmente por un LLM.
- **[docs/AUDITORIA.md](docs/AUDITORIA.md)** — informe de auditoría de seguridad y backend, con correcciones y recomendaciones.
- **[docs/ESCUDO.md](docs/ESCUDO.md)** — protección de las webs sin el proxy de Cloudflare: tope de visitas por IP, CrowdSec, emergencias.
- **[docs/COPIAS.md](docs/COPIAS.md)** — copias externas en S3: puesta en marcha, qué se copia, restaurar todo o por partes, servidor nuevo, kit y compatibilidad entre versiones.
- **[docs/CONTROL-REMOTO.md](docs/CONTROL-REMOTO.md)** — control por API/tokens (`Authorization: Bearer sky_…`) para automatizaciones y agentes.
- **[docs/DESPLIEGUE-IA.md](docs/DESPLIEGUE-IA.md)** — guía para agentes de IA: preparar y desplegar bots, aplicaciones y webs (plantillas, lista de comprobación, errores frecuentes) y, opcional, la integración con Skyway webtools.
- **[CLAUDE.md](CLAUDE.md)** — guía breve del repositorio para agentes/LLM.

## Configuración

| Variable (servidor)   | Por defecto | Descripción                                    |
| --------------------- | ----------- | ---------------------------------------------- |
| `PORT`                | `4000`      | Puerto de la UI/API                            |
| `DATA_DIR`            | `./data`    | SQLite, builds temporales                      |
| `JWT_SECRET`          | generado    | Secreto de sesiones (persiste en la BD si no)  |
| `BUILD_CONCURRENCY`   | núcleos − 1 | Builds simultáneos (por defecto entre 2 y 4)   |
| `TRUST_PROXY`         | Traefik     | Confianza en `X-Forwarded-*` para la IP real (por defecto, loopback y las IP del contenedor de Traefik leídas de Docker; `true`/`false`/nº/CIDRs) |
| `DOCKER_SOCK`         | socket std  | Ruta alternativa al socket de Docker           |

En **Ajustes** (UI): dominio raíz para subdominios generados, email de Let's Encrypt, la **GitHub App** del servidor (o, como alternativa, un token global de GitHub para repos privados) y la conexión con **Mailway** (Ajustes → Correo (Mailway): URL del panel o su servicio en Skyway y un token de gestión de administrador `mwt_…`).

## ¿Y Kubernetes?

Kubernetes es un orquestador pensado para repartir contenedores entre **flotas de servidores**: decide en qué máquina corre cada cosa, mueve cargas cuando un nodo muere y escala horizontalmente. Ese es su valor — y en un **único servidor dedicado no aporta nada de eso**, pero sí cobra su peaje: cientos de MB de RAM para su propio plano de control (RAM que dejarían de tener tus aplicaciones) y una complejidad operativa enorme (pods, ingresses, PVCs, RBAC...).

Por eso Skyway usa Docker directamente, sin orquestador, y en su lugar incorpora de forma nativa lo que de Kubernetes sí tiene sentido en una máquina: **despliegues validados sin corte con marcha atrás automática y healthchecks** (ver arriba). Si algún día pasas a 2-3 servidores o más, entonces sí: la capa de orquestación de Skyway está aislada en `server/src/docker/`, y se podría añadir un driver de Kubernetes (k3s) manteniendo el mismo panel. Hasta entonces, cada MB del servidor trabaja para tus proyectos.

## Notas y límites actuales

- Los servicios **con volúmenes o puerto de host fijo** (y las bases de datos) tienen un corte breve al redesplegar: no pueden convivir dos instancias escribiendo el mismo volumen. Aun así el intercambio valida la versión nueva y restaura la anterior si falla.
- La **cuota de disco por servicio es orientativa**: Docker no corta la escritura al llegar al límite (haría falta un driver de almacenamiento con cuotas). Skyway mide el uso real, lo muestra y alerta al superarla — suficiente para detectar a tiempo una base que crece o unos uploads desbocados.
- La rotación de logs (10 MB × 3 por contenedor) se aplica a los contenedores creados a partir de v0.10: los anteriores la adoptan en su próximo redespliegue.
- Las credenciales de una base de datos se fijan al crearla (viven en su volumen); cambiar las variables después no cambia la contraseña real.
- El rollback reutiliza imágenes construidas: solo funciona hacia despliegues que sigan entre los 5 conservados.
- `docker compose` incluye Traefik; si ya tienes un proxy propio, elimina ese servicio y publica los puertos que necesites.

## Hoja de ruta

- Cron jobs y comandos one-off (`skyway run`)
- Plantillas de la comunidad (one-click apps)
- Incidencias manuales y avisos de mantenimiento en la página de estado
