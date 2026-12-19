# Unificación bajo Nubimio: dominios, marca y puesta en marcha

Guía de operación para dejar las tres piezas bajo `nubimio.com`. La marca de los
paneles ya va en el código (no hay nada que configurar); lo que sigue son los
pasos que se hacen una vez en el servidor y en los paneles.

Si esta guía y el código discrepan, gana el código.

## 1. Qué queda en cada nombre

| Nombre | Qué es | Quién lo usa |
|---|---|---|
| `nubimio.com` | Web pública y Área de clientes (`/clientes`) | Clientes |
| `nubimio.com/panel` | Panel de Nubimio, el panel principal del negocio: clientes, presupuestos, facturas, catálogo y precios, correo y alojamiento | Nubimio (administración) |
| `skyway.nubimio.com` | Panel de Skyway: despliegues, servicios, IA y ajustes del servidor. Sigue teniendo clientes, presupuestos y facturas, con los mismos datos que el panel de Nubimio | Nubimio y los clientes con acceso al panel |
| `mailway.nubimio.com` | Panel de Mailway: dominios, buzones, alias y «Mi buzón» | Nubimio y los clientes de correo |
| `webmail.nubimio.com` | Webmail general, con la marca Nubimio | Todo buzón sin webmail propio |

El servidor de correo (`mail.<dominio base>`), el MX de los clientes y los
programas de correo ya configurados no cambian.

## 2. DNS

En la zona de `nubimio.com`, tres registros A hacia la IP del servidor, **sin
proxy** si la zona está en Cloudflare:

| Tipo | Nombre | Valor |
|---|---|---|
| A | `skyway.nubimio.com` | IP del servidor |
| A | `mailway.nubimio.com` | IP del servidor |
| A | `webmail.nubimio.com` | IP del servidor |

No borres los registros de los nombres anteriores: son los que mantienen los
enlaces ya enviados y las redirecciones. Comprueba que resuelven antes de seguir:

```bash
dig +short A skyway.nubimio.com
```

```bash
dig +short A mailway.nubimio.com
```

```bash
dig +short A webmail.nubimio.com
```

## 3. Panel de Skyway en `skyway.nubimio.com`

En el servidor, en la carpeta de Skyway, edita `.env`:

```bash
SKYWAY_DOMAIN=skyway.nubimio.com
SKYWAY_DOMAIN_EXTRA=<nombre anterior del panel>
```

`SKYWAY_DOMAIN` es un solo nombre. El anterior va en `SKYWAY_DOMAIN_EXTRA`
(lista separada por comas) para que siga respondiendo con su certificado
(`paneldomain.ts`). Aplica el cambio:

```bash
docker compose up -d
```

Comprueba:

```bash
curl -sSI https://skyway.nubimio.com/ | head -n 1
```

Qué arrastra el cambio:

- **Enlaces que envía Skyway** (crear o cambiar contraseña, saltos de un solo uso
  desde el Área de clientes): salen de `https://SKYWAY_DOMAIN`, así que pasan
  solos al nombre nuevo. Los ya enviados siguen valiendo mientras el anterior
  esté en `SKYWAY_DOMAIN_EXTRA`.
- **GitHub**: Ajustes → GitHub muestra la dirección que tiene GitHub para los
  avisos de push y la actualiza con un botón. Hazlo después del cambio.
- **Llaves de acceso (passkeys)**: cada una queda ligada al nombre en el que se
  registró. Las anteriores sirven en el nombre anterior mientras responda; en el
  nuevo, accede una vez con contraseña y registra una llave nueva.
- **Claves de IA de los clientes** (`skai_…`): la pasarela se sirve en el mismo
  nombre del panel (`https://skyway.nubimio.com/gw`, `/gw/v1beta/openai` y
  `/gw/anthropic`). Las aplicaciones que ya apunten al nombre anterior siguen
  funcionando mientras esté en `SKYWAY_DOMAIN_EXTRA`; el Área de clientes
  enseña ya la dirección nueva.
- **Web de Nubimio**: si su variable `SKYWAY_URL` lleva el nombre anterior,
  cámbiala a `https://skyway.nubimio.com` en el servicio de la web y vuelve a
  desplegarla.
- **Stripe** (cuando se active): la dirección del webhook se da de alta ya con
  el nombre nuevo.

Para retirar el nombre anterior, quítalo de `SKYWAY_DOMAIN_EXTRA`, repite
`docker compose up -d` y borra su registro A. Antes, confirma que ninguna
aplicación de un cliente lo usa para la IA.

### 3.1 Panel de Nubimio: crear la clave de gestión y ponerla en la web

El panel de Nubimio (`nubimio.com/panel`) lleva el negocio con los datos de
Skyway, servidor a servidor. Para eso la web necesita una **clave de gestión**
(`skg_…`), distinta de la clave del Área de clientes (`skp_…`).

1. En Skyway, «Área de clientes»: comprueba que la dirección de la web está
   indicada (`https://www.nubimio.com`, sin barra final): es a donde Skyway
   devuelve a la persona al abrir el panel.
2. En la misma página, sección «Panel de Nubimio» → «Crear clave». Copia el
   secreto: no se vuelve a mostrar.
3. En el servicio de la web, define `SKYWAY_GESTION_KEY` con la clave, junto a
   `SKYWAY_URL` (`https://skyway.nubimio.com`; tiene que ser la pública, con
   https: al abrir el panel el navegador pasa por ella), y vuelve a
   desplegarla.
4. En Skyway, el menú ofrece ya **Panel de Nubimio**: lo abre con la sesión
   que tienes, sin otra contraseña. Solo para la administración.

Qué puede hacer esa clave y qué no:

- Abre solo una lista cerrada de rutas del negocio: cuentas, presupuestos,
  solicitudes, facturas, contabilidad, catálogo y precios, correo, consumo de
  IA, avisos y «Pendiente».
- Nunca controla el servidor (proyectos, servicios, despliegues, variables,
  archivos, bases de datos, dominios), no crea tokens, llaves de acceso ni
  otras claves, y no cambia la cuenta bancaria, Stripe ni el correo saliente:
  eso se hace en Skyway, con la sesión iniciada.
- Cada petición se comprueba contra tu cuenta de administración: si cambias la
  contraseña en Skyway, la sesión del panel de Nubimio se cierra. Revocar la
  clave corta el panel al instante.

Para relevarla, crea otra clave, cámbiala en la web y revoca la anterior. El
detalle técnico está en [FUNCIONALIDAD.md](FUNCIONALIDAD.md) §6.9.1.

## 4. Panel de Mailway y webmail

El detalle, las comprobaciones y la vuelta atrás están en la guía de Mailway
(`docs/DESPLIEGUE-SKYWAY.md` §8.5, «Paneles en mailway.nubimio.com y
webmail.nubimio.com»). En resumen, en el servidor y en la carpeta de Mailway:

```bash
git pull
```

```bash
sudo MAILWAY_WEBMAIL_HOST=webmail.nubimio.com MAILWAY_PANEL_HOST=mailway.nubimio.com MAILWAY_MARCA=Nubimio MAILWAY_CAMBIAR_NOMBRES=1 bash deploy/instalar.sh --actualizar
```

```bash
sudo bash deploy/instalar.sh --comprobar
```

Después, en `https://mailway.nubimio.com`: Ajustes → Identidad del servidor →
«Nombre del servicio» = `Nubimio`.

- El webmail anterior redirige al nuevo; el panel anterior sigue respondiendo
  mientras su dominio siga en el servicio del panel en Skyway.
- `webmail.nubimio.com` es el webmail general: lo usa todo buzón cuyo cliente no
  tenga un webmail con su propio dominio. Los webmails de marca de los clientes
  no cambian.
- El instalador vuelve a emparejar Mailway con Skyway con las direcciones
  nuevas. Compruébalo en Skyway: Ajustes → Correo (Mailway).

### 4.1 Una sola cuenta para los dos paneles

Con Skyway y Mailway emparejados (Mailway 1.11 o posterior) no hay nada que
configurar: Skyway se presenta solo a Mailway.

- En Skyway, el menú ofrece **Correo**: abre Mailway con la sesión que ya
  tienes, sin otra contraseña.
- En la pantalla de acceso de Mailway aparece **«Accede con tu cuenta
  Nubimio»**: lleva a Skyway, accedes allí y vuelves con el panel abierto.
- Para la administración, el correo con el que accedes a Skyway tiene que
  ser el de un administrador de Mailway. No se crea ninguno: si no coincide,
  Skyway lo dice.
- La sesión de administración que se abre así en Mailway gestiona clientes,
  dominios y buzones, pero no cambia la contraseña ni las llaves de acceso
  de Mailway, no crea tokens y no toca la conexión con el motor. Para eso se
  accede a Mailway con su contraseña o su llave. Se puede apagar en Mailway:
  Conexiones → Cuenta Nubimio.
- Al cerrar sesión en Skyway se cierran también las sesiones de Mailway que
  abriste con la cuenta.
- Los clientes siguen entrando en su correo desde el Área de clientes, y los
  propietarios con acceso al panel de Skyway, también desde «Correo».

**Dónde vive la cuenta.** Solo en Skyway: su pantalla de acceso es la de la
«Cuenta Nubimio» y la de Mailway la ofrece como primera opción. Los dos
paneles no comparten base de datos; Mailway confía en un acceso de un solo
uso que le pide Skyway. Así hay un único sitio donde se guarda y se comprueba
la contraseña.

**Passkeys.** Son de cada panel: una passkey registrada en
`skyway.nubimio.com` no sirve en `mailway.nubimio.com`, y al revés. No hace
falta: con la de Skyway accedes a la cuenta y, desde ahí, al correo.

**Recuperar la cuenta.** En la pantalla de acceso de Skyway, «Recuperar el
acceso»:

1. **Código de recuperación** (cualquier cuenta, también la tuya de
   administración). Genera los tuyos cuanto antes en **Mi perfil → Códigos de
   recuperación**: son 8, de un solo uso, y se ven una sola vez. Guárdalos
   fuera del servidor (gestor de contraseñas o papel).
2. **Enlace por correo**, solo para cuentas que no son de administración y si
   el correo de Skyway está configurado. Caduca en 2 horas.
3. **Passkey**, si registraste una.
4. **Otro administrador**, desde Usuarios.
5. **Desde el servidor**, como último recurso:
   `docker exec -it skyway node server/dist/tools/reset-password.js tu-correo@ejemplo.com`

Una cuenta de administración nunca recibe enlaces por correo: quien accede a
ella controla el servidor, y su buzón no debe bastar para entrar.

El detalle técnico está en [FUNCIONALIDAD.md](FUNCIONALIDAD.md) §4 y §6.9.

## 5. Correo a los clientes a través de Mailway

Skyway envía sus correos (presupuestos, facturas, accesos, avisos) por Mailway,
con un buzón de Nubimio como remitente.

1. En Mailway, Nubimio tiene que existir como cliente, con su dominio
   comprobado y un buzón para enviar.
2. En Skyway: Ajustes → «Correo a clientes» (`/settings#correo`) → «Conectar
   Mailway», elige ese cliente y ese buzón. Skyway crea su propia clave de envío
   y la guarda cifrada; no se vuelve a mostrar.
3. Pulsa «Enviar correo de prueba».
4. Opcional: activa «Si Mailway falla, enviar por SMTP» si hay un SMTP de
   respaldo configurado.

Cada envío queda en «Últimos envíos» y en la actividad de la cuenta del cliente.

## 6. Lanzar clientes y autoservicio

- **Catálogo** (`/catalog`): en cada producto, «Al contratarlo» decide qué se
  activa con el presupuesto: nada, un plan de alojamiento, más recursos, correo
  o IA con su tope mensual. Por defecto se activa **al cobrar** (cuando
  registras el pago del presupuesto o marcas pagada su factura), no al aceptar;
  se cambia en Área de clientes → Presupuestos o en cada presupuesto. «Ofrecer en el Área de
  clientes» lo enseña al cliente para que pida ampliaciones.
- **Lanzar cliente** (`/launch`): cliente nuevo o existente, lo que ya tiene, lo
  que necesita y el total, con tres salidas: guardar borrador, enviar el
  presupuesto o activar ya («Activar ya» empieza en el momento, sin esperar al
  cobro).
- **Área de clientes** (`/client-area`): los interruptores de autoservicio
  deciden si el cliente crea sus claves de IA, gestiona sus buzones y su equipo;
  «Preparar el presupuesto automáticamente…» decide si una ampliación pedida por el cliente
  le llega ya como presupuesto.
- **Red** (`/network`): registro de servidores y su estado. El reparto entre
  varios servidores está en [MULTISERVIDOR.md](MULTISERVIDOR.md).

## 7. Lista de comprobación

- [ ] Los tres nombres resuelven y responden con certificado válido.
- [ ] Se accede al panel de Skyway en `skyway.nubimio.com` y a Mailway en
      `mailway.nubimio.com`; los nombres anteriores siguen respondiendo.
- [ ] `webmail.nubimio.com` muestra la marca Nubimio; el webmail anterior
      redirige.
- [ ] Ajustes → Correo (Mailway) (Skyway) sigue conectado.
- [ ] En Skyway, menú → «Correo» abre Mailway sin pedir contraseña, y en la
      pantalla de acceso de Mailway aparece «Accede con tu cuenta Nubimio».
- [ ] El correo de prueba de «Correo a clientes» llega y sale por Mailway.
- [ ] El Área de clientes de `nubimio.com` abre una cuenta y enseña servicios,
      correo, IA y actividad.
- [ ] En Skyway, menú → «Panel de Nubimio» abre `nubimio.com/panel` sin pedir
      contraseña, y el panel enseña cuentas, presupuestos, facturas, correo y
      alojamiento.
- [ ] Ajustes → GitHub tiene la dirección nueva.

## 8. Volver atrás

- **Skyway**: deja en `SKYWAY_DOMAIN` el nombre anterior, pon
  `skyway.nubimio.com` en `SKYWAY_DOMAIN_EXTRA` y repite `docker compose up -d`.
- **Mailway**: la orden de «Volver atrás» de su guía (§8.5).
