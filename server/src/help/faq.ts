import { FaqCategory, FaqEntry } from './types';

/**
 * Preguntas frecuentes del centro de ayuda. Están escritas para el CLIENTE que
 * despliega su aplicación, no para quien administra el servidor: nombran las
 * pestañas y ajustes tal y como se ven en el panel («Ajustes del servicio →
 * Puerto interno», «Variables», «Despliegues»…) y evitan las tripas de Skyway.
 *
 * Las `keywords` llevan sinónimos y los errores que la gente teclea cuando algo
 * falla («502», «no arranca», «se queda cargando»): el buscador puntúa por
 * ellas, así que son la forma de que una queja llegue a la respuesta correcta.
 */

export const FAQ_CATEGORIES: { key: FaqCategory; label: string }[] = [
  { key: 'primeros-pasos', label: 'Primeros pasos' },
  { key: 'despliegues', label: 'Despliegues' },
  { key: 'variables', label: 'Variables' },
  { key: 'dominios', label: 'Dominios y TLS' },
  { key: 'bases-de-datos', label: 'Bases de datos' },
  { key: 'logs-y-errores', label: 'Logs y errores' },
  { key: 'github', label: 'GitHub' },
  { key: 'cuenta-y-facturacion', label: 'Cuenta y facturación' },
  { key: 'seguridad', label: 'Seguridad' },
];

export const FAQ: FaqEntry[] = [
  // ---------- primeros pasos ----------
  {
    id: 'crear-servicio-github',
    category: 'primeros-pasos',
    question: '¿Cómo despliego una aplicación desde un repositorio de GitHub?',
    answer:
      'Accede al proyecto y pulsa **Nuevo servicio → Repositorio de GitHub**. Selecciona la cuenta de GitHub con la que se va a clonar, el repositorio y la rama (puedes pegar la URL o escribir `owner/repo` si no aparece en la lista).\n\n' +
      'Skyway construye la imagen con el `Dockerfile` del repositorio o, si no existe, detecta el lenguaje con Nixpacks y la construye automáticamente. El primer despliegue se inicia al crear el servicio y puede seguirse en tiempo real en la pestaña **Despliegues**.\n\n' +
      'Si la aplicación escucha en un puerto distinto del 3000, modifícalo en **Ajustes del servicio → Puerto interno** (Skyway inyecta la variable `PORT`; se recomienda que la aplicación la lea).',
    keywords: ['nuevo servicio', 'crear', 'desplegar', 'deploy', 'repositorio', 'repo', 'github', 'empezar', 'primera vez', 'aplicacion', 'app', 'subir'],
  },
  {
    id: 'tipos-de-servicio',
    category: 'primeros-pasos',
    question: '¿Qué tipos de servicio puedo crear en un proyecto?',
    answer:
      'Existen cinco tipos, disponibles desde **Nuevo servicio**:\n\n' +
      '- **Repositorio de GitHub**: tu código, construido en cada despliegue.\n' +
      '- **Web estática**: páginas HTML sin servidor, subidas desde el panel o publicadas desde un repositorio.\n' +
      '- **Base de datos**: PostgreSQL, Redis, MySQL, MongoDB o MinIO gestionados, con copias de seguridad y consola de consultas.\n' +
      '- **Imagen Docker**: cualquier imagen pública (`nginx`, `ghcr.io/…`). Sin puerto interno funciona como *worker* en segundo plano.\n' +
      '- **Aplicación completa**: pilas listas para usar (Supabase, WordPress, Ghost, n8n, Metabase) que crean varios servicios ya conectados entre sí.\n\n' +
      'Todos los servicios de un proyecto comparten una red privada y se localizan entre sí por el nombre del servicio.',
    keywords: ['tipos', 'servicio', 'imagen', 'docker', 'pila', 'stack', 'supabase', 'wordpress', 'n8n', 'ghost', 'metabase', 'worker'],
  },
  {
    id: 'web-estatica',
    category: 'primeros-pasos',
    question: '¿Cómo publico una web que solo tiene páginas HTML, sin servidor?',
    answer:
      'En **Nuevo servicio → Web estática** (o **Sitios web → Nueva web**), sube o arrastra tus archivos: una carpeta, archivos HTML o un ZIP. Pulsa **Crear y publicar**.\n\n' +
      '- **Página de inicio**: `index.html`.\n' +
      '- **Dominio**: al crear la web o después, en Ajustes.\n' +
      '- **Cambios**: en la pestaña **Web**. Subir archivos publica la web; editar, cambiar nombres o eliminar requiere pulsar **Publicar**.\n' +
      '- **Versiones**: en **Publicaciones** puedes volver a una anterior.\n' +
      '- **GitHub**: elige **Repositorio de GitHub** dentro de Web estática. Publicación automática en cada push, sin compilación.\n' +
      '- **Opciones de la web**: direcciones sin extensión, aplicación de una sola página y **protección con contraseña**.',
    keywords: ['web estatica', 'html', 'pagina', 'paginas', 'hosting', 'sin servidor', 'subir web', 'subir archivos', 'zip', 'carpeta', 'landing', 'index.html', 'estatico', 'documento', 'publicar web', 'contraseña web', 'proteger web'],
  },
  {
    id: 'mis-webs',
    category: 'primeros-pasos',
    question: '¿Hay un panel más sencillo solo para las webs?',
    answer:
      'Sí: **Skyway Web**, en la dirección del panel seguida de `/web`. Muestra solo tus webs, sin proyectos ni despliegues.\n\n' +
      '- **Nueva web**: sube o arrastra tus archivos, escribe un nombre y pulsa **Publicar web**. La dirección se asigna automáticamente.\n' +
      '- **Cambios**: publicación automática.\n' +
      '- **Ajustes de cada web**: dirección, contraseña, versiones y eliminar.\n\n' +
      'Se accede con el mismo correo y la misma contraseña.',
    keywords: ['skyway web', 'mis webs', 'panel sencillo', 'panel facil', 'webs', 'cliente', 'sin conocimientos', 'simple', 'hosting', 'dashboard'],
  },
  {
    id: 'web-estatica-credenciales',
    category: 'primeros-pasos',
    question: '¿Puedo dar acceso a otra persona para subir una web sin darle cuenta en el panel?',
    answer:
      'Sí. En la pestaña **Web**, **Acceso con credenciales → Crear credenciales**. El usuario y la contraseña solo dan acceso a los archivos de esa web. La contraseña se muestra una sola vez.\n\n' +
      'Con esos datos, la web se abre como una **carpeta de red (WebDAV)**:\n\n' +
      '- **Windows**: Explorador de archivos → Este equipo → Conectar a unidad de red.\n' +
      '- **macOS**: Finder → Ir → Conectarse al servidor.\n' +
      '- **Linux**: Archivos → Otras ubicaciones, con `davs://` en lugar de `https://`.\n' +
      '- **Cyberduck, WinSCP o rclone**: conexión WebDAV (HTTPS).\n\n' +
      'Publicación automática tras cada cambio. El panel muestra también un comando `curl` para subir un ZIP.\n\n' +
      '**Cambiar contraseña** invalida la anterior. **Eliminar credenciales** retira el acceso; la web no cambia.',
    keywords: ['credenciales', 'ftp', 'sftp', 'webdav', 'usuario y contraseña', 'acceso cliente', 'carpeta de red', 'unidad de red', 'filezilla', 'cyberduck', 'winscp', 'rclone', 'subir web', 'hosting', 'curl', 'zip'],
  },
  {
    id: 'importar-desde-railway',
    category: 'primeros-pasos',
    question: '¿Cómo importo un proyecto desde Railway?',
    answer:
      'En la página de proyectos, la opción **Importar de Railway** (disponible para el administrador de la plataforma) solicita un token de la cuenta de Railway, analiza el proyecto y muestra el plan antes de crear nada: qué servicios se recrean, qué bases de datos quedan gestionadas por Skyway, qué variables se traducen y qué avisos existen. El token no se almacena.\n\n' +
      'Se conservan las variables con sus referencias `${{Servicio.VAR}}`, los dominios y los volúmenes; las variables propias de Railway (`RAILWAY_PRIVATE_DOMAIN`, `PORT`…) se traducen a sus equivalentes en Skyway, y el `railway.json` del repositorio se sigue respetando al construir.\n\n' +
      'Los datos de las bases de datos no se transfieren automáticamente: el último paso es **Copiar datos desde otra base** en cada base de datos nueva, indicando la URL pública de la base de Railway. También es posible instalar cualquier **plantilla pública de Railway** en un proyecto pegando su URL en Nuevo servicio.',
    keywords: ['railway', 'importar', 'migrar', 'migracion', 'plantilla', 'template', 'railway.json', 'traer proyecto', 'mover', 'heroku'],
  },
  {
    id: 'rama-y-directorio-raiz',
    category: 'primeros-pasos',
    question: 'Mi repositorio es un monorepo: ¿cómo despliego solo una carpeta?',
    answer:
      'En **Ajustes del servicio**, establece el **Directorio raíz** en la carpeta de la aplicación (por ejemplo `apps/api`). La compilación se ejecuta desde ese directorio: las rutas de `COPY` del Dockerfile y la detección de Nixpacks son relativas a él.\n\n' +
      'Si la aplicación tiene su propio Dockerfile en otra ruta, indícalo en **Dockerfile** (también relativa al directorio raíz). Para desplegar varias aplicaciones del mismo repositorio, crea un servicio por aplicación, cada uno con su directorio raíz.\n\n' +
      'La **Rama** se modifica en el mismo apartado. Comprueba la diferencia entre `main` y `master`: si la rama no existe, el despliegue falla con el mensaje «La rama no existe».',
    keywords: ['monorepo', 'directorio raiz', 'root', 'carpeta', 'subdirectorio', 'rama', 'branch', 'main', 'master', 'workspace', 'apps'],
  },
  {
    id: 'dockerfile-vs-nixpacks',
    category: 'primeros-pasos',
    question: '¿Necesito un Dockerfile o Skyway construye mi aplicación automáticamente?',
    answer:
      'No es necesario. Si el repositorio contiene un `Dockerfile`, se utiliza. En caso contrario, **Nixpacks** detecta el lenguaje (Node, Python, Go, Ruby, PHP, Rust, Java…) a partir de los archivos del repositorio y construye la imagen con un comando de compilación y de arranque adecuados.\n\n' +
      'Es posible forzar una u otra opción en **Ajustes del servicio → Constructor** (Automático, Dockerfile o Nixpacks). Con Nixpacks también se dispone de **Comando de compilación** y de la variable `NIXPACKS_NODE_VERSION` para fijar la versión de Node.\n\n' +
      'Un `Dockerfile` ofrece control total y compilaciones reproducibles: si la detección de Nixpacks no es correcta (por ejemplo, en monorepos con varios lenguajes), es la opción recomendada.',
    keywords: ['dockerfile', 'nixpacks', 'constructor', 'builder', 'build', 'construir', 'detecta', 'lenguaje', 'node', 'python', 'railpack', 'version de node'],
  },
  {
    id: 'comando-de-arranque',
    category: 'primeros-pasos',
    question: '¿Cómo cambio el comando de arranque de mi aplicación?',
    answer:
      'En **Ajustes del servicio → Comando de arranque**. Si se deja vacío, se utiliza el `CMD` del Dockerfile (o el que infiere Nixpacks). Ejemplos: `npm run start`, `gunicorn app:app`, `node dist/server.js`.\n\n' +
      'El comando debe ser **el proceso que permanece en ejecución**: si inicia la aplicación en segundo plano y finaliza, el contenedor se detiene y el despliegue se considera fallido («El proceso finalizó por sí mismo, sin error»). Utiliza `exec` en los scripts de arranque, o `wait` al final del script si es necesario iniciar varios procesos.\n\n' +
      'Los repositorios que incluyen `railway.json` con `deploy.startCommand` lo aplican automáticamente.',
    keywords: ['comando', 'arranque', 'start', 'startCommand', 'cmd', 'entrypoint', 'npm start', 'gunicorn', 'codigo 0', 'termina', 'se cierra', 'exit 0'],
  },
  {
    id: 'puerto-interno-y-healthcheck',
    category: 'primeros-pasos',
    question: '¿Qué son el puerto interno y la ruta de healthcheck?',
    answer:
      'El **Puerto interno** (Ajustes del servicio) es el puerto en el que escucha el proceso **dentro** del contenedor. Traefik entrega en él las peticiones del dominio, por lo que si no coincide con el puerto real el dominio responde **502** («Error de conexión») aunque la aplicación esté en ejecución. Skyway proporciona ese número en la variable `PORT`: la opción más fiable es que la aplicación ejecute `listen(process.env.PORT)`.\n\n' +
      'La aplicación debe escuchar en `0.0.0.0`, no en `127.0.0.1`/`localhost`: desde fuera del contenedor no es posible acceder a localhost.\n\n' +
      'La **Ruta de healthcheck** (por ejemplo `/health`) es la que Skyway consulta al desplegar: solo cuando responde 2xx se retira la versión anterior. Sin ruta, se espera un periodo de gracia y se comprueba que el proceso siga en ejecución. Debe responder sin autenticación.',
    keywords: ['puerto', 'port', 'interno', 'healthcheck', 'health', 'salud', '502', 'bad gateway', 'localhost', '0.0.0.0', 'escucha', 'listen', 'no responde', 'validacion'],
  },

  // ---------- despliegues ----------
  {
    id: 'despliegue-falla-donde-mirar',
    category: 'despliegues',
    question: 'Un despliegue ha fallado. ¿Dónde consulto el error y qué debo hacer?',
    answer:
      'Abre el servicio y accede a **Despliegues**: el despliegue fallido incluye una tarjeta de **diagnóstico** con la causa probable y la solución recomendada, y a continuación el registro completo de la compilación. Las tres causas más habituales son:\n\n' +
      '- **La compilación falla**: el error real se encuentra en las últimas líneas del registro (un `npm ERR!`, un `error TS…`, un paquete que no se instala). Reprodúcelo en local con `npm ci && npm run build`.\n' +
      '- **La aplicación se inicia y finaliza**: falta una variable (`DATABASE_URL`…), no conecta con la base de datos o el puerto interno no es el correcto. Consulta la pestaña **Logs** (Aplicación).\n' +
      '- **No supera la validación de salud**: la ruta de healthcheck no responde 2xx o el puerto interno es incorrecto. La versión anterior sigue en servicio mientras tanto.\n\n' +
      'También puedes consultar aquí «mi despliegue falla» con el servicio seleccionado: el asistente revisa el último despliegue y el registro.',
    keywords: ['despliegue', 'deploy', 'falla', 'fallo', 'fallido', 'error', 'rojo', 'build', 'no despliega', 'diagnostico', 'que hago', 'donde miro', 'log de build'],
  },
  {
    id: 'redesplegar-tras-cambios',
    category: 'despliegues',
    question: '¿Cómo vuelvo a desplegar sin hacer un commit nuevo?',
    answer:
      'En la cabecera del servicio, pulsa **Desplegar**. Si el commit y la configuración de compilación no han cambiado, Skyway **reutiliza la imagen** y solo recrea el contenedor (tarda unos segundos): es lo necesario tras modificar variables, puerto o comando de arranque.\n\n' +
      '**Reconstruir** fuerza una compilación desde cero sin reutilizar nada: utilízalo si sospechas de una dependencia en caché o si el Dockerfile lee algún recurso externo.\n\n' +
      'Tras guardar un ajuste que requiere recrear el contenedor, el panel lo indica con el botón **Desplegar ahora**.',
    keywords: ['redesplegar', 'redeploy', 'desplegar', 'reconstruir', 'rebuild', 'forzar', 'cache', 'imagen', 'volver a desplegar', 'aplicar cambios', 'desplegar ahora'],
  },
  {
    id: 'auto-deploy',
    category: 'despliegues',
    question: '¿Se despliega automáticamente cuando hago push?',
    answer:
      'Sí, si **Auto-deploy** está activado en Ajustes del servicio (lo está por defecto). Skyway detecta los cambios de tres formas, y todas respetan el mismo interruptor:\n\n' +
      '- Con la **GitHub App** conectada, el push se recibe al instante por webhook, sin configuración adicional.\n' +
      '- Sin App, el **sondeo** comprueba la rama cada minuto y despliega si hay un commit nuevo (también el que llegó mientras Skyway se reiniciaba).\n' +
      '- Además, es posible crear un **webhook por servicio** en GitHub con la URL y el secreto que se muestran en Ajustes (no es necesario si el repositorio ya está conectado con la GitHub App).\n\n' +
      'Solo se despliega la rama configurada; un commit ya desplegado no se repite, y si hay un despliegue en curso no se encola otro. Ajustes del servicio → Despliegue automático muestra la última comprobación de la rama y, si no se puede leer (token caducado, App sin acceso al repositorio, rama renombrada), el error; si dura más de 15 minutos, también llega una alerta.',
    keywords: ['auto deploy', 'autodeploy', 'automatico', 'push', 'webhook', 'commit', 'no se despliega', 'no despliega solo', 'sondeo', 'polling', 'github app'],
  },
  {
    id: 'rollback',
    category: 'despliegues',
    question: 'He desplegado una versión incorrecta. ¿Cómo vuelvo a la versión anterior?',
    answer:
      'En **Despliegues**, localiza un despliegue anterior correcto y pulsa **Volver a esta versión**. Skyway conserva las imágenes de las últimas versiones correctas (5 por defecto, configurable en Ajustes → Sistema), por lo que no es necesario reconstruir nada: se inicia esa imagen con la configuración que tenía ese commit. En una versión más antigua, cuya imagen ya no está, el botón es **Reconstruir esta versión**: se compila de nuevo ese commit.\n\n' +
      'Si el despliegue incorrecto no superó la validación de salud, la versión anterior **no ha dejado de servir en ningún momento**: Skyway solo retira la versión anterior cuando la nueva responde.\n\n' +
      'Un despliegue en curso se puede **Cancelar** desde la misma lista.',
    keywords: ['rollback', 'volver', 'version anterior', 'revertir', 'deshacer', 'restaurar version', 'cancelar despliegue', 'roto'],
  },
  {
    id: 'replicas',
    category: 'despliegues',
    question: '¿Cómo ejecuto varias copias de mi servicio?',
    answer:
      'En **Ajustes del servicio → Recursos → Réplicas** (de 1 a 10). Traefik reparte el tráfico del dominio entre todas y el panel muestra cuántas están en ejecución. Con la estrategia **Sin corte**, los despliegues sustituyen las réplicas una a una y siempre queda una en servicio; con **Una sola copia**, todas las réplicas se detienen antes de iniciar las nuevas.\n\n' +
      'Requisitos: el servicio no puede tener **volúmenes** (varias copias escribiendo en el mismo disco se sobrescribirían) ni **Puerto público** (solo una puede ocuparlo). Las réplicas consumen CPU y RAM de la cuota de la cuenta.\n\n' +
      'En un servicio que no recibe tráfico (sin dominio, healthcheck ni llamadas de otros servicios, como un bot o un worker), cada réplica es una copia más en marcha **a la vez y de forma permanente**, y Ajustes lo avisa. Un bot de polling (Telegram, Discord…) solo admite una réplica; un worker tiene que repartir el trabajo con `SKYWAY_REPLICA` y `SKYWAY_REPLICAS` o usar una cola.\n\n' +
      'En la pestaña **Logs**, las líneas de las réplicas 2 en adelante incluyen el prefijo `[r2]`, `[r3]`…',
    keywords: ['replicas', 'escalar', 'scale', 'copias', 'instancias', 'balanceo', 'alta disponibilidad', 'horizontal', 'varias copias', 'repartir trabajo'],
  },
  {
    id: 'bot-o-worker-una-sola-copia',
    category: 'despliegues',
    question: '¿Cómo despliego un bot o un worker sin que haya dos copias a la vez?',
    answer:
      'Skyway sustituye la versión en marcha de una de estas dos formas, que se eligen en **Ajustes del servicio → Despliegue y parada → Al desplegar**:\n\n' +
      '- **Sin corte**: la versión nueva se inicia y se valida mientras la anterior sigue atendiendo, por lo que durante unos segundos hay dos copias. Es lo adecuado para una web o una API.\n' +
      '- **Una sola copia**: se detiene la versión anterior y después se inicia la nueva. Hay unos segundos sin servicio, pero nunca dos copias a la vez. Es lo adecuado para un bot que solicita actualizaciones (con dos copias, Telegram responde con un error 409 «Conflict: terminated by other getUpdates request») y para un worker que procesa trabajos de una cola.\n\n' +
      'Con **Automático (recomendado)**, Skyway elige «Una sola copia» si el servicio no tiene dominio, ni ruta de healthcheck (en Ajustes o en el `railway.json` del repositorio), ni otros servicios del proyecto que lo llamen por la red interna (con `${{bot.INTERNAL_URL}}` o `http://bot:3000` en sus variables, build args o comando de arranque); en otro caso, «Sin corte». Un bot de **Telegram o Discord** sin dominio, reconocido por su biblioteca en el repositorio (telegraf, grammy, python-telegram-bot, aiogram, discord.js, discord.py…), se despliega siempre con «Una sola copia», aunque tenga healthcheck o lo llamen otros servicios. El selector indica cuál se aplica en cada momento y por qué. Con volúmenes o puerto público siempre se usa «Una sola copia». Skyway no ve una llamada escrita en el código o en un fichero de configuración de otro servicio (por ejemplo, un `proxy_pass` de nginx): si un servicio sin dominio recibe llamadas así, elige **Sin corte**. Los servicios ya desplegados que pasan a «Una sola copia» al actualizar Skyway reciben un aviso en Alertas.\n\n' +
      'La elección se respeta en todos los despliegues: push, despliegue manual, volver a una versión anterior, conexión del correo y cambio de dominio. Las **réplicas** son un concepto distinto: cada réplica es una copia en marcha de forma permanente, por lo que un bot de polling necesita **1 réplica**.',
    keywords: ['bot', 'bots', 'telegram', 'discord', 'slack', 'whatsapp', '409', 'conflict', 'getupdates', 'terminated by other getupdates request', 'polling', 'dos copias', 'dos instancias', 'duplicado', 'mensajes duplicados', 'worker', 'cola', 'una sola copia', 'sin corte', 'solape', 'overlap', 'recreate', 'estrategia', 'al desplegar'],
  },
  {
    id: 'metricas-y-cuotas',
    category: 'despliegues',
    question: '¿Cuánta CPU y memoria consume mi servicio y cómo cambio sus límites?',
    answer:
      'La pestaña **Métricas** muestra CPU, memoria, red y disco en tiempo real y el histórico a 24 h / 7 d / 30 d con media y pico. En **Monitor** se muestran todos los servicios a la vez.\n\n' +
      'Los límites se ajustan en **Ajustes del servicio → Recursos** (CPUs, RAM, Disco) y se aplican **en caliente**, sin volver a desplegar. Si un proceso supera la RAM asignada, el sistema lo finaliza (código de salida 137) y Skyway lo diagnostica como falta de memoria.\n\n' +
      'La suma de recursos de todos los servicios está limitada por la **cuota de la cuenta**; puedes consultarla en la ficha de la cuenta y, si necesitas ampliarla, solicítalo al administrador.',
    keywords: ['metricas', 'cpu', 'memoria', 'ram', 'recursos', 'limite', 'cuota', 'consumo', '137', 'oom', 'out of memory', 'lento', 'disco'],
  },
  {
    id: 'servicio-parado',
    category: 'despliegues',
    question: '¿Cómo detengo, inicio o reinicio un servicio sin volver a desplegar?',
    answer:
      'En la cabecera del servicio dispones de **Detener**, **Iniciar** y **Reiniciar**. Detener conserva la imagen, las variables y los volúmenes: al iniciar, el servicio vuelve exactamente al estado anterior, sin compilación. Reiniciar sigue la estrategia del servicio: con **Sin corte** y varias réplicas, las reinicia una a una (siempre queda una en servicio); con **Una sola copia**, las detiene todas y después las vuelve a iniciar.\n\n' +
      'Un servicio detenido manualmente aparece en gris y no genera alertas de caída. Si necesitas que deje de consumir cuota, es suficiente con detenerlo; para liberarla por completo, elimínalo desde Ajustes.\n\n' +
      'Si Reiniciar tarda la gracia de parada completa (30 s por defecto) y avisa de que el servicio se detuvo con SIGKILL, la copia se creó sin init: **vuelve a desplegar el servicio una vez** y el reinicio será inmediato.\n\n' +
      'Si el servicio está interrumpido sin que nadie lo haya detenido, consulta primero **Logs**: casi siempre hay una excepción justo antes del cierre.',
    keywords: ['parar', 'detener', 'stop', 'iniciar', 'start', 'reiniciar', 'restart', 'apagar', 'encender', 'detenido', 'gris', 'no reinicia', 'tarda en reiniciar'],
  },
  {
    id: 'parada-limpia',
    category: 'despliegues',
    question: '¿Cómo se detiene un servicio? Gracia de parada y comando al parar',
    answer:
      'Cada vez que Skyway detiene una copia del servicio (al pulsar **Detener**, al sustituir la versión anterior en un despliegue o al retirar una copia que ha fallado) sigue el mismo orden:\n\n' +
      '1. Si hay **comando al parar**, se ejecuta dentro del contenedor (por ejemplo, para vaciar una cola o cerrar conexiones), con el mismo plazo que la gracia. Si falla, la parada continúa.\n' +
      '2. Se envía **SIGTERM** al proceso principal para que termine de forma ordenada.\n' +
      '3. Si no ha terminado al agotar la **gracia de parada**, se envía **SIGKILL**.\n\n' +
      'La gracia y el comando se configuran en **Ajustes del servicio → Despliegue y parada** (en una base de datos, solo la gracia). La gracia es de 30 segundos por defecto, de 0 a 600; si el servicio procede de Railway y define `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`, se usa ese valor. En una base de datos el valor está entre 10 y 600 y esa variable no se aplica.\n\n' +
      'Las aplicaciones se ejecutan con un **init** como proceso principal del contenedor, que entrega SIGTERM a la aplicación: sin manejador, termina al momento. No lo incluyen las bases de datos ni las imágenes con su propio proceso de inicio (s6-overlay, systemd, tini…).\n\n' +
      'Si el registro indica que una copia **no terminó con SIGTERM y se detuvo con SIGKILL** (código de salida 137), la causa depende de la copia:\n\n' +
      '- **La copia se creó sin init** (antes de que Skyway lo añadiera). La aplicación, como proceso principal, no recibe la señal, y Detener o Reiniciar esperan la gracia completa sin efecto aparente. **Vuelve a desplegar el servicio una vez**: la copia nueva incluye el init y la parada es inmediata.\n' +
      '- **La aplicación recibe SIGTERM y no termina.** Su manejador tiene que cerrar y salir: en Node, `process.on(\'SIGTERM\', …)` con `process.exit()` al final; en Python, `signal.signal(signal.SIGTERM, …)`.\n' +
      '- **Sin init** (base de datos o imagen con su propio proceso de inicio): el proceso principal necesita un manejador de SIGTERM, y un comando de arranque de una sola orden, `exec` delante (`exec node bot.js`).\n\n' +
      'Aumentar la gracia solo sirve si el proceso ya atiende SIGTERM y necesita más tiempo. Con **Una sola copia**, la gracia se suma a los segundos sin servicio de cada despliegue: si el proceso no atiende SIGTERM, conviene bajarla, y Alertas lo recuerda («no atiende SIGTERM») hasta el primer despliegue que no necesite SIGKILL. La copia de validación de **Sin corte** se detiene con una gracia de 10 s como máximo, porque no ha atendido nada. Un código 137 sin ese aviso suele indicar falta de memoria.',
    keywords: ['parar', 'detener', 'stop', 'sigterm', 'sigkill', 'kill', 'señal', 'gracia', 'gracia de parada', 'comando al parar', 'graceful shutdown', 'apagado', 'cierre ordenado', '137', 'exec', 'drain', 'draining', 'railway_deployment_draining_seconds', 'tarda en parar', 'no se detiene', 'pid 1', 'manejador', 'process.on', 'init', 'tini', 'reiniciar', 'no reinicia', 'tarda en reiniciar'],
  },
  {
    id: 'identidad-de-cada-copia',
    category: 'despliegues',
    question: '¿Cómo sabe cada copia quién es?',
    answer:
      'Cada contenedor del servicio recibe estas variables, además de las que definas:\n\n' +
      '- `SKYWAY_INSTANCE_ID`: identificador único de esa copia. Es distinto en cada réplica y cambia en cada despliegue; **Reiniciar** lo conserva, porque no crea un contenedor nuevo.\n' +
      '- `SKYWAY_REPLICA` y `SKYWAY_REPLICAS`: número de la réplica (de 1 a N) y total de réplicas. Permiten que un worker con varias réplicas reparta el trabajo: por ejemplo, que cada réplica procese solo los elementos cuyo número módulo `SKYWAY_REPLICAS` sea igual a `SKYWAY_REPLICA` − 1. Para repartir así, despliégalo con **Una sola copia**: con **Sin corte**, durante el intercambio conviven la copia anterior y la nueva con el mismo número de réplica (la copia de validación tiene el 1), y ese tramo se procesaría dos veces.\n' +
      '- `SKYWAY_VALIDATION=1`: solo en la copia de validación de los despliegues **Sin corte**, que se ejecuta unos segundos para comprobar la versión nueva antes de sustituir la anterior. Una aplicación puede consultarla para no registrar webhooks ni empezar a procesar trabajo durante esa comprobación.\n' +
      '- `SKYWAY_DEPLOYMENT`: identificador del despliegue, igual en todas sus copias.\n\n' +
      'Por compatibilidad con Railway, `RAILWAY_REPLICA_ID` tiene el mismo valor que `SKYWAY_INSTANCE_ID`, salvo que definas esa variable.',
    keywords: ['replica', 'instancia', 'instance', 'identificador', 'skyway_instance_id', 'skyway_replica', 'skyway_replicas', 'skyway_validation', 'railway_replica_id', 'skyway_deployment', 'copia', 'quien soy', 'repartir trabajo', 'worker', 'validacion'],
  },
  {
    id: 'eliminar-servicio-o-proyecto',
    category: 'despliegues',
    question: '¿Qué se pierde al eliminar un servicio o un proyecto?',
    answer:
      'Al eliminar un servicio (**Ajustes del servicio → Zona de peligro → Eliminar servicio**) o un proyecto (menú del proyecto → **Eliminar proyecto**) se eliminan **siempre todos sus datos**: contenedores, volúmenes con los datos de las bases de datos y de las rutas persistentes, copias de seguridad guardadas en el servidor, imágenes compiladas, variables e historial de despliegues. No es posible recuperarlos.\n\n' +
      'Para confirmar, escribe el nombre exacto del servicio o del proyecto. Si necesitas conservar algún dato, descarga antes una copia desde la pestaña **Backups** de cada base de datos.\n\n' +
      'Los volúmenes que un servicio comparte con otro del mismo proyecto (por ejemplo, en una aplicación completa) se conservan hasta que se elimina el último servicio que los utiliza. Eliminar un proyecto solo está disponible para el propietario de la cuenta y para la administración de la plataforma.\n\n' +
      'Los buzones y dominios de correo de Mailway no se eliminan con el proyecto: el cliente de correo queda desvinculado.\n\n' +
      'Los datos que dejaron los proyectos y servicios eliminados antes de la versión 0.36 (cuando conservar los volúmenes era la opción por defecto) se eliminan en **Ajustes → Datos sin proyecto**, solo disponible para la administración.',
    keywords: ['eliminar', 'borrar', 'quitar', 'proyecto', 'servicio', 'datos', 'volumen', 'base de datos', 'recuperar', 'delete', 'perder datos', 'sin proyecto', 'huérfanos', 'espacio', 'disco'],
  },

  // ---------- variables ----------
  {
    id: 'variables-basico',
    category: 'variables',
    question: '¿Cómo añado variables de entorno a mi servicio?',
    answer:
      'Abre el servicio → pestaña **Variables** → **Añadir variable**, introduce clave y valor y pulsa **Guardar variables**. También puedes pegar un bloque con una línea `CLAVE=valor` por variable en el modo de edición en bloque.\n\n' +
      'Las variables llegan al contenedor en el siguiente despliegue: tras guardar aparece **Desplegar ahora**. Skyway añade automáticamente `PORT` y las `RAILWAY_*` de compatibilidad, sin sobrescribir las tuyas.\n\n' +
      'Las variables que todos los servicios del proyecto deben compartir (`NODE_ENV`, una clave de API común) se definen en **Variables compartidas** del proyecto: cada servicio las hereda y puede sobrescribirlas.',
    keywords: ['variables', 'entorno', 'env', 'environment', 'añadir', 'secreto', 'clave', 'config', 'compartidas', 'guardar', '.env'],
  },
  {
    id: 'referencias-entre-servicios',
    category: 'variables',
    question: '¿Cómo uso la URL de mi base de datos en la aplicación sin copiarla manualmente?',
    answer:
      'Mediante una **referencia**: en las variables del servicio, escribe `${{Postgres.DATABASE_URL}}` (nombre del servicio de base de datos y variable). Al desplegar se sustituye por el valor real, y si en algún momento se rota la contraseña solo es necesario cambiarla en un lugar.\n\n' +
      'La pestaña Variables incluye un panel de **Referencias del proyecto** con todas las variables de los servicios del mismo proyecto listas para insertar. Para las compartidas del proyecto, utiliza `${{shared.NOMBRE}}`.\n\n' +
      'Una referencia que apunta a un servicio o variable inexistente **se mantiene literal** en el entorno (`${{…}}` como texto) y la aplicación fallará al conectar: el asistente lo detecta como «referencia sin resolver».',
    keywords: ['referencia', 'referencias', '${{', 'database_url', 'conectar', 'url interna', 'hermano', 'otro servicio', 'shared', 'compartida', 'sin resolver'],
  },
  {
    id: 'importar-env-repo',
    category: 'variables',
    question: 'Mi repositorio tiene un .env.example. ¿Puedo importar sus variables?',
    answer:
      'Sí, de dos formas:\n\n' +
      '- **Automática**: en cada despliegue, Skyway lee `.env.example`, `.env.sample`, `.env.template`… (y un `.env` si está en el repositorio) y crea las variables con valor útil que aún no existan. Las que vienen vacías o con un valor de ejemplo (`changeme`, `<tu-clave>`) quedan **pendientes** y el panel lo indica en la pestaña Variables para que completes su valor. Se desactiva en Ajustes («Importar las variables del .env del repositorio al desplegar»).\n' +
      '- **Manual**: en **Variables → Importar del repositorio** se muestra una vista previa (qué se importa, qué queda pendiente y qué se ignora y por qué) antes de aplicar.\n\n' +
      'Nunca se importan `PORT` ni las `RAILWAY_*`, ni valores que apuntan a `localhost` (no existe dentro del contenedor: utiliza el nombre del servicio).',
    keywords: ['importar', '.env', 'env.example', 'ejemplo', 'plantilla', 'repositorio', 'pendientes', 'importar del repositorio', 'automatico', 'faltan variables'],
  },
  {
    id: 'variables-no-aplican',
    category: 'variables',
    question: 'He cambiado una variable y la aplicación sigue igual. ¿Por qué?',
    answer:
      'Las variables se inyectan al **crear el contenedor**, por lo que un cambio no se aplica hasta el siguiente despliegue. Pulsa **Desplegar** (o **Desplegar ahora** en el aviso de la pestaña Variables). Como el código no ha cambiado, se reutiliza la imagen y el proceso tarda unos segundos.\n\n' +
      'Si aun así no se aplica: comprueba que has guardado los cambios (**Guardar variables**), que el nombre es exactamente el que lee el código (mayúsculas incluidas) y que no hay una variable con el mismo nombre en el servicio que sobrescriba la compartida del proyecto.\n\n' +
      'Las variables que se utilizan **durante la compilación** (por ejemplo `VITE_*` o `NEXT_PUBLIC_*`, que se incrustan al compilar) requieren **Reconstruir**, no solo volver a desplegar.',
    keywords: ['variable', 'no aplica', 'no cambia', 'sigue igual', 'no se actualiza', 'redesplegar', 'vite', 'next_public', 'build', 'no funciona'],
  },

  // ---------- dominios ----------
  {
    id: 'anadir-dominio',
    category: 'dominios',
    question: '¿Cómo añado un dominio a mi servicio?',
    answer:
      'En **Ajustes del servicio → Dominios**, escribe el nombre (`app.midominio.com`) y guarda. Skyway configura Traefik, solicita el certificado TLS a Let\'s Encrypt y redirige HTTP a HTTPS: normalmente el dominio está en servicio en uno o dos minutos.\n\n' +
      'Previamente, en el proveedor de DNS, crea un registro **A** del dominio que apunte a la **IP del servidor** (el panel la muestra junto al campo y permite **comprobar el DNS** al momento). Para `www` y otros subdominios puedes utilizar un **CNAME** al dominio principal.\n\n' +
      'La web debe responder con y sin www, por lo que al añadir `midominio.com` (o `www.midominio.com`) se añade también la otra forma: la casilla «Añadir también www.midominio.com» que aparece debajo del campo está marcada por defecto, y desmarcarla es la única forma de no añadirla. Eliminar después una de las dos requiere confirmación. Si a un dominio le falta su pareja, su fila lo indica («Sin www.midominio.com: la web no responde con www.») con un botón «Añadir». El dominio con www es la **dirección principal** (chip «Principal»): la que reciben `PUBLIC_URL` y `PUBLIC_DOMAIN`. Sin www, lo es el primer dominio propio, y el subdominio generado solo si es el único.\n\n' +
      'La comprobación del DNS se repite automáticamente mientras no sea correcta. Se recomienda que el dominio apunte **directamente al servidor**, sin el proxy de Cloudflare (nube gris): en España, las operadoras bloquean direcciones IP de Cloudflare durante los partidos de LaLiga y las webs que las comparten dejan de cargar. El servidor protege las webs con un límite de peticiones por IP y un cortafuegos de aplicaciones. El **proxy de Cloudflare** (nube naranja) es útil durante un ataque: con él, el modo SSL/TLS de la zona debe ser «Completo (estricto)» o «Completo», nunca «Flexible»: con «Flexible» la web entra en un bucle de redirecciones y la fila lo indica como «Bucle en Cloudflare». Let\'s Encrypt emite el certificado igualmente, porque Cloudflare deja pasar `/.well-known/acme-challenge` hasta el servidor. Si la zona está en el Cloudflare conectado por el administrador, el panel comprueba con su API que el registro apunta al servidor y la fila indica «Configurado» con el proxy; si no, indica «Proxy de Cloudflare», porque desde fuera no se puede comprobar su destino. El administrador puede activar o desactivar el proxy de un dominio con **Activar proxy en Cloudflare** y **Desactivar proxy en Cloudflare**, en el detalle del dominio; desactivarlo es útil para un servicio que no funciona detrás del proxy (subidas de más de 100 MB o peticiones de más de 100 s en el plan gratuito de Cloudflare). El certificado gratuito de Cloudflare solo cubre el dominio y un nivel de subdominio: un nombre más profundo (`api.tienda.midominio.com`) se publica sin proxy.\n\n' +
      'El dominio requiere que el servicio tenga **Puerto interno**: un worker sin puerto no puede tener dominio.',
    keywords: ['dominio', 'domain', 'dns', 'registro a', 'cname', 'https', 'ssl', 'tls', 'certificado', 'subdominio', 'traefik', 'lets encrypt', 'apuntar', 'ip', 'www', 'principal', 'public_url', 'proxy'],
  },
  {
    id: 'dns-automatico-cloudflare',
    category: 'dominios',
    question: '¿Se crea automáticamente el registro DNS de mis dominios en Cloudflare?',
    answer:
      'Solo cuando el dominio lo da de alta el **administrador de la plataforma** y ha conectado su cuenta de Cloudflare en **Ajustes → Cloudflare**. En ese caso, al guardar, los dominios nuevos que estén en sus zonas (también la pareja con o sin www que se añade con cada uno) reciben un registro **A** hacia la IP del servidor, sin el proxy de Cloudflare, y el panel muestra el resultado de cada uno («DNS creado en Cloudflare», «DNS ya configurado», «Conflicto en Cloudflare» u «omitido» si el dominio no está en su Cloudflare).\n\n' +
      'Al guardar nunca se modifica ni se elimina un registro existente: si el nombre ya tiene un registro A, AAAA o CNAME que apunta a otro sitio (por ejemplo, el del hosting anterior de la web, o un comodín que apunta a otro sitio), se indica como **conflicto**. Para trasladar la web a este servidor, **Reemplazar en Cloudflare** junto al dominio muestra los registros exactos que se sustituirían (también el AAAA del hosting anterior, y si tenía el proxy activado) y, tras tu confirmación, los sustituye en una sola operación por el registro A hacia el servidor; la copia de lo sustituido permite **Restaurar** en **Ajustes → Cloudflare**. Nunca se reemplazan los nombres del panel, del correo ni los de otro proyecto. Si prefieres cambiarlo manualmente, **Reintentar en Cloudflare** vuelve a comprobarlo después. En la importación de Railway solo se configuran los dominios que el administrador marca en la vista previa. Los nombres que se crean quedan reservados al proyecto para el que se crearon hasta que el administrador elimina su registro en **Ajustes → Cloudflare**. Las otras modificaciones también son expresas: **Activar proxy en Cloudflare** y **Desactivar proxy en Cloudflare** activan o desactivan el proxy de los registros A del dominio que apuntan al servidor y no modifican nada más. Los dominios de correo que da de alta el administrador también reciben los registros que les faltan (MX, SPF, DKIM, DMARC…) con las cuentas de Cloudflare de Mailway, sin modificar los que ya existen; requiere Mailway 1.1 o posterior.\n\n' +
      'Cuando el dominio lo añade el propietario o un miembro de la cuenta, el DNS no se modifica: crea tú el registro en tu proveedor de DNS (el panel indica cuál) o, para el correo, usa **Configurar en Cloudflare** con una cuenta de Cloudflare de tu cliente de correo.',
    keywords: ['cloudflare', 'dns automatico', 'automatico', 'registro a', 'zona', 'conflicto', 'token', 'crear registro', 'apuntar', 'no se crea el dns', 'proxy'],
    links: [{ label: 'Configurar Cloudflare (administrador)', to: '/settings#cloudflare' }],
  },
  {
    id: 'dominio-502',
    category: 'dominios',
    question: 'Mi dominio responde 502, 503, 504 o 404. ¿Cuál es la causa?',
    answer:
      'Cuando una web no carga, quien la visita ve una página con el código del error y un título. El código indica la causa.\n\n' +
      '**502 «Error de conexión» o 504 «Tiempo de espera agotado»**: Traefik llega al contenedor pero no hay respuesta en el puerto esperado. Casi siempre se debe a que el **Puerto interno** (Ajustes) no coincide con el puerto en el que escucha la aplicación, o a que la aplicación escucha en `localhost` en lugar de `0.0.0.0`. Comprueba en **Logs** en qué puerto se inicia y ajusta uno u otro; lo recomendable es que la aplicación lea la variable `PORT`.\n\n' +
      '**404 «Web no encontrada»**: el dominio no está asignado a ningún servicio. Comprueba que está escrito exactamente igual en Ajustes del servicio → Dominios.\n\n' +
      '**503 «Servicio no disponible»**: el dominio es de un servicio que no está en ejecución (detenido, sin desplegar o con el último despliegue fallido), o que se desplegó antes de añadir el dominio o sin puerto interno. Consulta su estado y el registro, y vuelve a desplegarlo.\n\n' +
      'Si la aplicación responde ella misma un 404, un 500 o un 503, se ve su propia página, no esta.',
    keywords: ['502', '503', '504', 'bad gateway', 'gateway timeout', '404', 'not found', 'dominio no funciona', 'no carga', 'no responde', 'se queda cargando', 'caido', 'traefik', 'error de conexion', 'tiempo de espera agotado', 'servicio no disponible', 'web no encontrada', 'pagina de error'],
  },
  {
    id: 'ip-real-cloudflare',
    category: 'dominios',
    question: 'Con el proxy de Cloudflare, ¿qué IP del visitante recibe mi aplicación?',
    answer:
      'La del visitante, en la cabecera **X-Forwarded-For**: Traefik respeta la que envía Cloudflare (solo por HTTPS y solo si la conexión viene de Cloudflare). Toma la **primera IP empezando por la derecha** que no sea de Cloudflare ni de la red interna: lo que hay a su izquierda lo puede escribir el propio visitante. La mayoría de frameworks lo hacen automáticamente si se les indica que confíen en el proxy (por ejemplo, `trust proxy` en Express o `TrustProxies` en Laravel).\n\n' +
      '`X-Real-Ip` sigue conteniendo la IP del nodo de Cloudflare. `CF-Connecting-IP` también contiene la del visitante, pero cualquiera que conecte directamente con el servidor puede escribirla: úsala solo si la petición llega desde una IP de Cloudflare.',
    keywords: ['ip', 'ip real', 'cloudflare', 'proxy', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'visitante', 'cliente', 'trust proxy'],
  },
  {
    id: 'certificado-tls',
    category: 'dominios',
    question: 'El navegador indica que el certificado no es válido o que la conexión no es segura',
    answer:
      'El certificado lo emite Let\'s Encrypt cuando el dominio ya llega al servidor. Si lo acabas de añadir, espera unos minutos y recarga la página.\n\n' +
      'Si no se emite ningún certificado en ningún dominio, revisa **Ajustes → Dominios y TLS**: si Traefik se inició con un correo de ejemplo en `LETSENCRYPT_EMAIL` (en el `.env` del servidor), Let\'s Encrypt lo rechaza y no emite nada. Skyway lo indica ahí y, mientras tanto, sirve los dominios por HTTP. Indica un correo real o deja la variable vacía y recrea Traefik.\n\n' +
      'Si el problema persiste, comprueba el **DNS** (el registro A debe apuntar a la IP del servidor, sin un A o un AAAA de más del hosting anterior, y un registro CAA del dominio debe autorizar a Let\'s Encrypt), que el puerto 80 llega al servidor (Let\'s Encrypt valida por HTTP) y que no se ha superado el límite de emisiones de Let\'s Encrypt por intentos repetidos (5 por semana y dominio).\n\n' +
      'Con el proxy de Cloudflare (nube naranja) el certificado se emite igual: Cloudflare deja pasar `/.well-known/acme-challenge` hasta el servidor. El modo SSL/TLS de la zona debe ser «Completo (estricto)» o «Completo», nunca «Flexible»; con «Completo (estricto)», Cloudflare puede mostrar el error 526 durante los minutos en que se emite el certificado.',
    keywords: ['certificado', 'ssl', 'tls', 'https', 'no es segura', 'inseguro', 'invalido', 'lets encrypt', 'cloudflare', 'expirado', 'NET::ERR_CERT'],
  },
  {
    id: 'url-interna',
    category: 'dominios',
    question: '¿Cómo se conectan entre sí los servicios de un proyecto sin salir a internet?',
    answer:
      'Todos los servicios de un proyecto están en la misma red privada y se resuelven por el **nombre del servicio** (en minúsculas y con guiones, tal como aparece en Ajustes del servicio → Dirección interna). Por ejemplo, desde la aplicación se accede a la base de datos como `postgres:5432` o a otra API como `http://api:3000`.\n\n' +
      'No es necesario un dominio ni un **Puerto público** para la comunicación entre servicios; el puerto público expone el servicio directamente en la IP del servidor sin pasar por Traefik y, en bases de datos, las deja accesibles desde internet.\n\n' +
      'Para no escribir los hosts manualmente, utiliza referencias `${{Servicio.VARIABLE}}` en Variables.',
    keywords: ['interno', 'interna', 'red', 'privada', 'conectar servicios', 'hostname', 'host', 'puerto publico', 'exponer', 'direccion interna', 'nombre del servicio'],
  },
  {
    id: 'puertos-adicionales',
    category: 'dominios',
    question: '¿Cómo publico un puerto UDP o varios puertos de un mismo servicio?',
    answer:
      'En **Ajustes del servicio → Dirección interna → Puertos adicionales**, el administrador añade cada puerto con su protocolo (TCP o UDP), el puerto en el que escucha el servicio y el puerto público. Con el puerto público vacío, Skyway asigna uno y lo conserva.\n\n' +
      'Los cambios se aplican al volver a desplegar, con unos segundos sin servicio. Es necesario abrir también el puerto en el cortafuegos del proveedor del servidor, con el mismo protocolo.',
    keywords: ['udp', 'tcp', 'puertos', 'puerto adicional', 'varios puertos', 'juego', 'servidor de juegos', 'minecraft', 'bedrock', 'geyser', 'chat de voz', 'cortafuegos'],
  },
  {
    id: 'correo-mailway',
    category: 'dominios',
    question: '¿Cómo creo buzones de correo con mi dominio y los conecto a mi aplicación?',
    answer:
      'En la página del proyecto, pulsa **Correo**. La primera vez, el propietario de la cuenta pulsa **Activar correo**, que crea el cliente de correo de la cuenta con el plan que asigna el administrador de la plataforma. Todos los proyectos de una cuenta que activan el correo comparten ese cliente, con el nombre de la cuenta: los dominios, los buzones y el plan son los mismos en todos ellos. Si el correo se desactivó antes, al volver a activarlo se recupera el mismo cliente con sus dominios y buzones.\n\n' +
      '- **Dominios**: añade el dominio (`tuempresa.com`); los dominios de los servicios del proyecto aparecen como sugerencias. Crea en tu proveedor de DNS los registros que se indican en **Registros DNS** (MX, SPF, DKIM y DMARC) o descarga el **fichero de zona** e impórtalo en Cloudflare (DNS → Registros → Importar y exportar). Importar añade y no sustituye: los registros de la web de los servicios del proyecto están comentados (elimina primero el registro actual de ese nombre) y, si el dominio ya tiene un SPF, combínalo con el valor que indica la tarjeta en lugar de crear otro. Si el dominio está en una cuenta de Cloudflare del cliente, **Configurar en Cloudflare** muestra los cambios y los aplica. **Verificar ahora** comprueba el estado. Si el dominio recibe actualmente el correo en otro proveedor (Google, Microsoft…), el panel lo avisa antes de añadirlo y en la tarjeta: añadirlo no mueve el correo, que sigue llegando allí hasta que cambies el MX.\n' +
      '- **Webmail con tu dominio** (opcional): en la ficha del dominio, **Webmail en webmail.tuempresa.com** configura el acceso al webmail con el dominio de la empresa y un certificado propio. Crea el registro DNS que se indica y pulsa **Comprobar** hasta que el estado pase de «Esperando DNS» a «Emitiendo certificado» y a «En servicio». Es necesario haber comprobado antes la propiedad del dominio.\n' +
      '- **Webmail propio**: si el servicio de correo crea el webmail automáticamente, la pestaña **Dominios** muestra el de cada dominio con su estado, y el interruptor **Crear el webmail automáticamente** lo activa o lo desactiva para el cliente de correo (en una cuenta, para todos sus proyectos). Al desactivarlo, los webmail creados automáticamente dejan de funcionar y los titulares vuelven al webmail general.\n' +
      '- **Configuración inicial**: **Enviar configuración inicial** crea un enlace para la persona de contacto del cliente. Con él crea su propio acceso al panel de correo y un asistente le guía para añadir el dominio y los buzones. El enlace sirve una sola vez y caduca en el plazo elegido; se puede copiar, enviar por correo, volver a ver mientras esté pendiente o revocar.\n' +
      '- **Buzones**: el propietario de la cuenta crea las direcciones que necesite; info, contacto y no-reply aparecen como sugerencias (los nombres reservados, como postmaster o abuse, solo los crea el administrador). La contraseña se muestra **una sola vez**; para configurar el correo en un teléfono o en un ordenador, envía al titular el **enlace de configuración**.\n' +
      '- **Conectar a un servicio**: elige el servicio y el buzón remitente. En modo **SMTP** se añaden `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`… con una contraseña de aplicación propia; en modo **API**, `MAILWAY_API_URL`, `MAILWAY_API_KEY` y `MAIL_FROM`. Es necesario volver a desplegar el servicio para aplicarlas. Si el servicio ya estaba conectado, la credencial anterior se revoca y **Volver a desplegar ahora** aparece marcado: sin desplegar, el servicio no puede enviar correo hasta el siguiente despliegue. En modo API, `MAILWAY_API_URL` es la dirección base del servicio de correo: para enviar, haz POST a `{MAILWAY_API_URL}/v1/send` con la cabecera `Authorization: Bearer {MAILWAY_API_KEY}`. Para un bot o un worker que solo envía se recomienda el modo API: la clave solo envía desde su buzón, mientras que la contraseña de aplicación también permite leer el buzón por IMAP. Las credenciales vigentes se pueden revocar desde la misma pestaña.\n' +
      '- **Actualización del servidor de correo**: si una actualización del servidor de correo invalida la contraseña de aplicación de un servicio conectado por SMTP, Skyway crea una nueva para el mismo buzón, la guarda en sus variables y vuelve a desplegar el servicio, sin intervención. En **Conectar a un servicio** se indica cuándo se renovó o por qué no ha sido posible todavía (por ejemplo, porque el servicio está detenido: se renueva cuando vuelve a estar en marcha). Los servicios conectados por la API de envío no se ven afectados.\n\n' +
      'Si el botón **Correo** indica que no está disponible, el plan de la cuenta no incluye el módulo «Correo» o el administrador aún no ha conectado Mailway.',
    keywords: ['correo', 'email', 'e-mail', 'mail', 'buzon', 'buzones', 'smtp', 'mx', 'dkim', 'spf', 'dmarc', 'mailway', 'enviar correos', 'nodemailer', 'webmail', 'cuenta de correo', 'fichero de zona', 'marca blanca', 'configuracion inicial', 'enlace de bienvenida', 'contraseña de aplicacion', 'renovada', 'invalidada', 'no envia correo', 'api de envio', 'v1/send', 'mailway_api_url', 'correo desde un bot'],
    links: [{ label: 'Configurar Mailway (administrador)', to: '/settings#mailway' }],
  },

  // ---------- bases de datos ----------
  {
    id: 'crear-base-de-datos',
    category: 'bases-de-datos',
    question: '¿Cómo creo una base de datos y la conecto a mi aplicación?',
    answer:
      '**Nuevo servicio → Base de datos**: selecciona PostgreSQL, Redis, MySQL, MongoDB o MinIO y la versión. Skyway genera usuario y contraseña, crea el volumen persistente y publica variables como `DATABASE_URL`, `PGHOST`, `REDIS_URL`… en la pestaña **Variables** de la base de datos.\n\n' +
      'En la aplicación no copies el valor: escribe `${{NombreDeLaBase.DATABASE_URL}}` en tus Variables. La URL utiliza el nombre interno del servicio, que solo funciona desde dentro del proyecto.\n\n' +
      'Para consultarla desde tu equipo dispones de la pestaña **Consultas** en el panel; abrir un **Puerto público** la expondría a internet y no es recomendable.',
    keywords: ['base de datos', 'bbdd', 'database', 'postgres', 'postgresql', 'mysql', 'redis', 'mongo', 'mongodb', 'minio', 'crear', 'conectar', 'database_url', 'credenciales', 'contraseña'],
  },
  {
    id: 'consola-de-consultas',
    category: 'bases-de-datos',
    question: '¿Puedo ver las tablas y ejecutar consultas sin instalar nada?',
    answer:
      'Sí: la pestaña **Consultas** de la base de datos incluye un explorador de tablas, colecciones o claves, un editor con fragmentos e historial, y exportación del resultado a CSV o JSON.\n\n' +
      'Por defecto funciona en **solo lectura**; para ejecutar `UPDATE`, `DELETE` o `DROP` es necesario activar explícitamente la escritura en esa consulta. Está disponible en las bases de datos que crea Skyway y en los servicios de imagen que sean un PostgreSQL (como el de la pila de Supabase).\n\n' +
      'Para trabajar con archivos dentro del contenedor (subir un volcado, descargar un archivo), utiliza la pestaña **Archivos**.',
    keywords: ['consultas', 'consola', 'sql', 'query', 'tablas', 'explorar', 'psql', 'cliente', 'csv', 'exportar', 'archivos', 'ficheros'],
  },
  {
    id: 'backups-y-restauracion',
    category: 'bases-de-datos',
    question: '¿Cómo hago copias de seguridad de mi base de datos y las restauro?',
    answer:
      'En la pestaña **Backups** de la base de datos (PostgreSQL, MySQL y MongoDB), pulsa **Crear copia ahora**: se genera un volcado comprimido que puedes **Descargar**, **Restaurar** o **Eliminar**.\n\n' +
      'Para automatizarlo, en **Ajustes** de la base de datos activa la copia **diaria o semanal** y elige cuántas conservar (se realizan de madrugada). Skyway genera una alerta si una copia programada falla.\n\n' +
      'Restaurar **sobrescribe** los datos actuales con los de la copia: el panel solicita confirmación. Para cambiar de versión mayor de PostgreSQL, el procedimiento es: copia con la versión anterior → cambiar versión → restaurar.',
    keywords: ['backup', 'backups', 'copia', 'copia de seguridad', 'restaurar', 'restore', 'dump', 'volcado', 'programado', 'diario', 'semanal', 'perder datos', 'version de postgres'],
  },
  {
    id: 'migrar-datos-externos',
    category: 'bases-de-datos',
    question: 'Tengo mis datos en otra base (Railway, otro servidor). ¿Cómo los importo?',
    answer:
      'Si eres administrador o propietario de la cuenta, en la base de datos de destino encontrarás **Copiar datos desde otra base**: indica la URL de conexión de origen (`postgres://…`, `mysql://…`, `mongodb://…`); Skyway comprueba que responde y realiza el volcado y la restauración, con el registro en tiempo real.\n\n' +
      'La copia **sobrescribe** el destino, por lo que debe realizarse antes de apuntar la aplicación a la base de datos nueva. Redis y MinIO no se copian por esta vía.\n\n' +
      'Si procede de Railway con el proyecto completo, el **importador de Railway** (en la página de proyectos) recrea servicios, variables y dominios y deja la copia de datos como último paso.',
    keywords: ['migrar', 'migracion', 'importar datos', 'railway', 'copiar', 'otra base', 'externa', 'mover', 'traer datos', 'volcar'],
  },

  // ---------- logs y errores ----------
  {
    id: 'ver-logs',
    category: 'logs-y-errores',
    question: '¿Dónde veo los logs de mi aplicación y cómo busco en ellos?',
    answer:
      'En la pestaña **Logs** del servicio. La vista **Aplicación** muestra en tiempo real lo que escribe el proceso (con todas las réplicas) y carga el historial al desplazarse hacia arriba; **Build** muestra el registro del despliegue vigente.\n\n' +
      'Dispones de **Buscar en los logs…** para filtrar, **Marcas de tiempo** para ver la hora de cada línea y **Descargar** para obtener el registro completo. Si el contenedor se detiene, el visor lo indica y se vuelve a conectar automáticamente al iniciarse.\n\n' +
      'Para buscar una cadena en **todos** los servicios a la vez, utiliza el buscador de logs del **Monitor**.',
    keywords: ['logs', 'log', 'ver', 'consola', 'salida', 'stdout', 'buscar', 'descargar', 'seguir', 'en vivo', 'historial', 'monitor'],
  },
  {
    id: 'app-no-arranca',
    category: 'logs-y-errores',
    question: 'La aplicación se cierra al iniciarse o se reinicia en bucle',
    answer:
      'Abre **Logs → Aplicación** y localiza la última excepción antes del cierre. Las causas más comunes, por orden:\n\n' +
      '- **Falta una variable** (`X is not defined`, `KeyError`, `Missing required env`): añádela en Variables y vuelve a desplegar.\n' +
      '- **No conecta con la base de datos** (`ECONNREFUSED`, `getaddrinfo ENOTFOUND`): el host debe ser el nombre del servicio, no `localhost`; utiliza una referencia `${{Base.DATABASE_URL}}`.\n' +
      '- **Credenciales rechazadas** (`password authentication failed`, `Access denied`): la referencia apunta a otra variable o hay un valor copiado manualmente que ha caducado.\n' +
      '- **Falta memoria** (código 137, `heap out of memory`): aumenta la RAM en Ajustes del servicio → Recursos.\n' +
      '- **Módulo no encontrado** (`Cannot find module`, `ModuleNotFoundError`): la dependencia no está en `package.json`/`requirements.txt`, o falta un paso de compilación.\n\n' +
      'El asistente puede realizar esta revisión: consulta «mi servicio no arranca» con el servicio seleccionado.',
    keywords: ['no arranca', 'no funciona', 'se cierra', 'se cae', 'crash', 'reinicia', 'bucle', 'restarting', 'loop', 'caido', 'caida', 'excepcion', 'error', 'falla', 'exit', 'codigo de salida', 'econnrefused', 'not defined', 'cannot find module', 'app', 'aplicacion', 'servicio'],
  },
  {
    id: 'alertas',
    category: 'logs-y-errores',
    question: '¿Cómo recibo aviso de que un servicio ha dejado de funcionar?',
    answer:
      'Skyway supervisa todos los servicios y crea una **alerta** cuando uno deja de funcionar, entra en bucle de reinicios, mantiene CPU o RAM al límite, supera su cuota de disco o falla un despliegue o una copia de seguridad. Las alertas se muestran en el **panel de notificaciones** y en la página **Alertas**, con una explicación de la causa probable.\n\n' +
      'El administrador puede conectar canales externos (Discord, Telegram o un webhook) desde Ajustes → Canal de avisos. Si un servicio genera alertas de forma esperada, puedes silenciarlas en Ajustes del servicio.\n\n' +
      'Para compartir el estado con tus usuarios, activa la **Página de estado** pública del proyecto: disponibilidad de 90 días e incidencias, sin necesidad de iniciar sesión.',
    keywords: ['alertas', 'alerta', 'notificacion', 'aviso', 'discord', 'telegram', 'caida', 'monitorizar', 'uptime', 'disponibilidad', 'pagina de estado', 'status page', 'campana'],
  },
  {
    id: 'pagina-de-estado',
    category: 'logs-y-errores',
    question: '¿Puedo publicar una página de estado para mis usuarios?',
    answer:
      'Sí. En la cabecera del proyecto, pulsa **Página de estado**: se obtiene un enlace público (con un token en la URL, sin inicio de sesión) que muestra el estado de cada servicio, la disponibilidad de los últimos 90 días y las incidencias.\n\n' +
      'Es posible publicar un **aviso de mantenimiento** en la parte superior y **rotar el enlace** si se ha compartido en exceso. La activación y la rotación del token las realiza el administrador de la cuenta.',
    keywords: ['pagina de estado', 'status', 'estado publico', 'enlace publico', 'mantenimiento', 'incidencias', 'compartir estado'],
  },

  // ---------- github ----------
  {
    id: 'conectar-github-app',
    category: 'github',
    question: '¿Cómo conecto mi cuenta de GitHub para desplegar repositorios privados?',
    answer:
      'La opción recomendada es la **GitHub App**: en el proyecto (o al crear el servicio), pulsa **Conectar con GitHub**, selecciona tu cuenta u organización e indica qué repositorios puede ver Skyway. No caduca, no almacena contraseñas ni tokens y activa el despliegue automático por webhook.\n\n' +
      'Si no puedes instalar Apps en tu cuenta, conecta un **token personal** desde el proyecto: un token clásico con permiso `repo` ve los mismos repositorios que tu usuario. El token se almacena en el servidor y no se vuelve a mostrar.\n\n' +
      'A continuación, en cada servicio, selecciona en **Ajustes del servicio → Cuenta de GitHub para clonar** la cuenta con la que se clona.',
    keywords: ['github', 'conectar', 'github app', 'instalar', 'privado', 'repositorio privado', 'token', 'conector', 'permiso', 'autorizar', 'cuenta'],
  },
  {
    id: 'repo-colaborador',
    category: 'github',
    question: 'El repositorio no aparece en la lista (soy colaborador, no propietario)',
    answer:
      'La GitHub App solo ve los repositorios de las cuentas donde está **instalada**. Un repositorio de otra persona u organización en el que solo eres colaborador no aparece hasta que su propietario instale la App en esa cuenta (o añada el repositorio a la instalación existente).\n\n' +
      'Alternativas: pega la URL o escribe `owner/repo` en el selector (se comprueba al momento con la cuenta seleccionada y se indica si es posible clonarlo), o conecta un **token personal clásico** con permiso `repo`, que sí ve los repositorios en los que colaboras.\n\n' +
      'Si el despliegue falla con «No se pudo clonar el repositorio», ten en cuenta que GitHub responde lo mismo cuando la URL no existe y cuando la credencial no tiene acceso a ese repositorio: comprueba ambos aspectos.',
    keywords: ['colaborador', 'no aparece', 'lista', 'repositorio', 'organizacion', 'no encuentra', 'repository not found', 'clonar', 'acceso', 'permisos', 'seleccionar repo'],
  },
  {
    id: 'token-caducado',
    category: 'github',
    question: 'El despliegue indica «GitHub rechazó la credencial»',
    answer:
      'Skyway envió una credencial y GitHub no la aceptó: el **token personal ha caducado**, se ha revocado o se ha rotado en GitHub. Los tokens clásicos caducan automáticamente si se les asignó una fecha.\n\n' +
      'Solución: elimina la cuenta en el proyecto → **Cuentas de GitHub** y vuelve a conectarla con un token nuevo o, preferiblemente, conecta la **GitHub App** al proyecto y selecciónala en **Ajustes del servicio → Cuenta de GitHub para clonar**: emite un token nuevo en cada despliegue y el problema no se repite.\n\n' +
      'Si utilizabas la GitHub App y falla, es posible que la instalación se haya desinstalado o que se haya retirado el repositorio: compruébalo en GitHub → Settings → Applications.',
    keywords: ['credencial', 'token', 'caducado', 'expirado', 'rechazo', 'authentication failed', 'bad credentials', 'invalid username', 'no clona', 'clone', 'permission'],
  },

  // ---------- cuenta y facturación ----------
  {
    id: 'usuarios-y-roles',
    category: 'cuenta-y-facturacion',
    question: '¿Cómo doy acceso a un compañero a mis proyectos?',
    answer:
      'Si eres **propietario** de la cuenta, accede a la **ficha de tu cuenta → Usuarios** y crea un usuario **miembro** indicando a qué proyectos accede. Un miembro puede desplegar, ver el registro y editar variables de esos proyectos, pero no crear ni eliminar proyectos ni modificar la facturación.\n\n' +
      'Los **propietarios** ven y gestionan todos los proyectos de la cuenta, sus usuarios y sus facturas. El número de usuarios está limitado por la cuota del plan.\n\n' +
      'Cada usuario inicia sesión con su propio correo electrónico y contraseña (y, opcionalmente, con llave de acceso).',
    keywords: ['usuarios', 'usuario', 'roles', 'rol', 'miembro', 'propietario', 'invitar', 'acceso', 'compañero', 'equipo', 'permisos', 'añadir usuario'],
  },
  {
    id: 'tokens-de-api',
    category: 'cuenta-y-facturacion',
    question: '¿Puedo desplegar o consultar el estado desde un script o una integración?',
    answer:
      'Sí. En **Mi perfil → Tokens de API**, crea un token (`sky_…`): se muestra **una sola vez**, por lo que debes guardarlo. Se envía como `Authorization: Bearer sky_…` y tiene los mismos permisos que tu usuario.\n\n' +
      'Ejemplos: `POST /api/services/:id/deploy` inicia un despliegue; `GET /api/services/:id` devuelve el estado y el último despliegue; `GET /api/services/:id/logs/stream` sigue el registro por SSE. La referencia completa está en la documentación del servidor.\n\n' +
      'Puedes asignarle una fecha de caducidad y revocarlo en cualquier momento desde el mismo apartado.',
    keywords: ['token', 'api', 'script', 'integracion', 'ci', 'automatizar', 'bearer', 'curl', 'agente', 'sky_', 'revocar'],
    links: [{ label: 'Mi perfil', to: '/account' }],
  },
  {
    id: 'facturacion',
    category: 'cuenta-y-facturacion',
    question: '¿Dónde veo mi plan, mi consumo y mis facturas?',
    answer:
      'En la **ficha de tu cuenta** (si eres propietario) se muestra el **plan** contratado con sus usos incluidos, los **medidores de cuota** en tiempo real (CPU, RAM, disco, proyectos, servicios, usuarios), el consumo del ciclo y la lista de **facturas** con descarga en PDF.\n\n' +
      'Las facturas se emiten por ciclo según el plan y los servicios adicionales contratados; si el pago con tarjeta está activado, encontrarás el enlace de pago en la propia factura. Las cuestiones sobre el plan (ampliar cuota, cambiar de plan, datos fiscales) las gestiona el administrador de la plataforma.',
    keywords: ['factura', 'facturas', 'facturacion', 'plan', 'precio', 'pago', 'pagar', 'tarjeta', 'stripe', 'consumo', 'cuota', 'ampliar', 'iva', 'pdf'],
    links: [{ label: 'Ver la cuenta', to: '/workspaces' }],
  },
  {
    id: 'cuenta-suspendida',
    category: 'cuenta-y-facturacion',
    question: 'La cuenta está suspendida y no puedo desplegar',
    answer:
      'La cuenta se suspende cuando hay facturas pendientes fuera de plazo o por decisión del administrador. Mientras esté suspendida, **no es posible crear servicios ni iniciar despliegues**, aunque los servicios en ejecución siguen funcionando.\n\n' +
      'Comprueba en la **ficha de la cuenta** si hay una factura vencida y realiza el pago (o notifica la transferencia); la cuenta se reactiva al registrarse el pago. Si no hay deuda pendiente, contacta con el administrador de la plataforma.',
    keywords: ['suspendido', 'suspendida', 'bloqueado', 'impago', 'morosidad', 'vencida', 'no puedo desplegar', 'no puedo crear', 'reactivar'],
  },

  // ---------- seguridad ----------
  {
    id: 'passkeys-y-contrasena',
    category: 'seguridad',
    question: '¿Cómo protejo mi cuenta? Llaves de acceso, contraseña y sesiones',
    answer:
      'En **Mi perfil** puedes:\n\n' +
      '- **Añadir una llave de acceso** (huella, Face ID, llave de seguridad o el gestor de contraseñas): permite iniciar sesión sin escribir la contraseña y es resistente al phishing. Puedes registrar varias y eliminar las que ya no utilices.\n' +
      '- **Cambiar la contraseña**: al hacerlo se cierran todas las demás sesiones abiertas y los tokens de sesión anteriores dejan de ser válidos.\n' +
      '- **Revocar los tokens de API** que ya no necesites.\n\n' +
      'Si sospechas que otra persona ha accedido a tu cuenta, cambia la contraseña (esto cierra las sesiones ajenas) y revisa tus tokens.',
    keywords: ['llave de acceso', 'llaves de acceso', 'passkey', 'passkeys', 'webauthn', 'huella', 'face id', 'contraseña', 'password', 'cambiar', 'sesion', 'sesiones', 'cerrar sesion', 'seguridad', 'cuenta', 'phishing', '2fa'],
    links: [{ label: 'Mi perfil', to: '/account' }],
  },
  {
    id: 'secretos-seguros',
    category: 'seguridad',
    question: '¿Es seguro guardar contraseñas y claves de API en las Variables?',
    answer:
      'Las variables se almacenan en el servidor y solo son visibles para los usuarios con acceso al proyecto; se inyectan en el contenedor al iniciarse y no se escriben en el registro de despliegue. No obstante, se recomiendan las siguientes prácticas:\n\n' +
      '- Utiliza **referencias** `${{Base.PASSWORD}}` en lugar de copiar valores: cada secreto se guarda en un único lugar.\n' +
      '- No ejecutes `console.log(process.env)` ni imprimas la configuración al iniciarse: aparecería en la pestaña Logs.\n' +
      '- Los **build args** que declares se guardan ocultos en el panel y no se muestran.\n' +
      '- No expongas bases de datos con **Puerto público**: quedarían accesibles desde internet. Utiliza la red interna del proyecto.\n\n' +
      'Los secretos de las pilas (Supabase, etc.) los genera Skyway y se almacenan en el servicio principal de la pila.',
    keywords: ['secreto', 'secretos', 'seguro', 'seguridad', 'contraseña', 'api key', 'clave', 'exponer', 'filtrar', 'logs', 'build args', 'puerto publico'],
  },

  // ---------- clientes, correo y red (administración) ----------
  {
    id: 'lanzar-cliente',
    category: 'cuenta-y-facturacion',
    question: '¿Cómo doy de alta un cliente nuevo con sus servicios?',
    answer:
      'Accede a **Lanzar cliente** (`/launch`). Elige un cliente existente o escribe los datos de uno nuevo, añade los productos del catálogo que contrata y elige qué hacer con el presupuesto: **guardarlo como borrador**, **enviarlo** por correo al cliente o **activarlo** tú mismo si el cliente ya ha aceptado (por ejemplo, verbalmente).\n\n' +
      'Si lo envías, nada se activa hasta que el cliente acepta el presupuesto. Al aceptarlo, cada producto activa en su cuenta lo que tenga configurado en **Al contratarlo** (ver la pregunta sobre el catálogo). Si el cliente es nuevo, su cuenta se crea con el alta.\n\n' +
      'El presupuesto se envía al correo de la cuenta: si falta, el envío se rechaza y puedes dejarlo como borrador o copiar el enlace.',
    keywords: ['lanzar cliente', 'alta cliente', 'nuevo cliente', 'crear cliente', 'dar de alta', 'launch', 'presupuesto', 'contratar', 'onboarding'],
    links: [{ label: 'Lanzar cliente', to: '/launch' }],
  },
  {
    id: 'catalogo-al-contratarlo',
    category: 'cuenta-y-facturacion',
    question: '¿Qué activa cada producto del catálogo cuando el cliente lo contrata?',
    answer:
      'Cada producto del **Catálogo** puede tener una acción en **Al contratarlo**, que se ejecuta cuando el cliente acepta el presupuesto y se inicia el servicio:\n\n' +
      '- **Plan de alojamiento**: pasa la cuenta al plan elegido.\n' +
      '- **Recursos**: suma CPU, memoria, disco, proyectos, servicios o miembros a la cuota de la cuenta.\n' +
      '- **Correo**: activa o amplía el correo de la cuenta en Mailway, con el plan de correo elegido.\n' +
      '- **IA**: fija el presupuesto mensual de IA de la cuenta.\n' +
      '- **Nada**: solo factura (una web a medida, por ejemplo).\n\n' +
      'Los cambios locales (plan, recursos, IA) se aplican al momento. El de correo se comunica con Mailway y se reintenta automáticamente si falla; si se agota, queda marcado como fallido y puedes reintentarlo o cancelarlo desde la ficha de la cuenta.',
    keywords: ['catalogo', 'al contratarlo', 'producto', 'activar', 'aprovisionar', 'aprovisionamiento', 'plan de alojamiento', 'recursos', 'correo', 'ia', 'provision', 'trabajo fallido'],
    links: [{ label: 'Catálogo', to: '/catalog' }],
  },
  {
    id: 'ampliar-cliente-existente',
    category: 'cuenta-y-facturacion',
    question: '¿Cómo amplío los servicios de un cliente que ya existe?',
    answer:
      'Accede a **Lanzar cliente**, elige la cuenta existente y añade solo lo que se amplía (más recursos, más buzones, presupuesto de IA…). Se genera un presupuesto de **ampliación** con los precios del catálogo.\n\n' +
      'La cuenta no cambia hasta que el cliente acepta. Si lo solicita él desde el Área de clientes, la petición llega a **Solicitudes** o, con el ajuste «Preparar el presupuesto automáticamente cuando el cliente pide una ampliación» de **Área de clientes**, recibe al momento el presupuesto.',
    keywords: ['ampliar', 'ampliacion', 'upgrade', 'mas recursos', 'mas buzones', 'cliente existente', 'subir plan', 'solicitudes'],
    links: [
      { label: 'Lanzar cliente', to: '/launch' },
      { label: 'Área de clientes', to: '/client-area' },
    ],
  },
  {
    id: 'correo-a-clientes-mailway',
    category: 'cuenta-y-facturacion',
    question: '¿Cómo envía Skyway el correo a los clientes (presupuestos, enlaces, avisos)?',
    answer:
      'En **Ajustes → Correo saliente** eliges la vía: **Mailway (recomendado)** o un servidor **SMTP**. Para Mailway, conéctalo en dos pasos: elige el cliente de Mailway y, después, el buzón remitente.\n\n' +
      'Con el interruptor «Si Mailway falla, enviar por SMTP» el correo se envía por SMTP cuando Mailway no responde. **Enviar correo de prueba** comprueba la vía y **Últimos envíos** lista cada correo con su estado y el error, si lo hubo.\n\n' +
      'Si Mailway no está conectado en Skyway, esa sección te lo indica y enlaza a su ajuste.',
    keywords: ['correo a clientes', 'mailway', 'smtp', 'remitente', 'enviar correo', 'correo de prueba', 'no se envia', 'no llega', 'ultimos envios', 'presupuesto no llega'],
    links: [{ label: 'Correo saliente', to: '/settings#correo' }],
  },
  {
    id: 'autoservicio-area-clientes',
    category: 'cuenta-y-facturacion',
    question: '¿Qué puede hacer el cliente por su cuenta en el Área de clientes?',
    answer:
      'En **Área de clientes → Gestiones disponibles para el cliente** activas o desactivas tres bloques, y el cambio se guarda al momento:\n\n' +
      '- **IA**: crear y revocar sus claves de IA.\n' +
      '- **Correo**: crear buzones y alias, cambiar contraseñas, suspender y eliminar buzones, dentro de su plan.\n' +
      '- **Equipo**: añadir y retirar personas de su cuenta y enviarles el enlace de contraseña.\n\n' +
      'Si desactivas uno, el cliente lo sigue viendo pero no puede cambiarlo: lo gestionas tú desde su ficha.',
    keywords: ['autoservicio', 'area de clientes', 'portal', 'cliente gestiona', 'permisos del cliente', 'buzones', 'claves de ia', 'equipo', 'desactivar'],
    links: [{ label: 'Gestiones disponibles para el cliente', to: '/client-area#autoservicio' }],
  },
  {
    id: 'enlace-crear-contrasena',
    category: 'seguridad',
    question: '¿Cómo creo o cambio la contraseña de un usuario con un enlace por correo?',
    answer:
      'En **Usuarios**, pulsa **Enviar enlace para crear contraseña** en el usuario. Recibe un correo con un enlace a `/crear-contrasena` donde elige su contraseña.\n\n' +
      'El enlace es válido **una sola vez** y caduca (2 horas para restablecer, 72 horas para una invitación). Al usarlo se cierran sus sesiones y se revocan sus tokens y llaves de acceso. Solicitar uno nuevo anula el anterior.\n\n' +
      'No se envía a administradores de la plataforma. Si el correo no está configurado, el aviso lo indica y no se genera ningún enlace; configúralo en **Ajustes → Correo saliente**. También es necesaria la dirección pública del panel.',
    keywords: ['enlace contraseña', 'crear contraseña', 'restablecer contraseña', 'olvide contraseña', 'invitar usuario', 'enlace caducado', 'enlace no valido', 'reset', 'password'],
    links: [
      { label: 'Usuarios', to: '/users' },
      { label: 'Correo saliente', to: '/settings#correo' },
    ],
  },
  {
    id: 'red-de-servidores',
    category: 'primeros-pasos',
    question: '¿Qué es la red de servidores?',
    answer:
      'En **Red de servidores** (`/network`) registras los servidores de Skyway y de Mailway que forman parte de tu plataforma. Actualmente todo se aloja en este servidor; al añadir otros, aquí ves su estado (correcto, sin respuesta o sin comprobar), la última comprobación, la versión y cuántas cuentas aloja cada uno.\n\n' +
      'Cada cuenta indica en qué servidor se aloja. Mover una cuenta de un servidor a otro sigue siendo un trabajo manual. El token de un servidor se guarda cifrado y no se vuelve a mostrar, y no se puede eliminar un servidor que aloja cuentas.',
    keywords: ['red', 'servidores', 'nodos', 'multiservidor', 'varios servidores', 'estado del servidor', 'caido', 'region', 'mover cuenta'],
    links: [{ label: 'Red de servidores', to: '/network' }],
  },
  {
    id: 'actividad-de-la-cuenta',
    category: 'cuenta-y-facturacion',
    question: '¿Dónde consulto toda la actividad de la cuenta de un cliente?',
    answer:
      'En la ficha de la cuenta, la **Actividad** reúne en una línea de tiempo, por días, los presupuestos, facturas, cambios de correo, uso de IA, servicios, equipo y solicitudes. Puedes filtrarla por categoría y cargar más eventos anteriores.\n\n' +
      'La administración ve también los eventos internos; el propietario de la cuenta solo ve los dirigidos al cliente.',
    keywords: ['actividad', 'historial', 'linea de tiempo', 'timeline', 'registro de la cuenta', 'que ha pasado', 'seguimiento del cliente', 'eventos'],
    links: [{ label: 'Ver la cuenta', to: '/workspaces' }],
  },
];
