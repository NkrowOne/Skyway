# Asistente con IA de una web: conversaciones, máximo y avisos

La cuota del asistente incluye 1.000 conversaciones al mes. Skyway las cuenta,
respeta el máximo que elige el cliente, le avisa por correo y deja las adicionales
en la factura del mes siguiente. El código está en `server/src/asistente.ts`.

**Está apagado de fábrica.** Se activa en el panel, en «IA» de un proyecto, con
«Activar el servicio en Skyway». Mientras esté apagado no se da de alta ningún
asistente, no se puede elegir un máximo mayor, no sale ningún aviso y no se cobra
ninguna conversación adicional. Apagarlo no detiene los asistentes en marcha, que
siguen contando.

Las reglas son de Legal (condición de uso del asistente) y de Finanzas. Si cambian
allí, se cambian aquí, y al revés.

## Qué cuenta

- Los mensajes de una visita, si el asistente contesta al menos una vez. Termina
  cuando pasan 30 minutos sin mensajes.
- Con más de 20 mensajes contestados vale por dos, y nunca por más.
- No cuentan las pruebas, los errores ni el uso bloqueado por abuso. Tampoco una
  visita sin respuesta. Cada día queda anotado cuántas no se han contado y por qué.
- El día y el mes son los naturales de Madrid.

## El máximo

1.000 de partida: no se cobra ninguna adicional si el cliente no elige 2.000 o
3.000. Al alcanzarlo no empiezan conversaciones nuevas hasta el día 1; las empezadas
terminan sin coste añadido, aunque pasen de 20 mensajes. El recuento nunca
pasa del máximo, aunque lleguen varias visitas a la vez. Cada cambio guarda quién
lo hizo, cuándo, el valor anterior y el nuevo, el recuento de ese momento y el coste
que se enseñaba (`asistente_topes`). Bajarlo se confirma por correo.

## Avisos y cobro

- Correo al 80 % y al 100 % de lo incluido, y al 80 % de su máximo si es mayor que
  lo incluido. Van al correo de facturación. Un intento fallido se repite cada
  hora, y la administración recibe una alerta.
- El primer repaso de cada mes cierra el anterior (`asistente_meses`) y crea un
  cargo pendiente con las adicionales, antes de generar las facturas del ciclo.
- Si el aviso del 80 % de su máximo tocaba y no salió, no se cobra ninguna
  adicional de ese mes. Se mira cada máximo que rigió en el mes. Si el cliente lo
  baja con el 80 % del nuevo ya superado, el nuevo no exige aviso, porque lo elige
  viendo su recuento; si lo cambia la administración, sí.
- Para no cobrar dos veces, activar el asistente exige que la IA del proyecto esté
  marcada como incluida, y mientras esté activo no se puede facturar aparte. El
  presupuesto mensual de esa clave limita además el coste del operador.

## Uso desde la web

Desde el **servidor** de la web, nunca desde el navegador, con la clave del
proyecto (`SKYWAY_AI_API_KEY`) y la dirección pública del panel.

1. Antes de contestar: `POST /gw/asistente/mensajes` con
   `{ "conversacion": "…"?, "prueba": true? }`.
   - `{ "responder": true, "conversacion": "…", "mensaje": "…" }`: contesta y guarda
     `conversacion` en la sesión del visitante, para enviarla con el mensaje siguiente.
   - `{ "responder": false, "motivo": "tope" | "abuso" | "inactivo" }`: no se llama al
     modelo. La web muestra «Hablar con una persona», el formulario y el contacto
     del negocio.
2. Después: `POST /gw/asistente/respuestas` con
   `{ "conversacion": "…", "mensaje": "…", "resultado": "ok" | "error" | "abuso" }`.

Si Skyway no responde (error, `5xx` o más de 5 segundos), la web no llama al modelo:
muestra lo mismo que con `responder: false`. Sin recuento no hay máximo que respetar.
Si falla la segunda llamada, la respuesta ya dada se enseña y no se cuenta.

Lo que no se confirma no se cuenta, y repetir un aviso no cuenta dos veces. Nunca se
envían el texto, la IP ni datos del visitante: un cuerpo con otros campos responde
`400`. Tope de 600 peticiones por minuto y proyecto. Los límites por visitante son
de la web.

## Rutas

| Método | Ruta | Nivel | Descripción |
|---|---|---|---|
| GET, PUT | `/api/asistente/ajustes` | admin (cambiarlo, con sesión) | `{ activo }`: el interruptor del servicio |
| GET | `/api/projects/:id/asistente?mes=AAAA-MM` | +access | `{ encendido, asistente }` |
| POST, DELETE | `/api/projects/:id/asistente` | admin (session) | activa o desactiva el asistente de esa web |
| PUT | `/api/projects/:id/asistente/tope` | admin (session) | `{ conversaciones }` |
| GET | `/api/portal/accounts/:ws/asistentes?mes=` | propietario | recuento de cada web, por día y por mes cerrado |
| PUT | `/api/portal/accounts/:ws/asistentes/:id/tope` | propietario | `{ conversaciones }`; `400 invalid_limit`, `409 assistant_off` |

Ninguna está abierta a las claves de gestión `skg_`.

## Conservación

Los identificadores de las conversaciones se borran a los 30 días. El recuento de cada
día, los avisos y los cierres se conservan 6 años desde la factura (`plazos.ts`),
también si la web o la cuenta se eliminan: no llevan ningún dato de los visitantes.
