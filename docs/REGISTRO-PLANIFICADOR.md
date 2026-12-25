# Registro del planificador

Diagnóstico de administración: `GET /api/system/scheduler` exige rol de administración de Skyway o una clave de agente con perfil de solo consulta. La respuesta no se almacena en caché. No es un recurso de los proyectos ni del Área de clientes. Devuelve un resumen de tareas conocidas; no incluye datos de ninguna cuenta de cliente, argumentos de las tareas ni textos de errores de proveedores.

Por tarea conserva, en la base de datos del panel:

- último inicio, último fin conocido, último éxito verificado, duración de la última ejecución terminada;
- estado y causa resumida, próxima comprobación estimada y antigüedad de una ejecución en marcha;
- `stale` si no vuelve a comprobarse dentro del margen o si sigue en ejecución pasado su plazo previsto.

`success` indica una comprobación o trabajo con resultado comprobado; `checked` indica que la rutina volvió, no que todos los trabajos comerciales internos hayan terminado correctamente. `skipped` señala una tarea no aplicable (por ejemplo, copia no prevista aún, proveedor no configurado o servidor sin actividad); no actualiza la fecha de éxito. `interrupted` conserva la última ejecución que no pudo anotar su final tras un reinicio. `failed` registra una causa genérica, no la excepción recibida.

Cobertura inicial: ciclo del planificador, copia diaria del panel, vigilancia de las copias externas, lecturas de Qonto y Stripe, evaluación contable y repaso de altas. Las comprobaciones de cobros consideran éxito solo una lectura completa devuelta por la propia llamada, nunca por el marcador global que puede avanzar desde otra lectura concurrente. La evaluación contable y las altas presentan `checked` y mantienen sus propios avisos de negocio. La comprobación de copias externas indica la lectura del estado del host, no sustituye los avisos sobre la salud de esas copias.

Las filas se actualizan de forma transaccional; son una por tarea, no un registro ilimitado. El plazo persistido se conserva al volver a arrancar, incluso si ya venció. El vigilante independiente comprueba cada minuto, incluso si sigue en curso un ciclo largo. Abre avisos deduplicados de administración por fallo, interrupción o atraso y los cierra al recuperar la comprobación. No vuelve a lanzar un trabajo aún en ejecución; tampoco altera el orden existente de cobros, facturación y altas. No avisa por pausa intencionada de un servidor en espera.

El siguiente plazo es una estimación de comprobación, no una promesa de que la acción comercial esté programada para ese instante. Si todo el proceso o el servidor se detienen, esta vigilancia no puede avisar desde él; se necesita además una comprobación externa del servicio.

La integración de consulta solo admite el GET exacto, anunciado en su catálogo de rutas. No concede gestión ni cambia las rutas de las claves de operación. Los nombres de tareas y los estados pertenecen a listas cerradas; `error` es exclusivamente una categoría genérica o nula, no un mensaje de excepción. No se incluyen identificadores de clientes, turnos ni instancias. Una clave revocada deja de poder consultar.
