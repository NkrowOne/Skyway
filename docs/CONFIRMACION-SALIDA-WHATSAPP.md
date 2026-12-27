# Confirmación de salidas de WhatsApp

La cola distingue un rechazo confirmado de un envío sin confirmación. No se
supone que un timeout, caída del proveedor o pérdida de respuesta de Skyway
signifique que Meta no aceptó el mensaje.

## Contrato de integración

- Primero actualizar Skyway. El bot actualizado reserva una salida con
  `GET /api/whatsapp/bot/salida?limite=1&confirmacion=2`. Cada reserva tiene
  su propio identificador de envío, guardado antes de responder, que se
  presenta al informar del resultado en la ruta habitual. El contrato anterior
  se mantiene para reservar y confirmar éxitos durante la transición; su
  resultado fallido ambiguo ya no autoriza reenviar.
- Un éxito requiere el identificador de mensaje devuelto por Meta. Repetir
  la misma confirmación no repite el mensaje ni su entrada en la conversación.
  Con la versión nueva, una confirmación tardía de la reserva exacta se admite
  incluso tras su vencimiento. No se atribuye al historial de otro titular.
- Solo un rechazo explícito del proveedor, comunicado por el contrato nuevo,
  permite el reintento acotado existente (hasta tres). El identificador de
  la reserva cambia por intento. Un resultado sin confirmación queda terminal
  y nunca vuelve a la cola. Si expira la reserva, incluso por reinicio, Skyway
  registra incertidumbre en lugar de suponer que el envío no salió.
- La base conserva el estado histórico `fallido` para compatibilidad con
  instalaciones anteriores, con categoría `confirmacion_pendiente` para
  distinguir los casos inciertos. El panel y una alerta administrativa hacen
  visible la incertidumbre sin incluir el cuerpo del mensaje en la alerta.
  Antes de enviar nuevamente por iniciativa humana, comprobar el proveedor.

El acuse se puede repetir sin volver a escribir al cliente. Si se pierde todo
el proceso del bot antes del acuse, Skyway conserva la reserva y, al vencer,
la incertidumbre. No certifica una entrega que no ha podido confirmar. Esto
no cambia la cola de mensajes entrantes ni añade llamadas reales a proveedores.

## Comprobación de integración antes de desplegar

La nueva versión de Skyway añade dos columnas opcionales sin cambiar el
esquema de las entradas. Revisar primero el PR de consentimiento y este
correctivo, verificar CI y actualizar Skyway. Mientras el bot siga en v1,
los acuses positivos se aceptan solo durante su reserva con el identificador
del mensaje; un fallo ambiguo o una reserva vencida queda sin confirmación y
no vuelve a salir. No cambia la ruta de recepción del webhook.

Antes de sustituir el bot, revisar las reservas activas y dejar que se
confirmen o caduquen; evitar dos procesos que puedan realizar el mismo envío.
Actualizar el bot solo después de comprobar el contrato v2 en un entorno de
prueba. El bot v2 no envía si no recibe la reserva individual: con Skyway
anterior, la salida queda detenida de forma segura, no la entrada. Durante
el cambio, revisar los avisos sin confirmar en la bandeja y los errores de
conexión. Aceptación por Meta no equivale a entrega al dispositivo y no se
promete entrega exactamente una vez: ante incertidumbre se evita el reenvío
automático.
