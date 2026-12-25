# Recomendaciones de clientes

Un cliente comparte un enlace con su código. Si un negocio nuevo contrata con él,
el cliente obtiene un descuento de 20 €, sin IVA, en su próxima renovación anual o
contratación (Eduardo, 22-12-2026). Desde la 0.64, **apagado por defecto**.

Las condiciones y los textos públicos son de Legal y se publican en la web de
Nubimio. Aquí está cómo se aplican.

## Reglas

| Regla | Cómo se aplica |
|---|---|
| Quién participa | Cuenta activa con la cuota anual elegida en los ajustes (`productoRenovacion`) |
| Qué recomendación cuenta | El presupuesto lleva uno de los productos elegidos (`productosWeb`; en la pantalla, una casilla por web, con su alta y sus cuotas) y el código se indicó antes de aceptarlo |
| Cuándo se concede | Con el alta cobrada entera; con anticipo, también el resto |
| Quien recomienda tiene una factura vencida | Espera, y se concede cuando la paga |
| No cuentan | La misma cuenta, el mismo NIF o correo, ni un negocio que ya había pagado algo antes |
| Límite | Un descuento concedido por año natural (hora de Madrid) y uno pendiente como máximo |
| Dónde se aplica | En la renovación anual (`productoRenovacion`; el alta no lo es) o en el pago único del siguiente presupuesto de la cuenta. La primera de las dos |
| Dónde no | En un dominio, en una cuota mensual ni en la primera anualidad de un presupuesto |
| Compra pequeña | Solo si el importe sin IVA, con los demás descuentos restados, supera los 20 €. Si no, sigue pendiente: nadie pierde el resto y no hay facturas a cero |
| Caducidad | Ninguna mientras sea cliente |
| Importe | `descuentoCents`. Cada recomendación guarda el vigente al indicar el código; cambiarlo exige una versión nueva de las condiciones (`409 condiciones`) |

**Si el alta recomendada se devuelve** (rectificada por entero): un descuento sin
aplicar queda `anulado`; uno que ya está en una factura o en un presupuesto aceptado
no se retira. Si está en un presupuesto enviado y sin aceptar, esa versión deja de
poder aceptarse (`409 quote_changed`) y la administración recibe un aviso para enviar
otra, ya sin el descuento; el correo de esa versión explica el motivo al cliente.
Tampoco se puede aceptar una versión enviada si después cambia la cuenta del presupuesto
o el descuento está ya en otro documento.

Si el banco retira el cobro del alta y la factura no se rectifica («Cobro retirado», en
`FUNCIONALIDAD.md`), el descuento se conserva (Finanzas, 23-12-2026).

**Al apagar el programa** no se admiten códigos nuevos. Las recomendaciones ya
indicadas siguen su curso y los descuentos concedidos se aplican.

## Datos

- `recomendaciones_codigos`: un código aleatorio de 8 caracteres por cuenta. No es
  el código de cliente (`NB-XXXX`), que la identifica por WhatsApp.
- `recomendaciones`: quién recomienda, el presupuesto recomendado, el estado y la
  versión de las condiciones y el importe vigentes al indicar el código. Estados: `indicada` →
  `concedida` o `descartada`; `anulada` si se devuelve.
- **Utilizado no se guarda**: es una factura no anulada (también un borrador), o un
  presupuesto enviado o aceptado, con una línea que lleva `recomendacionId`. Si la
  factura se borra o se anula, o el presupuesto se rechaza, caduca o se cancela, el
  descuento vuelve a estar pendiente.
- Al crear, editar o rectificar una factura, `recomendacionId` solo se admite si es un
  descuento concedido a esa cuenta y no está en otra factura o presupuesto vivos (`premiosValidos`); si no, 400.
- Una recomendación cuyo presupuesto se rechaza, se cancela o caduca se borra a
  los 90 días.
- Al suprimir los datos de quien recomienda se borra todo. Al suprimir los del
  recomendado se borra la relación; si el descuento ya estaba concedido, la fila
  queda sin decir de quién vino.

## Factura y presupuesto

El ciclo que cobra la renovación añade debajo «Descuento por recomendación», en
negativo y con el mismo IVA. El recordatorio de 30 y 7 días ya anuncia el importe
con el descuento.

En un presupuesto, `conDescuentoRecomendacion` (`quotes.ts`) añade la línea al
enviarlo: queda congelada en la versión, el cliente la ve antes de aceptar y pasa
a la factura. Enviado, el descuento queda reservado para él. No está en `lines` de
la vista de administración, que es lo que se edita: va en
`descuentoRecomendacionCents`, ya restado en `totals`. Un descuento concedido
después de enviar marca el presupuesto con cambios sin enviar; se aplica al
reenviarlo. Con anticipo, el anticipo se calcula sobre el importe ya descontado y
la línea va en la factura del resto.

## API

| Método y ruta | Acceso | Qué hace |
|---|---|---|
| `GET /api/recomendaciones` | Administrador | Ajustes, si está en marcha, productos (con `servicio` y si son de una `web`) y las 200 últimas recomendaciones |
| `PUT /api/recomendaciones/ajustes` | Administrador con sesión del navegador | `{ activo, productosWeb, productoRenovacion, descuentoCents, condiciones }`, parcial. `409 incompleto` si se activa sin sus productos |
| `GET /api/quotes/:id/recomendacion` | Administrador | La recomendación del presupuesto |
| `PUT /api/quotes/:id/recomendacion` | Administrador | `{ codigo }` o `{ codigo: null }`, solo antes de aceptar |
| `GET /api/portal/accounts/:ws/recomendaciones` | Área de clientes | Lo del propio cliente ([AREA-CLIENTES.md](AREA-CLIENTES.md)) |

Ninguna está en `RUTAS_GESTION`. Un código que no existe nunca da error en el
formulario público: la solicitud entra igual y no se dice si el código vale.

## Activar el programa

En Área de clientes → Recomendaciones de clientes: elegir las webs que
cuentan, la renovación de los clientes que participan y el importe, y activarlo. La fecha de las condiciones
es la de la primera activación de cada versión. La web publica las condiciones, el
campo del código y las frases de privacidad en cuanto Skyway dice que está activo.
Si se apaga después, retira el campo y los enlaces, y mantiene las condiciones y la
privacidad: quedan códigos guardados y descuentos por aplicar.

Al cambiar las condiciones, se sube primero la versión nueva en la web y después
se cambia aquí el número, con el aviso de 30 días que prometen.
