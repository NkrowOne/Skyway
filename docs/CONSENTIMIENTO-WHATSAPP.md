# Consentimiento y destino de avisos de WhatsApp

El consentimiento para avisos opcionales pertenece al número verificado, no a
todos los teléfonos de una cuenta. La ficha que usa el bot devuelve el estado
del número que la solicita; el resumen de cuenta conserva su agregado.

- La baja se aplica al registrar una entrada que contiene el texto BAJA en
  su prueba firmada, incluso si la conversación está en manos de una persona,
  el número no está verificado o está bloqueado. El registro y el cambio quedan
  juntos; la entrada repetida o la posterior llamada específica de la versión
  anterior del bot son compatibles y no revocan un consentimiento nuevo.
- La vinculación nueva no reutiliza el consentimiento de la anterior, y un
  botón anterior a la vinculación no autoriza avisos para el nuevo titular.
  La desvinculación o cambio de cuenta invalida los avisos y respuestas aún
  pendientes de esa vinculación. Una respuesta normal a un contacto no requiere
  aceptar avisos opcionales.
- Antes de entregar la cola al bot, Skyway comprueba si el canal sigue activo,
  si el destino administrativo sigue siendo el configurado y si el aviso
  opcional corresponde a un número verificado que lo ha aceptado. Una baja
  invalida también un reintento de un envío reservado; se registra el resultado
  efectivo si ese envío ya salió. Apagar el canal pausa la entrega. Nada crea
  campañas comerciales ni presupone consentimiento para ellas.
- La cola no puede retirar una petición que el bot ya entregó a Meta; este
  contrato verifica en el momento de la reserva y evita entregas posteriores.
  Si el bot no está disponible o no entrega la entrada firmada a Skyway, este
  no puede guardar la baja: la recepción durable y la confirmación de entrega
  de Meta son mejoras independientes.

Pruebas con números ficticios y firmas locales: consentimiento por teléfono,
baja en atención humana, sin verificar y bloqueado, repetición antigua,
vinculación nueva, pausa del canal, cambio de destinatario y cancelación de
reintento. No se conectan cuentas reales ni se envían mensajes.
