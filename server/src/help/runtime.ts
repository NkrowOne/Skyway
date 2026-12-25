import { IssueSeverity } from './types';

/**
 * Reglas sobre los logs de la APLICACIÓN (lo que escribe el proceso una vez
 * arrancado), no del build: de eso se ocupa `deploy/diagnose.ts`. Aquí el
 * proceso ya existe y lo que se busca es la excepción que explica por qué se
 * cae, no conecta o no responde.
 */

export interface RuntimeFinding {
  id: string;
  severity: IssueSeverity;
  title: string;
  cause: string;
  fix: string;
  /** Línea que casó, recortada y sin secretos. */
  evidence: string;
}

interface RuntimeRule {
  id: string;
  severity: IssueSeverity;
  test: RegExp;
  title: string | ((line: string) => string);
  cause: string;
  fix: string;
}

/** Longitud máxima de la evidencia: una línea de log entera puede ser un JSON de kilobytes. */
export const EVIDENCE_MAX = 200;

/** Tope de hallazgos por escaneo: más de cinco ya no orienta, abruma. */
const MAX_FINDINGS = 5;

/**
 * Tapa lo que tenga pinta de secreto antes de enseñar una línea de log:
 * `password=…`, `token: …`, cabeceras Bearer, URLs con credenciales
 * (`://user:pass@host`) y claves con prefijos reconocibles (`sk-…`, `ghp_…`).
 * La línea sigue siendo legible —se conserva la clave— pero el valor no viaja.
 * Las repeticiones van acotadas: un registro puede traer una línea de un megabyte.
 */
export function maskSecrets(text: string): string {
  return (
    text
      // usuario:contraseña dentro de una URL
      .replace(/(\w{1,20}:\/\/)([^\s/:@]{1,200}):([^\s@]{1,500})@/g, '$1$2:•••@')
      // clave=valor / clave: valor / "clave": "valor" con nombres sensibles
      .replace(
        /((?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|authorization|auth|credential|contrase[ñn]a|clave)[\w-]{0,60}["']?\s{0,20}[:=]\s{0,20}["']?(?:Bearer\s{1,20})?)([^\s"',;&]+)/gi,
        '$1•••',
      )
      // cabeceras/tokens Bearer sueltos
      .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1•••')
      // prefijos de claves conocidas; las de Skyway y Mailway, en la segunda línea
      .replace(/\b(sk|rk|whsec|ghp|gho|ghu|ghs|github_pat|xox[abp]|AKIA)[-_][A-Za-z0-9_-]{8,}/g, '$1_•••')
      .replace(/\b(skai|sky|ska|skl|skg|sgs|skp|skc|ske|skw|mwt|mw)[-_][A-Za-z0-9_-]{8,}/g, '$1_•••')
      // claves de Google y testigos de sesión (JWT)
      .replace(/(?<![\w-])AIza[\w-]{20,}/g, 'AIza•••')
      .replace(/(?<![\w-])eyJ[\w-]{10,}\.[\w-]{10,}(?:\.[\w-]+)?/g, 'eyJ•••')
  );
}

/** Direcciones que solo existen dentro del servidor: no identifican a nadie y ayudan a entender un fallo de red. */
const IP_INTERNA = /^(?:0|10|127)\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^169\.254\./;

/** Tacha correos, NIF, teléfonos e IP públicas de un registro que va a leer alguien que no debe verlos. */
export function tacharDatosPersonales(text: string): string {
  return text
    .replace(/[\p{L}\d._%+'-]{1,64}@(?:[\p{L}\d-]{1,63}\.){1,8}\p{L}{2,24}/gu, '[correo]')
    .replace(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\.?\d)/g, (ip) => (IP_INTERNA.test(ip) ? ip : '[IP]'))
    .replace(/(?<![\w:.])(?:(?:[\da-f]{1,4}:){7}[\da-f]{1,4}|(?:[\da-f]{1,4}:){1,6}(?::[\da-f]{1,4}){1,6})(?![\w:])/gi, '[IP]')
    .replace(/(?<![\w-])(?:\d{8}|[XYZ]\d{7})-?[A-HJ-NP-TV-Z](?!\w)/g, '[NIF]')
    .replace(/(?<![\w.])\+\d{1,3}(?:[ .-]?\d){7,12}(?!\d)/g, '[teléfono]')
    .replace(/(?<![\w.-])(?:0034[ .-]?)?[6-9](?:[ .-]?\d){8}(?![\w:-]|\.\d)/g, '[teléfono]');
}

/** Evidencia lista para enseñar: sin sello de tiempo ni prefijo de réplica, tapada y recortada. */
export function toEvidence(line: string): string {
  const clean = line
    .replace(/^\d{4}-\d{2}-\d{2}T[^\s]+\s/, '')
    .replace(/^\[r\d+\]\s/, '')
    .trim();
  const masked = maskSecrets(clean);
  return masked.length > EVIDENCE_MAX ? `${masked.slice(0, EVIDENCE_MAX - 1)}…` : masked;
}

/** Nombre de la variable que falta, si la línea lo dice. */
function envVarIn(line: string): string | null {
  const m =
    /process\.env\.([A-Z][A-Z0-9_]+)/.exec(line) ||
    /KeyError: ['"]([A-Z][A-Z0-9_]+)['"]/.exec(line) ||
    /environment variable[s]?\s+['"`]?([A-Z][A-Z0-9_]+)/i.exec(line) ||
    /\b([A-Z][A-Z0-9_]{2,})\b (?:is not defined|is not set|is required|is missing|must be set|no está definid)/.exec(line) ||
    // Los entrypoints de las imágenes oficiales lo dicen al revés: «You must
    // specify POSTGRES_PASSWORD…», «You need to specify MYSQL_ROOT_PASSWORD».
    /\b(?:must|need to) specify\s+(?:the\s+)?['"`]?([A-Z][A-Z0-9_]{2,})/.exec(line) ||
    /Missing (?:required )?env(?:ironment)?(?: variable)?s?:?\s+['"`]?([A-Z][A-Z0-9_]+)/i.exec(line);
  return m ? m[1] : null;
}

/**
 * Reglas en orden: una línea casa como mucho con UNA (la primera). Las más
 * concretas van arriba —la de variable ausente antes que la de excepción
 * genérica, porque un `KeyError: 'DATABASE_URL'` es las dos cosas y la primera
 * es la que dice qué hacer.
 */
const RULES: RuntimeRule[] = [
  {
    id: 'env-missing',
    severity: 'critical',
    test: /is not defined|is not set\b|process\.env\.[A-Z_]+.*undefined|undefined.*process\.env\.[A-Z_]+|KeyError: ['"][A-Z][A-Z0-9_]+['"]|environment variable|Missing (?:required )?env|env(?:ironment)? var(?:iable)?s? .*(?:missing|required)|must be set\b|(?:must|need to) specify\s+(?:the\s+)?['"`]?[A-Z][A-Z0-9_]{2,}|no está definid/i,
    title: (line) => {
      const v = envVarIn(line);
      return v ? `Falta la variable de entorno ${v}` : 'Falta una variable de entorno';
    },
    cause:
      'La aplicación lee una variable de entorno que no existe en el contenedor. Las variables se inyectan al crear el contenedor: una variable añadida después no se aplica hasta el siguiente despliegue.',
    fix:
      'Añade la variable en la pestaña «Variables» (o comprueba el nombre exacto, mayúsculas incluidas) y pulsa «Desplegar». Si procede del .env.example del repositorio, la opción «Importar del repositorio» la propone con su archivo de origen.',
  },
  {
    id: 'prisma',
    severity: 'critical',
    test: /PrismaClientInitializationError|@prisma\/client did not initialize|prisma generate|Error: P10\d\d|PrismaClientKnownRequestError: .*P10\d\d/i,
    title: 'Prisma no puede iniciarse',
    cause:
      'El cliente de Prisma no se generó durante la compilación (`@prisma/client did not initialize`) o no alcanza la base de datos (códigos P1000–P1003: credenciales, host o base de datos inexistente).',
    fix:
      'Si es un error de inicialización, añade `npx prisma generate` a la compilación (script `postinstall` o Comando de compilación). Si es P1001/P1000, comprueba que DATABASE_URL es una referencia `${{Base.DATABASE_URL}}` y que la base de datos está en ejecución; si faltan tablas, ejecuta `prisma migrate deploy` en el comando de arranque.',
  },
  {
    id: 'mongo',
    severity: 'critical',
    test: /Mongo(?:Server|Network|oose)?(?:Selection)?Error|MongoServerSelectionError|failed to connect to server .*27017|ECONNREFUSED .*27017/i,
    title: 'No es posible conectar con MongoDB',
    cause:
      'El controlador de MongoDB no encuentra el servidor o este rechaza la conexión: host incorrecto (`localhost` no es la base de datos dentro del contenedor), servicio detenido o credenciales incorrectas en la URL.',
    fix:
      'Utiliza `${{NombreDelMongo.MONGO_URL}}` en Variables en lugar de una URL escrita manualmente, comprueba que el servicio de MongoDB está en ejecución y que la URL incluye `authSource=admin` si el usuario es el generado por Skyway.',
  },
  {
    id: 'redis',
    severity: 'warning',
    test: /ioredis|MaxRetriesPerRequestError|Redis connection to|ReplyError: (?:NOAUTH|WRONGPASS)|ECONNREFUSED .*6379|redis.*ECONNREFUSED/i,
    title: 'No es posible conectar con Redis',
    cause:
      'El cliente de Redis no alcanza el servidor (host o puerto incorrectos, servicio detenido) o el servidor exige contraseña y no se envía (`NOAUTH`/`WRONGPASS`).',
    fix:
      'Utiliza la referencia `${{NombreDelRedis.REDIS_URL}}` en Variables: incluye host interno, puerto y contraseña. Si utilizas variables independientes, el host es el nombre del servicio de Redis, no localhost.',
  },
  {
    id: 'db-connection-refused',
    severity: 'critical',
    test: /ECONNREFUSED|connection refused|getaddrinfo ENOTFOUND|EAI_AGAIN|could not connect to server|Connection refused|could not translate host name|Name or service not known|ETIMEDOUT .*(?:5432|3306|27017|6379)/i,
    title: 'Conexión rechazada o host no encontrado',
    cause:
      'La aplicación intenta conectar con un host que no responde (`ECONNREFUSED`) o que no existe (`ENOTFOUND`/`EAI_AGAIN`). Dentro del contenedor, `localhost` es el propio contenedor, no la base de datos; y una referencia `${{…}}` sin resolver deja el texto literal como host.',
    fix:
      'Comprueba en Variables que el host es el nombre interno del servicio de destino (preferiblemente mediante una referencia `${{Base.DATABASE_URL}}`), que ese servicio está en ejecución y que pertenece al mismo proyecto. A continuación, vuelve a desplegar.',
  },
  {
    id: 'db-auth-failed',
    severity: 'critical',
    test: /password authentication failed|Access denied for user|AuthenticationFailed|authentication failed for user|SASL authentication failed|auth failed|FATAL:\s+role .* does not exist/i,
    title: 'La base de datos rechaza las credenciales',
    cause:
      'Usuario o contraseña incorrectos: un valor copiado manualmente y rotado después, una referencia que apunta a otra variable, o un usuario que no existe en esa base de datos.',
    fix:
      'En Variables, sustituye el valor por la referencia a la base de datos (`${{Base.DATABASE_URL}}` o `${{Base.PGPASSWORD}}`) y vuelve a desplegar. Las credenciales reales están en la pestaña «Variables» del servicio de base de datos.',
  },
  {
    id: 'db-missing-object',
    severity: 'warning',
    test: /database ["'][^"']+["'] does not exist|relation ["'][^"']+["'] does not exist|no such table|Unknown database|Table ['"`][^'"`]+['"`] doesn't exist|Unknown column|column ["'][^"']+["'] does not exist|pending migrations|migrations? (?:are|is) pending|has not been migrated/i,
    title: 'Falta una base de datos, tabla o columna',
    cause:
      'La base de datos existe y responde, pero el esquema no es el que espera el código: las migraciones no se han ejecutado, la conexión apunta a otra base de datos o la URL contiene un nombre de base de datos distinto del creado.',
    fix:
      'Ejecuta las migraciones al iniciar (por ejemplo `npx prisma migrate deploy && npm start` o `python manage.py migrate && gunicorn …` en el Comando de arranque) o ejecútalas una vez desde la pestaña «Consultas». Comprueba también el nombre de la base de datos en la URL.',
  },
  {
    id: 'port-in-use',
    severity: 'critical',
    test: /EADDRINUSE|address already in use|Address already in use|bind: address already in use/i,
    title: 'El puerto ya está en uso dentro del contenedor',
    cause:
      'Dos procesos del mismo contenedor intentan escuchar en el mismo puerto: el comando de arranque inicia la aplicación dos veces, o un proceso auxiliar (un worker, un proxy) utiliza el mismo `PORT`.',
    fix:
      'Revisa el Comando de arranque para que solo un proceso escuche en `PORT`; si necesitas dos procesos que escuchen, sepáralos en dos servicios o asigna un puerto fijo distinto al segundo.',
  },
  {
    id: 'permission-denied',
    severity: 'critical',
    test: /EACCES|permission denied|Permission denied|EPERM|operation not permitted/i,
    title: 'Permiso denegado',
    cause:
      'El proceso no puede leer, escribir o ejecutar un recurso: un volumen montado con un propietario distinto del usuario de la imagen, un archivo sin permiso de ejecución o un puerto privilegiado (< 1024) con un usuario sin privilegios.',
    fix:
      'Si se trata de un volumen, ajusta el propietario en el Dockerfile (`RUN chown -R app:app /data`) o inicia el proceso como root; si es un script, aplica `chmod +x` en el repositorio; si es el puerto, utiliza uno ≥ 1024 (3000, 8080) y ajusta el Puerto interno.',
  },
  {
    id: 'module-not-found',
    severity: 'critical',
    test: /Cannot find module|ModuleNotFoundError|ImportError|No module named|Error: Cannot find package|MODULE_NOT_FOUND|cannot open shared object file|Could not resolve/i,
    title: 'Falta un módulo o dependencia',
    cause:
      'El código importa un módulo que no está en la imagen: una dependencia que no figura en `package.json`/`requirements.txt`, una `devDependency` necesaria en producción, o un archivo compilado que la compilación no generó.',
    fix:
      'Declara la dependencia y confirma el lockfile en el repositorio (`npm i -S paquete`); si es una devDependency necesaria en ejecución, muévela a dependencies o no utilices `--omit=dev`. Si es un archivo de `dist/`, comprueba que la compilación (`npm run build`) se ejecuta antes del arranque.',
  },
  {
    id: 'out-of-memory',
    severity: 'critical',
    test: /heap out of memory|JavaScript heap|FATAL ERROR: .*Allocation failed|OOMKilled|Out of memory|\bKilled\b|MemoryError|Cannot allocate memory/i,
    title: 'El proceso se ha quedado sin memoria',
    cause:
      'La aplicación superó la RAM asignada al servicio y el sistema finalizó el proceso (código de salida 137), o el entorno de ejecución se detuvo por falta de heap.',
    fix:
      'Aumenta la RAM en Ajustes del servicio → Recursos (se aplica en caliente) o reduce el consumo: en Node, ajusta `NODE_OPTIONS=--max-old-space-size=…` al límite; en Python, revisa las cargas en memoria de archivos grandes. Si ocurre durante la compilación, construye una imagen más ligera.',
  },
  {
    id: 'listen-localhost',
    severity: 'critical',
    test: /(?:listening|listen|escuchando|running|ready|started|server|serving|Local:|available)[^\n]{0,60}(?:https?:\/\/)?(?:127\.0\.0\.1|localhost):\d+/i,
    title: 'La aplicación escucha solo en localhost',
    cause:
      'El proceso está en ejecución, pero escucha en `127.0.0.1`/`localhost`: desde fuera del contenedor (Traefik, el healthcheck, otros servicios) no es posible acceder a esa dirección, por lo que el dominio responde 502 y la validación de salud falla.',
    fix:
      'Configura la aplicación para que escuche en `0.0.0.0` (`app.listen(PORT, "0.0.0.0")`, `--host 0.0.0.0` en Vite/uvicorn/Next, `HOST=0.0.0.0` en los frameworks que lo leen) y vuelve a desplegar.',
  },
  {
    id: 'ssl',
    severity: 'warning',
    test: /self[- ]signed certificate|SELF_SIGNED_CERT_IN_CHAIN|SSL required|SSL\/TLS required|no encryption|sslmode|unable to verify the first certificate|certificate verify failed|UNABLE_TO_VERIFY_LEAF_SIGNATURE|The server does not support SSL connections|SSL SYSCALL error|ssl3_get_record/i,
    title: 'Problema de SSL con un servicio externo o con la base de datos',
    cause:
      'El cliente y el servidor no coinciden en el cifrado: la base de datos gestionada del proyecto no utiliza SSL en la red interna y el cliente lo exige, o bien un servicio externo presenta un certificado que el contenedor no reconoce.',
    fix:
      'Para bases de datos del proyecto, elimina `sslmode=require`/`ssl: true` o establece `sslmode=disable`: el tráfico no sale de la red privada. Para servicios externos con certificado propio, añade la CA a la imagen o configura el cliente para aceptarla (no desactives la verificación en producción sin conocer la causa).',
  },
  {
    id: 'cors',
    severity: 'warning',
    test: /blocked by CORS|CORS policy|Access-Control-Allow-Origin|CORS error|Not allowed by CORS/i,
    title: 'El navegador bloquea las peticiones por CORS',
    cause:
      'El frontend se sirve desde un dominio y llama a la API en otro, y la API no envía la cabecera `Access-Control-Allow-Origin` para ese origen (o la envía para el dominio antiguo).',
    fix:
      'Configura el origen permitido en la API con el dominio real del frontend (normalmente una variable como `CORS_ORIGIN` o `FRONTEND_URL` en Variables) y vuelve a desplegar; o sirve frontend y API bajo el mismo dominio.',
  },
  {
    id: 'unhandled-exception',
    severity: 'warning',
    test: /UnhandledPromiseRejection|unhandledRejection|uncaughtException|Traceback \(most recent call last\)|^panic:|\bpanic:|FATAL|Unhandled exception|Exception in thread|goroutine \d+ \[running\]|Segmentation fault|core dumped/i,
    title: 'Excepción no controlada',
    cause:
      'La aplicación generó una excepción que no se capturó y el proceso finalizó (o el entorno de ejecución la marcó como fatal). Las líneas siguientes del registro suelen incluir el mensaje concreto y el archivo.',
    fix:
      'Consulta las líneas inmediatamente posteriores en la pestaña «Logs» para ver la excepción exacta. Si aparece en cada arranque, suele ser un problema de configuración (variables, conexiones); si es esporádica, captúrala en el código y registra el contexto.',
  },
];

/**
 * Recorre los logs de la aplicación y devuelve las reglas que casan, una vez
 * cada una, en el orden de la tabla (las de arriba son las más accionables) y
 * con la primera línea que la delató como evidencia. Máximo cinco.
 */
export function detectRuntimeIssues(logs: string): RuntimeFinding[] {
  if (!logs) return [];
  const found = new Map<string, RuntimeFinding>();
  for (const rawLine of logs.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    for (const rule of RULES) {
      if (found.has(rule.id)) continue;
      if (!rule.test.test(line)) continue;
      found.set(rule.id, {
        id: rule.id,
        severity: rule.severity,
        title: typeof rule.title === 'function' ? rule.title(line) : rule.title,
        cause: rule.cause,
        fix: rule.fix,
        evidence: toEvidence(line),
      });
      // Una línea cuenta para una sola regla: la primera en orden.
      break;
    }
  }
  return RULES.filter((r) => found.has(r.id))
    .map((r) => found.get(r.id)!)
    .slice(0, MAX_FINDINGS);
}
