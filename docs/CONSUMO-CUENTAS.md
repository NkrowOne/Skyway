# Modo de consumo de las cuentas: la cuota como tope real

Este documento describe el modo de consumo de una cuenta (workspace), cómo se
aplica el tope, cómo se factura el exceso y el **contrato de la API** con el que
el panel de Nubimio (clave de gestión `skg_`) lo lee y lo cambia. El código vive
en `server/src/tope.ts` (reparto y guardas), `server/src/quota.ts` (modo y tope
efectivos), `server/src/metrics.ts` y `server/src/db.ts` (medida y exceso).

## 1. Qué cambia y qué no

- **Una cuenta que ya existía no cambia.** La migración la deja en `sin_tope` de
  forma explícita: sus servicios siguen como estaban y la cuota no frena nada,
  igual que antes. El administrador pasa cada cuenta a mano.
- **Una cuenta nueva hereda el modo de su plan** (`cerrado` por defecto): nace con
  tope real.
- Los planes que ya existían quedan en `cerrado`. Como sus cuentas están en
  `sin_tope`, tampoco les cambia nada.

## 2. Los tres modos

| Modo | Tope de la suma de límites | Facturación de uso |
|---|---|---|
| `cerrado` | La cuota (CPU y RAM). | No se factura uso por los medidores de exceso. |
| `ampliable` | El techo (por dimensión), nunca menor que la cuota. | Lo consumido por encima de la cuota, hora a hora. |
| `sin_tope` | Ninguno: comportamiento anterior. Solo para cuentas que ya existían. | — |

- El plan lleva `consumption_mode` (`cerrado` o `ampliable`; nunca `sin_tope`),
  un techo por dimensión (`cpu_ceiling` en núcleos, `memory_ceiling_mb`) y los
  productos del catálogo que cobran su exceso (`overage_products`).
- La cuenta hereda el modo y los techos del plan o tiene los suyos
  (`consumption_mode`, `cpu_ceiling`, `memory_ceiling_mb`; `null` = hereda), igual
  que con `cpu_cores` o `memory_mb`.
- Sin techo puesto, el techo es la cuota: una cuenta `ampliable` sin techo se
  comporta como `cerrado`.
- **Falla cerrado.** En `ampliable`, el techo de una dimensión solo cuenta si la
  cuenta tiene una suscripción **activa** a un producto con el medidor de exceso
  de esa dimensión. Sin ella, el tope de esa dimensión es la cuota. Además:
  - una cuenta no se puede dejar en `ampliable` con un techo sobre la cuota sin
    ese producto (409 `overage_product_required`);
  - un plan `ampliable` con techo sobre la cuota no se guarda sin sus productos
    de exceso (409 `overage_product_required`);
  - la suscripción que cobra el exceso de una cuenta así no se puede pausar,
    cancelar ni eliminar (409 `overage_product_required`): antes hay que pasar la
    cuenta a `cerrado` o igualar el techo a la cuota.

## 3. El tope (modelo ResourceQuota + LimitRange)

En una cuenta `cerrado` o `ampliable`:

- **Todo servicio lleva límite de CPU y de RAM**, y la suma de límites × réplicas
  nunca pasa del tope. No hay cgroups padre ni contenedores privilegiados: solo
  los límites por contenedor de Docker (`NanoCpus`, `Memory`, `MemorySwap`).
- Los límites que pone Skyway se guardan en la configuración del servicio como
  límites normales (`cpus`, `memoryMb`) y se marcan en `limitesAuto`
  (`{cpu?: true, memory?: true}`). Se ven y se cambian en Ajustes → Recursos; al
  cambiarlos a mano, la marca de esa dimensión desaparece.
- **Servicio nuevo sin límite**: recibe uno por defecto de lo que queda (0,5
  núcleos y 512 MB por contenedor si caben), guardando el mínimo para cada
  servicio que la cuenta aún puede crear. Si no queda ni el mínimo (0,1 núcleos,
  64 MB): 409 «no queda cuota: baja el límite de otro servicio o amplía la cuota».
- **Servicio nuevo con límite**: tiene que caber (409 si no).
- **Editar**: no se puede dejar un servicio sin límite (409 `limit_required`), y
  subir un límite o las réplicas por encima del tope se rechaza (409). Mantener o
  bajar siempre se admite.
- **Bajar la cuota o el techo** (en la cuenta o en su plan), o **cambiar a un plan
  más pequeño**, por debajo de la suma de límites: 409 `cap_conflict`.
- **Mover un proyecto** a una cuenta con tope: sus servicios entran con límite
  (el que no lo traiga recibe uno del reparto) y todos tienen que caber; si no,
  409 `cap_conflict` y el proyecto no se mueve.

Las guardas están en `createService` y `updateService` (`db.ts` llama a
`tope.ts`): todo camino que cree o cambie un servicio pasa por ellas (panel,
imágenes, repositorios, bases de datos, plantillas y pilas, importación de
Railway, réplicas, integraciones y API). Las pilas y plantillas se crean en una
transacción: si un servicio no cabe, no se crea ninguno.

### Pasar una cuenta a `cerrado` o `ampliable`

`PATCH /api/workspaces/:id` con `consumptionMode`. Antes de cambiar nada, la API
calcula el **reparto** de lo que queda del tope entre los contenedores sin
límite:

- **CPU**: a partes iguales entre contenedores (cada réplica cuenta como uno).
- **RAM**: en proporción a lo que usa ahora cada servicio; el que no da dato
  (parado) pesa como la media de los que sí, y a partes iguales si ninguno lo da.
  Nadie baja de 64 MB.

Y responde:

- **409 `cap_conflict`** (no se salta con `forzar`): los límites ya escritos
  suman más que el tope, o no queda ni el mínimo para los que no tienen. Hay que
  subir la cuota o bajar límites.
- **409 `cap_ram_risk`**: a algún servicio le tocaría menos RAM de la que usa
  ahora con un margen del 25 %. Un límite así lo puede matar (OOM). No se cambia
  nada. Se puede subir la cuota, fijar antes el límite de ese servicio, o repetir
  con `forzar: true` sabiendo qué servicios pueden caerse (vienen en `reparto`).
- **200**: se guarda el modo, se escriben los límites y se aplican **en caliente**
  a los contenedores en marcha (`docker update`); los parados los toman al
  crearse. La CPU no tiene riesgo (solo va más lento) y se aplica siempre.

Las dos respuestas 409 y la 200 llevan `reparto`. `POST
/api/workspaces/:id/consumption/preview` devuelve el mismo reparto sin cambiar
nada: es lo que el panel enseña antes de confirmar.

## 4. Facturar el exceso en `ampliable`

- Dos medidores de catálogo: `cpu_core_hour_overage` (núcleo·h sobre la cuota) y
  `mem_gb_hour_overage` (GB·h sobre la cuota). **El precio lo pone el operador**
  en un producto «Por uso» o «Por tramos»; Skyway no siembra ninguno.
- **Exceso de una hora** = lo que la cuenta entera consumió de verdad en esa hora
  menos su cuota × 1 h, nunca negativo. CPU en núcleo·h; RAM en GB·h (la cuota en
  MB × 1024² bytes, dividida entre 10⁹, como `mem_gb_hour`).
- Se usa la **cuota vigente en cada hora**: el monitor la anota en
  `workspace_quota_hourly` (`workspace_id`, `hour`, `mode`, `cpu_cores`,
  `memory_mb`). Si la cuota cambia dentro de una hora vale la mayor. Una hora en
  `cerrado` o `sin_tope`, o sin cuota anotada, no genera exceso.
- El exceso del ciclo es una lectura del histórico (`workspaceOverageRange`):
  regenerar el borrador da lo mismo y no duplica nada.
- **Planes y presupuestos**: un plan `ampliable` indica qué productos cobran su
  exceso (`overage_products`). Al asignar ese plan a una cuenta —a mano, al
  crearla, o por la provisión `hosting_plan` de un presupuesto aceptado— la
  cuenta queda suscrita a ellos (sin duplicar las que ya tenga).
- **En el presupuesto**, la línea de un plan de alojamiento lleva su condición
  (`condition`, congelada en la versión enviada y unida a la descripción en lo que
  ve el cliente y en el PDF): «Consumo cerrado: el servicio no consume más de lo
  contratado…» o «Consumo ampliable: … el uso por encima de lo incluido se
  factura (CPU: 0,05 € por núcleo·h; …)» con el precio del producto del catálogo.

## 5. La medida «núcleo·h» y «GB·h»

- **Núcleo·h**: 1 núcleo al 100 % durante 1 hora. **GB·h**: 1 GB de RAM ocupado
  durante 1 hora. Miden el uso para facturar; no son un límite.
- La RAM ocupada se cuenta como en `docker stats`: sin la caché de ficheros
  inactiva, que el kernel libera cuando hace falta. La usan también la alerta de
  memoria alta y los paneles.
- El monitor muestrea cada 30 s. Por cada réplica acumula en el cubo horario los
  **nanosegundos de CPU** entre dos lecturas del contador acumulado de Docker
  (`cpu_stats.cpu_usage.total_usage`) del mismo contenedor, y los **bytes ×
  segundos** de RAM (media de las dos lecturas por el tiempo entre ambas).
  Columnas `cpu_ns` y `mem_byte_s` de `service_metrics_hourly`.
- Un servicio que corre 10 minutos a 1 núcleo cuenta 0,17 núcleo·h (antes, 1).
- Sin línea base (primera lectura, contenedor recreado, contador que retrocede)
  el intervalo **no se cobra**. De un hueco mayor de 2 minutos solo se cobran 2.
- **Los cubos anteriores** (sin las columnas nuevas) se siguen leyendo con la
  fórmula antigua (media de las muestras × 1 h). No se reescribe el histórico ni
  las facturas emitidas. El cubo que estaba a medias al actualizar tampoco mezcla
  las dos medidas.
- Una sola fórmula para todas las lecturas (`CPU_PCT_HORAS_SQL` y
  `MEM_BYTE_HORAS_SQL` en `db.ts`): uso de la cuenta, serie, por proyecto,
  facturación, exceso, API de gestión y Área de clientes.

## 6. Contrato de la API (para el panel de Nubimio)

Todos los campos nuevos son **opcionales al escribir** y se **añaden** a las
respuestas que ya existían: un cliente que no los envíe ni los lea sigue
funcionando igual. Las rutas de esta sección están en `RUTAS_GESTION`.

### Planes — `GET /api/plans`, `POST /api/plans`, `PATCH /api/plans/:id`

Campos nuevos de cada plan (lectura y escritura):

| Campo | Tipo | Por defecto | Significado |
|---|---|---|---|
| `consumption_mode` | `"cerrado"` \| `"ampliable"` | `"cerrado"` | Modo de consumo de sus cuentas. |
| `cpu_ceiling` | número \| `null` | `null` | Techo de CPU (núcleos) en `ampliable`; `null` = la cuota. |
| `memory_ceiling_mb` | entero \| `null` | `null` | Techo de RAM (MB) en `ampliable`; `null` = la cuota. |
| `overage_products` | `string[]` (ids del catálogo) | `[]` | Productos que cobran el exceso. |

Errores al escribir:

- 400: un techo menor que la cuota del plan; un producto de exceso que no existe,
  está archivado o no tiene medidor de exceso.
- 409 `overage_product_required`: `ampliable` con un techo sobre la cuota y sin
  producto con el medidor de esa dimensión.
- 409 `cap_conflict`: el cambio dejaría a una cuenta del plan con sus límites por
  encima del tope (el mensaje nombra la cuenta).

Al guardar un plan `ampliable`, sus cuentas quedan suscritas a sus productos de
exceso.

### Cuentas — `GET /api/workspaces`, `GET /api/workspaces/:id`

Cada cuenta añade `consumption`:

```json
{
  "consumption": {
    "mode": "ampliable",
    "inherited": true,
    "cpuCeiling": 4,
    "memoryCeilingMb": 4096,
    "cpuCeilingOwn": null,
    "memoryCeilingMbOwn": null,
    "overage": { "cpu": true, "memory": false },
    "cap": { "cpuCores": 4, "memoryMb": 2048 }
  }
}
```

- `mode`: modo efectivo (`cerrado`, `ampliable` o `sin_tope`); `inherited`: lo
  marca el plan.
- `cpuCeiling`, `memoryCeilingMb`: techo efectivo configurado (nunca menor que la
  cuota). `cpuCeilingOwn`, `memoryCeilingMbOwn`: los propios de la cuenta (`null`
  = los del plan).
- `overage`: dimensiones con una suscripción activa que cobra su exceso.
- `cap`: tope real de la suma de límites, o `null` en `sin_tope`. En el ejemplo,
  la RAM no tiene quien cobre su exceso y su tope es la cuota.
- `allocation` (ya existía) es lo **reservado**: la suma de límites × réplicas.
  `allocation.unlimited` cuenta los servicios sin límite (siempre 0 con tope).

`GET /api/gestion/alojamiento` añade el mismo `consumption` a cada cuenta.

### Cuentas — `PATCH /api/workspaces/:id`

Campos nuevos del cuerpo:

| Campo | Tipo | Significado |
|---|---|---|
| `consumptionMode` | `"cerrado"` \| `"ampliable"` \| `"sin_tope"` \| `null` | Modo propio; `null` = hereda el del plan. |
| `cpuCeiling` | número \| `null` | Techo propio de CPU (núcleos); `null` = el del plan. |
| `memoryCeilingMb` | entero \| `null` | Techo propio de RAM (MB); `null` = el del plan. |
| `forzar` | booleano | Aplica el reparto aunque algún servicio pueda caerse por RAM. |

Respuesta 200: `{workspace}` y, si el cambio ha puesto o movido el tope,
`reparto`, `aplicados` (servicios con el límite ya aplicado en caliente) y
`pendientes` (lo tomarán al desplegar).

Errores: 400 `validation` (techo menor que la cuota), 409
`overage_product_required`, 409 `cap_conflict` y 409 `cap_ram_risk` (los dos
últimos con `reparto`). Un PATCH que no toca plan, cuota de CPU/RAM, modo ni
techos no hace ninguna de estas comprobaciones.

### Vista previa — `POST /api/workspaces/:id/consumption/preview`

Cuerpo (todo opcional): `planId`, `cpuCores`, `memoryMb`, `consumptionMode`,
`cpuCeiling`, `memoryCeilingMb`, con el mismo significado que en el PATCH. No
cambia nada. Respuesta:

```json
{
  "consumption": { "mode": "cerrado", "cap": { "cpuCores": 2, "memoryMb": 2048 } },
  "reparto": {
    "cap": { "cpuCores": 2, "memoryMb": 2048 },
    "lineas": [
      {
        "serviceId": "svc_…", "name": "web", "replicas": 1,
        "cpus": 0.5, "memoryMb": 512,
        "cpuAsignada": true, "memoriaAsignada": true,
        "usoMemoriaMb": 310, "riesgoRam": false, "aviso": null
      }
    ],
    "total": { "cpuCores": 2, "memoryMb": 2048 },
    "bloqueos": [],
    "riesgos": [],
    "cambios": true
  },
  "error": null,
  "requiereForzar": false
}
```

- `lineas[].cpus` y `memoryMb` son por contenedor; `cpuAsignada` y
  `memoriaAsignada` dicen si el límite lo pone este reparto o ya estaba escrito.
- `bloqueos`: `{code: "suma_sobre_tope" | "sin_hueco", dimension: "cpu" |
  "memory", message}`. Con alguno, el PATCH responde 409 `cap_conflict`.
- `riesgos`: ids de los servicios con `riesgoRam`. Con alguno (y sin bloqueos),
  `requiereForzar` es `true` y el PATCH pide `forzar`.
- `error`: motivo por el que el PATCH se rechazaría tal cual, o `null`.
- `reparto` es `null` si la cuenta quedaría en `sin_tope`.

### Uso de ahora — `GET /api/workspaces/:id/usage/now`

`{available, cpuCores, memoryMb, running}`: la CPU y la RAM que consumen los
contenedores de la cuenta en este momento (`available: false` sin Docker). Es el
«uso ahora» de la tarjeta «Cuota de recursos», distinto de lo reservado.

### Catálogo — `POST /api/products`, `PATCH /api/products/:id`

`meter` admite además `cpu_core_hour_overage` y `mem_gb_hour_overage`.

### Presupuestos

Cada línea de un producto con provisión `hosting_plan` lleva `condition` (texto)
en las vistas de administración. En lo que ve el cliente (`/api/portal/*`, enlace
público y PDF) el texto va unido a `description`, sin campo aparte.

### Área de clientes

`plan` añade `consumption`: `{mode, cpuCeiling, memoryCeilingMb}` (los dos últimos
son el tope real, `null` en `sin_tope`). Sin precios.

## 7. Límites conocidos

- La construcción de imágenes y las copias de validación de un despliegue sin
  corte no cuentan contra el tope: durante un relevo conviven unos segundos la
  copia vieja y la nueva.
- El corte por impago pausa todas las suscripciones, también la que cobra el
  exceso: mientras dure, el tope de la cuenta vuelve a ser su cuota para límites
  nuevos, pero los límites ya escritos por encima de ella no se bajan solos.
- El disco y los recuentos (proyectos, servicios, usuarios) siguen como estaban.
