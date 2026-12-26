# Confirmación y recuperación de avisos periódicos

Los recordatorios de renovación y el resumen diario tienen una reserva durable, una marca de inicio de transporte y un resultado comprobable. Mantienen sus condiciones de calendario y sus controles de cuenta, sin activar otros envíos ni modificar facturación. El botón manual «Enviar ahora» del resumen conserva su comportamiento de prueba explícita.

**Qué significa cada estado:**

- Reserva sin inicio: se puede retomar después de cinco minutos. Un intento que se sabe no aceptado se reintenta con backoff de una hora y límite de cinco intentos.
- Inicio de transporte: se guarda **antes** de llamar al proveedor. Al recuperar una pasada se busca una aceptación positiva del mismo envío en el registro. Si existe, se actualiza el estado del trabajo sin repetir el correo.
- Resultado incierto: sin aceptación comprobable no se repite automáticamente. Una alerta indica que hay que revisar el registro del transporte antes de volver a enviar. No se convierte una falta de respuesta en una entrega. El resumen del día siguiente mantiene su turno.
- Aceptación: la constancia de SMTP/Mailway acredita que su transporte aceptó el mensaje, **no** que llegó al buzón final. Las devoluciones siguen tratándose por el mecanismo existente.

Solo los avisos periódicos de este cambio activan la nueva política conservadora de transporte. La actividad ordinaria conserva su comportamiento. En Mailway, un timeout, conflicto de idempotencia o error ambiguo no autoriza cambiar al SMTP de respaldo. En SMTP, una respuesta positiva/negativa explícita tras enviar los datos permite distinguirla de perder la respuesta. No se promete entrega exactamente una vez: la ventana entre aceptación externa y registro local seguirá siendo incierta, y se requiere comprobación humana en ese caso. La huella que conecta el registro del correo con la operación no contiene el mensaje ni una credencial; el registro conserva su política vigente de conservación.

Compatibilidad: los recordatorios antiguos aún pendientes cuyo inicio no está registrado se consideran inciertos; no se reenvían a ciegas. El último día de resumen ya marcado por la versión anterior se conserva porque no se puede distinguir retrospectivamente un día sin asuntos de uno que no terminó de enviar. Para las nuevas pasadas, una lectura incompleta no marca «sin asuntos». Si sí hay asuntos encontrados, el resumen identifica la cobertura parcial. Las alertas anteriores no se dan por resueltas sin comprobación.

Pruebas de regresión: reservas interrumpidas antes de transporte, aceptación registrada antes de cambio de estado, resultado incierto sin reenvío, reintento inequívoco, exclusión de pasadas concurrentes y doble de SMTP local que pierde la confirmación, rechaza o acepta. No hay acceso de producción ni proveedor real de correo en las pruebas.
