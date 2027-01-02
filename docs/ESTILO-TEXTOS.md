# Guía de estilo de textos de Skyway (registro profesional, con tuteo)

Objetivo: que todo texto visible por el usuario suene como el software profesional actual en español (Google, Microsoft, Apple, Adobe): claro, neutro, sin gracietas ni metáforas, y tratando al lector de tú. Se aplica a: textos de interfaz (etiquetas, botones, títulos, descripciones, placeholders, tooltips, estados vacíos, toasts), mensajes de error y de éxito del servidor, avisos y alertas, líneas de registro de despliegue, preguntas y respuestas de la FAQ, respuestas del asistente y textos de diagnóstico. NO se aplica a comentarios del código ni a identificadores.

## Registro
- Tratamiento de **tú** en las instrucciones dirigidas al usuario, con tono profesional y neutro: «Comprueba», «Selecciona», «Revisa», «Introduce», «Vuelve a intentarlo». Nunca «usted» ni sus formas verbales o posesivas dirigidas al lector («compruebe», «pegue», «consulte», «su servicio» si el servicio es del lector).
- Los posesivos y pronombres de segunda persona («tu», «tus», «te») se usan solo cuando se refieren al lector. Si se refieren a un tercero (el cliente, el buzón, el dominio, el servicio), se mantienen «su», «sus», «le», «les»: «El cliente no tiene acceso a su panel».
- Los verbos como «puede», «debe» o «tiene» cambian a «puedes», «debes» o «tienes» solo cuando se dirigen al lector. En tercera persona, referidos a otra cosa, no cambian: «El dominio debe apuntar al servidor».
- Preferir construcciones **impersonales** cuando no haga falta dirigirse al usuario: «No se ha podido cargar el registro», «Se han importado 3 variables», «Es necesario volver a desplegar el servicio», «El servicio no responde».
- Acciones de botones y menús en **infinitivo**: «Importar», «Guardar cambios», «Volver a desplegar», «Ver registro», «Consultar». Diálogos con «Aceptar» / «Cancelar».
- Frases completas, con punto final en descripciones y mensajes; sin punto en etiquetas y botones.
- Sin primera persona en el sistema: nunca «He revisado…», «te aviso», «no encuentro». En su lugar: «Se ha revisado el servicio…», «No se ha encontrado…».
- Sin humor, sin exclamaciones, sin emojis (salvo en WhatsApp: uno por mensaje como mucho, ver `docs/FUNCIONALIDAD.md` §6.13), sin preguntas retóricas, sin muletillas («ojo», «vaya», «de verdad», «a secas», «sin más», «y ya», «de golpe», «a pelo», «a ojo», «total», «pues»).
- Sin metáforas ni coloquialismos: «delata» → «indica», «huele a» → «parece», «pista» → «detalle», «revienta» → «falla», «se traga» → «bloquea», «tirar abajo» → «detener», «clavado» → «bloqueado», «se queda colgado» → «no responde», «pisar» → «sobrescribir», «machacar» → «sobrescribir», «cablear» → «conectar», «chocar» → «entrar en conflicto», «la web de detrás» → «la página».
- Sin diminutivos ni intensificadores («un poquito», «muy muy», «súper»).
- Puntos suspensivos solo en acciones en curso («Cargando…», «Importando…»).
- Comillas latinas «» para nombres de elementos de la interfaz cuando haga falta citarlos: la pestaña «Variables», el botón «Volver a desplegar».

## Vocabulario profesional

El texto dice lo que hace el sistema con la palabra exacta, no con la de andar por casa.

| En lugar de | Se escribe |
|---|---|
| «se hace solo», «se configura sola», «se envía solo», «se cierra sola», «va solo» | el sustantivo: «Configuración automática», «Envío automático»; o «automáticamente», «de forma automática», «sin intervención manual» |
| «lo hace por ti», «lo hacemos por usted» | «el sistema gestiona el proceso», «nos encargamos de…» |
| «Un toque y listo», «en un clic» | «Instalación automática», «Configuración en tres pasos» |
| «a mano», «puesto a mano», «creado a mano» | «manualmente», «configurado manualmente», «manual» |
| «borrar» (suprimir) | «eliminar». «Borrador» no cambia |
| «quitar» | «retirar», «eliminar» o «desactivar», según lo que ocurra |
| «Quitar filtros», «Borrar búsqueda», «Quitar la selección» | «Restablecer filtros», «Limpiar búsqueda», «Anular la selección» |
| «manda», «manda sobre» | «prevalece», «tiene prioridad» |
| «Ojo:», «Cuidado:» | «Aviso:», «Importante:» |
| «Listo,», «Hecho.», «Vale,» al empezar | nada: se dice el resultado («Copia restaurada.») |
| «al día», «poner al día» | «actualizado», «actualizar» |
| «hueco» | «disponibilidad», «hora disponible», «espacio» |
| «apuntar» (anotar) | «registrar». «Apuntar a» en DNS no cambia |
| «mirar» | «consultar», «comprobar», «revisar» |
| «poner», «pon» | «configurar», «establecer», «introducir», «indicar» |
| «sale», «salen» (se ve) | «aparece», «figura», «se muestra» |
| «se queda», «se quedan» | «permanece», «se conserva» |
| «cae» (una fecha), «toca» | «queda», «corresponde» |
| «hace falta», «vale» (es válido) | «es necesario», «es válido» |
| «arreglar» | «corregir», «solucionar» |
| «cosa», «algo» | el nombre concreto: «elemento», «punto», «cambio», «asunto» |
| «a medias», «tal cual», «de siempre» | «incompleto», «literalmente», «habitual» |
| «por si», «sin querer», «si no,» | «ante», «en caso de»; «accidental», «por error»; «en caso contrario,» |
| «te ha dado acceso», «pidió» (en un aviso formal) | «te ha concedido acceso», «solicitó» |
| «No hemos podido…», «Te avisamos…» (habla el sistema) | «No se ha podido…», «Se te notificará…» |
| «arrancar», «parar», «meter», «sacar», «montar» | «iniciar», «detener», «introducir», «obtener», «crear» o «configurar» |

- La primera persona del plural solo se admite cuando habla la empresa a su cliente de algo que hace la empresa («Activaremos tus servicios en cuanto recibamos el pago»). Un error del sistema es siempre impersonal.
- No se nombra la herramienta que hay detrás cuando no aporta nada al lector. Los productos que el usuario tiene que reconocer (Mailway, Cloudflare, Stripe…) sí se nombran.

## Menos «se», «lo» y «para que»

Decisión de Eduardo (22-12-2026). Cada frase lleva un sujeto claro y un verbo directo, o un sustantivo. Solo se
mantienen «se», «lo» y «para que» cuando la alternativa es menos clara o menos natural (por ejemplo, el error
impersonal «No se ha podido…»).

| En lugar de | Se escribe |
|---|---|
| «La app se configura sola» | «Configuración automática» |
| «Se renueva solo» | «Renovación automática», solo si la configuración está activa. No implica por sí sola el cobro automático ni su autorización |
| «Lo pides» | «Solicita [acción]» o «lo solicitas», según el contexto. En un botón, «Solicitar [acción]» |
| «La factura se envía automáticamente al emitirla» | «Envío automático de facturas» o «El sistema envía la factura» |
| «Al aceptar el presupuesto, se abona el 50 % del alta» | «Al aceptar el presupuesto, abonas el 50 % del alta» |
| «¿Cómo se realiza el pago?» | «¿Cuáles son las formas de pago?» |
| «Lo que pidió», «Lo que incluye el plan», «Lo que ve el cliente» (títulos) | «Petición del cliente», «Servicios incluidos», «Contenido visible para el cliente» |
| «Quién acepta», «Qué hace cada botón», «Cuándo y dónde», «De dónde venían» (títulos) | «Persona que acepta», «Función de cada botón», «Fechas y lugares», «Origen de las visitas» |
| «Lo pendiente», «lo facturado y lo cobrado» | «Asuntos pendientes», «Importes facturado y cobrado» |
| «El dominio lo utiliza otro proyecto» | «Otro proyecto utiliza el dominio» |
| «Las cuentas que lo tienen lo conservan» | «Las cuentas con este producto lo conservan» |
| «El enlace solo se puede usar una vez» | «El enlace es de un solo uso» |
| «Se lo envía Acme» (pie de un correo) | «Enviado por Acme» |
| «Le escribimos para que pueda confirmarlo» | «Confirme los datos en este enlace» |

La prueba `server/test/muletillas.test.ts` falla si un texto de la interfaz, de un correo o de un aviso lleva una de las expresiones más
repetidas. Al añadir una expresión, se añade en los tres repositorios.

## Lo innecesario

- Fuera las frases que repiten lo que ya dice la etiqueta o el título de al lado.
- Fuera las coletillas que no ayudan a decidir («Cuanto más concreto sea el mensaje, más útil será la respuesta»).
- Fuera las aperturas de relleno («Ten en cuenta que», «Recuerda que», «Listo,»).
- De dos frases que dicen lo mismo, queda una.
- Mejor en positivo: «No se atenderá sin cita previa.» → «Atención solo con cita previa.»
- No se quita el aviso de algo irreversible, de dinero, de seguridad o legal, ni una instrucción necesaria para terminar la tarea.

## Terminología fija
- registro (no «logs» cuando sea texto corrido; «Registro» como nombre de pestaña se mantiene si ya existe como «Logs» en la navegación: no renombrar pestañas ni rutas existentes)
- despliegue, volver a desplegar, compilación (build), imagen, contenedor, réplica
- variable de entorno, valor, clave, referencia
- dominio, certificado TLS, registro DNS
- base de datos, copia de seguridad, restaurar
- cuenta, usuario, rol, permisos, iniciar sesión, cerrar sesión, contraseña, correo electrónico
- «NIF/CIF» en lo que ve un cliente en pantalla: etiquetas, ayudas y errores (no «NIF» solo ni «NIF o CIF»). Siguen con «NIF» las facturas, los contratos, el aviso legal publicado y el dato de la persona que firma. Decisión del usuario, 26-12-2026
- llave de acceso (nunca «passkey»; el botón es «Usar llave de acceso», igual que en Mailway)
- «Causa» / «Solución recomendada» / «Detalle del registro» / «Acciones» como rótulos de un diagnóstico
- Gravedad: «Crítico», «Advertencia», «Información»
- «Se recomienda…», «Es necesario…», «No es posible…», «No se ha podido…», «Se ha producido un error al…»

## Ejemplos
- ✗ «Línea que lo delata» → ✓ «Detalle del registro»
- ✗ «He revisado laravel y he encontrado un problema.» → ✓ «Se ha revisado el servicio «laravel» y se ha detectado 1 problema.»
- ✗ «Cómo arreglarlo» → ✓ «Solución recomendada»
- ✗ «Mira las últimas líneas del log: ahí está el error de tu app.» → ✓ «Consulta las últimas líneas del registro: contienen el error de la aplicación.»
- ✗ «Sin logs todavía…» → ✓ «No hay registros disponibles.»
- ✗ «Añade una, o pega un .env entero en cualquier campo: se reparte solo.» → ✓ «Añade una variable o pega el contenido de un archivo .env en cualquier campo; las variables se separarán automáticamente.»
- ✗ «Pregunta en tus palabras, deja que el asistente revise tus servicios cuando algo falla» → ✓ «Consulta la documentación o solicita una revisión del estado de tus servicios.»
- ✗ «El asistente es determinista: se basa en la documentación y en lo que ve de tus servicios, sin enviar nada fuera.» → ✓ «Las respuestas se generan a partir de la documentación y del estado de tus servicios. No se envía información a terceros.»
- ✗ «Variables: 2 pendientes de valor (A, B): rellénalas en la pestaña Variables.» → ✓ «Variables: 2 pendientes de valor (A, B). Completa su valor en la pestaña «Variables».»
- ✗ «Te avisamos por la campana» → ✓ «Se ha creado un aviso en el panel de notificaciones.»
- ✗ «La alerta se cerrará sola cuando se resuelva.» → ✓ «La alerta se cerrará automáticamente cuando se resuelva.»
- ✗ «Bórralo a mano. Si no, se borrará solo al volver a conectar.» → ✓ «Elimínalo manualmente. En caso contrario, se eliminará automáticamente al volver a conectar.»
- ✗ «La variable del servidor manda sobre este interruptor.» → ✓ «La variable del servidor prevalece sobre este interruptor.»
- ✗ «Hecho. Todo estaba ya al día.» → ✓ «Todo está actualizado.»
- ✗ «Ojo: la fecha cae dentro del plazo.» → ✓ «Aviso: la fecha queda dentro del plazo.»
- ✓ «Revisa el token en Ajustes → Correo (Mailway).» · «Espera 15 minutos antes de volver a intentarlo.» · «Tu sesión ha caducado. Inicia sesión de nuevo.»
- ✓ «El buzón está suspendido. Reactívalo antes de crear contraseñas de aplicación.» · «El cliente no tiene acceso a su panel.» (el «su» es del cliente: no cambia)
