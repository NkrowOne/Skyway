# Analítica completa de las webs

Visitantes únicos, recorridos página a página y contactos, solo de quien acepta
las cookies. Quien las rechaza sigue contando en el recuento básico
([VISITAS.md](VISITAS.md)), que no usa cookies, y la web le funciona igual.

Sin coste externo: ni Google Analytics ni otro servicio de terceros.

## Qué webs la tienen

`config.analitica: 'propia'` en el servicio, además de medir sus visitas
(`mideRecorridos`, `visitasregla.ts`). Solo lo cambia un administrador y es para
las webs **propias** del operador:

```
PATCH /api/services/:id   { "config": { "analitica": "propia" } }
```

Se aplica en unos segundos, sin desplegar. Exige HTTPS, porque la cookie es `Secure`.
`config.visitasSolo` vale también aquí: lo que no está en la lista no se guarda.

Las webs de clientes no pueden activarla todavía. Hace falta que la elija el
cliente, la versión 1.2 del contrato de encargo y su página legal. Nunca en webs
que revelen datos delicados (salud, abogados) ni para menores de 14 años.

## Cómo funciona

```
navegador ── /.nubimio/medir.js, /.nubimio/m ──> Traefik ──> medidor ──> volumen «medicion»
                                                                             │
panel ───────────────────── /api/analytics ──────────────────> Skyway ───────┘
```

1. La web carga `/.nubimio/medir.js` desde su propio dominio. Con `medicion/webs.ts`,
   Skyway publica en el proveedor HTTP de Traefik dos rutas exactas por web, cada una
   con su método. Nada más llega al medidor.
2. `medir.js` muestra el aviso, o espera al de la web. **Antes de «Aceptar» no envía
   nada ni crea la cookie.** Un rechazo suma uno, sin número.
3. Al aceptar, el medidor crea la cookie `nubimio_visitante` (`HttpOnly`, `Secure`,
   `SameSite=Strict`, `Path=/.nubimio/`, 12 meses sin alargarse) y guarda la prueba.
4. Cada página envía la ruta, los segundos a la vista, hasta dónde se baja y las
   pulsaciones en teléfono, WhatsApp, correo, mapa y botones marcados. Nunca lo escrito.

`medir.js` es de `skyway-tools` (`medicion/`, con su contrato y sus pruebas). Aquí
va una copia, con su commit y su huella en `server/medicion/ORIGEN.json`: una prueba
falla si no coinciden. Se cambia allí y se copia, nunca aquí. El commit es el de `main` de `skyway-tools`.

### El medidor es un proceso aparte

`server/src/medidor.ts`: la misma imagen con otro arranque (`skyway-medidor` en el
`docker-compose.yml`). No tiene docker.sock, ni `/data`, ni secretos, y su sistema de
ficheros es de solo lectura. Si se para, las webs siguen igual y Skyway abre una alerta
a los 10 minutos.

## Qué se guarda

En el volumen `medicion`, aparte de `skyway.db`:

| Fichero | Contenido | Copias externas |
|---|---|---|
| `medicion.db` | `permisos` (la prueba del consentimiento), `totales_dia`, `pruebas_cookies` y `textos_aviso` | Sí |
| `recorridos.db` | `visitas` y `pasos` | **No**: restaurarla devolvería lo que alguien retiró |
| `webs.json` | Qué webs miden y sus dominios. Lo escribe Skyway | Se rehace |
| `estado.json`, `zonas.bin` | Estado del medidor y tabla de zonas | Se rehacen |

La IP se usa en memoria para el país, la provincia y los topes. No se guarda, ni el
navegador exacto.

| Dato | Plazo (`topes.ts`) |
|---|---|
| Cookie y permiso | 12 meses desde que se acepta |
| Recorridos | 13 meses |
| Totales por día | 25 meses |
| Prueba del permiso | 3 años desde que deja de valer |

Retirar el permiso borra la cookie y los recorridos en el momento. Eliminar la web,
su proyecto o su cuenta borra sus visitas, recorridos y totales en un minuto. La prueba de
los permisos (`permisos`, con el dominio) se queda hasta cumplir su plazo: Nubimio sigue
respondiendo de ellos.

**Zonas**: DB-IP City Lite, reducida a países y provincias (`tools/zonas.ts`, una vez al
mes). Las provincias salen de los municipios de GeoNames. Las dos son CC BY 4.0: la
pantalla que muestre países o provincias **debe enlazar a db-ip.com**.

## Prueba del permiso de cookies

Para las webs que muestran mapas, vídeos o reseñas de otras empresas, también las de
clientes. No depende de la analítica completa, no carga `medir.js` y no usa cookies.

```
PATCH /api/services/:id   { "config": { "pruebaCookies": true } }
```

Solo lo cambia un administrador. Se aplica en unos segundos, sin desplegar, y exige HTTPS.
Abre una sola ruta en el dominio de la web, `POST /.nubimio/p`, con JSON del mismo origen
(`medicion/prueba.ts`):

| `t` | Campos | Respuesta |
|---|---|---|
| `si` | `n`, número al azar del navegador (32 cifras hexadecimales) · `v`, huella del texto visto (16) · `o`, lista de opciones: `analitica`, `externo`, `preferencias`, `publicidad` · `r: 1` si es el botón de un contenido | 204, o 200 `{"texto":true}` si falta el texto de `v`, o 429 si un tope impide guardarlo: el navegador lo repite en la página siguiente |
| `no` | `n` | 204 |
| `texto` | `v` · `x`, el texto (6 KB como máximo) | 204. Solo se guarda si `v` son las 16 primeras cifras de su SHA-256 y alguien ha aceptado esa versión |

- Se guarda en `medicion.db`, en `pruebas_cookies` y `textos_aviso`: número, web, dominio,
  cuenta, versión, opciones, fecha y fecha de retirada. **Nunca la IP ni el navegador.**
- El número lo crea el navegador, así que va aparte de `permisos` y nunca vale para medir.
- Un número repetido no cambia nada. El de un botón se usa una vez y no se retira.
- Se borra 3 años después de que el permiso termine (12 meses, su retirada o, en un botón, el
  momento). El texto, cuando ninguna prueba lo usa.
- **Eliminar la web no las borra**: la cuenta sigue respondiendo de esos permisos. Las borra el
  fin de la cuenta (eliminada, o con su supresión hecha), en un minuto; en la actividad queda una
  línea por web, `pruebas_cookies_borradas`, con dominio, versiones, cantidades y fechas. Antes hay
  que entregarlas al cliente. Las de una web sin cuenta, de Nubimio, cumplen siempre su plazo.
- Alcanzado el tope de textos de una web no se guarda otro, pero nunca se borra uno: es una prueba.
- Si una web llega a un tope, de permisos o de textos, la administración recibe un aviso.
- Al restaurar una copia no se retiran, porque aquí el permiso lo guarda el navegador.

## Reglas que no se cambian sin Ciberseguridad y Legal

- La web se identifica por el `Host`, nunca por un dato del envío.
- Solo mismo origen, JSON y esquema cerrado. Todo se responde con `204`, también lo
  descartado; solo devuelven algo `numero` y la aceptación de `/.nubimio/p`.
- El número lo genera el servidor. Uno que no haya creado él no vale.
- Ni una cabecera ni un cuerpo se escriben en el registro, tampoco en un error.
- Los topes están en `topes.ts`, cada uno con su prueba. Limitan los envíos inventados,
  no los evitan.
- En pantalla y en el CSV, el día y la parte del día, nunca la hora de una visita, y sin
  el número del visitante. «Visitante 3» es un orden dentro del periodo.
- El reparto por día de la semana y hora (`hours`) solo sale con periodos de 30, 90 y 365
  días y desde 50 visitas (`HORAS`, en `topes.ts`): con menos, o restando dos periodos
  parecidos, se sabría la hora de una visita.
- En la carpeta común con el medidor solo se lee y se escribe con `medicion/fichero.ts`: un
  enlace, una tubería o un fichero enorme no llegan a Skyway.
- Solo webs propias: no se puede activar si la cuenta ha aceptado o firmado algún documento
  (409). Si eso ocurre después, o la web pasa a la cuenta de un cliente, deja de medir y sus
  datos dejan de verse (`mideRecorridos`).
- El rótulo es «Visitantes únicos», con «Con cookies aceptadas» justo debajo de la cifra y el
  porcentaje de aceptación al lado. Sobre las cifras, «Cifras de las visitas con cookies
  aceptadas»; en el CSV, la aclaración va en la columna. Nunca se presenta como el total ni se estima el resto.
- No se cruza con nombres, correos, solicitudes ni registros de seguridad.

## Consultas

Las hace otro hilo (`consultor.ts`), con los ficheros en solo lectura: SQLite es síncrono y un
año de una web con muchas visitas tarda segundos. Van de una en una, con 20 segundos como máximo
y 10 en espera; pasado eso, la API responde 503.

## Al restaurar una copia

`medicion.db` y `recorridos.db` llevan la misma marca (`user_version`). Como los recorridos no van
en las copias, al restaurar no coincide: se dan por retirados **todos** los permisos, porque alguno
se pudo retirar después de la copia. Las pruebas y los totales se conservan, y la web vuelve a
preguntar a cada persona, como mucho una vez al día.

## API

Días naturales en hora de Madrid. `days`, de 1 a 366 (30 por defecto). 404 si la web no
tiene la analítica completa. Las cuatro primeras se abren también al panel de Nubimio
(`RUTAS_GESTION`): solo hay webs propias. Los agentes no usan ninguna: tienen un
resumen sin lo que describe a quien entra ([AGENTES.md](AGENTES.md), «Resultados de la
empresa»).

| Método | Ruta | Acceso | Devuelve |
|---|---|---|---|
| GET | `/api/analytics` | sesión o token | `{period, sites}`: resumen de cada web accesible |
| GET | `/api/analytics/:id` | proyecto | `{period, site}`: resumen y detalle |
| GET | `/api/analytics/:id/visits` | proyecto | `{period, page, more, visits}`: 10 visitas por página, con sus pasos. `page`, `contact=1` (con contacto) y `path` (que pasan por esa página) |
| GET | `/api/analytics/:id/visits.csv` | proyecto | Una fila por visita. Queda en la actividad |
| GET | `/api/analytics/:id/visitors/:number` | administrador | Todo lo de un número, para una solicitud de acceso |
| DELETE | `/api/analytics/:id/visitors/:number` | administrador | Borra sus recorridos y retira su permiso |
| GET | `/api/analytics/:id/consents` | administrador | La prueba del permiso de cookies: `{recording, versions}`, con los dominios, los permisos y el texto de cada versión. Con `number`, `{consent}`, también de un permiso de la analítica. Responde aunque la web ya no exista |

El resumen lleva `since`, `total`, `previous` (`null` si el periodo anterior no está
entero) y `consent` (`accepted`, `rejected`, `withdrawn`). El detalle añade `days`,
`pages`, `journeys`, `contacts`, `buttons`, `sources`, `campaigns`, `hours`, `provinces`,
`countries`, `devices`, `browsers`, `systems`, `languages` y `screens`. La forma exacta
está en `server/src/medicion/consultas.ts`. Una ruta o una procedencia a `null` son
«otras»: lo que pasó del tope de valores distintos.

### Atender una solicitud de datos

La persona ve su número en «Preferencias de cookies», en el pie de la web, y lo envía. Con
él, un administrador consulta o borra con las dos rutas de `visitors`. Sin número no se puede
saber qué datos son suyos.

## Al actualizar

`docker compose up -d` crea el contenedor `skyway-medidor` y el volumen `medicion`. No
recrea Traefik. Hasta activar una web no se recoge nada.

## Pruebas

- `server/test/medicion.test.ts`: permiso, retirada, copia restaurada, topes, `Host`, origen y borrados.
- `server/test/medicion-panel.test.ts`: API, accesos, CSV y consultas en otro hilo.
- `server/test/medicion-traefik.test.ts`: un Traefik real con dos webs. Necesita
  `TRAEFIK_BIN`; la CI la ejecuta siempre.
- El aviso y la medición, en un navegador real: `medicion/test/` de `skyway-tools`.
