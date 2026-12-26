# Moneda del presupuesto aceptado y su factura

La versión enviada que el cliente firma determina la moneda. Una edición de borrador no reenviada no puede modificar esa condición; al aceptar se conserva la moneda del documento firmado. La factura de anticipo y la del resto usan esa moneda, y no se resta un anticipo expresado en otra divisa.

La edición de conceptos, cantidades, precios e impuestos de facturas en borrador sigue permitida. La moneda de las facturas vinculadas a un presupuesto aceptado no puede cambiar a otra. Si un borrador de una versión anterior contiene una divisa distinta, el operador puede corregirlo explícitamente antes de emitir. No se toca el histórico fiscal.

La reconciliación comprueba moneda en ambas direcciones, independientemente del importe nominal: una factura emitida no hereda automáticamente un cobro anterior del presupuesto si hay discrepancia, y pagar una factura distinta no confirma ni activa el presupuesto. Las instrucciones de cobro y sus avisos automáticos no presentan el importe de una moneda como si fuera otra. El caso queda para revisión mediante `quote_paid_invoice_mismatch`; si ya existe un documento fiscal emitido, revisar con administración, sin conversiones ni correcciones automáticas.

## Verificación y orden de integración

Pruebas: edición en borrador permitido, cambio incompatible rechazado, emisión posterior a cobro histórico, cobro de factura con distinta divisa, y versión enviada frente a edición no enviada. Solo datos ficticios. Integrar junto con el PR de validación de moneda de Qonto (#483; independiente) y revisar las funciones de cobro e inicio con #467. Verificar de nuevo CI del conjunto antes de fusionar. No se ejecutan pagos, devoluciones ni cambios operativos.

