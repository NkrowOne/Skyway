# Varios servidores: cómo repartir la carga

Hoy todo Nubimio puede vivir en un solo servidor: Skyway (panel, webs y aplicaciones de los
clientes), Mailway (correo) y la web pública con el Área de clientes. Este documento explica qué
hay ya preparado para abrir más servidores, en qué orden conviene hacerlo y qué queda por
construir. No promete nada que no exista: cada apartado dice «hecho» o «pendiente».

## 1. El modelo

Un **servidor de control** y, a su alrededor, **nodos**.

- **Control**: el Skyway principal (`skyway.nubimio.com`). Es el único sistema de registro:
  clientes, catálogo, presupuestos, facturas, cuotas, consumo de IA, registro de actividad y
  correo a clientes. El Área de clientes (`nubimio.com/clientes`) habla solo con él.
- **Nodos**: otros servidores con su propio Skyway (más webs y aplicaciones) o su propio Mailway
  (más correo). Cada nodo es autónomo: si el control se cae, las webs y el correo de ese nodo
  siguen funcionando. El control no los sustituye; los conoce y los vigila.

Todo lo que une las piezas va por HTTPS con un token: Skyway gobierna Mailway con un token de
gestión `mwt_`, la web habla con Skyway con una clave `skp_`, y un Skyway remoto se gobierna con
un token `sky_` (ver `CONTROL-REMOTO.md`). Por eso mover una pieza a otro servidor es cambiar
una dirección y un token, no reescribir nada.

## 2. Lo que ya hay (hecho)

| Pieza | Dónde |
|---|---|
| Registro de servidores con nombre, tipo (Skyway o Mailway), dirección, región y notas | Panel → Administración → Red (`/network`), `GET/POST /api/servers`, `PATCH/DELETE /api/servers/:id` y `POST /api/servers/:id/check` |
| «Este servidor» creado solo; no se puede borrar | fila local de la tabla `servers` |
| Comprobación cada 5 minutos de cada servidor remoto (responde, versión), alerta crítica `server_down` al caer y resolución automática al volver | `servers.ts` (`checkAllServers`, `startServerWatch`), Alertas |
| Cada cuenta de cliente dice en qué servidor vive | `workspaces.server_id` (vacío = este), `PUT /api/workspaces/:id/server`, ficha de la cuenta |
| El token de cada servidor se guarda cifrado y no se vuelve a enseñar | `servers.token_enc`, cifrado con el fichero `servers.key` de la carpeta de datos |
| Mailway en otro servidor | ya funciona: Ajustes → Correo (Mailway), con la dirección pública y su token |
| La web pública en otro servidor | ya funciona: variables `SKYWAY_URL` y `SKYWAY_PORTAL_KEY` de la web |
| Pasar un proyecto, el correo o el servidor entero a otra máquina, con copia previa, cambio de DNS y vuelta atrás | `sudo skyway mudanza` ([MUDANZA.md](MUDANZA.md)) |
| Nombres antiguos del panel que siguen respondiendo durante un cambio | `SKYWAY_DOMAIN_EXTRA` |

El registro es deliberadamente informativo: saber dónde vive cada cliente y enterarse cuando un
nodo cae es lo primero que hace falta, y es lo que hoy está construido y probado.

## 3. Orden recomendado para crecer

1. **Sacar el correo a su servidor.** Es el primer reparto que hace cualquier empresa de
   alojamiento: la reputación de la IP de correo no debe depender de lo que hagan las webs, y un
   pico de una web no debe retrasar el correo. El servidor nuevo lleva **su propio Skyway, sin
   clientes, con Mailway dentro**: Mailway en modo autónomo se queda sin copias externas, sin las
   órdenes del panel y sin las rutas de los webmail de marca. Se pasa con
   `skyway mudanza` ([MUDANZA.md](MUDANZA.md), §3) y se da de alta en Red para vigilarlo. Los
   nombres (`mail.`, `webmail.`) se conservan y los clientes no cambian nada.
2. **Copias fuera del servidor.** Antes de un segundo nodo de webs: copias de `/data` de Skyway
   y de Mailway en otro proveedor (objeto S3 o MinIO en otra máquina). Un segundo servidor sin
   copias externas reparte la carga, pero no el riesgo.
3. **Segundo nodo de Skyway para webs y aplicaciones.** Un Skyway nuevo en otra máquina, con su
   propio Traefik y sus propios dominios. Se da de alta en Red con un token `sky_` de
   administración. Las cuentas nuevas que vayan allí se marcan con su servidor.
4. **Segundo nodo de correo**, solo cuando el primero se quede corto: Mailway es
   multi-cliente, así que un nodo aguanta mucho antes de necesitar otro.

## 4. Lo que falta para que el reparto sea automático (pendiente)

Nada de esto está hecho. Está escrito para que el siguiente paso tenga dueño y orden.

1. **Aprovisionar en el nodo desde el control.** Hoy, activar un servicio contratado
   (`provision.ts`) actúa sobre este servidor y sobre el Mailway conectado. Para un nodo remoto
   hace falta que el trabajo de aprovisionamiento llame a la API del nodo (`sky_`) cuando
   `workspaces.server_id` apunte a él: crear la cuenta espejo, asignar plan y cuota.
2. **Varios Mailway.** Skyway guarda una sola conexión con Mailway. Con dos nodos de correo, la
   conexión tiene que salir del servidor de la cuenta (tabla `servers`, tipo `mailway`) en vez del
   ajuste único.
3. **Área de clientes con cuentas en otro nodo.** «Mis servicios», el salto al panel (SSO) y el
   uso tienen que pedirse al nodo donde vive la cuenta. El contrato del portal ya separa cada
   bloque (webs, correo, IA), así que el cambio es de dónde se lee, no de forma.
4. **Consumo y facturación de nodos.** El control factura; los nodos miden. Falta la recogida
   periódica del uso de cada nodo (CPU·h, memoria, tráfico) para las cuotas por uso.
5. **Mover una cuenta entre servidores.** Un proyecto ya se pasa con sus datos y sus direcciones
   (`skyway mudanza`, [MUDANZA.md](MUDANZA.md)). Falta la cuenta: mientras los puntos 1 y 3 estén
   pendientes, el proyecto de un cliente no se puede trasladar. Hace falta además que el corte por
   impago, la baja y la supresión de datos lleguen al otro servidor; hoy solo esperan y avisan.
6. **Alta disponibilidad del control.** Skyway usa SQLite en un volumen: es simple y fiable,
   pero es un solo punto. Opciones, de menos a más: copia continua del fichero a otro servidor
   (por ejemplo con Litestream) y arranque manual en frío; después, IP flotante del proveedor.
7. **Correo secundario.** Un MX de respaldo que retenga el correo si el nodo principal cae.

## 5. Reglas que conviene no romper al crecer

- Un solo sistema de registro para el dinero (el control). Los nodos nunca facturan.
- Los nodos no se hablan entre sí; solo con el control.
- Un token por nodo y por sentido, con el mínimo permiso que haga falta, y rotación al dar de
  baja un nodo.
- DNS con TTL corto (300 s) en los nombres de servicio (`skyway.`, `mailway.`, `webmail.`,
  `mail.`) para poder moverlos en minutos.
- Cada nodo, con sus copias y su propio certificado: nada de discos compartidos entre máquinas.
