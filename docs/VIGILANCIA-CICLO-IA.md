# Vigilancia del ciclo de vida de IA (operador)

Se ejecuta automáticamente con el scheduler de Skyway, una vez al día, incluso sin Docker. No llama a generación de texto ni cambia el modelo, el precio, la clave ni el despliegue. Las tres consultas son GET sin credenciales a documentación oficial, con destino fijo, sin redirecciones, límite de 1 MB y 12 s por proveedor; no dependen de GitHub Actions.

## Qué comprueba

- Modelos permitidos en el gateway de proveedores configurados, modelos explícitos de claves vigentes (incluso suspendidas) e IA interna configurada.
- Solicitudes registradas por el gateway en `ai_usage_hourly` durante los últimos 30 días, agrupadas por proveedor/modelo. Una clave puede asociarse a un proyecto; las demás se distinguen como cuentas sin proyecto vinculado. El tráfico entre servicios del mismo proyecto no se atribuye falsamente a un servicio concreto.
- Modelos declarados por servicio (aunque aún no haya consumo). Solo se consultan los campos explícitos `OPENAI_MODEL`, `ANTHROPIC_MODEL`, `GEMINI_MODEL`, `GOOGLE_GEMINI_MODEL`, `AI_MODEL`, `SKYWAY_AI_MODEL` y `SKYWAY_WATCHDOG_MODELS`. El último admite hasta 20 IDs de modelo en un array JSON, por ejemplo `["gemini-4-neon","gpt-6-luna"]`, si el programa usa IDs codificados o un proveedor directo. No modifica la aplicación. La configuración de servicio prevalece sobre la misma variable heredada del proyecto; valores con interpolaciones o formatos desconocidos no se consideran identificadores confirmados.
- Datos publicados por [Google Gemini](https://aistudio.google.com/docs/deprecations), [OpenAI](https://developers.openai.com/api/docs/deprecations) y [Anthropic](https://platform.claude.com/docs/en/about-claude/model-deprecations). IDs exactos; cuando OpenAI anuncia varias fechas para el mismo ID según la superficie de API, el aviso usa la primera fecha publicada y pide comprobar el endpoint concreto; no se retrasa al último anuncio. Un alias diferente de una versión fechada exige revisión manual, no se presume equivalencia. La presencia de un modelo nuevo no denota obsolescencia del anterior.
- Retirada publicada (crítica), cambio de enrutamiento (aviso), retirada anunciada (90 días, crítica en últimos 14), fecha mínima (aviso, no declara apagado) y modelo heredado (aviso). Dedupe por modelo, estado, fecha y severidad. Si la fuente falla se mantiene la última observación y se avisa de cobertura incompleta y reintenta solo las fuentes fallidas a partir de una hora; ningún fallo de red denuncia por sí solo un modelo retirado.

## Uso

- Alertas del panel del operador y sus canales configurados: mensaje agregado sin nombres de clientes, claves, textos ni datos de facturación. No se envían automáticamente al cliente.
- API de administración `GET /api/ai/gateway/lifecycle`, sin caché: informe con IDs de proyectos/cuentas/servicios para localizar los afectados, fuentes y fecha, configuración/uso y avisos. Requiere administración y no permite clave de gestión. `GET /api/ai/gateway/lifecycle/summary` devuelve solo recuentos, fuentes y modelos con avisos públicos; preparada para autorización explícita en el perfil de consulta de agentes (PR #470, no se habilita implícitamente).
- `informe: null` significa que todavía no se ha completado una comprobación. `ok: false` indica fuente no verificada en ese ciclo. `at` conserva la última lectura válida. `desactualizado` en resumen indica más de dos días sin ciclo completo. `SKYWAY_AI_WATCHDOG=off` desactiva el watchdog; también respeta `SKYWAY_AI_PRICES_SYNC=off` en entornos sin red.
- No se hacen cambios automáticos de modelo. Para migrar: confirmar impacto y endpoint, revisar precio, herramientas, formato, límites, privacidad y disponibilidad; probar con datos sintéticos, comparar calidad/latencia/coste por tarea; desplegar con aprobación y verificar el servicio afectado. Quitar el modelo de la lista requiere revisar dependencias activas. La ausencia de uso reciente no prueba que una web no lo necesite.

## Cobertura pendiente

La detección automática no ve llamadas directas de cliente ni modelos no declarados que nunca han llamado al gateway. Declarar el modelo indica configuración, no prueba de ejecución. Complementar con la revisión de código periódica y el registro de modelos/dependencias al desplegar cada servicio (sin inspección de secretos), y migrar las aplicaciones a la pasarela común. Una lista de modelos de proveedor no garantiza permisos ni disponibilidad de inferencia. Las fuentes públicas pueden cambiar de formato; parser defensivo, prueba de fixtures y alerta de cobertura. Nunca se ejecuta la información remota como código.

## Pruebas

`npm run test -w server -- test/aiciclo.test.ts` (fixtures sintéticos, SQLite aislada; red y canales simulados); `npm run typecheck -w server`. La lectura manual de las tres URLs oficiales en diciembre de 2026 permite comprobar el formato existente independientemente del fixture. No se necesita un token de proveedor para estas consultas públicas.
