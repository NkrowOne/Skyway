# Borrador de correo desde solicitudes públicas

Nubimio #376 conserva la intención (`servicios`, `plan`, `buzones`); no es un pedido ni una identidad verificada. Este paso solo resuelve correo exclusivo con nombre de plan vivo inequívoco, capacidad verificada (máximo del plan y límite operativo de alta 50), un alta activa de ese plan y una cuota anual activa por buzón del mismo grupo del catálogo de Skyway. No inventa precios, IVA ni SKU. Casos mixtos, personalizados, incompletos, fuera de capacidad, catálogo ambiguo/desconocido o intervención del administrador se conservan para revisión. No se altera el histórico.

La solicitud se guarda antes de consultar Mailway. El scheduler procesa hasta 10 pendientes, mantiene estado duradero y verifica de nuevo dentro de la transacción. Un fallo de integración o catálogo deriva a revisión humana, sin reintento infinito. La creación y enlace de borrador son atómicos; se respeta cualquier borrador preexistente y las notas humanas. Se acota la generación por correo no verificado (3 en 24h, las demás solicitudes quedan para revisión). No vincula cuentas por coincidencia de correo, no envía, acepta, cobra, provisiona ni compra dominios. La identidad y las condiciones deben comprobarse antes de enviar.

## Administración y siguiente tramo

El campo opcional `presupuestoCorreoAuto` y `quoteId` en la respuesta administrativa conservan la compatibilidad con el panel de operador Nubimio: abrir el mismo presupuesto por su ID; las modificaciones posteriores de cualquier panel se guardan en la entidad de Skyway, no se vuelven a generar. La interfaz Nubimio deberá presentar revisión, no el estado de contratación.

El detalle de Solicitudes muestra comprobación, borrador pendiente de revisión o presupuesto personalizado. El editor existente permite editar concepto, descripción, cantidad, precio, IVA, pago único/recurrente y añadir productos o líneas libres; no se crea un segundo editor. Si una solicitud combina categorías, la intención permanece íntegra en la solicitud y puede prepararse un presupuesto manual. Siguiente paso: precargar sugerencias por categoría con selección explícita de SKU y total/IVA del editor, no sumar extras no verificados ni reemplazar EDICIONES humanas; pedir confirmación de datos fiscales/titularidad y condiciones antes de envío. Probar categorías mixtas, conceptos libres, cambio de tarifa/IVA y duplicación manual/automática; verificar accesibilidad y recorrido móvil.

## Aceptación

- Nombre de plan vigente exacto (aunque cambie la etiqueta de los productos), cantidad decimal y límite real; sin usar valores libres como precio o IVA.
- Plan ausente/ambiguo, capacidad desconocida, catálogo inactivo/ambiguo o extras => revisión.
- Reintentos, concurrencia y reinicio no crean duplicados ni pisan cambios humanos.
- Borrador editable, no cuenta existente por email no verificado, no envío, cobro ni provisión.

