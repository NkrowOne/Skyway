# Vigilancia del ciclo de vida de IA (operador)

Se ejecuta automáticamente con el scheduler de Skyway, una vez al día, incluso sin Docker. No llama a generación de texto. De cambiar los modelos retirados se ocupa «Cambio automático», más abajo. Las tres consultas son GET sin credenciales a documentación oficial, con destino fijo, sin redirecciones, límite de 1 MB y 12 s por proveedor; no dependen de GitHub Actions.

## Qué comprueba

- Modelos permitidos en el gateway de proveedores configurados, modelos explícitos de claves vigentes (incluso suspendidas) e IA interna configurada.
- Solicitudes registradas por el gateway en `ai_usage_hourly` durante los últimos 30 días, agrupadas por proveedor/modelo. Una clave puede asociarse a un proyecto; las demás se distinguen como cuentas sin proyecto vinculado. El tráfico entre servicios del mismo proyecto no se atribuye falsamente a un servicio concreto.
- Modelos declarados por servicio (aunque aún no haya consumo). Solo se consultan los campos explícitos `OPENAI_MODEL`, `ANTHROPIC_MODEL`, `GEMINI_MODEL`, `GOOGLE_GEMINI_MODEL`, `AI_MODEL`, `SKYWAY_AI_MODEL`, `GEMINI_TRANSLATION_MODEL`, `GEMINI_SOCIAL_MODEL`, `GEMINI_VIDEO_MODEL`, `NUBIMIO_CHAT_MODELO` y `SKYWAY_WATCHDOG_MODELS`. El último admite hasta 20 IDs de modelo en un array JSON, por ejemplo `["gemini-4-neon","gpt-6-luna"]`, si el programa usa IDs codificados o un proveedor directo. No modifica la aplicación. La configuración de servicio prevalece sobre la misma variable heredada del proyecto; valores con interpolaciones o formatos desconocidos no se consideran identificadores confirmados.
- Datos publicados por [Google Gemini](https://aistudio.google.com/docs/deprecations), [OpenAI](https://developers.openai.com/api/docs/deprecations) y [Anthropic](https://platform.claude.com/docs/en/about-claude/model-deprecations). IDs exactos; cuando OpenAI anuncia varias fechas para el mismo ID según la superficie de API, el aviso usa la primera fecha publicada y pide comprobar el endpoint concreto; no se retrasa al último anuncio. En Anthropic, el alias sin fecha (`claude-opus-4-5`) se retira con su versión fechada; en los demás proveedores no se presume equivalencia. La presencia de un modelo nuevo no denota obsolescencia del anterior.
- Retirada publicada (crítica), cambio de enrutamiento (aviso), retirada anunciada (90 días, crítica en últimos 14), fecha mínima (aviso, no declara apagado) y modelo heredado (aviso). Dedupe por modelo, estado, fecha y severidad. Si la fuente falla se mantiene la última observación y se avisa de cobertura incompleta y reintenta solo las fuentes fallidas a partir de una hora; ningún fallo de red denuncia por sí solo un modelo retirado.

## Uso

- Alertas del panel del operador y sus canales configurados: mensaje sin nombres de clientes, claves, textos ni datos de facturación. Solo se avisa de lo que el cambio automático no resuelve. Los modelos que solo se ofrecen (permitidos y sin uso) se avisan juntos por proveedor, estado y fecha; los que se usan, uno a uno. Si cambia el formato de los avisos (`FORMATO`), se rehacen en la primera pasada tras publicar.
- API de administración `GET /api/ai/gateway/lifecycle`, sin caché: informe con IDs de proyectos/cuentas/servicios para localizar los afectados, fuentes y fecha, configuración/uso y avisos. Requiere administración y no permite clave de gestión. `GET /api/ai/gateway/lifecycle/summary` devuelve solo recuentos, fuentes y modelos con avisos públicos; preparada para autorización explícita en el perfil de consulta de agentes (PR #470, no se habilita implícitamente).
- `informe: null` significa que todavía no se ha completado una comprobación. `ok: false` indica fuente no verificada en ese ciclo. `at` conserva la última lectura válida. `desactualizado` en resumen indica más de dos días sin ciclo completo. `SKYWAY_AI_WATCHDOG=off` desactiva el watchdog; también respeta `SKYWAY_AI_PRICES_SYNC=off` en entornos sin red.
- Para migrar a mano (sin sustituto, o con el cambio automático desactivado): confirmar impacto y endpoint, revisar precio, herramientas, formato, límites, privacidad y disponibilidad; probar con datos sintéticos, comparar calidad/latencia/coste por tarea; desplegar con aprobación y verificar el servicio afectado. Quitar el modelo de la lista requiere revisar dependencias activas. La ausencia de uso reciente no prueba que una web no lo necesite.

## Cambio automático

Decisión de Eduardo del 25-12-2026: los modelos retirados se cambian sin intervención, con aviso a quien los usa. Código en `aisustitutos.ts` (qué y cuándo) y `aialias.ts` (quién responde por quién). Se desactiva en «IA → Cambios de modelo».

- **Sustituto**: siempre del mismo proveedor. Primero, el que recomienda; si sube más de un 25 % (`MAX_SUBIDA_PCT`, media de tres partes de entrada y una de salida), el más parecido en gama y precio. Se comprueba que la clave del operador lo tiene. Sin ninguno válido no se cambia nada y se avisa a la administración. Si el proveedor ya responde con otro modelo, se adopta ese.
- **Cuándo**: sin uso, al detectarlo. En uso, 7 días antes de la retirada; hasta entonces y durante esos 7 días se puede deshacer.
- **Gateway**: la petición al modelo anterior la atiende el nuevo, con los mismos topes, y se mide al coste real. Una clave limitada al anterior sirve para su sustituto. Si el nuevo rechaza la petición (400), se repite una vez sin los parámetros que ya no admite.
- **Servicios** que nombran el modelo en una variable: se cambia y se despliega con la misma imagen, de uno en uno, de 5 a 8 h (Madrid). Si el despliegue falla, se restablece la variable y se avisa. No se toca un servicio con otros cambios sin desplegar ni se arranca uno parado. Un modelo escrito en el código (`SKYWAY_WATCHDOG_MODELS`) sigue avisando.
- **Clientes**: un correo por cuenta y cambio (`ai_model_change`). Con coste y margen, una subida no se cobra hasta 30 días después del aviso, y nunca si no se ha podido avisar.
- **Deshacer**: en el panel o con `POST /api/ai/gateway/sustituciones/deshacer`. Vuelve el modelo anterior al gateway y no se repite; las variables ya cambiadas en un servicio se cambian allí.

## Cobertura pendiente

La detección automática no ve llamadas directas de cliente ni modelos no declarados que nunca han llamado al gateway. Declarar el modelo indica configuración, no prueba de ejecución. Complementar con la revisión de código periódica y el registro de modelos/dependencias al desplegar cada servicio (sin inspección de secretos), y migrar las aplicaciones a la pasarela común. Una lista de modelos de proveedor no garantiza permisos ni disponibilidad de inferencia. Las fuentes públicas pueden cambiar de formato; parser defensivo, prueba de fixtures y alerta de cobertura. Nunca se ejecuta la información remota como código.

## Pruebas

`npm run test -w server -- test/aiciclo.test.ts test/aisustitutos.test.ts` (fixtures sintéticos, SQLite aislada; red y canales simulados); `npm run typecheck -w server`. La lectura manual de las tres URLs oficiales en diciembre de 2026 permite comprobar el formato existente independientemente del fixture. No se necesita un token de proveedor para estas consultas públicas.
