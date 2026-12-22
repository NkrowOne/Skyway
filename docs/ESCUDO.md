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
también lo que se dé de alta después. No hay que configurar nada por web.

## Decisiones

- **Falla abierto.** Si CrowdSec no responde, las webs siguen, sin esa capa. Si
  se queda colgado, cada petición tarda 0,5 s más. Traefik no depende de él para
  arrancar.
- **El complemento de Traefik va en el repositorio** (`escudo/bouncer/<versión>`).
  Si Traefik lo descargara al arrancar y la descarga fallara, se quedaría sin el
  middleware y sin servir ninguna web.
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
- **Los bloqueos viven en memoria.** No hay datos personales en disco ni nada que
  añadir a las copias. Al recrear el contenedor se empieza de cero.
- **Reglas al día.** Se descargan al minuto de arrancar y después cada 24 horas
  (`escudo/crowdsec/arranque.sh`).
- Las redes privadas (el propio servidor y sus contenedores) no pasan por CrowdSec.

## Uso

```bash
docker exec skyway-crowdsec cscli decisions list            # IP bloqueadas ahora
docker exec skyway-crowdsec cscli decisions delete --ip IP  # desbloquear una
docker exec skyway-crowdsec cscli alerts list               # qué ha detectado
docker exec skyway-crowdsec cscli metrics show appsec       # peticiones miradas y cortadas
```

**Quitar el escudo** (si estorba a una web y hay prisa): en `.env`,
`SKYWAY_ESCUDO=escudo-tope` (sin CrowdSec) o `SKYWAY_ESCUDO=escudo-apagado`, y
`docker compose up -d traefik`. Con cualquier otro valor, Traefik no sirve nada.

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
  Traefik se recrea) y borra la versión anterior. Licencias: Apache 2.0; su
  dependencia `golang-ttl-map`, GPL 3 (se usa en el servidor, no se distribuye).

Tras cualquier cambio: `bash scripts/escudo/prueba-real.sh` (menos de un minuto).
