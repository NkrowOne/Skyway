# Visitas de las webs

Cuántas visitas recibe cada web alojada, desde dónde llegan y qué páginas se
ven. El cliente las consulta en el Área de clientes y Nubimio, en su panel. No
tiene coste externo: se cuentan en el propio servidor.

## Qué se cuenta

- **Página vista**: una navegación (`GET` con respuesta 200 o 304) de una persona
  con su navegador. La marca es la cabecera `Sec-Fetch-Dest: document`. No
  cuentan los robots, la vigilancia de Skyway ni lo que el navegador carga por adelantado.
- **Visita**: una página vista a la que no se llega desde la misma web.
- **Procedencia**: el dominio desde el que se llega (`directo` si no se sabe).
- **Móvil**: visitas desde un teléfono o una tableta.

No se identifica a nadie, así que no hay «visitantes únicos»: quien vuelve por la
tarde cuenta otra vez. Los textos dicen siempre «visitas».

Para visitantes únicos y recorridos, con aviso de cookies, está la analítica
completa: [ANALITICA.md](ANALITICA.md).

## Cómo funciona

1. Traefik tiene el registro de accesos apagado en sus puntos de entrada. Cada
   web que mide lo enciende en su router (`observability.accesslogs`,
   `docker/containers.ts`). El panel de Skyway y Mailway nunca se registran.
2. Traefik escribe en `registro-visitas`, un volumen en memoria (32 MB). Nunca
   toca el disco ni entra en las copias externas.
3. Cada minuto, Skyway aparta el fichero, pide a Traefik que abra otro
   (`SIGUSR1`), suma, guarda los totales en SQLite y lo borra. La señal se envía
   desde dentro del contenedor, nunca con `docker kill`: Docker la apuntaría como
   una parada manual y Traefik no volvería a arrancar tras un fallo o un reinicio.

Si contar falla o el volumen se llena, se dejan de anotar visitas y las webs
siguen igual.

## Qué webs miden

| `config.visitas` | Significado |
|---|---|
| `'auto'` | Como nace todo servicio nuevo. Mide si el proyecto no tiene cuenta o si su cuenta ha aceptado el contrato de encargo y las condiciones de dominios. Las maquetas (`maqueta-<slug>`) no miden: diría si un negocio ha abierto su propuesta. |
| `true` | Mide. Lo activa una persona en Ajustes del servicio → Visitas. |
| `false` o ausente | No mide. Así siguen los servicios anteriores a la 0.57.0. |

El cambio se aplica al volver a desplegar.

`config.visitasSolo` (por la API: `PATCH /api/services/:id`) limita la medida a
unas rutas: `/` es solo la portada y cualquier otra incluye lo que cuelga de ella.
**Es obligatorio en una web con enlaces secretos en la ruta** (`/presupuesto/<token>`):
lo que no está en la lista nunca llega al registro. Lo hace un segundo router,
`<router>-medida`, con esas rutas.

## Privacidad

- El registro no lleva la IP, las cookies, `Authorization` ni los parámetros de la
  dirección. Es una lista cerrada de campos en `docker-compose.yml`.
- La dirección desde la que se llega (`Referer`) está en memoria un minuto como
  máximo; solo se guarda su dominio. Una web con enlaces secretos debe enviar
  `Referrer-Policy: strict-origin` en esas páginas.
- Un tramo de la ruta que parezca un secreto o un dato personal se guarda como «…»
  (`rutaPublica`).
- Topes por web y día: 200 páginas y 60 procedencias. El resto suma en «otras».
- Conservación (`plazos.ts`): totales, 25 meses; páginas y procedencias, 13 meses.
- Sin cookies ni identificadores no hace falta aviso de consentimiento, pero la
  política de privacidad de la web debe informar del recuento. El alta automática
  (`altaweb.ts`) publica cada web con su «Aviso legal y privacidad», que lo dice, y
  con `'auto'`: `CUENTA_VISITAS` cambia las dos cosas a la vez.

## API

Días naturales en hora de Madrid. `days`, de 1 a 366 (30 por defecto).
`recording: false` significa que Traefik todavía no escribe el registro: los ceros
no significan nada.

`GET /api/portal/accounts/:ws/visits?days=30` (clave `skp_`, solo el propietario):

```json
{
  "period": 30,
  "recording": true,
  "sites": [{
    "id": "svc_1", "name": "Web", "domain": "ejemplo.es", "since": "2027-01-04",
    "total": { "visits": 120, "pageviews": 310 },
    "previous": { "visits": 90, "pageviews": 200 },
    "mobileVisits": 80,
    "days": [{ "day": "2027-01-04", "visits": 4, "pageviews": 9 }],
    "pages": [{ "path": "/", "pageviews": 200 }, { "path": null, "pageviews": 5 }],
    "sources": [{ "source": "Google", "visits": 70 }, { "source": "directo", "visits": 40 }]
  }]
}
```

`previous` es `null` si el periodo anterior no está entero. `path` o `source` a
`null` son las demás.

`GET /api/visits` y `GET /api/visits/:id` dan lo mismo para el panel, con el
proyecto y el cliente de cada web. La lista no lleva el detalle por día.

```json
{ "project": { "id": "prj_1", "name": "Web de Ejemplo" }, "client": { "id": "wsp_1", "name": "Ejemplo" } }
```

`client` es la cuenta del proyecto y es `null` si no tiene. `GET /api/visits/:id` añade
`analytics`: si la web tiene también la analítica completa.

## Al actualizar a la 0.57.0

`docker compose up -d` recrea Traefik, porque cambian sus opciones y su volumen:
**todas las webs se cortan unos segundos**. Hasta entonces, `recording` es `false`.

## Pruebas

`server/test/visitas.test.ts` y `server/test/visitas-traefik.test.ts`. La segunda
arranca un Traefik real con las opciones del compose y comprueba que ni la IP ni un
secreto llegan al registro; necesita `TRAEFIK_BIN` y la CI la ejecuta siempre.
