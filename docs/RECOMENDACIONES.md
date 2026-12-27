# Invitaciones entre clientes («Invita y ahorra»)

Un cliente comparte un enlace con su código. Cuando un negocio nuevo contrata una web
con él, quien invita acumula saldo, según la web contratada, y el invitado tiene un
descuento en su primer pago (Eduardo, 27-12-2026; sustituye a los 20 € uno al año).
**Apagado por defecto.** Los importes son sin IVA.

| Web contratada por el invitado | Gana quien invita |
|---|---|
| Web de una página | 15 € |
| Web Esencial | 20 € |
| Web Profesional y a medida | 30 € |
| Tienda online | 25 € |
| El invitado, en su primer pago | 15 € de descuento |

Los importes se ponen en el panel; esta tabla es la de las condiciones 2.0. Las
condiciones y los textos públicos son de Legal y se publican en la web de Nubimio.
Aquí está cómo se aplican.

## Reglas

| Regla | Cómo se aplica |
|---|---|
| Quién participa | Cuenta activa, no exenta, con un plan o una cuota activa que no sea solo un dominio |
| Qué invitación cuenta | El presupuesto lleva uno de los productos elegidos (`productosWeb`) y el código se indicó antes de aceptarlo. Con varios, cuenta el de mayor importe |
| Cuándo se concede | Con el alta cobrada entera; con anticipo, también el resto |
| Quien invita tiene una factura vencida | Espera, y se concede cuando la paga |
| No cuentan | La misma cuenta, el mismo NIF o correo, ni un negocio que ya había pagado algo antes |
| Límite | Ninguno: el saldo se acumula |
| Dónde se gasta | En las cuotas mensuales, las renovaciones y el pago único de los presupuestos |
| Dónde no | En un dominio ni en el consumo |
| Importe mínimo | Ningún documento baja de 1 € sin IVA; lo que no cabe sigue en el saldo |
| Caducidad | Ninguna mientras sea cliente |
| Cambiar un importe | Exige una versión nueva de las condiciones (`409 condiciones`). Cada invitación guarda los vigentes al indicar el código |

**Descuento del invitado** (`invitadoCents`). Solo para un negocio nuevo con una web
de las que cuentan. Va entero en el primer pago (en el anticipo, si lo hay). Si al
aceptar, por el NIF, resulta ser de quien invita o de quien ya era cliente, se quita,
se crea una versión nueva del presupuesto y se pide revisarla (`409 quote_changed`).
El cliente puede escribir el código en el propio presupuesto, antes de aceptarlo:
`POST …/quotes/…/codigo` crea la versión nueva, sin enviar correo.

**Si el alta invitada se devuelve** (rectificada por entero): se retira lo que aún no
se ha gastado. Si no se había gastado nada, queda `anulado`. Lo que ya está en una
factura o en un presupuesto aceptado no se retira. Si hay un presupuesto enviado y sin
aceptar que lo lleva, esa versión deja de poder aceptarse (`409 quote_changed`) y la
administración recibe un aviso para enviar otra, ya sin el descuento.

Si el banco retira el cobro del alta y la factura no se rectifica («Cobro retirado», en
`FUNCIONALIDAD.md`), el descuento se conserva (Finanzas, 23-12-2026).

**Al apagar el programa** no se admiten códigos nuevos. Las invitaciones ya indicadas
siguen su curso y el saldo concedido se aplica.

## Datos

- `recomendaciones_codigos`: un código aleatorio de 8 caracteres por cuenta, con las
  visitas al enlace (solo el número). No es el código de cliente (`NB-XXXX`), que la
  identifica por WhatsApp.
- `recomendaciones`: quién invita, el presupuesto invitado, el estado, la versión de
  las condiciones y los importes vigentes al indicar el código. Estados: `indicada` →
  `concedida` o `descartada`; `anulada` si se devuelve.
- **El saldo no se guarda**: es lo concedido menos lo que llevan las líneas con
  `recomendacionId` de las facturas no anuladas (también borradores) y de los
  presupuestos enviados o aceptados. Si la factura se borra o se anula, o el
  presupuesto se rechaza, caduca o se cancela, ese saldo vuelve. Una rectificativa que
  anula un descuento también lo devuelve.
- El descuento del invitado va en líneas con `invitacionId`: no gasta saldo.
- Al crear, editar o rectificar una factura, `recomendacionId` solo se admite si es un
  premio concedido a esa cuenta y la suma no pasa de lo que le queda
  (`premiosValidos`); si no, 400.
- Una invitación cuyo presupuesto se rechaza, se cancela o caduca se borra a los 90 días.
- Al suprimir los datos de quien invita se borra todo. Al suprimir los del invitado se
  borra la relación; si el saldo ya estaba concedido, la fila queda sin decir de quién
  vino.

## Factura y presupuesto

El ciclo que cobra cuotas o renovaciones añade «Descuento por tus invitaciones», en
negativo y con el mismo IVA (una línea por premio). El recordatorio de 30 y 7 días ya
anuncia el importe con el descuento. Con cuota mensual, el saldo lo gastan antes las
facturas del mes, y el aviso de cobro con tarjeta no lo resta.

En un presupuesto, `conDescuentoRecomendacion` (`quotes.ts`) añade el descuento del
invitado y el saldo de la cuenta al enviarlo: quedan congelados en la versión, el
cliente los ve antes de aceptar y pasan a la factura. Enviado, ese saldo queda
reservado para él. No están en `lines` de la vista de administración, que es lo que se
edita: van en `descuentoRecomendacionCents`, ya restados en `totals`.

## API

| Método y ruta | Acceso | Qué hace |
|---|---|---|
| `GET /api/recomendaciones` | Administrador | Ajustes, si está en marcha, productos (con `servicio` y si son de una `web`) y las 200 últimas invitaciones |
| `PUT /api/recomendaciones/ajustes` | Administrador con sesión del navegador | `{ activo, productosWeb, premios, invitadoCents, descuentoCents, condiciones }`, parcial. `409 incompleto` si se activa sin sus productos |
| `GET /api/workspaces/:id/recomendaciones` | Administrador (también la clave de gestión) | `{ enMarcha, cliente, invitaciones }`: el código, el saldo y las invitaciones de un cliente |
| `GET /api/quotes/:id/recomendacion` | Administrador | La invitación del presupuesto |
| `PUT /api/quotes/:id/recomendacion` | Administrador | `{ codigo }` o `{ codigo: null }`, solo antes de aceptar |
| `GET /api/portal/accounts/:ws/recomendaciones` | Área de clientes | Lo del propio cliente ([AREA-CLIENTES.md](AREA-CLIENTES.md)) |
| `POST /api/portal/quotes/by-token/:token/codigo` (y el de la cuenta) | Enlace o cliente | `{ codigo }` antes de aceptar. Ocho intentos cada diez minutos por presupuesto |
| `POST /api/portal/recomendaciones/visita` | Web | `{ codigo }`: cuenta una visita al enlace |

Un código que no existe nunca da error en el formulario público: la solicitud entra
igual y no se dice si el código vale.

## Activar el programa

En Área de clientes → Presupuestos → Invitaciones de clientes: elegir las webs que
cuentan, el importe de cada una y el del invitado, poner la versión de las condiciones
y activarlo. La fecha de las condiciones es la de la primera activación de cada versión.
La web publica las condiciones, el campo del código y las frases de privacidad en cuanto
Skyway dice que está activo. Si se apaga después, retira el campo y los enlaces, y
mantiene las condiciones y la privacidad: quedan códigos guardados y saldo por gastar.

Al cambiar las condiciones, se sube primero la versión nueva en la web y después se
cambia aquí el número, con el aviso de 30 días que prometen.
