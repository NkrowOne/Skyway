# Copias externas (S3 o Google Drive)

Copia de seguridad cifrada de **todo el servidor** fuera de él, cada noche:
el panel de Skyway, todos sus proyectos y webs, y Mailway. Se restaura todo o
solo una parte, de cualquier fecha guardada, aunque Skyway o Mailway no
arranquen. Y se puede descargar un **kit** (un ZIP) para guardar en local y
abrirlo con la contraseña.

Las copias de la pestaña Backups de un servicio y las del panel (Ajustes →
Copias de seguridad) siguen existiendo, pero viven en el mismo disco que los
datos: protegen de un error, no de perder el servidor. Las externas sí.

Destino: la guía recomienda
[Backblaze B2](https://www.backblaze.com/cloud-storage) (en Europa, sin coste
por descargar en la práctica y con una configuración que `configurar` hace
casi entera, §1.1). Vale igual cualquier almacenamiento compatible con S3 y
con bloqueo de objetos (Object Lock), como Cubbit, Wasabi, Hetzner Object
Storage, Amazon S3 o un MinIO propio (§1.2).

## Índice

1. [Puesta en marcha](#1-puesta-en-marcha) (desde el panel, §1.0)
2. [Qué se copia y cómo](#2-qué-se-copia-y-cómo)
3. [Restaurar](#3-restaurar)
4. [Servidor nuevo: restaurar.sh](#4-servidor-nuevo-restaurarsh)
5. [El kit para guardar en local](#5-el-kit-para-guardar-en-local)
6. [El panel: Ajustes → Copias externas](#6-el-panel-ajustes--copias-externas)
7. [Versiones y compatibilidad](#7-versiones-y-compatibilidad)
8. [Retención, espacio y comprobaciones](#8-retención-espacio-y-comprobaciones)
9. [Seguridad y bloqueo de objetos](#9-seguridad-y-bloqueo-de-objetos)
10. [Configuración](#10-configuración)
11. [Problemas frecuentes](#11-problemas-frecuentes)
12. [Para desarrollar](#12-para-desarrollar)

## 1. Puesta en marcha

### 1.0 Desde el panel (recomendado)

El destino y sus claves se escriben en **Ajustes → Copias externas**, nunca en
un chat ni en un fichero que se pasa a mano. Hace falta sesión de
administrador en el navegador (un token `sky_` no puede).

1. El servidor tiene que estar preparado para recibirlas. Lo deja así cada
   `skyway update` (con `sudo`), o una sola vez `sudo skyway copias preparar`.
   Sin eso, la pantalla lo explica y no deja enviar nada.
2. Elige el destino: **Google Drive** (§1.6), **Backblaze B2** (§1.1, con la
   clave maestra) u **otro S3 compatible** (§1.2), y escribe sus claves.
3. La primera vez, el navegador genera la **contraseña de las copias** y la
   enseña una sola vez: guárdala en tu gestor de contraseñas antes de enviar
   (la pantalla lo pide). Sin ella las copias no se pueden leer y nadie puede
   recuperarla. Ya guardada, no cambia nunca: cambiarla dejaría ilegibles las
   copias que ya hay.
4. Comprueba la **huella de la clave del servidor**. La pantalla la enseña y
   pide confirmar que es la misma que da `sudo skyway copias huella` en el
   servidor (también la imprimen `preparar` y `estado`). Si no coincide,
   alguien ha cambiado la clave pública en el volumen del panel: no envíes
   nada.
5. «Guardar». El servidor hace lo mismo que `configurar` (§1.3) sin preguntas,
   con las opciones seguras (crear el bucket con bloqueo de 30 días y borrar lo
   retirado a los 31), prueba de verdad a escribir y deja activada la copia
   diaria. La pantalla enseña el resultado.

Cómo viajan las claves: el servidor guarda una clave privada RSA de 4096 bits
(`/etc/skyway-copias/panel.key`, solo root) y deja la pública en la carpeta
del panel (`copias/clave-publica.pem`). El panel cifra cada secreto con ella
(RSA-OAEP con SHA-256, en bloques) en el momento de recibirlo y deja la
petición en `copias/peticiones/`; solo `copias.sh` (root) la descifra. En el
volumen del panel nunca queda un secreto en claro, el panel no lo devuelve y
la auditoría solo apunta el proveedor, el bucket y la carpeta. Una petición
de configuración con más de una hora sin atender no se aplica.

En la misma pantalla, «Ajustes» cambia la hora, la retención y el vigilante
externo (§1.4), que también se guarda cifrado.

En el servidor donde corre Skyway, con `sudo`. Hace falta `jq`, `git` y `curl`
(y `zip` o `python3` para el kit); restic y la CLI de AWS corren en
contenedores con versión exacta.

### 1.1 Backblaze B2 (recomendado)

Con Backblaze B2, `configurar` lo prepara casi todo con la clave maestra de tu
cuenta: el bucket con bloqueo de objetos, la regla que borra las versiones
antiguas y la clave del servidor, ya limitada. Solo hay que crear la cuenta y
la clave maestra.

1. Crea una cuenta en [Backblaze](https://www.backblaze.com/cloud-storage) y
   elige la región **EU Central** (Ámsterdam) al registrarte. La región se
   fija al crear la cuenta y no se puede cambiar después: con una cuenta de la
   región de EE. UU. hay que crear otra para almacenar las copias en la UE.
2. En «Billing», añade una tarjeta de pago si vas a superar los 10 GB
   gratuitos.
3. En la web de Backblaze, abre «Application Keys» y pulsa «Generate New
   Master Application Key». Se muestran el `keyID` y la `applicationKey`
   **una sola vez**. Si la cuenta ya tenía una clave maestra, generar otra
   anula la anterior (las claves normales siguen valiendo).
4. Ejecuta `sudo skyway copias configurar` (§1.3), elige la opción 1 e
   introduce el `keyID` y la `applicationKey`.

`configurar` usa la clave maestra solo durante la configuración, a través de la
API nativa de Backblaze, y **no la guarda en el servidor**. Guárdala en tu
gestor de contraseñas, nunca en el servidor: volverá a hacer falta para
`recuperar-bucket` (§9) y si repites `configurar`.

Con ella, `configurar`:

- lee el endpoint y la región S3 de la cuenta (por ejemplo,
  `https://s3.eu-central-003.backblazeb2.com` y `eu-central-003`) y avisa si
  la cuenta no está en una región de la UE;
- pide el nombre del bucket (por defecto, `skyway-copias-` más un sufijo
  aleatorio; los nombres son únicos en todo Backblaze) y la carpeta dentro del
  bucket (una por servidor);
- crea el bucket si no existe: privado y con bloqueo de objetos;
- fija la retención por defecto en **30 días, modo GOVERNANCE** si el bucket no
  tiene ninguna;
- añade una regla de ciclo de vida para la carpeta del servidor que borra las
  versiones ocultas (antiguas o borradas) **31 días** después de ocultarse. La
  API S3 de Backblaze no admite reglas de ciclo de vida, por eso `configurar`
  usa la API nativa; sin la regla, lo borrado se conservaría, y se
  facturaría, para siempre;
- crea la clave del servidor, `skyway-copias-<servidor>`, limitada a ese
  bucket y **sin** `bypassGovernance` ni permisos para gestionar claves o
  buckets. Las claves que se crean desde la web de Backblaze pueden incluir
  `bypassGovernance`, y con él quien entrara en el servidor podría borrar
  copias bloqueadas (§9).

Después siguen los pasos comunes de §1.3: contraseña, repositorio, prueba real
de escritura y datos de recuperación.

Si repites `configurar` con Backblaze, reutiliza el bucket y crea una clave de
servidor nueva. La anterior sigue activa: la orden lo recuerda y conviene
borrarla en «Application Keys» si ya no se usa.

**Coste** (aproximado, a octubre de 2026; la tarifa vigente está en
[la web de Backblaze](https://www.backblaze.com/cloud-storage/pricing)): unos
6,95 USD por TB al mes, con los primeros 10 GB gratis. Las descargas son
gratuitas hasta 3 veces el promedio mensual de datos almacenados. Lo que
descargan las copias (la comprobación mensual del 5 % de los datos, la
restauración de prueba mensual de la base del panel, con la lectura de los
volcados de los proyectos, los kits y las restauraciones) queda lejos de ese límite, de modo que en la práctica las
descargas no tienen coste. Por ejemplo, 200 GB de copias suponen unos 1,40 USD
al mes.

### 1.2 Otro S3 compatible

Con cualquier otro proveedor de S3 (Cubbit, Amazon S3, Wasabi…), el bucket y la
clave se preparan a mano en su consola y `configurar` (opción 2) los
comprueba:

1. Crea un bucket con **Object Lock** activado. Solo se puede activar al
   crearlo. Retención por defecto: **30 días, modo GOVERNANCE**; si falta,
   `configurar` ofrece fijarla. (Si lo prefieres, `configurar` también crea el
   bucket por ti con la clave de administración; la de diario no puede.)
2. Añade una regla de ciclo de vida que borre las versiones antiguas a los
   **31 días**; sin ella, lo que se retira ocupa espacio para siempre (§8).
   `configurar` ofrece crearla si falta.
3. Crea una clave de acceso (en Cubbit, una *service account*) solo para este
   servidor, con permiso de leer, escribir, listar y borrar objetos del
   bucket, pero **sin** `s3:BypassGovernanceRetention` ni permisos sobre la
   configuración del bucket. Así, quien entrara en el servidor no podría
   borrar las copias (§9).
4. Toma el endpoint y la región de la consola del proveedor. Por ejemplo:
   - Cubbit: `https://s3.cubbit.eu` y `eu-west-1`.
   - Amazon S3 en España: `https://s3.eu-south-2.amazonaws.com` y
     `eu-south-2`.

### 1.3 Configurar y activar

```bash
sudo skyway copias configurar          # destino, clave, contraseña; comprueba el bucket y lo prueba
sudo skyway copias activar             # copia diaria a las 03:30 (o --hora HH:MM)
sudo skyway copias copia               # la primera, ahora (sube todo; las siguientes, solo lo nuevo)
```

`configurar` empieza con un menú:

```
1  Backblaze B2 (recomendado): lo prepara todo con la clave maestra de tu cuenta
2  Otro S3 compatible (Cubbit, Amazon S3…)
```

- **Backblaze B2:** pide la clave maestra de la cuenta y prepara el bucket,
  sus reglas y la clave del servidor (§1.1).
- **Otro S3:** pide endpoint, región, bucket, carpeta (una por servidor; por
  defecto, su nombre) y la clave; comprueba el bucket: si no existe, ofrece
  crearlo con bloqueo de objetos; si el bloqueo no tiene retención por
  defecto, ofrece fijar 30 días; si no hay regla de ciclo de vida, ofrece
  borrar las versiones antiguas a los 31 días (para no llenar el espacio, §8).

En los dos casos, a continuación:

- genera la contraseña de las copias (o la escribes tú, mínimo 16
  caracteres);
- inicia el repositorio y **prueba de verdad** a escribir y a retirar una
  instantánea: si el proveedor o la clave fallan, se sabe en ese momento y no
  a las tres de la mañana;
- muestra los **datos de recuperación**.

> **Guarda los datos de recuperación fuera del servidor** (en tu gestor de
> contraseñas). Sin la contraseña, las copias no se pueden leer: nadie puede
> recuperarla. Se vuelven a ver con `sudo skyway copias datos-recuperacion`.
> Con Backblaze, guarda también la clave maestra (§1.1): no forma parte de
> esos datos ni se conserva en el servidor.

`activar` instala un temporizador de systemd (`skyway-copias.timer`, con hasta
10 minutos de margen aleatorio y que recupera la ejecución perdida si el
servidor estaba apagado) y la unidad que atiende las peticiones del panel
(`skyway-copias-peticiones.path`), además de la que reanuda los servicios si el
servidor se apagó a mitad de una copia (`skyway-copias-arranque`, §2.3).
`desactivar` los retira; las copias del bucket se conservan.

### 1.4 Avisos

- Si una copia falla o queda incompleta, se avisa por los canales de Ajustes
  → Canal de avisos, y el panel muestra el fallo.
- El panel avisa además si la última copia correcta tiene **más de 26 horas**
  (alerta `copias_externas_atrasadas`): cubre el caso de que el temporizador
  deje de funcionar sin decir nada.
- **Vigilante externo** (recomendado): un servicio como
  [healthchecks.io](https://healthchecks.io) avisa si no recibe noticias en
  26 horas, aunque el servidor entero haya caído. Pon su URL en
  `AVISO_URL=` de `/etc/skyway-copias/config`: cada copia correcta la llama y
  una fallida llama a `<URL>/fail`.

### 1.5 Antes de cada actualización

`skyway update` (también la automática) hace una copia del panel de Skyway
(alcance `skyway`) justo antes de aplicar una versión nueva, y `mailway update`
una del correo (alcance `correo`). Si la versión nueva estropeara algo, se
vuelve a ese momento con `restaurar skyway` o `restaurar correo`. Si esa copia
falla, la actualización nocturna sigue (la copia de esa noche existe) y a mano
se pregunta.

### 1.6 Google Drive (para empezar)

Sirve una cuenta de Google con espacio libre (por ejemplo, Google One). Es la
opción más barata si ya se paga ese espacio, pero **no tiene bloqueo de
objetos**: el token que guarda el servidor puede borrar lo que ha subido, y
por la API se puede borrar sin pasar por la papelera. Google no ofrece un
permiso de solo escritura, así que la protección es el **archivo de Drive**
(abajo): una copia que hace la cuenta de Google, fuera del alcance del
servidor. Sin él, quien entrara en el servidor podría borrar todas las
copias. Para el bloqueo de verdad, el destino es un S3 con bloqueo de objetos
(§1.1).

1. **Cliente de Google propio (obligatorio).** En https://console.cloud.google.com
   (sirve el proyecto de Skyway Connect), habilita la **Google Drive API**,
   pon la pantalla de consentimiento **en producción** (en «Prueba», el acceso
   caduca a los 7 días; publicada y sin verificar funciona, con el aviso de
   «app no verificada»: `drive.file` no es un permiso sensible) y crea un **ID
   de cliente de OAuth** de tipo **App de escritorio**. No sirve el cliente
   compartido de rclone: Google lo frena («límite de frecuencia de inicio de
   sesión») y deja de funcionar durante 2026 (https://rclone.org/drive/).
   **Tiene que ser el definitivo:** con `drive.file`, las copias solo las ve
   el cliente que las creó; si se cambia después, el servidor deja de ver las
   anteriores.
2. Escribe el ID y el secreto en el panel. El panel enseña la orden de rclone
   con ellos y el permiso `drive.file` (la configuración en base64, sin
   relleno). En Windows, en PowerShell:

   ```powershell
   winget install Rclone.Rclone
   $c = '{"scope":"drive.file","client_id":"TU_ID","client_secret":"TU_SECRETO"}'
   rclone authorize "drive" ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($c)).TrimEnd('='))
   ```

3. Acepta en el navegador con la cuenta de Google de las copias y pega en el
   panel el texto que muestra (empieza por `{`). El servidor solo verá los
   ficheros que creen las copias, nunca el resto de la unidad.

Las copias van a la carpeta `skyway-copias/<servidor>` de la unidad (o la que
indiques). restic usa rclone (`rclone/rclone`, versión exacta en
`IMAGEN_RCLONE`) con la configuración en `/etc/skyway-copias/rclone/`
(solo root). `recuperar-bucket` no existe en Drive: lo borrado se recupera
desde su papelera. Los datos de recuperación llevan `DESTINO=drive`,
`DRIVE_CARPETA`, `RCLONE_CONF` (la configuración en base64, con el token) y la
contraseña; `restaurar.sh` los acepta igual que los de un S3.

**Archivo de Drive (obligatorio con Drive).** `scripts/copias/drive-archivo.gs`
es un script de Google Apps Script que corre en la cuenta de Google, no en el
servidor. Cada hora copia a `skyway-copias-archivo` lo que falte del
repositorio de `skyway-copias`. Esas copias las crea el script, no la
aplicación del servidor: con el permiso `drive.file`, el token del servidor no
las ve ni las puede borrar. El script solo tiene Drive en lectura y escritura
en lo que crea él (`drive.readonly` y `drive.file`, en
`drive-archivo.appsscript.json`): no puede cambiar ni borrar nada más.

- **Rotación (plazo máximo, RGPD art. 5.1.e).** El archivo va por
  rotaciones: cada 30 días (`ROTAR_CADA_DIAS`) empieza una carpeta nueva con el
  repositorio entero. Cuando está completa (los mismos ficheros y tamaños que
  el origen), se borra de forma definitiva, sin papelera, la anterior. Siempre
  queda al menos una rotación completa. Con la retención por defecto del
  servidor (unos 6 meses), un dato borrado no pasa de unos **7 meses** en el
  archivo, el plazo que fija Legal (210 días).
- **Reglas del borrado (Ciberseguridad).** Solo borra carpetas que creó él,
  por su ID guardado en el manifiesto (propiedades del script), y solo si
  siguen dentro del archivo; nunca por nombre. No borra si la rotación nueva
  no tiene instantáneas o tiene menos de la mitad de los datos de la anterior
  (alguien puede haber vaciado las copias del servidor): avisa. El primer
  borrado lo autoriza quien guarda las copias poniendo `BORRADO_AUTORIZADO =
  true`; hasta entonces avisa y no borra. Cada rotación y cada borrado quedan
  en el registro (fecha, IDs y número de ficheros, sin nombres): «verRegistro».
- **Avisos.** Si en tres días no llega ninguna copia nueva, o hay algo que
  borrar sin autorización, avisa por correo a la cuenta que lo ejecuta y a
  `AVISAR_TAMBIEN` (el buzón de Programación). Google avisa si el script
  falla. El panel avisa además por Ajustes → Canal de avisos si las copias se atrasan.
- **Prueba antes de usarlo.** Crea a mano una carpeta `prueba-copias` con
  algún fichero, pon `ORIGEN = 'prueba-copias'`, `ARCHIVO =
  'prueba-archivo'` y `ROTAR_CADA_DIAS = 0`, y ejecuta `archivarCopias` dos
  veces: la segunda crea otra rotación y avisa de que hay una para borrar.
  Después borra las propiedades del script (Configuración del proyecto →
  Propiedades), vuelve a los valores reales y sigue con `instalar`. Las
  pruebas del servidor lo ejecutan con un Drive simulado
  (`server/test/drive-archivo.test.ts`).

1. Con la cuenta de Google de las copias, abre https://script.google.com →
   «Nuevo proyecto» y pega `drive-archivo.gs`.
2. En Configuración del proyecto, marca «Mostrar el archivo de manifiesto
   appsscript.json» y pega en él `drive-archivo.appsscript.json`.
3. Si en el panel pusiste otra carpeta, cambia `ORIGEN`. Pon en
   `AVISAR_TAMBIEN` el correo de Programación.
4. Haz la prueba de arriba y ejecuta `instalar`. Queda programado cada hora.

Para restaurar desde el archivo (si las copias de `skyway-copias` se han
borrado): autoriza rclone con permiso completo,
`rclone authorize "drive"`, y usa esa autorización con
`DRIVE_CARPETA=skyway-copias-archivo/<rotación>/<servidor>` (la última
rotación completa, «verRegistro») en los datos de recuperación
de `restaurar.sh` (§4). El permiso `drive.file` no basta, porque el archivo no
lo ha creado rclone.

## 2. Qué se copia y cómo

Cada elemento es una **instantánea de restic** con su ruta y sus etiquetas,
cifrada y deduplicada: cada noche solo se sube lo que ha cambiado. Una
**ejecución** (`AAAAMMDD-HHMMSS`, hora UTC) agrupa los elementos de una copia;
su **manifiesto**, lo último que se sube, dice qué versión había de cada cosa
y qué instantánea es cada elemento.

| Elemento | Ruta en la copia | Qué es |
| --- | --- | --- |
| Configuración | `/elementos/config` | `.env` y `docker-compose.override.yml` de Skyway, `deploy/.env` de Mailway y los demás ficheros con estado que declara su inventario (`ficheros`), estado de git y parche con los cambios locales de cada repositorio, configuración de las copias (sin secretos) y datos del servidor |
| Código | `/elementos/codigo` | `git bundle` de Skyway y de Mailway en su commit, y `scripts/copias/` suelto (es lo que restaura esa copia, §7) |
| Volúmenes | `/volumenes/<nombre>` | **Todos** los volúmenes de Docker: los datos del panel (`skyway.db`, sin `builds/`, `copias/` ni `exportaciones/`, que caducan a los 7 días y no deben sobrevivir a una supresión), los certificados de Traefik (`acme.json`), los de cada servicio (bases, subidas, rutas persistentes, pilas como WordPress o n8n), los de Mailway y cualquier otro |
| Volumen `medicion` | `/volumenes/<nombre>` | Analítica completa de las webs: solo `medicion.db`. `recorridos.db` queda **fuera**: al restaurar volverían los recorridos de quien retiró su permiso ([ANALITICA.md](ANALITICA.md)). Por lo mismo, al arrancar con una copia restaurada se dan por retirados todos los permisos. `zonas.bin` y `estado.json` se rehacen |
| Volcados | `/volcados/<svc_id>/volcado.sql.gz` | Volcado SQL de cada base PostgreSQL, MySQL o MongoDB en marcha (las mismas órdenes que la copia de su pestaña Backups) |
| Imágenes | `/imagenes/<svc_id>/imagen.tar` | La imagen que corre en cada servicio de repositorio: al restaurar se vuelve a ella **sin GitHub** y sin compilar |
| Código de las webs | `/repositorios/<propietario>/<repositorio>.bundle` | El repositorio entero de cada web (ramas, etiquetas e historia), y los añadidos en el panel. Solo en la copia diaria (§2.4) |
| Manifiesto | `/elementos/manifiesto/manifiesto.json` | Versiones, inventario de Skyway y de Mailway, y cada elemento con su instantánea |

### 2.1 Coherencia: dos pasadas

Un volumen en uso no se puede copiar «en caliente» sin riesgo: una base de
datos cambia mientras se lee. Cada volumen se copia en dos pasadas:

1. **En caliente**, con todo en marcha: sube casi todo.
2. Con sus contenedores **en pausa** (el motor de correo, **parado** para que
   RocksDB cierre limpio), otra pasada que solo lee lo que ha cambiado desde
   la primera. Dura segundos.

El resultado es el de un corte de luz en ese instante, del que cualquier base
de datos (PostgreSQL, MySQL, SQLite, Redis, RocksDB) sabe recuperarse. Si la
segunda pasada tarda más de `PAUSA_MAXIMA` (15 minutos), se corta, los
servicios se reanudan y queda la primera con un aviso. Ningún contenedor se
queda en pausa ni parado aunque la copia falle o se interrumpa. Mientras el
motor de correo está parado, el panel de Mailway pasa a modo mantenimiento
para que su vigilante no lo tome por una caída.

La pausa congela el grupo de control del contenedor (`suspender`, en
`reanudar.sh`), sin pasar por `docker pause`, que solo se usa si el núcleo no lo
permite. Con `docker pause`, al reanudar, Docker da por mala la salud del
contenedor hasta la siguiente comprobación, y Traefik deja de enviarle visitas:
0,4 s de pausa eran entre 15 y 30 s de errores 503 (medido el 23-12-2026). Por
eso, durante la pausa, `docker ps` no muestra el contenedor como pausado.

### 2.2 Lo nuevo entra solo

- **Skyway** dice qué tiene cada proyecto con su herramienta interna
  (`tools/copias.ts inventario`): los volúmenes salen de `serviceVolumeNames`,
  la misma lista que mide el disco y que borra el borrado del servicio.
- **Mailway** declara lo suyo en `deploy/copias.sh` (volumen, papel y cómo
  copiarlo). Su CI (`deploy/prueba-copias.sh`) falla si un volumen de sus
  compose no tiene regla.
- Cualquier volumen que nadie declara se copia igualmente (consistencia por
  pausa) y la copia avisa: «Volumen sin regla copiado». Solo se excluyen la
  caché de restic, la de BuildKit, los volúmenes anónimos y los de
  `EXCLUIR=`.
- Si el panel de Skyway no responde, la copia se hace igual con lo que se ve
  en Docker (etiquetas `skyway.project`/`skyway.service`), sin nombres ni
  volcados, y lo avisa.

### 2.3 Copias de cada hora: Skyway y el correo

La copia diaria deja hasta un día sin cubrir. Con ella activada, el servidor
hace además dos copias a los 20 minutos de cada hora
(`skyway-copias-horaria.timer`), una detrás de otra y con resultados separados:

| Copia | Qué lleva | Pausa |
| --- | --- | --- |
| De Skyway (`horaria.sh`) | Clientes, facturas, documentos, claves de cifrado, certificados, configuración y código | Ninguna |
| Del correo (`horaria-correo.sh`, desde #376) | Buzones y su correo, webmail, Bulwark, panel de Mailway, configuración y código | Menos de un segundo; la duración sale en el resultado |

Las webs, sus bases y la analítica completa (`medicion`) siguen en la diaria.

En el servidor (22 y 23-12-2026): la de Skyway tarda 33 s y sube unos 26 MB; la
del correo, 1 min 12 s y 11 MB, con 0,4 s de pausa.

- **Skyway, sin pausas.** SQLite hace una copia coherente de la base con el panel
  en marcha (`copias.js base`); el resto se lee en caliente.
- **El correo, con una foto.** Se pausan a la vez los contenedores del correo, se
  deja aparte lo que hay en el disco y se reanudan; la subida viene después. Casi
  todo son ficheros que el motor no vuelve a cambiar, y basta un enlace a cada
  uno. Lo que sí cambia se copia: si pasara de 1 GB, la copia falla y lo dice, y el
  correo queda cubierto por la diaria. Las conexiones abiertas esperan ese
  momento; no se cortan.
- **Si una copia se corta con servicios en pausa** (también la diaria), se reanudan en
  cuanto acaba, incluso si el proceso muere de golpe: lo hace systemd con `skyway
  copias reanudar` (`reanudar.sh`) o, si no, la copia siguiente. En ese caso, o si uno
  no se puede reanudar, avisa por los canales del panel.
- **Si el servidor se apaga a mitad de una copia**, Docker no vuelve a arrancar lo que
  ella tenía parado (el motor de correo, en la diaria). Lo arranca al volver la unidad
  `skyway-copias-arranque`, que solo se ejecuta si quedó algo apuntado.
- **Se restauran igual:** `sudo skyway copias restaurar skyway` y `… correo` usan
  la más reciente, sea diaria o de cada hora. Las copias locales de las bases
  (`backups/`), que la de Skyway no lleva, se conservan en el servidor.
- **`restaurar todo` y `restaurar.sh` las unen a la completa** (§4.1).
- **Un kit** parte siempre de una copia completa o parcial de las otras: el de
  una copia de cada hora se rechaza.
- **Conservación:** las 24 últimas de cada una; el mantenimiento diario retira las
  demás.
- **No ocultan un fallo de la diaria:** su resultado va aparte en el panel. Si una
  falla tres horas seguidas, avisa por los canales del panel; si dejan de
  ejecutarse más de tres horas, avisa el panel.
- Si hay otra operación de copias en curso, se omiten. Una actualización o una
  copia pedida desde el panel esperan a que terminen.
- Copia inmediata: `sudo skyway copias horaria`. Para desactivarlas o volver a
  activarlas: `sudo skyway copias horaria off` y `… on`.

### 2.4 El código de las webs

La imagen de una web permite volver a ponerla en marcha, pero no cambiarla. Si se
pierde el repositorio o la cuenta de GitHub, hace falta el código: la copia diaria
guarda cada repositorio entero en un paquete de git (`git bundle`).

- **Qué entra:** los repositorios de GitHub con los que se despliegan los servicios y
  los que se añaden en Ajustes → Copias externas → «Otros repositorios» (código de la
  empresa que no despliega ningún servicio).
- **Con qué conexión:** solo la del operador (la aplicación de GitHub, el token del
  servidor o un conector que creó la administración). Lo que cuenta es quién la
  conectó, no de quién es el repositorio: si se descarga con la cuenta de GitHub que
  conectó un cliente, **no se guarda** y la copia lo anota como omitido, con el motivo
  (`skyway copias ver <copia>`).
- **Cómo:** el panel lo descarga dentro de su contenedor y lo entrega directamente a la
  copia (`tools/copias.ts repositorio`). La credencial no aparece en la orden, en el
  registro ni en el paquete, y el código no se queda en el servidor. Antes de descargar se
  comprueban el tamaño (2 GB como máximo) y que queden 5 GB libres.
- **Si uno falla,** la copia de los datos termina bien, con un aviso.
- **Un proyecto excluido** no guarda su código, y «retirar» lo borra también, salvo que
  el repositorio esté además en «Otros repositorios» (§8.1).
- **La copia final de un traslado** ([MUDANZA.md](MUDANZA.md)) no lo lleva: se hace con todo
  detenido y no puede esperar a GitHub. Está en la última copia diaria.

Para recuperar uno:

```bash
sudo skyway copias extraer /root/codigo --elemento /repositorios/NkrowOne/Nubimio
git clone /root/codigo/repositorios/NkrowOne/Nubimio.bundle nubimio
```

No cubre lo que GitHub guarda fuera de git: incidencias, peticiones de cambios, secretos
de Actions y ficheros grandes con LFS.

## 3. Restaurar

Todo con `sudo skyway copias restaurar …` (o el menú `sudo skyway copias`).
Por defecto, de la **última copia válida** que incluye lo pedido; si no,
`--ejecucion AAAAMMDD-HHMMSS` o `--fecha AAAA-MM-DD` (la última de ese día,
UTC). Sin `-y`, enseña la copia y pregunta antes de tocar nada.

```bash
sudo skyway copias lista                                   # copias disponibles
sudo skyway copias ver 20261013-033000                     # qué hay en una

sudo skyway copias restaurar proyecto web-acme             # un proyecto (sus volúmenes)
sudo skyway copias restaurar servicio web-acme/db          # un servicio
sudo skyway copias restaurar servicio web-acme/db --volcados   # una base desde su volcado SQL
sudo skyway copias restaurar correo                        # solo Mailway
sudo skyway copias restaurar skyway                        # solo el panel de Skyway
sudo skyway copias restaurar volumen <nombre>              # un volumen cualquiera
sudo skyway copias restaurar todo                          # todo (también en el mismo servidor)
sudo skyway copias extraer /root/recuperado --elemento /volumenes/skyway-web-acme-web-data
```

| Orden | Qué vuelve a la fecha de la copia | Qué no cambia |
| --- | --- | --- |
| `proyecto <x>` | Los volúmenes de sus servicios (bases y ficheros). Se paran sus contenedores, se restaura y se vuelven a arrancar | El panel (variables, dominios…) y los demás proyectos |
| `servicio <x>` | Igual, solo ese servicio (`proyecto/servicio`, nombre o id) | Lo demás |
| `--volcados` | Las bases con volcado se vacían y se cargan desde él (la imagen crea una base nueva con las credenciales del servicio); las aplicaciones siguen paradas hasta que termina. Sirve para pasar a una versión más nueva del motor | — |
| `correo` | Buzones y su correo, alias, dominios con sus claves DKIM, webmail, Bulwark, el panel de Mailway, su `deploy/.env` (el anterior se guarda como `.env.antes-de-restaurar-<fecha>`) y los demás ficheros con estado que declara Mailway, con su fecha y sus permisos | Skyway y sus proyectos |
| `skyway` | Proyectos, servicios, variables, usuarios y ajustes del panel (`skyway.db`); con `--con-config`, también su `.env` | Los datos de las webs y bases. Tampoco la IP de este servidor, ni si está en espera. Si el token de Mailway de la copia ya no vale, se vuelve a emparejar |
| `volumen <x>` | Ese volumen, exactamente como estaba (lo que sobra se borra) | Lo demás |
| `todo` | Todo lo anterior y el código de Skyway y Mailway en su commit. De la última completa, unida a las de cada hora posteriores (§4.1) | — |
| `extraer <carpeta>` | Nada: deja los ficheros en la carpeta para sacar lo que haga falta (una factura, una foto) | Todo |

Una copia hecha antes de #349 lleva todos los ficheros de Mailway, pero
al restaurarla en un servidor nuevo solo vuelve el `deploy/.env`. Los demás, como el
registro antiguo del motor (`deploy/.registros-motor/`), se sacan con `skyway copias
extraer <carpeta> --elemento /elementos/config` y se dejan en su sitio con `cp -p`:
Mailway los elimina por su fecha.

Restaurar un proyecto que ya no existe en el panel no recrea sus servicios:
la copia lo dice y propone restaurar antes el panel de esa fecha.

**Supresiones de datos (RGPD).** Una supresión hecha después de la copia no
se deshace al restaurar (criterio de Legal). Cuando se restaura el panel
(`skyway`, `todo` o el volumen de datos del panel), antes de tocar nada se
reúnen las filas de la tabla `supresiones` de la base que hay ahora (si la
hay) y de la copia más reciente del panel, si es posterior a la que se
restaura. Ya restaurada la base, y antes de arrancar el panel, quedan en
`supresiones-tras-restaurar.json` en su carpeta de datos (solo root, `0600`),
solo con lo necesario para volver a aplicarlas: id, cuenta, deuda, vía y
fechas, sin contacto ni nombre. Los temporales se borran también si la
restauración se corta.
Al arrancar, Skyway las importa, las vuelve a aplicar sin repetir el
certificado y renombra el fichero (`importarSupresionesTrasRestaurar`). Las
lee `copias.js supresiones` con la imagen del panel, sin red y en solo
lectura. Si no se pueden reunir, la restauración sigue, lo avisa por los
canales del panel y hay que volver a aplicarlas a mano.

Si se restaura **solo Mailway** desde una copia anterior a una supresión, el
correo suprimido reaparece y Skyway no lo detecta: hay que borrar allí el
cliente a mano, con las supresiones hechas (tabla `supresiones`) delante.

## 4. Servidor nuevo: restaurar.sh

Para pasar a otro servidor mientras el actual funciona, entero o por piezas, ver
[MUDANZA.md](MUDANZA.md): se detiene antes de la última copia y no se pierde nada.

Con el servidor perdido, en uno nuevo (Ubuntu o Debian, con el DNS aún
apuntando al anterior o no, da igual):

```bash
curl -fsSLO https://raw.githubusercontent.com/NkrowOne/Skyway/main/scripts/copias/restaurar.sh
sudo bash restaurar.sh                       # pide los datos de recuperación
sudo bash restaurar.sh --datos datos.txt     # o los lee de un fichero (el formato de «datos-recuperacion»)
sudo bash restaurar.sh --kit kit-….zip       # o desde un kit (§5)
sudo bash restaurar.sh --ipv6 2001:db8::20   # cambia también los registros AAAA («--ipv6 ninguna» los elimina)
sudo bash restaurar.sh --preparar            # solo baja la copia y construye Skyway: no arranca nada
```

Cuando pregunta el endpoint, propone el de Backblaze B2 en la UE
(`https://s3.eu-central-003.backblazeb2.com`). Con un endpoint de Backblaze, la
región se toma del propio endpoint y no hace falta escribirla; con otro
proveedor, se pregunta.

`restaurar.sh` también va dentro de cada kit. Lo que hace:

1. Instala Docker (con su instalador oficial) y `jq`, `git` y `curl` si
   faltan, preguntando antes.
2. Se conecta con las copias, enseña las completas y restaura la elegida
   (por defecto, la última).
3. Saca de esa copia **su propio** `copias.sh` y le pasa el trabajo, que:
   - recupera el código de Skyway y Mailway del paquete de git de la copia,
     en su commit y en la misma carpeta, siguiendo otra vez la rama de GitHub;
   - repone los `.env` y los cambios locales;
   - crea todos los volúmenes con su nombre y sus etiquetas de Compose, y
     los restaura;
   - carga las imágenes de las webs;
   - arranca Skyway (`docker compose up -d --build`);
   - si la IP es otra, la cambia en Ajustes y en **todos los registros A de
     Cloudflare** que apuntaban a la anterior (los de Skyway y los del
     correo, si están en la cuenta conectada), enseñando antes la lista;
   - vuelve a desplegar todos los servicios: primero las bases, después las
     webs, que vuelven a su imagen de la copia (sin GitHub);
   - aplica Mailway con su `reaplicar` (`instalar.sh --actualizar`, con la IP
     nueva);
   - deja las copias configuradas y ofrece activar la copia diaria.

### 4.1 Con lo último de cada hora

Al restaurar la última copia completa, el panel de Skyway y el correo salen de
las copias parciales que se hicieron después, si las hay (`posteriores.sh`, desde
#376). Lo que se pierde es, como mucho, una hora de panel y de correo, y un día de las
bases y los ficheros de las webs.

- Cada parte vuelve con el código que tenía en su copia: si Skyway se actualizó
  después de la completa, el servidor nuevo queda en esa versión.
- Una web publicada después de la completa se construye de nuevo desde su
  repositorio. Si no se puede (GitHub no responde), vuelve la versión de la
  completa y se avisa.
- Un proyecto dado de alta después vuelve al panel y se despliega; sus datos, no. Uno
  eliminado después no vuelve.
- Una parcial de otra versión que no lleve su código (las de cada hora anteriores a
  #376) no se usa, y se dice.
- Si la completa es de una versión que no sabe unirlas, `restaurar.sh` usa las
  herramientas de la última copia de cada hora. Pasa cuando el servidor se actualiza
  entre una y otra. Si esa copia no las trae, prueba con las dos anteriores; si
  ninguna sirve, avisa y pregunta antes de restaurar solo la completa.
- Con `--ejecucion` o `--fecha` se restaura justo esa copia, sin unir nada.
  `--solo-completa` hace lo mismo con la última.

**El servidor anterior tiene que quedar apagado.** Si vuelve a arrancar, los dos
harían los cobros, las renovaciones y los correos. Dos protecciones, por si pasa
(`espera.sh`):

- En un servidor nuevo, Skyway arranca **en espera** si su versión lo permite, y una
  persona lo activa desde el panel. Repetir una restauración cortada conserva la
  marca.
- Un servidor en espera, o que ve que otro Skyway contesta ya en el nombre público
  de su panel, **no sube copias**: su base antigua pasaría a ser la más reciente. Las
  programadas se omiten, el panel dice desde cuándo y por qué, y no cuentan como un
  fallo. Las pedidas a mano no se hacen y lo dicen. Solo se admite
  `copia --motivo mudanza`. Al activar el servidor, vuelven sin otro paso.

### 4.2 Pendiente a mano si la IP ha cambiado

- **DNS inverso (PTR)** de la IP nueva con el nombre del servidor de correo
  (`MAIL_HOSTNAME`), en el panel del proveedor. El nombre del servidor de
  correo no cambia: los MX de los clientes siguen valiendo.
- Los dominios cuyo DNS no está en la cuenta de Cloudflare conectada:
  registro A a la IP nueva.
- Los registros AAAA (IPv6) que apuntaban al servidor anterior, si no se ha
  indicado `--ipv6`: sin esa opción, la restauración solo cambia los A y lo avisa.
- El puerto 25 de salida en el proveedor nuevo (`mailway comprobar`).

### 4.3 Por partes: repartir en dos servidores

Con el servidor actual en marcha, el correo o un proyecto se pasan con
`skyway mudanza` ([MUDANZA.md](MUDANZA.md)), que coordina los dos servidores y sabe
volver atrás. Lo de este apartado es para cuando **el otro servidor ya no existe** y
hay que volver antes con lo más urgente (`por-partes.sh`, desde #376):

```bash
sudo bash restaurar.sh --sin-correo     # Skyway, sus proyectos y sus webs, en un servidor vacío
sudo bash restaurar.sh --solo-correo    # preparar el correo en un servidor con su propio Skyway: queda parado
sudo bash restaurar.sh --solo-correo --arrancar   # el día del cambio, con el correo del otro servidor ya parado
```

- **No cambian el DNS ni activan las copias.** El otro servidor puede seguir en
  marcha con su parte: al terminar, la orden dice qué nombres hay que apuntar aquí.
  Los datos para leer las copias del otro servidor se guardan aparte
  (`/etc/skyway-copias-origen` y `/var/lib/skyway-copias-origen`) y se borran al
  acabar. Con `--solo-correo` se quedan hasta el día del cambio, y también si la orden
  falla: con ellos se leen todas las copias. Si al final no se hace el cambio, bórralos.
  Las copias propias de este servidor se configuran después, en su propia carpeta.
- **`--sin-correo`** deja en Skyway el servicio del panel de Mailway, detenido y sin
  despliegue automático. Skyway sigue gestionando el correo por la dirección
  pública de Mailway. Ajustes queda con la IP de este servidor.
- **`--solo-correo`** usa la última copia que lleve el correo, también la de cada
  hora. El instalador de Mailway da de alta su panel en el Skyway de este servidor, y
  el panel encuentra sus datos desde el primer arranque. No trae ningún otro
  proyecto.
- **El correo queda parado hasta el cambio.** Con el otro servidor en marcha, los
  mensajes que la copia lleve en la cola de salida se enviarían dos veces, y los
  nuevos se repartirían entre los dos. Por eso la primera vez se instala con el
  puerto 25 de salida cerrado, se comprueba que arranca y se detiene. El día del
  cambio: parar el correo en el otro servidor, hacer allí la última copia
  (`skyway copias copia --alcance correo --motivo mudanza`) y repetir aquí la orden
  con `--arrancar`. Si el otro servidor ya no existe, `--arrancar` desde el principio.
- **Si el servidor se reinicia mientras se prepara**, el cierre de la salida desaparece y
  el motor arranca con Docker: repite la orden enseguida, que lo vuelve a cerrar.
- **Dos Skyway para un Mailway.** El que gestiona los clientes y el del servidor del
  correo se conectan con Mailway a la vez. Para que el segundo no sustituya al
  primero, se da de alta con nombre propio, «Skyway (correo)»
  (`MAILWAY_EMPAREJADO_NOMBRE` en el `deploy/.env` de Mailway). Si la versión de
  Skyway de este servidor o la de Mailway de la copia aún no lo admiten, la orden se
  detiene y lo dice. Si el otro Skyway ya no existe, se añade `--forzar`.
- **Certificados** (`certificados.sh`): vienen de la última copia de Skyway los del
  servidor de correo, su webmail y su panel, para que al cambiar el DNS nadie vea uno
  no válido. Los webmail con el nombre de un cliente piden el suyo al apuntar aquí.
- Tras un corte se repite la misma orden.

## 5. El kit para guardar en local

Un ZIP con una copia concreta, para guardarla fuera del servidor y del S3
(en un disco, en tu ordenador): la regla 3-2-1.

- Desde el panel: Ajustes → Copias externas → «Preparar kit» y, cuando esté
  listo, «Descargar». Se borra del servidor a las 24 horas.
- Desde la terminal: `sudo skyway copias kit [todo|skyway|correo|proyecto <x>] [--ejecucion ID]`
  (queda en la carpeta del panel; la orden indica la ruta y el `scp` para
  bajarlo).

Contenido:

```
kit-<ejecución>-<alcance>/
  LEEME.txt                 qué es y cómo se abre
  descodificar.bat / .ps1   Windows: doble clic en el .bat
  descodificar.sh           macOS y Linux: bash descodificar.sh
  restaurar.sh              para montar un servidor nuevo desde el kit
  contenido.txt             fecha, proyectos y versiones (sin secretos)
  repositorio/              los datos, cifrados (un repositorio de restic)
  bin/                      restic para Linux, macOS y Windows
```

Al descodificar, se pide la contraseña de las copias y todo aparece legible en
`descodificado/`: los volúmenes con sus ficheros, los volcados SQL
(`.sql.gz`), la configuración y el código. Para restaurar un servidor entero
desde el kit, hace falta uno de alcance `todo`: `sudo bash restaurar.sh --kit kit-….zip`.

## 6. El panel: Ajustes → Copias externas

Solo administradores. Sin configurar, enseña el formulario del destino (§1.0). Configuradas,
muestra la última copia (fecha, resultado, duración, tamaño nuevo y avisos),
la última correcta, la próxima, la última comprobación y lo que está en
curso; permite «Hacer copia ahora», «Comprobar copias» y preparar, descargar
o borrar un kit (de todo, solo de Skyway, solo del correo o de un proyecto); y
enseña, por cada copia, las órdenes para restaurarla. En «Otros repositorios» se
añade el código que no despliega ningún servicio (§2.4), y en «Segunda contraseña»,
otra que abre las mismas copias (§9.4).

El panel **nunca ejecuta nada en el servidor**: lee el estado que escribe el
script en `<datos de Skyway>/copias/` y deja peticiones en
`copias/peticiones/`, que atiende la unidad `skyway-copias-peticiones` (copia,
comprobación, ensayo, kit, configuración del destino, ajustes y segunda contraseña;
restaurar se hace siempre desde la terminal).
Detalle de las rutas en [FUNCIONALIDAD.md](FUNCIONALIDAD.md) §7.8.

## 7. Versiones y compatibilidad

Skyway y Mailway cambian; las copias se pensaron para eso:

- **Cada copia guarda sus versiones** (Skyway, Mailway, serie del motor de
  correo, restic, formato de la copia) en su manifiesto.
- **Cada copia lleva su propio código de copias.** `restaurar.sh` es mínimo y
  estable: saca de la copia elegida su `copias.sh` y es ese el que restaura.
  Una copia de hace dos años se restaura con las herramientas de hace dos
  años, y el código de Skyway y Mailway de esa fecha.
- **Puertos 80 y 443 libres.** Si en el servidor nuevo los usa otro programa
  (Apache, nginx), la restauración no empieza y dice cuál es: se detiene ese
  programa y se repite la orden.
- **Restaurar y después actualizar.** En un servidor nuevo todo vuelve en su
  versión; luego `skyway update` y `mailway update` lo llevan a la actual con
  sus migraciones, que solo avanzan. Una copia con el motor de correo 0.15
  vuelve con la 0.15; después, `mailway migrar-motor`.
- **Copia más nueva que el código instalado:** `restaurar skyway` y
  `restaurar correo` se niegan y explican qué actualizar antes (una base de
  datos de una versión nueva no funciona con un código anterior). `restaurar
  todo` no tiene ese problema: trae su código.
- **Bases en SQL:** además del volumen, cada base PostgreSQL, MySQL o MongoDB
  se guarda como volcado SQL, que se carga en una versión más nueva del motor
  (`--volcados`).
- **Formato:** `FORMATO` de `copias.sh` sube con un cambio incompatible; un
  `copias.sh` antiguo que encuentra una copia más nueva lo dice y no la toca.

## 8. Retención, espacio y comprobaciones

- Se conservan **ejecuciones enteras**, no instantáneas sueltas: siempre la
  última completa, la última de cada uno de los últimos `RETENCION_DIARIAS`
  días (7), de las últimas `RETENCION_SEMANALES` semanas (4) y de los últimos
  `RETENCION_MENSUALES` meses (6). Las parciales (antes de actualizar, de un
  proyecto) se guardan 14 días. De las de cada hora (§2.3), las 24 últimas de Skyway y las 24 últimas del correo.
- **Plazo máximo de conservación: 7 meses** (Legal, RGPD art. 5.1.e). Por eso
  la retención tiene tope en el panel, en la ruta y en `copias.sh`: 180
  diarias, 26 semanales y 6 mensuales. Con la rotación de 30 días del archivo
  de Drive (§1.6), ningún dato pasa de unos 7 meses fuera del servidor.
- Una vez por semana, tras la copia, se limpian los datos que ya no usa
  ninguna copia (`restic prune`) y se comprueba el repositorio
  (`restic check`); una vez al mes, leyendo además el 5 % de los datos.
- **Restauración de prueba mensual:** la copia programada restaura una vez al
  mes, en una carpeta temporal, la base del panel de la última copia completa
  y comprueba que se abre (integridad de SQLite). Comprueba también que van
  en la copia, enteras, las **claves de cifrado** que ya existían cuando se
  hizo: los `*.key` de la carpeta de datos de Skyway (`servers.key`,
  `ai-keys.key`, `mail-secrets.key`…) y el `.secret` del panel de Mailway. Sin
  ellas, lo cifrado en las bases (credenciales, la lista de bajas) no se
  podría leer tras restaurar. Además lee enteros, desde el destino, los
  **volcados de las bases de los proyectos** y comprueba que están completos
  (`prueba-volcados.sh`): no los carga en una base, para no gastar la memoria
  del servidor en producción. Una base que no tenga volcado en esa copia se
  menciona en el resultado. Si algo falla, avisa. El panel muestra la última.
- `sudo skyway copias comprobar` hace las dos cosas a demanda.
- Con el bloqueo de objetos, lo que se retira no se borra al momento: queda
  como versión antigua hasta que la regla de ciclo de vida la borra (31 días).
  Cuenta en el espacio usado durante ese tiempo. En Backblaze, `configurar`
  crea esa regla para la carpeta del servidor; sin ella, lo que se retira se
  conservaría, y se facturaría, para siempre.
- Orientación: la primera copia ocupa algo menos que los datos (restic
  comprime); cada noche se suma solo lo nuevo.

### 8.1 Dejar un proyecto fuera de las copias externas

Cuando el dueño de los datos no autoriza el destino:

```bash
sudo skyway copias proyectos-excluidos excluir prj_…   # desde la próxima copia
sudo skyway copias proyectos-excluidos retirar prj_…   # borra lo ya copiado (pide escribir RETIRAR)
sudo skyway copias proyectos-excluidos incluir prj_…   # vuelve a entrar
```

Quedan fuera sus volúmenes, los volcados de sus bases, las imágenes y el código de
sus webs y las copias locales de sus bases, que viven en la carpeta de datos del panel.
Con el bloqueo del bucket, lo retirado desaparece del todo unos 31 días después.
La exclusión se conserva al restaurar en otro servidor, y también si el
proyecto se borra de Skyway y queda algún volumen suyo: sus servicios y
volúmenes se anotan al excluirlo y se ponen al día en cada copia. Un volumen
que comparta con otro proyecto se sigue copiando y no se retira. Desde entonces, ese
proyecto depende solo de las copias locales, en el mismo disco.

**Lo que no alcanza:**

- La base del panel (nombre del proyecto, variables, datos de contacto y de
  facturación) sigue en las copias.
- Las copias locales de sus bases que ya iban dentro de los datos del panel en
  copias anteriores: caducan con ellas, en 7 meses como máximo.
- El correo: los buzones de todos los clientes comparten almacén.
- Un repositorio suyo que esté también en Ajustes → Copias externas → «Otros
  repositorios»: ahí va sin proyecto, así que se sigue copiando y «retirar» no lo borra.
  Quítalo de esa lista antes de excluir el proyecto; lo ya copiado caduca con sus
  copias, en 7 meses como máximo.

### 8.2 Ensayo de restauración

La prueba mensual lee los volcados y el correo no lo abre. El ensayo va más
allá: **carga de verdad** las bases de un proyecto, **abre de verdad** un buzón,
**arranca** una web y **lee** un documento guardado en Skyway (Contratos y
documentos), a partir de la última copia completa o de la que diga
`--ejecucion`. Las cuatro opciones se
pueden pedir juntas o por separado. Solo con el documento vale también la copia
que se hace antes de actualizar, que lleva los datos del panel.

```bash
sudo skyway copias ensayo --proyecto prj_… --buzon soporte@midominio.es --web svc_… --documento DOC20260004
```

También se pide al panel, con un administrador: `POST
/api/system/copias-externas/peticiones` con `{"accion": "ensayo", "proyecto":
"prj_…", "buzon": "soporte@midominio.es", "web": "svc_…", "documento": "DOC20260004"}`. El resultado queda en Ajustes →
Copias externas.

- No toca nada de lo que está en marcha: usa contenedores temporales con
  memoria limitada y **sin red** (la copia del correo lleva su cola de envío, y
  con red el motor volvería a mandar esos mensajes). Al terminar se borra
  todo; si el servidor se apaga a medias, lo borra la copia siguiente.
- El correo se restaura entero en una carpeta temporal (solo root), porque el
  almacén es uno para todos los clientes, pero solo se abre el buzón indicado.
  Del contenido solo salen recuentos y tamaños.
- El documento se descifra con la clave que viaja en la copia
  (`documentos.key`) y se compara con la huella guardada al archivarlo. El
  resultado da el tamaño y la huella, nunca el título ni el contenido.
- De la web (un servicio de repositorio) se carga la imagen guardada, con otro
  nombre para no mover el de la que está en marcha, y se le pide su ruta de
  comprobación. Arranca sin sus variables, sin su base y sin sus ficheros: una
  web que no responde sin ellos da el ensayo por fallido. Que la web lea sus
  datos lo comprueba la restauración completa (§8.3). Si la copia lleva su
  código (§2.4), se recupera y se comprueba igual, arranque o no la web.
- Si la copia lleva el código de esa web (§2.4), lo recupera como repositorio y
  comprueba que incluye el commit publicado.
- Usa siempre un proyecto, un buzón, una web y un documento **propios**, nunca los de un
  cliente.
- El resultado incluye la duración y lo que ha tardado en bajar el correo: sirve
  para calcular una restauración entera.
- Carga bases PostgreSQL y abre buzones de Stalwart 0.16 o 1.x. Un buzón sin
  mensajes no vale: no demostraría nada.
- Conviene repetirlo tras cambiar de versión el motor de correo o PostgreSQL.

Medido en el servidor el 22-12-2026, con Backblaze:

| Qué | Tiempo |
|---|---|
| Base de un proyecto y correo entero, hasta abrir un buzón | 25 s |
| Solo bajar el correo (688,8 MB) | 14 s, unos 49 MB por segundo |
| Un documento, con los datos del panel que lo acompañan | 6 s |

A ese ritmo, bajar una copia completa (8,4 GB) lleva unos 3 minutos. Es un
cálculo, y no incluye preparar el servidor, el DNS ni los certificados. La
restauración completa se prueba con datos de ejemplo (§8.3); **con los datos
reales y en otro servidor no se ha hecho**.

El primer ensayo real (22-12-2026) encontró un fallo de la restauración: la
carpeta raíz de un volumen nuevo se quedaba de root y el motor de correo no
arrancaba. Lo corrige `restaurar-volumen.sh`. **Las copias hechas antes de esa
corrección llevan dentro el `copias.sh` antiguo**, que es el que usa
`restaurar.sh` en un servidor nuevo. Si al restaurar una de ellas el motor no
arranca:

```bash
docker run --rm -v <volumen del motor>:/v alpine chown 2000:2000 /v   # los dos: datos y configuración
docker start mailway-mail
```

### 8.3 Restauración completa en un servidor nuevo

`scripts/copias/prueba-servidor-nuevo.sh` instala Skyway y Traefik de verdad, un
proyecto con PostgreSQL y una web que lo lee, y, con `--mailway <carpeta>`,
Mailway con su instalador y un buzón con tres mensajes. Hace una copia en un S3
local, borra el servidor entero y lo vuelve a montar con `restaurar.sh`.

```bash
sudo bash scripts/copias/prueba-servidor-nuevo.sh --mailway /root/Mailway   # en una máquina de pruebas, nunca en el servidor
```

- **Se compara todo:** la base fila a fila, los ficheros de la web con su dueño
  y sus permisos, y los mensajes, byte a byte. Se entra en los dos paneles y en
  el buzón con las mismas contraseñas.
- **Datos extremos:** nombres con espacios, tildes y saltos de línea, una tabla
  binaria, un fichero de 64 MB y un adjunto de 15 MB.
- **Cortes:** mientras se recupera el código, en mitad de los volúmenes (con el
  almacén de las copias caído 15 segundos) y mientras se despliegan los
  servicios. **Tras un corte se repite la misma orden**: empieza de nuevo y
  sustituye lo que quedó a medias.

Medido el 22-12-2026 en una máquina de pruebas de 4 núcleos, con unos 0,4 GB
de datos y el almacén en la misma máquina:

| Paso | Segundo en que empieza |
|---|---|
| Código y configuración | 6 |
| Volúmenes (panel, base, ficheros y correo) | 8 |
| Imágenes de las webs | 33 |
| Arrancar Skyway | 42 |
| Servicios y correo | 51 |
| Fin | 290 |

De los últimos cuatro minutos, tres son la espera de Mailway al certificado de
Let's Encrypt, que en la prueba no existe. En un servidor de verdad hay que
sumar lo que la prueba no mide: contratar e instalar la máquina, descargar las
imágenes de Docker, compilar el panel sin caché (alrededor de un minuto), bajar
los datos reales (unos 3 minutos con 8,4 GB, §8.2) y el cambio de DNS.

El primer pase (22-12-2026) encontró un fallo: si el servidor se cortaba
mientras se recuperaba el código, la restauración siguiente se detenía con «git
no ha podido volver…». Las copias anteriores a esa corrección llevan dentro el
`copias.sh` antiguo; si ocurre con una de ellas, elimina la carpeta de Skyway o
de Mailway que quedó sin terminar y repite la orden.

## 9. Seguridad y bloqueo de objetos

- **Cifrado:** restic cifra todo (AES-256) con la contraseña de las copias
  antes de salir del servidor. El proveedor solo ve ficheros con nombres
  aleatorios.
- **Secretos en el servidor:** `/etc/skyway-copias/` (700) guarda la
  configuración, las credenciales del S3 (`s3.env`) y la contraseña
  (`contrasena`), los tres de root con permisos 600. Nunca salen en registros,
  estado del panel ni manifiestos. La clave maestra de Backblaze no se guarda
  en el servidor: `configurar` y `recuperar-bucket` la piden cuando la
  necesitan.
- **Lo que hay dentro de una copia:** los `.env` y la base del panel llevan
  secretos (tokens, claves). Por eso la copia va cifrada y la descarga del kit
  desde el panel exige sesión de administrador en el navegador.
- **Bloqueo de objetos:** con Object Lock, borrar o sobrescribir solo añade
  marcas y versiones nuevas; lo anterior queda bloqueado 30 días. **Solo 30
  días:** pasado ese plazo, la clave del servidor (que necesita `deleteFiles`
  para que restic retire las copias viejas) puede borrar las versiones
  antiguas, y quien entrara en el servidor y esperara lo podría hacer. El
  bloqueo da 30 días para darse cuenta y recuperar; lo que cubre más tiempo
  es la copia que se guarda fuera (el kit, §5, guardado por quien custodia la
  contraseña) y, para las facturas, el paquete anual en COMPLIANCE (§9.1). Si alguien
  con acceso al servidor borrara las copias, se deshace con una clave de
  **administración** que el servidor no guarda:

  ```bash
  sudo skyway copias recuperar-bucket --desde 2026-10-10
  ```

  Devuelve la carpeta de las copias a como estaba en esa fecha (las copias
  posteriores también desaparecen) y comprueba el repositorio. **Es
  destructivo:** solo la lanza a mano quien custodia las copias (Eduardo), en
  una terminal, escribiendo `DESHACER` para confirmar (`-y` no lo salta y con
  `--auto` no funciona). Ningún agente ni tarea programada la ejecuta. La clave que
  pide depende del proveedor:

  - **Backblaze B2:** la clave maestra de la cuenta. Con ella crea una clave
    temporal (válida 1 hora, limitada al bucket y con `bypassGovernance`),
    deshace los cambios desde la fecha indicada y borra la clave temporal al
    terminar.
  - **Otro S3:** la clave de acceso y la clave secreta de administración del
    bucket.
- **Clave maestra de Backblaze:** nunca se guarda en el servidor ni en un
  fichero; `configurar` y `recuperar-bucket` la piden en el momento. Después
  de configurar (y de cada `recuperar-bucket`), **genera una clave maestra
  nueva** en la web de Backblaze (*Application Keys → Generate New Master
  Application Key*): la anterior deja de valer y la clave del servidor sigue
  funcionando. Guárdala con la contraseña de las copias, fuera del servidor.
- **Clave del servidor sin permisos de más:** sin `BypassGovernanceRetention`
  (`bypassGovernance` en Backblaze) ni permisos sobre el bucket (§1.1 y §1.2).
  En Backblaze, `configurar` la crea así (`skyway-copias-<servidor>`, solo para
  su bucket) porque las claves creadas desde la web de Backblaze pueden incluir
  `bypassGovernance`, y con él quien entrara en el servidor podría borrar
  copias bloqueadas. En modo COMPLIANCE nadie, ni la administración, puede
  borrar antes de que caduque el bloqueo.
- **Google Drive:** no tiene bloqueo. Lo cubre el archivo de Drive (§1.6),
  fuera del alcance del servidor.
- **Lo que el host escribe como root en el volumen del panel** (`copias/`,
  que el contenedor también puede escribir): `copias.sh` comprueba antes de
  cada escritura que `copias/` y sus carpetas (`peticiones`, `kits`,
  `facturas`) son carpetas reales dentro del volumen, sin enlaces simbólicos
  (`dir_panel_seguro`), escribe con temporal propio y `mv -T` (que reemplaza
  un enlace en vez de seguirlo), prepara el kit en su carpeta de trabajo y no
  lee peticiones que sean enlaces. Si encuentra un enlace, no usa la carpeta.

### 9.1 Paquete anual de facturas (COMPLIANCE)

Cada año, desde el 1 de febrero, el panel deja en `copias/facturas/` el paquete
del año anterior (`facturas-AAAA.zip`: libro registro en CSV y el PDF de cada
factura expedida, y libro de gastos en CSV con sus justificantes, con su descriptor `facturas-AAAA.json` y su SHA-256; ver
`paquetefacturas.ts`). Tras cada copia programada, `copias.sh` lo comprueba
contra el descriptor y lo sube fuera del repositorio de restic, a
`facturas-anuales/<carpeta>/facturas-AAAA.zip.enc`, con bloqueo **COMPLIANCE**
hasta el 31 de enero del séptimo año (seis años desde el cierre, art. 30 del
Código de Comercio, y un mes de margen). Con COMPLIANCE nadie puede borrarlo
ni acortar el plazo, tampoco con la clave maestra. A mano:
`sudo skyway copias facturas-anuales`.

Va **cifrado con la contraseña de las copias** (lleva nombres y NIF), aparte
del cifrado del proveedor, y **autenticado**: AES-256-CBC y HMAC-SHA256 de todo
el fichero, con dos claves independientes. Si alguien cambia un solo byte en el
bucket, la recuperación falla y no escribe nada. En el servidor:

```bash
sudo skyway copias facturas-anuales recuperar 2027 /root/facturas-2027.zip
```

Sin el servidor, baja el objeto de la web de Backblaze y usa
`scripts/copias/facturas-cifrado.sh`, que solo necesita bash y OpenSSL (en
Windows, Git Bash) y pide la contraseña. El formato está en su cabecera:

```bash
bash facturas-cifrado.sh descifrar facturas-2027.zip.enc facturas-2027.zip
```

Cumplido el plazo, Legal pide borrar el paquete, pero **no se borra solo**: hasta
que el presidente lo autorice, se queda y el panel avisa cada 30 días. Con el
borrado autorizado, la siguiente copia programada quita todas sus versiones del
bucket y lo apunta con la fecha en el registro (`borrado`). La autorización
(`FACTURAS_BORRADO` en la configuración) no viaja a un servidor restaurado.

```bash
sudo skyway copias facturas-anuales autorizar-borrado   # pide escribir BORRAR
sudo skyway copias facturas-anuales retirar-borrado
```

No sale antes de febrero porque las facturas de los proveedores de diciembre
llegan en enero y el paquete no se puede cambiar una vez subido; mientras, todo va
en las copias diarias. Desde esa fecha el año no admite más gastos. Los cierres
mensuales entrarán cuando estén en Skyway.

Necesita un bucket con bloqueo de objetos (Backblaze B2 u otro S3). Con Google
Drive el paquete queda pendiente (el panel lo dice) y se sube solo al pasar a
B2; mientras, va en las copias diarias como el resto de los datos. Lo subido
queda apuntado en `/var/lib/skyway-copias/facturas-anuales.json`.

### 9.2 Borrado completo del correo eliminado

Un buzón eliminado sigue en los ficheros del motor de correo hasta que su almacén
se rehace. Con `BORRADO_CORREO=si`, la copia programada, una vez terminada, lo pide
a Mailway (`borrado-correo.sh`): `almacen preparar`, `rehacer` con el motor parado y
`terminar` al arrancarlo. Mailway decide si toca (como mucho, una vez por semana) y
cómo se hace: `docs/SEGURIDAD.md` de su repositorio, «Borrado real».

- Solo si los dos volúmenes del motor (`motor-datos` y `motor-config`) se han copiado
  esa noche con él parado.
- Un fallo no convierte en fallida la copia: el correo sigue igual, se avisa y se
  repite en la siguiente.
- Si la copia se corta o el servidor se apaga, la reconstrucción se detiene antes de
  arrancar el motor.
- Apagado de fábrica y sin copiar a un servidor restaurado. Se activa en Ajustes →
  Copias externas o con `sudo skyway copias borrado-correo on`, y solo con el visto
  bueno de Legal.

### 9.3 Lo que todavía no cubren

- **Acuerdo de tratamiento de Google Drive:** una cuenta personal de Google
  (Google One) no da acuerdo de tratamiento (RGPD art. 28). Legal lo admite de
  forma provisional porque las copias van cifradas con una clave que Google no
  tiene (docs/legal/subencargados.md de Nubimio). Lo correcto es Google
  Workspace o Backblaze B2 en la UE, y figurar en «Otros encargados».

- **Oportunidades de captación y bajas:** hoy viven en la carpeta del proyecto
  (`PROSPECCION_DATOS`), fuera del servidor, y ninguna copia del servidor las
  cubre. Cuando pasen a Skyway (fase 2 del plan de plataforma, PR aparte)
  entrarán solas, porque irán en `skyway.db`.
- **Descifrar con cada clave en la prueba mensual:** hoy se comprueba que las
  claves van en la copia; descifrar un dato con cada una (por ejemplo,
  consultar una baja) llega cuando la captación esté en Skyway.

### 9.4 La segunda contraseña

Sin la contraseña, las copias no se pueden leer y nadie puede recuperarla. Una segunda
contraseña abre las mismas copias: si se pierde una de las dos, la otra sigue sirviendo.
Se pone en Ajustes → Copias externas → «Segunda contraseña» y no hace falta volver a
subir nada. Vale desde que esa pantalla dice «Activada»: antes, el servidor comprueba que
abre las copias.

- **Dónde se guarda:** en un sitio distinto de la primera (otro sobre, otra persona de
  confianza). Juntas no protegen de nada. El servidor no la guarda, solo su etiqueta.
- **Qué hace falta además:** poder entrar en el almacenamiento (la cuenta de Backblaze o
  los datos de recuperación). La contraseña sola no da acceso al bucket, ni al revés.
- **Cómo se usa:** en `restaurar.sh`, cuando pide la contraseña de las copias, vale
  cualquiera de las dos. El servidor restaurado se queda con la que se escriba, y el
  panel enseña la otra como segunda.
- **Quién puede cambiarla:** la administración, con la sesión del navegador y la
  contraseña de su cuenta. Ninguna clave de API puede. Cada cambio queda en la
  auditoría y envía un aviso por los canales.
- **Dos como máximo:** la del servidor, que desde el panel no se puede cambiar ni
  quitar, y esta.

**Lo que no abre:**

- El kit descargado (§5): se crea con la contraseña del servidor.
- Los paquetes anuales de facturas (§9.1): se cifran con la contraseña del servidor.
  Las mismas facturas están también dentro de las copias, mientras se conservan.

**Lo que quitarla no arregla:**

- **La baja no es efectiva hasta unos 31 días después.** Con el bloqueo del bucket, el
  fichero que abre esa contraseña sigue en una versión anterior hasta que caduca: quien
  tenga la contraseña y acceso al bucket con sus versiones podría usarlo mientras tanto.
- **No sirve para arreglar una filtración.** Quien haya tenido una de las dos y acceso al
  bucket pudo sacar la clave maestra, así que quitarla sirve para una pérdida, no para
  arreglar una filtración (eso pide repositorio nuevo): configura un destino nuevo
  (§1.0), con otra contraseña si la filtrada es la del servidor, haz una copia completa
  y borra el anterior cuando ya no haga falta.

En el servidor lo hace `scripts/copias/segunda-contrasena.sh`: recibe la contraseña
cifrada, se la pasa a restic por la entrada estándar, comprueba que abre las copias y
solo entonces retira la anterior.

## 10. Configuración

`/etc/skyway-copias/config`, una clave por línea (`CLAVE=valor`, sin
comillas). La escriben el panel (§1.0) o `configurar`; se puede editar a mano.

| Clave | Por defecto | Qué es |
| --- | --- | --- |
| `DESTINO` | `s3` | `s3` o `drive` (Google Drive, §1.6; entonces `S3_PREFIJO` es la carpeta de Drive y las claves están en `rclone/rclone.conf`) |
| `S3_PROVEEDOR` | — | `backblaze` u `otro`; lo escribe `configurar`. Con `backblaze`, `recuperar-bucket` usa la clave maestra y la regla de ciclo de vida se gestiona en Backblaze. Un endpoint `https://s3.<región>.backblazeb2.com` cuenta siempre como Backblaze |
| `S3_ENDPOINT` | — | `https://s3.eu-central-003.backblazeb2.com` |
| `S3_REGION` | — | `eu-central-003` |
| `S3_BUCKET` | — | Bucket |
| `S3_PREFIJO` | nombre del servidor | Carpeta dentro del bucket: una por servidor |
| `S3_ESTILO` | `auto` | `path` o `dns` si el proveedor lo exige |
| `HORA` | `03:30` | Hora de la copia diaria (`activar` la aplica) |
| `RETENCION_DIARIAS` / `_SEMANALES` / `_MENSUALES` | 7 / 4 / 6 | §8 |
| `AVISO_URL` | — | Vigilante externo (§1.4) |
| `IMAGENES` | `si` | `no` para no copiar las imágenes de las webs |
| `EXCLUIR` | — | Volúmenes que no se copian, separados por espacios |
| `EXCLUIR_PROYECTOS` | — | Proyectos que no salen del servidor, con sus servicios y volúmenes. Lo escribe `proyectos-excluidos` (§8.1): no lo edites a mano |
| `PAUSA_MAXIMA` | `900` | Segundos máximos de pausa en la segunda pasada |
| `HORARIA` | `si` | Copias de Skyway y del correo cada hora (§2.3). Se cambia con `skyway copias horaria on\|off` |
| `FACTURAS_BORRADO` | `no` | `si` borra los paquetes de facturas que han cumplido los seis años (§9.1) |
| `BORRADO_CORREO` | `no` | `si` borra los buzones eliminados también de los ficheros del motor de correo (§9.2) |
| `SKYWAY_DIR` / `MAILWAY_DIR` | detectados | Carpetas de los repositorios (`MAILWAY_DIR=no`: sin Mailway) |

Estado y temporales en `/var/lib/skyway-copias/` (manifiestos de las copias
hechas desde aquí, caché de los binarios de restic del kit, cerrojo). La caché
de restic, en el volumen `skyway-copias-cache`.

Horarios por defecto: actualización de Mailway 03:00, **copias 03:30**,
copias internas del panel 04:00, actualización de Skyway 04:30. Las de cada hora,
en el minuto 20.

## 11. Problemas frecuentes

- **«No se puede conectar con …»:** el servidor no llega al endpoint (red,
  cortafuegos, endpoint mal escrito). La copia programada lo reintenta 5
  minutos antes de darla por fallida.
- **«La contraseña de las copias no abre el repositorio»:** se ha cambiado
  `/etc/skyway-copias/contrasena`. Ponla de nuevo desde tus datos de
  recuperación.
- **La prueba de escritura falla al configurar:** la clave no tiene permisos
  de escritura en el bucket, o el proveedor exige algo con el bloqueo de
  objetos que restic no envía. El mensaje de restic lo dice.
- **La cuenta de Backblaze no está en la UE:** `configurar` lo avisa cuando la
  región de la cuenta no es europea. La región se elige al crear la cuenta y no
  se puede cambiar: crea otra cuenta con la región **EU Central** (Ámsterdam) y
  repite `configurar` con su clave maestra.
- **El nombre del bucket ya existe:** los nombres de bucket son únicos en todo
  Backblaze, no solo en tu cuenta. Elige otro (el propuesto incluye un sufijo
  aleatorio).
- **Las copias ocupan más de lo esperado en Backblaze:** comprueba en el
  bucket, en «Lifecycle Settings», que la carpeta del servidor tiene la regla
  que borra las versiones ocultas 31 días después de ocultarse. `configurar` la
  añade; si falta, vuelve a ejecutarlo. Si avisa de que otra regla del bucket
  se solapa con la carpeta, ajústala en esa misma pantalla: Backblaze no admite
  reglas que se solapen. Sin la regla, lo que se retira se conserva, y se
  factura, para siempre (§8).
- **«Volumen sin regla copiado»:** un volumen que no declara ni Skyway ni
  Mailway (uno creado a mano, de otro compose). Se copia igual; si no hace
  falta, añádelo a `EXCLUIR=`.
- **«Ya hay otra operación de copias en curso»:** una copia, kit o
  restauración a la vez. `sudo skyway copias estado` muestra cuál.
- **Una copia se quedó a medias** (apagón): la siguiente lo arregla; las
  instantáneas sueltas sin manifiesto se retiran a los 2 días.

## 12. Para desarrollar

- `scripts/copias/copias.sh`: el orquestador (bash; Docker, jq, git, curl).
- `scripts/copias/restaurar.sh`: arranque en limpio, mínimo y estable.
- `scripts/copias/repositorios.sh`: el código de las webs (§2.4). Qué repositorios y con qué
  conexión, en `server/src/copiasrepositorios.ts`; la descarga, en `server/src/deploy/paqueterepo.ts`.
- `scripts/copias/segunda-contrasena.sh`: la segunda contraseña (§9.4).
- `scripts/copias/kit/`: plantillas del kit (`descodificar.*`, `LEEME.txt`).
- `server/src/tools/copias.ts`: `inventario` (proyectos, servicios,
  volúmenes, órdenes de volcado, despliegue en marcha) y `repuntar` (cambio
  de IP en Ajustes y en Cloudflare). Formato en FUNCIONALIDAD.md §9.
- `server/src/copiasexternas.ts` y `server/src/routes/copias.ts`: el panel.
- Mailway: `deploy/copias.sh` (`inventario`, `parar`, `arrancar`,
  `reaplicar`, `mantenimiento on|off`).
- `scripts/copias/prueba-real.sh`: prueba completa con Docker, restic y un S3
  local con bloqueo de objetos (versitygw): copia, restauraciones por partes,
  volcados, kit y descodificación, peticiones del panel, S3 caído, retención
  un servidor nuevo desde cero con `restaurar.sh` y, contra un API nativo
  falso de Backblaze, `configurar` y la clave temporal de `recuperar-bucket`
  (que los datos vuelvan no se puede comprobar con ese S3 local: cambia las
  fechas de las versiones antiguas al borrar). Se
  ejecuta como root, igual que las copias (`sudo bash
  scripts/copias/prueba-real.sh`), y la ejecuta la CI
  (`.github/workflows/copias.yml`).
- `scripts/copias/mudanza*.sh` y sus pruebas (`prueba-mudanza*.sh`):
  [MUDANZA.md](MUDANZA.md), §8.
- `scripts/copias/prueba-pausa.sh`: que la pausa no deja sin servicio la web de un
  contenedor con comprobación de salud (Traefik de verdad y una petición cada
  décima), que lo detiene de verdad y que una copia cortada lo reanuda.
- `scripts/copias/prueba-herramientas.sh`: con las herramientas de qué copia
  restaura `restaurar.sh` en cada caso. Sin Docker, unos segundos.
- `scripts/copias/prueba-servidor-nuevo.sh`: la restauración completa con
  Skyway, Traefik y Mailway de verdad (§8.3). La CI la ejecuta sin Mailway en
  cada PR que toca las copias, y con Mailway cada semana.

**Regla:** todo estado nuevo debe quedar cubierto. Un volumen de un servicio
va en `serviceVolumeNames`; uno del `docker-compose.yml` de Skyway, en
`copias.sh` (la prueba `server/test/copias-cobertura.test.ts` lo exige); uno de
Mailway, en su `deploy/copias.sh` (lo exige `deploy/prueba-copias.sh`).
