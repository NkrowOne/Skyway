# Comprobación cruzada de contrato Skyway/Mailway

La CI de cada repositorio prueba su propio lado. Esto añade una comprobación
local para quien prepara una actualización de ambos: las llamadas del cliente
HTTP real de Skyway se conducen directamente a las rutas reales de Mailway
mediante `Fastify.inject()`. Se sustituye únicamente el transporte; no se
arranca un servicio, no se usan datos ni credenciales de ninguna instalación.
No se instala ni descarga nada durante la ejecución de la prueba.

## Preparación

- Dos checkouts limpios de los commits candidatos (SHA completo, no nombre de
  rama mutable); pueden ser *worktrees* desechables. Usar Node 22, como la CI.
- Instalar previamente las dependencias de cada checkout con su lockfile
  (`npm ci --ignore-scripts --no-audit --no-fund`, y reconstruir
  `better-sqlite3` si hace falta). No usar `npm update` ni una instalación de
  otro lockfile. La prueba comprueba los SHA y los cambios de cada checkout y
  deja anotado el SHA-256 de los dos lockfiles.
- Desde el repositorio que contiene el ejecutor, usar rutas absolutas a esos
  dos checkouts:

```sh
npm run test:contrato-mailway -w server -- \
  /ruta/al/skyway SHA_COMPLETO_SKYWAY \
  /ruta/al/mailway SHA_COMPLETO_MAILWAY
```

Para preparar una versión que promete alta con capacidad inicial y estado de
suspensión conciliado, añadir `--exigir-alta-correo`: comprueba que ambas
capacidades estén declaradas. No se debe publicar esa versión si no pasa. La
prueba sin esa opción valida el contrato común, y además comprueba los campos
opcionales que anuncia el proveedor; permite ensayar compatibilidad con el
proveedor anterior. No interpreta la versión semántica como prueba de una
capacidad.

## Qué verifica

1. Información y capacidades anunciadas por la API real.
2. Alta repetida por referencia: misma cuenta y nombre, sin duplicados. Si se
   declara capacidad inicial, conserva cero como cuota válida, no la modifica
   en la repetición y rechaza una cuota inválida sin crear cuenta.
3. Consultas de referencias presentes/ausentes.
4. Suspensión y reactivación en el motor de demostración, y ausencia de estado
   pendiente cuando esa capacidad se declara.
5. Una credencial temporal de cliente no puede crear cuenta de integración;
   se comprueba que el rechazo no deja registros.

Se fuerzan dos bases temporales, el motor de demostración, DNS offline y
bloqueo de red en el proceso. Las credenciales generadas son efímeras y no se
imprimen. Si falla un paso, la salida identifica la fase y termina con código
distinto de cero. No abre un puerto de escucha. Limpia las bases al terminar.
El lanzador no cambia `main`, no inicia acciones de GitHub ni despliega.

Esta prueba no sustituye la CI completa, ni comprueba DNS real, correo real,
Stripe, restauraciones, motores de producción, migraciones de datos existentes
o autorizaciones de la instalación. El gate antes de integrar ambos repositorios
sigue siendo CI completa de los SHA finales, revisión de cambios de esquema y
comprobación en preproducción con servicios simulados.
