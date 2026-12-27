# Revisión de cambio de contenido de la web

Esta solicitud contextual del Área de clientes registra la petición de revisión de contenido, no genera trabajos de IA, publicación, modificación de ficheros, presupuesto ni cobro. Skyway vuelve a validar el propietario, el tipo de objetivo y su disponibilidad actual (encargo o servicio web), y registra el asunto conforme a la ficha del cliente. El mismo evento/intención conserva su referencia; un evento incompatible no se sobreescribe.

La ficha administrativa ofrece estado de revisión y comprobación actual del objetivo. El circuito contextual no concede permiso al ejecutor de correo ni crea una referencia de ejecución. Una solicitud anterior sin validación estructurada necesita revisión. Cualquier futuro ejecutor deberá releer propiedad, vigencia de cuenta, sitio/repositorio y versión de contenido, y requerirá la aprobación pertinente y una prueba previa/rollback; una petición registrada no equivale a aprobación de despliegue. Los cambios normales de soporte no se modifican.

Este PR se apila sobre la validación de gestión contractual (#476) para evitar duplicar las modificaciones de solicitudes. Integrar primero #476 y retarget a main; después ejecutar de nuevo pruebas y ensayo conjunto con el productor del portal. No hay despliegue automático.
