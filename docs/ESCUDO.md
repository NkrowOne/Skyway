# Escudo de las webs

Las webs van **directas a la IP del servidor**, sin el proxy de Cloudflare. El
escudo es la protección que se pone delante de ellas en Traefik.

## Por qué

En España, las operadoras bloquean direcciones IP de Cloudflare durante los
partidos de LaLiga. Muchas webs comparten cada IP, así que caen también las que
no tienen nada que ver. Con una IP propia no se comparte ese riesgo con nadie de
fuera (sí entre las webs de este servidor: si una emitiera contenido pirata, el
bloqueo afectaría a todas).

## Qué hace cada capa

| Capa | Qué para |
|---|---|
| netcup | Ataques de tráfico masivo, hasta la capa 4 (incluido en el servidor) |
| `escudo-tope` | Una IP que inunda: 50 peticiones por segundo, con ráfagas de 400. Responde 429 hasta que baja el ritmo |
| `escudo-crowdsec` | Peticiones que explotan fallos conocidos (`/.env`, `/.git/config`, CVE): 403. Con dos distintas, la IP queda bloqueada 4 horas |
| Proxy de Cloudflare | Solo en emergencias, a mano (ver abajo) |

Se aplica a **todo lo que entra por el 443** (`docker-compose.yml`,
`entrypoints.websecure.http.middlewares`): webs de clientes, panel y correo web,
también lo que se dé de alta después. No hay que configurar nada por web: la prueba
despliega una con todo en marcha y comprueba que nace protegida. También comprueba
que pasan los buscadores, los avisos de Stripe, Qonto, WhatsApp, Telegram y GitHub, y
la configuración, la entrada y la API del correo. Un aviso o un acceso nuevo de otro
servicio se añade ahí.

## Decisiones

- **Falla abierto, con alerta.** El panel lanza cada minuto un ataque de prueba
  desde dentro de Traefik (`escudo/sonda.sh`, `server/src/vigiaescudo.ts`). Con dos
  fallos seguidos abre una alerta crítica por todos los canales de alertas; se
  cierra sola al volver. También avisa si está apagado en `.env`. Si CrowdSec no responde, las webs siguen, sin esa capa. Si
  se queda colgado, cada petición tarda 0,5 s más. Traefik no depende de él para
  arrancar.
- **El complemento de Traefik va en el repositorio** (`escudo/bouncer/<versión>`).
  Si Traefik lo descargara al arrancar y la descarga fallara, se quedaría sin el
  middleware y sin servir ninguna web. Al arrancar se comprueban sus sumas
  (`SHA256SUMS`): si no coinciden, **no se carga**, y Traefik arranca solo con el tope
  de visitas (un fichero dañado no puede cerrar la entrada de todas las webs). La alerta
  lo avisa. Lo mismo si no se puede guardar la clave. La CI comprueba además que es el
  original publicado (`scripts/escudo/verificar-complemento.sh`).
- **La clave entre Traefik y CrowdSec** la genera el servidor en el primer arranque
  (`escudo/arranque-traefik.sh`), en el volumen `escudo-clave`, que solo montan los
  dos. Para renovarla: borrar el fichero y recrear los dos contenedores.
- **La página de bloqueo** (`escudo/bloqueado.html`) es la de los demás errores, con su
  texto en `FICHA_BLOQUEADA` (`server/src/paginaerror.ts`). El fichero se rehace con
  `npx vitest run test/escudo.test.ts -u` en `server/`; la CI falla si no coincide.
- **Los middlewares van en un fichero** (`escudo/traefik/escudo.yml`), no en
  etiquetas de un contenedor: al pararse este, desaparecerían.
- **El tope cuenta por la IP de la conexión.** No uses `excludedIPs` ni `depth` en
  su `ipStrategy`: sin `X-Forwarded-For`, Traefik mete a todos los visitantes en
  la misma cuenta y uno solo dejaría fuera a los demás. La consecuencia es que,
  con el proxy de Cloudflare activado, el tope cuenta por máquina de Cloudflare.
  CrowdSec sí mira la IP del visitante en los dos casos.
- **Sin el servicio central de CrowdSec** (`DISABLE_ONLINE_API`): no sale del
  servidor ninguna IP de los visitantes y no se usan sus listas, que el plan
  gratuito no autoriza para proteger webs de clientes. El motor y las reglas son
  de licencia MIT.
- **Los bloqueos viven en memoria** y CrowdSec solo registra avisos y errores
  (`escudo/crowdsec/config.yaml.local`), sin las IP cortadas. No hay datos personales en disco ni nada que
  añadir a las copias. Al recrear el contenedor se empieza de cero.
- **Reglas al día.** Se descargan al minuto de arrancar y después cada 24 horas
  (`escudo/crowdsec/arranque.sh`).
- Las redes privadas (el propio servidor y sus contenedores) no pasan por CrowdSec.
  Nadie de fuera puede hacerse pasar por una con una cabecera: lo comprueba la prueba.

## Uso

```bash
docker exec skyway-crowdsec cscli decisions list            # IP bloqueadas ahora
docker exec skyway-crowdsec cscli decisions delete --ip IP  # desbloquear una
docker exec skyway-crowdsec cscli alerts list               # qué ha detectado
docker exec skyway-crowdsec cscli metrics show appsec       # peticiones miradas y cortadas
```

**Reducirlo al momento**, sin tocar `.env` (dura hasta la siguiente actualización):

```bash
SKYWAY_ESCUDO=escudo-tope docker compose up -d --no-deps traefik   # en la carpeta de Skyway
```

**Quitar el escudo** (si estorba a una web y hay prisa): en `.env`,
`SKYWAY_ESCUDO=escudo-tope` (sin CrowdSec) o `SKYWAY_ESCUDO=escudo-apagado`, y
`docker compose up -d traefik`. Un valor mal escrito cuenta como
`escudo-tope`.

**Ataque que el servidor no aguanta**: en Ajustes del servicio → Dominios, detalle
del dominio, «Activar proxy en Cloudflare»; al terminar, «Desactivar proxy en
Cloudflare». Mientras esté activado, a esa web le afectan los bloqueos de LaLiga.

## Cambiar una versión

- **Traefik y CrowdSec**: los parches llegan por Dependabot y la CI los prueba con
  `scripts/escudo/prueba-real.sh`.
- **El complemento**: a mano. Con Go instalado, `go mod download -json
  github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin@<versión>` lo descarga y
  comprueba su firma; `go mod vendor` dentro de una copia añade sus dependencias.
  Déjalo en `escudo/bouncer/<versión>/github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin`
  sin las pruebas (`*_test.go`), cambia la ruta en `docker-compose.yml` (así
  Traefik se recrea), borra la versión anterior y rehaz la lista dentro de la carpeta:
  `find . -type f ! -name SHA256SUMS | LC_ALL=C sort | xargs sha256sum > SHA256SUMS`.
  `bash scripts/escudo/verificar-complemento.sh` dice si es el original. Licencias: Apache 2.0; su
  dependencia `golang-ttl-map`, GPL 3 (va sin cambios, con su
  código y su licencia en la misma carpeta).

Tras cualquier cambio: `bash scripts/escudo/prueba-real.sh` (menos de un minuto).
