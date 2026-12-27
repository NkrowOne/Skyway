# Plan de contratación automática y resiliente

**Estado:** propuesta de revisión, no implementación. **Base revisada:** main, versión 0.85.0 (23-12-2026). El propósito es reducir las intervenciones operativas y mantener controles de consentimiento, cobro, entrega y aislamiento. No contiene datos de clientes, secretos ni detalles sensibles de seguridad.

## 1. Qué existe y qué se conserva

Skyway es el registro del negocio; el Área de clientes consume su API servidor a servidor ([AREA-CLIENTES](AREA-CLIENTES.md), [UNIFICACION-NUBIMIO](UNIFICACION-NUBIMIO.md)). No se debe duplicar el registro de los pedidos o pagos en la web. El recorrido estándar puede continuar casi entero por sí solo:

| Etapa | Código / comportamiento actual | Propuesta |
|---|---|---|
| Solicitud y oferta | `requests.ts`, `presupuestointeresado.ts`, `routes/launch.ts`, `routes/portalservicios.ts`: solicitudes, presupuesto preparado para oportunidad interesada, ampliaciones automáticas con límites | Habilitar un camino de autoservicio de catálogo sin aprobación manual de cada borrador; mantener revisión humana de descuentos fuera de regla, contratación a medida y comunicación comercial que la requiera. |
| Aceptación y prueba | `quotes.ts`, `legal.ts`, `firmaautomatica.ts`, `confirmaciones.ts`: versión congelada, aceptación y tareas persistentes | Mantener versiones y evidencia, confirmar al cliente de forma automática, ofrecer indicadores de progreso. Nunca sustituir la aceptación del cliente. |
| Pago | `pagos.ts`, `stripe.ts`, `stripecuadre.ts`, `qonto.ts`, `routes/webhooks.ts`: conciliación y activación al cobrar | Conciliar automáticamente con un identificador de pedido, total y moneda; enviar lo ambiguo a una cola de excepción, sin iniciar por una mera notificación del cliente. |
| Cuotas/servicios | `quotes.ts`, `provision.ts`: inicio al cobrar, encolado de un trabajo por línea y reintentos | Hacer recuperable cada comprobación del inicio y separar excepciones de negocio de fallos transitorios. |
| Web, dominio y correo | `altaweb.ts`, `altaportal.ts`, `routes/altaweb.ts`: alta, pago extra, propiedad DNS, registro, buzones, privacidad y publicación | Mantener la máquina de estados, y exponer el progreso completo; hacer el camino feliz reproducible en pruebas integradas. |
| Operación y cierre | `pendientes.ts`, `scheduler.ts`, `resumendiario.ts`: bandeja, alertas, tareas periódicas y recordatorios | Medir el tiempo en cada fase; que cada caso excepcional tenga un motivo, dueño y siguiente paso. Seguir verificando la entrega antes de cerrar. |

## 2. Trabajo prioritario (PRs de implementación sucesivos)

### P0 — Invariant de activación y reconciliación

**Contexto:** `quotes.ts`: `startOnPayment`, `startPaidQuotesTick`, `onInvoicePaid`; [PRESUPUESTOS](PRESUPUESTOS.md), «Cuándo empiezan las cuotas y los servicios». Ya se guardan cobro y trabajos idempotentes, y se repasan cobros tras un reinicio. El modelo actual contempla una excepción de inicio que requiere actuación de administración.

- [ ] Diseñar una cola durable de recuperación del inicio: estado, causa normalizada, intentos, próximo intento, última actualización, identificador estable de presupuesto. Crear el trabajo de recuperación en transacción con el hecho que lo requiere. Evitar duplicar la verdad de `paid_at` o las suscripciones.
- [ ] Distinguir fallos recuperables del entorno de conflictos que requieren decisión (p. ej. incoherencia de configuración o contabilidad). Backoff acotado y escalado; un resultado incierto obliga a reconciliar antes de repetir efectos.
- [ ] Garantizar selección con prioridad y avance justo de trabajos ejecutables; ni un presupuesto en espera de pago ni uno de inicio manual bloquean una activación posterior que sí debe procesarse.
- [ ] Integrar en «Pendiente» y en el historial del presupuesto un estado legible y enlace a su resolución; cerrar automáticamente la incidencia tras verificar la activación.
- [ ] Mantener la política de cancelación, rectificación y pago tardío: no reactivar por error; cuando un pedido cancelado recibe dinero, no decidir automáticamente el destino del dinero.

**Aceptación:** pruebas con reloj controlado para fallo recuperable, reinicio entre cobro y activación y reentrega de evento; lote mixto superior al límite habitual; prueba de cobro concurrente exactamente una suscripción por línea/plan y un trabajo de provisión; ningún pedido impagado o con inicio manual se activa. Evento contradictorio o conflicto: queda visible como excepción. Ver `server/test/quotes.test.ts`, `server/test/provision.test.ts` y pruebas de Stripe/Qonto.

### P0 — Prueba integral de entrega (sin dinero ni correo reales)

**Contexto:** `provision.ts`, `altaweb.ts`, `altaportal.ts`, `confirmaciones.ts`, `scheduler.ts`. Hay pruebas específicas de los módulos, y CI ejecuta typecheck, lint, test, build, escudo e imagen. Añadir una prueba de contrato del circuito completo, distinta de esas pruebas.

- [ ] Preparar catálogo sintético con Pack Arranque, solo correo, dominio nuevo y ampliación; crear cliente ficticio sin reutilizar datos reales.
- [ ] Probar oferta automática → aceptación de una versión → factura → pago de proveedor simulado → activación → elección de dominio → requisitos legales y DNS → buzones → publicación/comprobación → confirmación de entrega.
- [ ] Doblar Mailway, registrador, pagos, DNS y correo mediante adaptadores de prueba; sin secretos, llamadas externas ni efectos económicos. Reusar las interfaces y dobles de `server/test/altaweb.test.ts` y `server/test/provision.test.ts` donde proceda.
- [ ] Matriz: dominio propio/nuevo, pago único/cero/primera cuota, mensual/anual, coste de dominio adicional, transferencia exacta/ambigua, pago tardío, caída de dependencias, reinicio en cada frontera crítica, doble entrega de evento y revocación del acceso.
- [ ] Acordar contrato de campos y estados con los clientes de la API. Una prueba de humo vinculada valida los consumidores con datos sintéticos, conservando compatibilidad durante el despliegue.

**Aceptación:** en la ruta normal no se exige intervención de administración; tan solo las decisiones reales del cliente (aceptación, datos/elección y DNS externo). Ningún registro o buzón se duplica. Factura, importe, prueba legal, suscripción, servicio y entrega concilian. Nunca se procesan cobros ni compras reales desde CI.

### P1 — Contratar directamente desde catálogo

**Contexto:** `presupuestointeresado.ts` prepara presupuestos de captación para revisión y `routes/portalservicios.ts` permite ampliaciones automáticas bajo límites. Son caminos distintos de contratar un producto estándar por iniciativa del cliente.

- [ ] Definir conjunto explícito de productos autopresupuestables y sus límites de cantidad, recurso, divisa, disponibilidad, impuestos y gastos de alta. Resolver precios y condiciones en servidor y congelar su versión.
- [ ] Compartir la lógica de catálogo y presupuestos existentes; crear una ruta de alta autoservicio con identificador estable de solicitud y respuesta repetible; no usar la API de administración como acceso de la web pública.
- [ ] Antes de cursar el presupuesto, comprobar disponibilidad y configuración mínima de cobro, facturación, legal y provisión; no mostrar opciones que no se pueden entregar.
- [ ] Unir estado de la captación y del pedido sin confundir aprobación de comunicaciones, baja comercial o condiciones de pago con el consentimiento contractual.
- [ ] Implementar primero un piloto desactivado por defecto y con una lista pequeña de productos estándar. Los pedidos especiales siguen en Solicitudes con el motivo.

**Aceptación:** mismo precio, impuestos y versión en la web, presupuesto e invoice; reenvío del mismo identificador no duplica el pedido; catálogo modificado no cambia la oferta aceptada; ninguna comunicación comercial se envía por activar esta función; cliente puede revisar y aceptar/cancelar conforme a los estados existentes.

### P1 — Estado único del pedido y autoservicio de incidencias

**Contexto:** `altaportal.ts` expone las altas y sus pendientes; `pendientes.ts` agrupa operaciones; `provision.ts` ofrece estados de trabajo. Evitar una máquina de estados duplicada: proyectar las fuentes existentes.

- [ ] Vista estable del recorrido: solicitud, presupuesto, aceptación, pago, activación, espera de dato del cliente, comprobación y entrega. Distinguir «en curso» de «requiere tu acción» y «requiere administración».
- [ ] Incluir próximo paso y enlace interno a la operación autorizada; tiempos previstos no son promesas. Usar código de excepción no sensible y traducir en el cliente.
- [ ] Métricas agregadas de tasa de contratación sin intervención, edad del trabajo recuperable, pedidos cobrados sin entrega, tiempo hasta entrega, avisos de confirmación, incidencias de conciliación. Alertas solo al superar umbral definido, sin contenidos personales ni credenciales.
- [ ] Revisar la entrega de las confirmaciones y recordatorios con claves estables de envío: reintentar errores inequívocos, conciliar los resultados inciertos; mantener decisiones recientes de no repetir envíos ambiguos.

**Aceptación:** estado consistente entre panel/portal tras recargar; pruebas de aislamiento por cuenta, de estados terminales, de recuperación y de alerta resuelta una sola vez; una incidencia cerrada no reaparece sin una causa nueva.

### P1 — Revisión defensiva continua

**Contexto:** [AUDITORIA](AUDITORIA.md), [AUDITORIA-FACTURACION](AUDITORIA-FACTURACION.md), configuración Dependabot y CI. Ya existen controles de autenticación, aislamiento, auditoría y pruebas; no se propone sustituirlos.

- [ ] Revisar el estado efectivo de protecciones de rama/rulesets y GitHub Security; exigir checks aplicables y revisión de cambios sensibles. La comprobación de configuración real debe hacerla un administrador; no alterar permisos, secretos ni protecciones en este PR.
- [ ] Añadir (si no existieran) análisis de dependencias y secretos, SBOM/escaneo de las imágenes y análisis estático al flujo de CI. Evaluar primero las alertas vigentes y crear excepciones de riesgo con dueño, fecha y motivo, no ignorarlas de modo global. Mantener la política de dependencias y el conjunto de pruebas actual.
- [ ] Revisar las recomendaciones de endurecimiento documentadas y comprobar si siguen pendientes en código. Priorizar revocación de sesiones, redacción de datos sensibles y control de mínimos privilegios. Los detalles de cualquier hallazgo explotable se gestionan de forma privada.
- [ ] Añadir pruebas que demuestren que el flujo de compra no amplía acceso a panel, recursos ni datos de otra cuenta, y que reentregas de webhooks autenticados no duplican efectos.
- [ ] Documentar revisión privada antes de incorporar rutas o privilegios nuevos. No incluir datos de clientes, tokens, registros de producción ni rutas de ataque en el PR público.

**Aceptación:** inventario de checks y controles con propietario; pruebas negativas de permisos y de firma de eventos; reporte sin secretos ni datos identificativos; dependencias críticas con resolución o excepción justificada. La configuración de producción o las vulnerabilidades no comprobadas se etiquetan como pendientes de validación, no como hallazgos confirmados.

## 3. Dependencias y despliegue

1. Recuperación del inicio y pruebas de regresión; sin cambios de contrato público.
2. Pruebas integral de contrato y proyección del estado; acordar consumidores.
3. Activar piloto de autoservicio solo en entorno de ensayo, con proveedores simulados.
4. Validar configuración efectiva, documentación, copia y plan reversible; desplegar por el procedimiento existente y tras revisión humana.
5. Extender por producto con métricas y detener nuevas contrataciones del piloto si existe discrepancia entre cobro, contrato y entrega. No cancelar ni destruir servicios del cliente automáticamente para volver atrás.

**Control de seguridad:** automatizar la ejecución, no los derechos de decisión. No omitir aceptación legal, prueba de control del dominio, aprobación para gastos no cubiertos, tratamiento de pagos ambiguos o revisión de comunicaciones que la necesiten. No usar IA para decidir identidad, cobro o autorización.

## 4. PRs y verificación de esta revisión

- `#449` (fusionado): prepara el presupuesto de un interesado; este plan conserva su revisión para las comunicaciones que la requieran.
- `#455` (fusionado): no repetir envío de resultado incierto; conservar esa distinción también en contratación.
- `#459`, `#460`, `#113` (abiertos al revisar): cambios independientes de privacidad comercial, textos de alertas y TLS; no se modifican aquí.
- `#464` (fusionado): versión 0.85.0; referencia del estado inspeccionado.

**Alcance de comprobación:** lectura de documentación, código y nombres/casos de pruebas de la rama principal, configuración CI y metadatos de PR. Este PR solo documenta y no cambia código ejecutable. No se han ejecutado pruebas ni consultado configuración o datos reales de producción. Las medidas propuestas deben implementarse en PRs independientes y demostrar los criterios antes de darse por hechas.
