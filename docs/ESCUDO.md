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

## IPv6

Las webs entran solo por IPv4. Los contenedores no tienen IPv6: si Docker publicara el
443 también por ella, Traefik vería a todos esos visitantes con la IP del puente de
Docker, que es privada, y se saltarían CrowdSec y el tope por visitante.

La entrada por IPv6 es opcional y está apagada. Para activarla:

1. Una dirección IPv6 fija en el servidor (en netcup, una del rango asignado) y su ruta de
   salida, también fija. Las automáticas no sirven: al crear una red IPv6, Docker activa el
   reenvío, el núcleo deja de escuchar al router y las dos desaparecen a los pocos minutos.
   `sudo skyway ipv6 fijar` deja fijas las que ya tiene el servidor, con un fichero propio en
   `/etc/netplan`. Compara la red antes y después y, si algo deja de funcionar, vuelve atrás. Si la
   red no la gestiona netplan con systemd-networkd, lo dice y no cambia nada. `sudo skyway ipv6 soltar`
   lo quita. Se usa desde la consola del proveedor, nunca desde una sesión que dependa de esa red.
2. `sudo skyway ipv6 on`. Añade a Traefik una red propia con IPv6 (`docker-compose.ipv6.yml`),
   con la que Docker le pasa la dirección real. Ninguna otra red ni contenedor cambia. Comprueba
   que responde y, si no, vuelve a IPv4. Pide Docker 28 o posterior.
3. **Desde fuera del servidor**, comprobar que responde y que la auditoría del panel muestra la
   IPv6 de quien entra. Una prueba hecha en el propio servidor no lo demuestra. Repetirlo al cabo de una hora y tras un
   reinicio. Sin peticiones de ataque: el filtro lo comprueba la CI.
4. La dirección, en Ajustes → «IPv6 pública del servidor», y después los registros AAAA, uno a uno, empezando por una web propia.
   Ninguno para `mail.*` ni `webmail.*`: los puertos del correo no tienen red IPv6, y el motor vería a
   todos con la dirección del puente de Docker.

Una copia restaurada en otro servidor deja esta entrada apagada, porque quizá no tenga IPv6 (el fichero
de `/etc/netplan` es de cada servidor y no se copia): el
fichero queda como `docker-compose.override.yml.de-la-copia` y se activa otra vez con la orden.

Para quitarla, primero los AAAA, después `sudo skyway ipv6 off` y al final `sudo skyway ipv6 soltar`. Let's Encrypt prueba antes la
IPv6: un AAAA hacia un puerto cerrado puede impedir que se renueve el certificado.

Quien tiene IPv6 dispone de un `/64` entero, así que todos los topes por IP cuentan el `/64` como un
solo visitante: el del escudo, los de la analítica y los del panel (`server/src/claveip.ts`). Los bloqueos
de CrowdSec son por dirección: quien cambie de dirección dentro de su `/64` vuelve a pasar, pero cada
ataque se corta igual. Mailway tiene sus propios topes.

`scripts/red/prueba-ipv6-fija.sh` prueba `fijar`, la vuelta atrás y `soltar` con un router de verdad.
Cambia la red de la máquina: solo en la CI o en una desechable.

Prueba: `sudo bash scripts/escudo/prueba-ipv6.sh`, con un visitante de verdad por IPv6. Necesita IPv6 en
el núcleo; la CI la ejecuta.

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

## SSH y puertos

El escudo solo ve lo que entra por el 443. El resto lo comprueba el servidor una vez al
día (`scripts/accesos/accesos.sh`, con el temporizador `skyway-accesos.timer`, que instala
cada actualización) y Skyway avisa (`server/src/vigiaaccesos.ts`) si:

- SSH admite contraseña. Dice también si `fail2ban` vigila SSH.
- Hay un puerto que se alcanza desde fuera y no es de la web, del correo, de SSH, de SFTP (`SFTP_PORT`, 2222 de serie) ni de los puertos públicos
  de un servicio (`hostPort` y `extraPorts`, cada uno con su protocolo). Uno nuevo de la plataforma se añade a `PUERTOS_ESPERADOS`.
- La comprobación lleva tres días sin llegar, nunca ha llegado o no puede leer la configuración de SSH.

**Solo lee.** Al panel llegan números de puerto, si se admite contraseña, el valor de
`PermitRootLogin` y si hay bloqueo de intentos: nunca usuarios, claves ni IP. La última
lectura está en `accesos`, dentro de `GET /api/system/ordenes`. Para verla en el servidor:
`sudo bash scripts/accesos/accesos.sh leer`, en la carpeta de Skyway.

**Quitar la contraseña de SSH** lo hace una persona, nunca Skyway: un error deja el
servidor sin entrada. En orden, y sin cerrar la primera sesión hasta el final:

1. Comprueba que accedes con tu clave: `ssh -o PasswordAuthentication=no usuario@servidor`.
2. Ten a mano la consola del panel del proveedor, que no depende de SSH.
3. Crea `/etc/ssh/sshd_config.d/00-solo-clave.conf` con `PasswordAuthentication no` y
   `KbdInteractiveAuthentication no`. Va el primero porque en SSH manda el primer valor.
4. `sudo sshd -t && sudo systemctl reload ssh`.
5. Abre otra sesión con tu clave. Si no puedes, borra el fichero desde la primera y repite
   el paso 4.

## Lo que conviene saber

- **Las llamadas entre piezas que usan el dominio público** (el panel de Nubimio a Skyway,
  por ejemplo) llegan a Traefik con la misma IP, la del puente de Docker, y comparten un
  único tope de 50 peticiones por segundo. Hoy sobra. Si alguna recibe un 429, la salida es
  que esa pieza llame por la red interna de Docker, no subir el tope ni excluir una IP.
- **Volver a una versión sin escudo** borra `escudo/traefik/escudo.yml`, y las webs contestan
  404 hasta que Traefik se recrea, es decir, lo que tarde en construirse la imagen. Para
  retirar el escudo no se vuelve atrás: se usa `SKYWAY_ESCUDO=escudo-apagado`. Si hay que
  revertir por otra causa, el PR de reversión conserva la carpeta `escudo/`.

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
