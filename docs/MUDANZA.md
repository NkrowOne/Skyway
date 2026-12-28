# Pasar a otro servidor, entero o por piezas

`skyway mudanza` pasa a otro servidor un proyecto, el correo o todo, con copia previa, cambio de
direcciones y vuelta atrás. Sirve para cambiar de máquina y para repartir la carga entre dos.

| Pieza | Orden | Corte |
|---|---|---|
| Un proyecto (sus webs, sus bases, sus variables y sus archivos) | `mudanza recibir <proyecto>` y `mudanza pasar <proyecto>` | Desde que se detiene hasta que arranca en el otro |
| El correo (Mailway, buzones, webmail, claves) | `mudanza recibir correo` y `mudanza pasar correo` | Igual. No se pierde ningún mensaje: quien envía lo vuelve a intentar |
| El servidor entero | `mudanza cerrar-servidor` y `restaurar.sh` | Copia final y restauración de lo que haya cambiado |

Una base no se pasa suelta: va con el proyecto que la usa, porque se hablan por la red interna.

Los servidores no se conectan entre sí ni comparten claves de acceso. Se entienden por el
almacenamiento de las copias externas ([COPIAS.md](COPIAS.md)), que ya va cifrado. Nada se borra en
el servidor actual.

## Índice

1. [Antes de empezar](#1-antes-de-empezar)
2. [Un proyecto](#2-un-proyecto)
3. [El correo](#3-el-correo)
4. [El servidor entero](#4-el-servidor-entero)
5. [Si algo falla](#5-si-algo-falla)
6. [Repartir la carga](#6-repartir-la-carga)
7. [Qué viaja y dónde está](#7-qué-viaja-y-dónde-está)
8. [Por dentro](#8-por-dentro)

## 1. Antes de empezar

En el servidor nuevo, para una pieza:

1. Skyway instalado, de la misma versión que el actual o posterior, con **su propio nombre de panel**
   (`SKYWAY_DOMAIN`). El correo también lleva el suyo: un Skyway sin clientes, con Mailway dentro. Así
   conserva sus copias, sus órdenes y las rutas de cada webmail.
2. Los puertos 80 y 443 abiertos y, para el correo, 25, 465, 587, 993 y 4190. También los puertos
   públicos de los servicios, cada uno con su protocolo (TCP o UDP).
3. Acceso a las copias del servidor actual. En el actual, `sudo skyway copias datos-recuperacion`; en
   el nuevo, `sudo skyway mudanza conectar`, que pide esas líneas. Se guardan aparte
   (`/etc/skyway-copias-origen`, solo para root) y se retiran con `sudo skyway mudanza desconectar`.
   Si se pasan en un fichero (`--datos`), se elimina al terminar.

**Esos datos abren las copias de todos los clientes, no solo las de la pieza que se mueve.** `conectar`
solo se usa en servidores que administra Nubimio, nunca en el de otra persona ni en el de envío.

En el actual, una copia externa completa reciente (Ajustes → Copias externas).

Solo para el correo, fuera de los dos servidores: el DNS inverso de la IPv4 y de la IPv6 nuevas, con el
nombre del servidor de correo, y el puerto 25 de salida abierto por el proveedor. `preparar correo` lo
comprueba y lo dice, y también si ese Skyway no tiene copias o canales de avisos.

## 2. Un proyecto

```bash
# En el servidor nuevo, días antes si se quiere: baja la última copia sin arrancar nada
sudo skyway mudanza preparar mi-web

# El día del cambio, primero en el nuevo
sudo skyway mudanza recibir mi-web
# y después en el actual, con la dirección que indica la anterior
sudo skyway mudanza pasar mi-web --a 203.0.113.20 --ipv6 2001:db8::20
```

`pasar` enseña las direcciones que va a cambiar y pregunta antes de detener nada. Después:

1. Detiene el proyecto en el servidor actual y hace la copia final. Un despliegue que estuviera en
   curso se cancela: se repite después donde quede en marcha.
2. El nuevo la baja, arranca las bases y luego las webs, con la misma versión que estaba en marcha.
3. El actual compara lo que responde cada dirección en los dos. Si no es lo mismo, el proyecto se queda
   donde estaba. Si alguna da un error antes de empezar, la orden espera hasta un minuto a que se
   recupere, con todo en marcha todavía.
4. Cambia los registros A y AAAA en Cloudflare. Los que estén en otro proveedor se listan para
   cambiarlos allí.

El proyecto queda detenido en el servidor actual y allí no se puede arrancar ni desplegar. A partir de
una semana se puede eliminar.

**El proyecto de un cliente no se traslada suelto**: la orden lo rechaza. Su baja, el corte por impago
y la eliminación de sus datos solo actúan en el Skyway principal
([MULTISERVIDOR.md](MULTISERVIDOR.md), §4), y su web seguiría en marcha en el otro. Se mueve con el
servidor entero (§4). Se trata como de un cliente toda cuenta que tenga plan, personas, contrato,
suscripciones o facturas; la que solo agrupa los proyectos propios no tiene nada de eso.

Un proyecto que está en otro servidor no se puede asignar a otra cuenta. Si la suya llega a ser de un
cliente, la eliminación de datos y el corte por impago no se dan por hechos: quedan pendientes y dicen
qué proyecto hay que eliminar o detener allí.

**Volver:** en el nuevo, `sudo skyway mudanza parar mi-web`; después, en el actual,
`sudo skyway mudanza volver mi-web`. Vuelve con los datos que tenía al detenerse. Para conservar lo
que se haya guardado en el nuevo, se hace el traslado en sentido contrario.

## 3. El correo

Las mismas órdenes, con `correo` en lugar del proyecto. Lo propio:

- **El nombre del servidor de correo no cambia.** Los MX, los SPF y los programas de correo de los
  clientes siguen valiendo: solo cambian los registros A y AAAA de los nombres del correo.
- **La preparación instala Mailway en el servidor nuevo, comprueba que arranca y lo detiene.** El
  actual sigue funcionando mientras tanto.
- **Hasta que cambian las direcciones, el servidor nuevo no puede enviar** (puerto 25 de salida
  cerrado). La copia lleva los mensajes que estaban por salir: si hubiera que volver atrás, no habrán
  salido ya desde el otro.
- **Skyway lo sigue gobernando** por la dirección pública de Mailway (Ajustes → Correo). Con esa
  dirección sin configurar, `pasar` no empieza.
- **Las copias y las órdenes del correo se hacen desde entonces en su servidor.** El principal deja de
  copiarlo y rechaza las órdenes de actualizar o reiniciar Mailway. El nuevo necesita sus propias copias
  externas, **en otra carpeta**, desde el primer día.
- Cada Skyway tiene su token en Mailway: «Skyway» y «Skyway (correo)».

**El Skyway del correo se atiende aparte.** Antes del traslado, en su panel y una sola vez:

1. Sus copias externas, en otra carpeta que las del principal (Ajustes → Copias externas).
2. Un canal de avisos (Ajustes → Alertas). Sin él, una copia o una actualización fallida del correo pasa
   inadvertida.
3. Las órdenes del servidor: `sudo skyway ordenes on`, en el propio servidor. Sin ellas, actualizar o
   reiniciar el correo exige entrar en él.
4. Su propia clave de los agentes ([AGENTES.md](AGENTES.md)). Se guarda en los secretos del entorno de
   los agentes, con la dirección de ese panel, y nunca se envía por un chat.
5. La conexión con Cloudflare (Ajustes → Cloudflare). Hace falta para volver con lo recibido allí: sin
   ella, `pasar` no empieza. Lleva una clave propia, nunca la del servidor actual, con permiso solo de
   DNS y solo en las zonas que cambia el traslado: si ese servidor falla, no se pierde el control de los
   demás dominios. La crea el titular de la cuenta, no se envía por un chat y se retira en Cloudflare
   cuando el correo vuelve o el traslado se da por definitivo.

En el servidor actual quedan los buzones de antes, parados. Las órdenes de `mailway` que los
arrancarían (`update`, `reiniciar`…) se niegan y dicen en qué servidor está el correo (desde Mailway
#258).

**Volver con `volver correo`** recupera también la cola de salida de aquel momento: un mensaje que ya
salió desde el servidor nuevo puede llegar dos veces. Haciendo el traslado en sentido contrario no pasa.

## 4. El servidor entero

El servidor nuevo tiene que estar vacío: `restaurar.sh` lo instala todo.

```bash
# En el nuevo, días antes: baja la última copia y construye Skyway, sin arrancar nada
curl -fsSLO https://raw.githubusercontent.com/NkrowOne/Skyway/main/scripts/copias/restaurar.sh
sudo bash restaurar.sh --preparar

# El día del cambio, en el actual: lo detiene todo y hace la copia final. Con un despliegue
# en curso no empieza: hay que esperar a que termine
sudo skyway mudanza cerrar-servidor

# Y en el nuevo: baja lo que haya cambiado, cambia las direcciones y arranca
sudo bash restaurar.sh --ipv6 2001:db8::20      # o «--ipv6 ninguna»
```

Después:

1. Apagar el servidor anterior en el panel de su proveedor. No se elimina hasta pasados unos días.
2. Entrar en el panel nuevo y pulsar **Activar este servidor**. Skyway arranca en espera: enseña el panel y sirve las
   webs, pero no cobra, no renueva ni escribe a nadie hasta que una persona lo activa
   ([FUNCIONALIDAD.md](FUNCIONALIDAD.md), §9.3).
3. `sudo skyway copias activar`.
4. Lo que indique la restauración como pendiente: DNS inverso, dominios de otros proveedores y los
   servicios que no admiten la IP nueva. La restauración pregunta a cada uno (Stripe, Dondominio,
   Cloudflare, GitHub, Telegram, la IA y el correo) y compara con lo que funcionaba en el servidor
   anterior; `sudo skyway mudanza conexiones` lo repite.

**Volver:** se apaga el nuevo, se enciende el anterior y allí
`sudo skyway mudanza reabrir-servidor --desde <IP del nuevo>`. Con todo cerrado, al encenderse no
arranca nada hasta esa orden. Vuelve con los datos del cierre y en espera: también aquí hay que entrar
en el panel y pulsar **Activar este servidor**.

Si el servidor actual ya no responde, no hay cierre: `sudo bash restaurar.sh` con la última copia
([COPIAS.md](COPIAS.md), §4).

## 5. Si algo falla

| Qué pasa | Cómo queda |
|---|---|
| Se corta `pasar` antes de la copia final | El servidor actual vuelve a arrancar la pieza |
| No se llega al almacenamiento de las copias | Igual, al cabo de un minuto; si falla con la copia ya empezada, restic insiste hasta 15 minutos |
| La pieza no arranca en el nuevo, o no responde igual | El nuevo la detiene y avisa; el actual la vuelve a arrancar |
| Se corta `recibir` con Ctrl-C | Igual |
| El nuevo desaparece con la copia ya entregada | Nada arranca en ninguno hasta que una persona lo decide: `parar` en el nuevo y `volver` en el actual |
| Se pierde la conexión con el terminal del actual | Antes de la copia final, vuelve a arrancar; después, termina (`/var/lib/skyway-copias/mudanza.log`) |
| Se va la luz en el actual durante la copia final | Al volver, la pieza sigue detenida, sin arrancar en ninguno: `volver` la arranca en el actual |
| Cloudflare rechaza una dirección | La pieza queda en el nuevo y la orden lo dice: `sudo skyway mudanza dns <pieza>` repite solo ese paso |
| El nuevo no recibe el aviso final, con las direcciones ya cambiadas | Allí, `sudo skyway mudanza confirmar <pieza>` |
| Se corta `cerrar-servidor` | El servidor se vuelve a abrir, en espera: una persona pulsa **Activar este servidor** en su panel. Si se va la luz, antes hay que abrirlo: `sudo skyway mudanza reabrir-servidor` |

La regla es una: **la pieza nunca está en marcha en los dos sitios.** Ante la duda queda detenida y se
dice qué hacer.

`sudo skyway mudanza estado` enseña los traslados de cada servidor.

## 6. Repartir la carga

El orden recomendado, de menos a más molestia ([MULTISERVIDOR.md](MULTISERVIDOR.md)):

1. **El correo.** Separa el riesgo de un bloqueo de la IP y no cambia nada para los clientes.
2. **Proyectos propios**, que no están en ninguna cuenta de cliente.
3. **Webs nuevas**, dadas de alta directamente en el segundo Skyway.

Las webs de clientes que ya funcionan no se mueven sueltas: solo con el servidor entero.

Dos proyectos propios se quedan siempre en el Skyway principal, porque los agentes trabajan con su
clave y solo llegan a lo que tiene él: **la web de Nubimio** (los vídeos de redes) y **«Maquetas»**
(las webs de muestra). El panel de Nubimio también lee solo las visitas y la analítica del principal:
las de una web trasladada dejan de verse en él. La orden lo avisa antes de empezar.

Un solo Skyway lleva el negocio. El segundo no tiene cuentas de clientes, ni claves de cobro, ni
factura.

## 7. Qué viaja y dónde está

Todo va en la copia, cifrado con la contraseña de las copias. En ningún momento hay que escribir una
clave de la aplicación.

| Qué | Dónde vive | Con un proyecto | Con el correo | Todo |
|---|---|---|---|---|
| Variables de las webs y de las bases | `skyway.db` | Las suyas | — | Sí |
| Bases y archivos | volúmenes de Docker | Los suyos | — | Sí |
| Contenido de las webs subidas a Skyway | `sites/` del panel | El suyo | — | Sí |
| Claves con las que se cifra lo anterior | `*.key` del panel | Se vuelven a cifrar con las del nuevo | — | Sí |
| Token de GitHub, de Cloudflare y correo de avisos | `skyway.db` | Si el nuevo no los tiene | — | Sí |
| `SKYWAY_DOMAIN`, `LETSENCRYPT_EMAIL` | `.env` de Skyway | No: cada servidor, el suyo | No | Sí |
| `MAIL_HOSTNAME`, `MAILWAY_SECRET`, `STALWART_ADMIN_PASSWORD`, `ROUNDCUBE_DES_KEY`, `MAILWAY_*_TOKEN` | `deploy/.env` de Mailway | — | Sí | Sí |
| `MAILWAY_PUBLIC_IP` | `deploy/.env` de Mailway | — | La del nuevo | La del nuevo |
| Buzones, contraseñas y claves DKIM | volúmenes de Mailway | — | Sí | Sí |
| Certificados | `acme.json` de Traefik | Los suyos | Los suyos | Sí |
| Clientes, facturas, contratos, consumo y ficha de las reseñas de Google | `skyway.db` | No | No | Sí |
| Destino y contraseña de las copias | `/etc/skyway-copias` | **No van en ninguna copia**: las guarda el propietario | | |

## 8. Por dentro

- `scripts/copias/mudanza.sh`: las órdenes y el protocolo. `mudanza-correo.sh`: lo propio del correo.
  `mudanza-servidor.sh`: el servidor entero. Se cargan desde `copias.sh`.
- `server/src/tools/mudanza.ts`: lo que necesitan de Skyway (nombres, DNS, exportar e importar un
  proyecto, abrir y cerrar, puertos del correo). `trasladoproyecto.ts`, `dnsservidor.ts`,
  `trasladocertificados.ts`, `puertoscorreo.ts` y `enotroservidor.ts`.
- **Avisos entre servidores:** instantáneas vacías de restic con la etiqueta `skyway-mudanza`, la
  pieza, el intento y la fase. No llevan datos, no aparecen entre las copias y se retiran al terminar.
  Fases: `espera`, `pedido`, `preparado`, `copia`, `listo` y `hecho`; `rechazo`, `fallo`, `cancelado`
  y `retirado` si no sale bien. Quien espera mira la fase más avanzada del intento, no la hora: los
  relojes de los dos servidores pueden diferir.
- **La marca de «en otro servidor»** (`mudanza.proyecto.<id>` en Ajustes) impide desplegar o arrancar
  el proyecto donde ya no está, también con un commit nuevo o desde la API.
- **Pruebas:** `sudo bash scripts/copias/prueba-mudanza.sh` (un proyecto) y
  `sudo bash scripts/copias/prueba-mudanza-correo.sh --mailway <carpeta>` (el correo y el servidor
  entero) montan dos servidores completos en contenedores (`prueba-dos-servidores.sh`), hacen los
  traslados y los cortan en cada paso. Cada una se puede pasar por partes: su cabecera las nombra.
  `bash scripts/copias/prueba-mudanza-avisos.sh` comprueba en segundos los avisos entre los dos
  servidores: de otro intento, repetidos, atrasados o de otra pieza. La CI
  (`.github/workflows/mudanza.yml`) ejecuta esta y la primera en los cambios de estos ficheros, y la
  del correo y el servidor entero cada semana y a mano.
