# Conciliación de ingresos con moneda homogénea

Una sola transferencia no puede liquidar documentos expresados en monedas distintas mediante la suma nominal de céntimos. La reconciliación ahora comprueba cada objetivo contra la moneda normalizada del ingreso antes de cualquier imputación. Si falta moneda o hay mezcla, registra `otra_moneda`, crea aviso administrativo deduplicado y no liquida ninguna factura/presupuesto. No realiza conversiones, cobros, devoluciones ni cambios de moneda. El movimiento ya visto conserva el resultado al reintentarse.

Pruebas locales con datos ficticios: ambos órdenes de documentos diferentes, ingreso que coincide numéricamente, reenvío, monedas homogéneas y normalización de mayúsculas/minúsculas. Los movimientos ya procesados previamente no se alteran: ante discrepancia histórica, reconciliar manualmente y conservar documentos fiscales. Compatible con el registro del scheduler; revisar integración con otras modificaciones de `transferencias.ts` antes de fusionar.

