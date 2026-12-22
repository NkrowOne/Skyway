# Clave de los agentes (`ska_`)

La credencial de las sesiones de IA que operan la plataforma. Sustituye al token
`sky_` de un administrador, que abre las bases, los ficheros, la consola y los
datos de todos los clientes. Nace de una condición de Legal y Ciberseguridad:
**ningún agente lee datos personales de un cliente, y eso lo impide el servidor,
no una norma escrita.**

- Lista de rutas: `RUTAS_AGENTES` (`server/src/agentesauth.ts`). Todo está bajo
  `/api/agentes/*` y en un solo fichero, `server/src/routes/agentes.ts`. Además abre
  las listas de la captación y de los encargos web (`RUTAS_PRESTADAS`).
- Lo que se ve de un cliente: `server/src/agentesvistas.ts`.
- La prueba: `server/test/aislamiento-rutas.test.ts` pide cada ruta de la API con
  esta clave y todas las tablas llenas de datos marcados.
- `GET /api/agentes` responde qué clave es, su proyecto de webs y sus rutas.

## Cómo está cerrada

- Es de lista cerrada (`clavecerrada.ts`): método y patrón de la ruta. Una ruta
  nueva de Skyway no se abre; responde `403 agentes_route_forbidden`.
- No es una persona ni tiene rol: `currentUser` devuelve null, así que ninguna
  comprobación de administrador del código la deja pasar, ni la sesión que viaje
  en la misma petición.
- Caduca a los 90 días, solo se guarda su hash y se revoca al instante. Crearla y
  revocarla exige la sesión del navegador de un administrador; como mucho, tres
  activas. 1.200 peticiones por minuto.
- En la actividad figura como `agentes:<nombre>`.

## Las clases de ruta

| Clase | Qué abre | Qué contesta |
|---|---|---|
| `nadie` | Estado, métricas del servidor, resultado de las copias, ajustes del negocio, planes, catálogo (también cambiarlo), órdenes del servidor (§9.2 de FUNCIONALIDAD) y vídeos para redes sociales | Nada de ninguna persona ni de ningún cliente |
| `propias` | Crear, subir, publicar, detener y eliminar webs del proyecto que lleva la clave | Solo esas webs. Cualquier otro servicio, `404` |
| `clientes` | Servicios, despliegues, alertas, cuentas, presupuestos, facturas, solicitudes, altas y trabajos. Desplegar, volver atrás y reiniciar | Códigos, estados, fechas e importes |
| `prestadas` | `RUTAS_CAPTACION` (clave `skc_`) y `RUTAS_ENCARGOS` (clave `ske_`) | Lo mismo que a cada una de esas claves |

**Captación y encargos web.** En una sesión de agentes la credencial la pone la red, y
solo hay una por dirección: sin esto, esas dos herramientas tendrían que volver al token
de administrador. La clave de los agentes tiene todos sus permisos: en la captación, los
negocios a los que se escribe y el resumen de lo que contestan, sin datos personales; en
los encargos, avanzar las etapas y anotar los controles, sin ver al cliente. Un encargo
se cambia con el secreto de su reserva (`X-Reserva`), como con `ske_`. Leer un mensaje
recibido y aprobar una publicación siguen siendo de una persona. Fuera de esas sesiones,
cada herramienta usa su propia clave, que abre menos.

**Vídeos para redes** (`agentesredes.ts`). `PUT /api/agentes/redes/<lote>/<archivo>` deja
un vídeo, una imagen o `orden.json` en la carpeta de paso de la web de Nubimio, y
`GET /api/agentes/redes/<lote>` devuelve lo que ha contestado la web, o `null` si aún no lo
ha hecho. El servicio es el que sirve la dirección pública de Ajustes, nunca el de un
cliente, y la carpeta es fija: no lee ni escribe ningún otro fichero. Máximo, 100 MB por
archivo y 64 KB la orden. La web comprueba cada archivo antes de guardarlo.

**Proyecto de webs.** Se comprueba en cada petición: sin cuenta de cliente y con
solo webs subidas dentro. Si recibe otro tipo de servicio o pasa a un cliente, la
clave deja de abrirlo. Así no alcanza Skyway, Mailway ni la base de nubimio.com.
Una web nueva es siempre `<palabra>.<dominio de la clave>`, nunca `www`, que se
quedaría también con el propio dominio.

**Clientes.** La respuesta se monta campo a campo y cada texto tiene que tener la
forma de su campo: un nombre escrito en el número de un documento no sale. De un
servicio se dice si está publicado con un dominio, no con cuál. El
código de un cliente es el id de su cuenta (`wsp_…`), nunca el código con el que se
identifica por WhatsApp. No salen el nombre del servicio, su dominio ni su
repositorio; para encontrar un servicio, `GET /api/agentes/servicios?repo=propietario/nombre`.
Un despliegue toma siempre la rama configurada: no admite elegir un commit, que
podría ser de una rama sin revisar.

**Ajustes del negocio** (`agentesajustes.ts`). Los comparan las herramientas de
Nubimio que comprueban que la web, Skyway y Mailway dicen lo mismo
(`npm run sincronia`). Sale lo que la web ya publica o recibe todo cliente: marca,
contacto, plazos, versión de los textos legales y condiciones del presupuesto. Del
titular (nombre, NIF y dirección) sale si está puesto y si coincide en los dos sitios
donde se guarda, nunca el dato. Se comparan sin tildes, signos ni saltos de línea. De Stripe, Cloudflare, Dondominio y el correo, si
están configurados.

**Textos libres.** Solo hay cuatro, y cada uno con su motivo: el catálogo y las
condiciones del presupuesto (son de Nubimio y los mismos para todos), la salida de
una orden del servidor y el registro de construcción y arranque de un despliegue, sin
el que no se puede corregir uno fallido. Los dos últimos salen tachados
(`limpiarParaIA`): los valores de las variables del proyecto, todo lo que tenga forma
de clave, y los correos, teléfonos, NIF e IP públicas. El registro de la aplicación en
marcha no se abre: lleva nombres, correos e IP.

**Órdenes del servidor.** Lista propia (`ORDENES_AGENTES`): actualizar Skyway y
Mailway; reiniciar Skyway, Traefik y Mailway; activar los parches. Una orden nueva del
panel no se abre a los agentes hasta añadirla ahí.

**Precios.** Bajar un precio del catálogo con esta clave avisa a la administración,
igual que desde el panel de Nubimio (`avisoprecios.ts`).

**Cuentas suspendidas.** Si la cuenta no está activa o tiene la web parada por impago,
reiniciar, desplegar y volver atrás responden `409 cuenta_suspendida`: la web vuelve
con el pago o la pone en marcha una persona.

## Lo que no abre y quién lo hace

| Antes, con el token de administrador | Ahora |
|---|---|
| Consultar una base, abrir la consola o un fichero | Nadie desde un agente. Si una herramienta necesita un dato, Skyway lo calcula y lo da ya sin nombres en una ruta de la lista |
| Variables y ajustes de un servicio | `skyway.json` del repositorio ([MANIFIESTO.md](MANIFIESTO.md)) o una persona en el panel |
| Crear proyectos, bases y servicios de repositorio | El alta automática (`altaweb.ts`) o una persona en el panel |
| Presupuestos, facturas, documentos y mensajes de un cliente | El panel de Nubimio, con la cuenta de una persona |
| Ajustes de facturación y de presupuestos | Una persona en el panel. La clave los lee |
| DNS de Cloudflare | El alta automática. Las webs propias no lo necesitan: su dominio tiene un registro comodín |
| Copias: pedirlas, descargarlas, ensayos | El servidor las hace a su hora. La clave ve si han ido bien |

## Añadir una ruta

1. Escribirla en `routes/agentes.ts` y ponerla en `RUTAS_AGENTES` con su clase.
2. Si habla de un cliente, montar la respuesta en `agentesvistas.ts` y apuntar los
   campos nuevos en `CAMPOS_DE_CLIENTES` de la prueba, uno a uno.
3. Nunca: consola de bases, `exec`, ficheros, variables, descargas, documentos,
   mensajes, buzones, visitas una a una, usuarios, tokens ni destinos del dinero.
4. La revisa Ciberseguridad antes de fusionar.

## Cambiar el token anterior por esta clave

Lo hace una vez un administrador, cuando las herramientas de los agentes ya usan
`/api/agentes/*`. Ninguna clave pasa por un chat.

1. En Skyway: **Ajustes → Clave de los agentes → Crear clave**. El proyecto de las
   webs y su dominio ya vienen propuestos.
2. En **Token anterior que sustituye**, elegir el token de los agentes. Seguirá
   funcionando 7 días y después caduca automáticamente.
3. Pulsar **Crear clave** y copiarla.
4. En los secretos del entorno de los agentes, sustituir el valor del token
   anterior por la clave nueva y guardar.

Durante esa semana, la misma pantalla muestra las rutas que todavía usan un token
de administrador (`tokens_administrador_uso`: token, patrón de la ruta y última
vez). Lo que quede en la lista dejará de funcionar cuando el token caduque.
