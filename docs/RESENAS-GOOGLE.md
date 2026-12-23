# Reseñas de Google en las webs

La web de un negocio muestra su nota y sus estrellas con el recuadro oficial de
Google (Places UI Kit). Lo pinta el navegador de quien visita la web, después de
aceptar el contenido externo en el aviso de cookies. Skyway solo pone tres cosas:
qué ficha es la del negocio, la clave de Google Maps y el límite de usos.

## Cómo se pone en marcha

1. **Web**: Ajustes del servicio → Reseñas de Google (`config.resenasGoogle`).
   Solo lo cambia un administrador y no exige desplegar. No se activan en salud,
   abogacía, notarías ni procura, ni en webs dirigidas a menores.
2. **Clave**: Ajustes → Reseñas de Google, una por web. Se guarda cifrada y no se
   vuelve a mostrar en el panel. En Google hay que limitarla al dominio de la web y
   a Places UI Kit y Maps JavaScript. Todas son de la misma cuenta de Google, donde
   además se baja el límite diario: abrir varias cuentas para sumar usos gratuitos
   está prohibido. La clave no se entrega a un cliente que se va.
3. **Negocio**: el cliente abre su ficha en Google Maps, pulsa «Compartir», copia
   el enlace y lo pega en el Área de clientes. No da su contraseña de Google.

Sin cualquiera de las tres, la web no muestra nada.

Al publicar una web en serie con el apartado, el primer paso es automático. El aviso
de cookies se añade cuando están las tres y se quita al faltar alguna
(`rehacerCookies`, en `altaweb.ts`): en cada caso, la web se despliega de nuevo.

## Del enlace a la ficha

`enlacegoogle.ts` lee el identificador (place ID) en la propia dirección: va
escrito (`placeid=`) o como la pareja `0x…:0x…`, que son sus mismos números. Un
enlace corto se sigue salto a salto, solo hacia una lista cerrada de nombres de
Google y sin leer el contenido. No se usa la API de Google: no gasta usos, no
necesita clave y no muestra datos de Google fuera de su recuadro. La equivalencia
entre los dos formatos no está documentada por Google: si cambia, el recuadro no
carga y el cliente ve que «Comprobar en Google» no abre su negocio.

## Qué se guarda

Solo el identificador y la fecha (`resenas_google`): sus condiciones permiten
conservarlo, pero no el nombre, la nota ni las reseñas. Se borra con la web.
`resenas_google_peticiones` guarda la prueba de que el cliente lo pidió: quién (su
identificador), cuándo y qué versión de los textos legales tenía delante. Solo se
añade, y sigue aunque se elimine la web. Antes de guardar la clave de una web, su
cuenta tiene que haber aceptado las condiciones con el apartado de las reseñas.
`resenas_google_usos` lleva el total de cada día, sin datos de quien visita.

## Límite de usos

`TOPE_DIARIO` (200) entre todas las webs: un mes entero no pasa de 6.200 y Google
regala 10.000. Cada petición de la web cuenta como un uso y una misma conexión
tiene 20 por hora. Al llegar al límite, la web recibe solo el enlace a Google y
hay un aviso en el panel. La clave es visible en el navegador, como todas las de
Google Maps: el freno definitivo es el límite puesto en Google.

## Rutas

| Ruta | Quién | Qué |
|---|---|---|
| `GET /.nubimio/resenas` | la web, desde su dominio | `{ placeId, key, url }`; `{ url }` con el límite alcanzado; 204 si no hay nada que mostrar |
| `GET /api/portal/accounts/:ws/reviews` | propietario | `{ sites: [{ id, name, domain, listing: { url, chosenAt } \| null }] }`, solo las que ya tienen clave |
| `PUT /api/portal/accounts/:ws/reviews/:id` | propietario | `{ link, textsVersion }` → la web. 400 `link_invalid`, 502 `google_unreachable`, 404 |
| `DELETE /api/portal/accounts/:ws/reviews/:id` | propietario | deja de mostrarlas |
| `GET /api/google-reviews` | administrador | estado, usos de hoy y webs |
| `PUT`, `DELETE /api/google-reviews/:id/key` | administrador, con su sesión | la clave de una web; nunca se devuelve |

La primera llega por el proveedor HTTP de Traefik, con una ruta exacta por web, y
Traefik quita las cookies y las credenciales antes de pasarla a Skyway.
