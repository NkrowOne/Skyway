# Recomendaciones de clientes

Un cliente comparte un enlace con su código. Si un negocio nuevo contrata con él,
el cliente obtiene un descuento del 100 % en su próxima renovación anual del
alojamiento y del correo. Desde la 0.59, **apagado por defecto**.

Las condiciones y los textos públicos son de Legal y se publican en la web de
Nubimio. Aquí está cómo se aplican.

## Reglas

| Regla | Cómo se aplica |
|---|---|
| Quién participa | Cuenta activa con la cuota anual elegida en los ajustes (`productoRenovacion`) |
| Qué recomendación cuenta | El presupuesto lleva uno de los productos elegidos (`productosWeb`) y el código se indicó antes de aceptarlo |
| Cuándo se concede | Con el alta cobrada entera; con anticipo, también el resto |
| Quien recomienda tiene una factura vencida | Espera, y se concede cuando la paga |
| No cuentan | La misma cuenta, el mismo NIF o correo, ni un negocio que ya había pagado algo antes |
| Límite | Un descuento concedido por año natural (hora de Madrid) y uno pendiente como máximo |
| Qué descuenta | Una unidad de la renovación, a su precio. El dominio y lo demás se cobran |
| Descuento de la cuenta | No se suma en la línea que ya descuenta el premio: el total nunca baja de cero |

**Si el alta recomendada se devuelve** (rectificada por entero): un descuento sin
aplicar queda `anulado`; uno ya aplicado en una factura no se retira.

**Al apagar el programa** no se admiten códigos nuevos. Las recomendaciones ya
indicadas siguen su curso y los descuentos concedidos se aplican.

## Datos

- `recomendaciones_codigos`: un código aleatorio de 8 caracteres por cuenta. No es
  el código de cliente (`NB-XXXX`), que la identifica por WhatsApp.
- `recomendaciones`: quién recomienda, el presupuesto recomendado, el estado y la
  versión de las condiciones vigente al indicar el código. Estados: `indicada` →
  `concedida` o `descartada`; `anulada` si se devuelve.
- **Utilizado no se guarda**: es una factura no anulada (también un borrador) con
  una línea que lleva `recomendacionId`. Si el borrador se borra o la línea se
  quita, el descuento vuelve a estar pendiente.
- Al crear, editar o rectificar una factura, `recomendacionId` solo se admite si es un
  premio concedido a esa cuenta y no está en otra factura viva (`premiosValidos`); si no, 400.
- Una recomendación cuyo presupuesto se rechaza, se cancela o caduca se borra a
  los 90 días.
- Al suprimir los datos de quien recomienda se borra todo. Al suprimir los del
  recomendado se borra la relación; si el descuento ya estaba concedido, la fila
  queda sin decir de quién vino.

## Factura

El ciclo que cobra la renovación añade debajo «Descuento por recomendación (código
…)», en negativo y con el mismo IVA. Si la factura queda a cero, se numera y queda
saldada al emitirla: sin enlace de pago, sin avisos de impago y sin aviso de «pago
recibido». Sigue valiendo como renovación pagada para el dominio de las cuentas
que no tienen cuota de dominio. El recordatorio de 30 y 7 días ya anuncia el
importe con el descuento.

## API

| Método y ruta | Acceso | Qué hace |
|---|---|---|
| `GET /api/recomendaciones` | Administrador | Ajustes, si está en marcha, productos y las 200 últimas recomendaciones |
| `PUT /api/recomendaciones/ajustes` | Administrador con sesión del navegador | `{ activo, productosWeb, productoRenovacion, condiciones }`, parcial. `409 incompleto` si se activa sin sus productos |
| `GET /api/quotes/:id/recomendacion` | Administrador | La recomendación del presupuesto |
| `PUT /api/quotes/:id/recomendacion` | Administrador | `{ codigo }` o `{ codigo: null }`, solo antes de aceptar |
| `GET /api/portal/accounts/:ws/recomendaciones` | Área de clientes | Lo del propio cliente ([AREA-CLIENTES.md](AREA-CLIENTES.md)) |

Ninguna está en `RUTAS_GESTION`. Un código que no existe nunca da error en el
formulario público: la solicitud entra igual y no se dice si el código vale.

## Activar el programa

En Ajustes → Área de clientes → Recomendaciones de clientes: elegir las webs que
cuentan y la renovación que se descuenta, y activarlo. La fecha de las condiciones
es la de la primera activación de cada versión. La web publica las condiciones, el
campo del código y las frases de privacidad en cuanto Skyway dice que está activo.
Si se apaga después, retira el campo y los enlaces, y mantiene las condiciones y la
privacidad: quedan códigos guardados y descuentos por aplicar.

Al cambiar las condiciones, se sube primero la versión nueva en la web y después
se cambia aquí el número, con el aviso de 30 días que prometen.
