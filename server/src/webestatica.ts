import fs from 'fs';
import path from 'path';
import { fichaDe, paginaDeError } from './paginaerror';
import { insideDir } from './paths';
import { Redireccion, ReglaNginx, mapaRedirecciones, redireccionesGuardadas, reglasPublicables } from './redireccionesweb';
import { esBasura } from './sitios';
import { GitConfig, ImageConfig, ServiceRow, StaticSiteOptions } from './types';

/**
 * Webs estáticas: páginas HTML y sus recursos, sin servidor propio.
 *
 * Skyway las despliega como cualquier otro servicio: construye una imagen
 * Docker que solo contiene nginx, su configuración y una copia de los archivos,
 * y la pone en marcha con el mismo desplegador (dominios, TLS, réplicas,
 * relevo sin corte, vuelta a una versión anterior). Cada publicación es una
 * imagen nueva e inmutable.
 *
 * Hay dos orígenes:
 *  - **Subida**: un servicio de imagen con `staticSite` en su configuración,
 *    cuyo contenido vive en el almacén de `sitios.ts`.
 *  - **Repositorio**: un servicio de repositorio con el constructor `static`,
 *    que publica una carpeta del repositorio tal cual.
 *
 * Este módulo no toca Docker: prepara el contexto de compilación (los archivos,
 * la configuración de nginx y el Dockerfile) y `deploy/builder.ts` lo construye.
 */

/**
 * Imagen del servidor web. Una etiqueta flotante de la rama estable: cada
 * publicación parte de la que haya en el servidor, y el administrador puede
 * fijar otra (o una versión exacta) con `STATIC_SERVER_IMAGE`.
 */
export function imagenServidorWeb(): string {
  return process.env.STATIC_SERVER_IMAGE?.trim() || 'nginx:stable-alpine';
}

/**
 * Versión de lo que genera este módulo (configuración de nginx, Dockerfile).
 * Entra en la huella de cada publicación: al subirla, las webs se vuelven a
 * construir en su siguiente despliegue en vez de reutilizar la imagen anterior.
 */
export const VERSION_GENERADOR = 4;

/** Usuario de la protección por contraseña: lo que admite un fichero htpasswd sin escapes. */
export const USUARIO_WEB_RE = /^[A-Za-z0-9._@-]{1,64}$/;

/** ¿Es una web estática subida a Skyway (servicio de imagen con `staticSite`)? */
export function esWebSubida(service: Pick<ServiceRow, 'type' | 'config'>): boolean {
  return service.type === 'image' && !!(service.config as ImageConfig).staticSite;
}

/**
 * La configuración con la que nace una web subida. Es un servicio de imagen:
 * todo lo que sabe hacer Skyway con uno (dominios, TLS, réplicas, recursos) vale
 * tal cual. La imagen que figura es la del servidor web; la que se despliega la
 * construye cada publicación.
 */
export function configDeWebSubida(web: StaticSiteOptions, domains: string[], sinPareja: string[] = []): ImageConfig {
  return {
    image: imagenServidorWeb(),
    port: 80,
    staticSite: web,
    // La sonda propia de la web: responde aunque esté vacía o protegida, y
    // con ella el relevo es sin corte aunque aún no tenga dominio.
    healthcheckPath: '/.skyway/health',
    domains,
    dominiosSinPareja: sinPareja.length > 0 ? sinPareja : undefined,
  };
}

/** ¿Es un servicio de repositorio que se publica como web estática? */
export function esWebDeRepositorio(service: Pick<ServiceRow, 'type' | 'config'>): boolean {
  return service.type === 'git' && (service.config as GitConfig).builder === 'static';
}

export interface OpcionesWeb {
  spa: boolean;
  cleanUrls: boolean;
  auth: { user: string; hash: string } | null;
  redirecciones: Redireccion[];
}

/** Opciones efectivas: lo guardado, con sus valores por defecto. */
export function opcionesWeb(raw: StaticSiteOptions | null | undefined): OpcionesWeb {
  const auth = raw?.auth && USUARIO_WEB_RE.test(raw.auth.user) && /^\$6\$[./0-9A-Za-z]{1,16}\$[./0-9A-Za-z]{86}$/.test(raw.auth.hash)
    ? { user: raw.auth.user, hash: raw.auth.hash }
    : null;
  return { spa: raw?.spa === true, cleanUrls: raw?.cleanUrls !== false, auth, redirecciones: redireccionesGuardadas(raw?.redirecciones) };
}

/** Opciones tal y como entran en la huella de una publicación (orden fijo). */
export function huellaOpciones(raw: StaticSiteOptions | null | undefined): string {
  const o = opcionesWeb(raw);
  return JSON.stringify([
    VERSION_GENERADOR,
    imagenServidorWeb(),
    o.spa,
    o.cleanUrls,
    o.auth?.user ?? null,
    o.auth?.hash ?? null,
    // Solo si hay: la huella de una web sin redirecciones no cambia y no se vuelve a construir.
    ...(o.redirecciones.length > 0 ? [o.redirecciones.map((r) => [r.desde, r.hacia])] : []),
  ]);
}

// ---------- configuración de nginx ----------

/**
 * Tipos MIME propios y completos, en vez del `mime.types` de la imagen: así
 * una web se sirve igual con cualquier versión de nginx (las antiguas no
 * conocen `.mjs`, `.avif` ni `.webmanifest`, y un módulo servido como
 * `application/octet-stream` no se ejecuta).
 */
const TIPOS: readonly (readonly [string, string])[] = [
  ['text/html', 'html htm'],
  ['text/css', 'css'],
  ['text/javascript', 'js mjs'],
  ['application/json', 'json map'],
  ['application/ld+json', 'jsonld'],
  ['application/manifest+json', 'webmanifest'],
  ['text/plain', 'txt text log'],
  ['text/markdown', 'md markdown'],
  ['text/csv', 'csv'],
  ['text/xml', 'xml xsl xslt'],
  ['text/yaml', 'yaml yml'],
  ['text/calendar', 'ics'],
  ['text/vcard', 'vcf'],
  ['text/vtt', 'vtt'],
  ['application/rss+xml', 'rss'],
  ['application/atom+xml', 'atom'],
  ['application/xhtml+xml', 'xhtml'],
  ['application/wasm', 'wasm'],
  ['application/pdf', 'pdf'],
  ['application/zip', 'zip'],
  ['application/gzip', 'gz'],
  ['application/x-tar', 'tar'],
  ['application/x-7z-compressed', '7z'],
  ['application/vnd.rar', 'rar'],
  ['application/rtf', 'rtf'],
  ['application/epub+zip', 'epub'],
  ['application/msword', 'doc'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.ms-excel', 'xls'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['application/vnd.ms-powerpoint', 'ppt'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
  ['application/vnd.oasis.opendocument.text', 'odt'],
  ['application/vnd.oasis.opendocument.spreadsheet', 'ods'],
  ['application/vnd.oasis.opendocument.presentation', 'odp'],
  ['application/vnd.apple.mpegurl', 'm3u8'],
  ['image/png', 'png'],
  ['image/apng', 'apng'],
  ['image/jpeg', 'jpg jpeg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/avif', 'avif'],
  ['image/jxl', 'jxl'],
  ['image/heic', 'heic'],
  ['image/svg+xml', 'svg'],
  ['image/x-icon', 'ico'],
  ['image/bmp', 'bmp'],
  ['image/tiff', 'tif tiff'],
  ['font/woff', 'woff'],
  ['font/woff2', 'woff2'],
  ['font/ttf', 'ttf'],
  ['font/otf', 'otf'],
  ['application/vnd.ms-fontobject', 'eot'],
  ['audio/mpeg', 'mp3'],
  ['audio/ogg', 'ogg oga opus'],
  ['audio/wav', 'wav'],
  ['audio/mp4', 'm4a'],
  ['audio/aac', 'aac'],
  ['audio/flac', 'flac'],
  ['audio/webm', 'weba'],
  ['audio/midi', 'mid midi'],
  ['video/mp4', 'mp4 m4v'],
  ['video/webm', 'webm'],
  ['video/ogg', 'ogv'],
  ['video/quicktime', 'mov'],
  ['video/x-msvideo', 'avi'],
  ['model/gltf+json', 'gltf'],
  ['model/gltf-binary', 'glb'],
];

/** Tipos de texto: se comprimen y se anuncian como UTF-8. */
const TIPOS_DE_TEXTO =
  'text/css text/plain text/xml text/javascript text/markdown text/csv text/yaml text/calendar text/vcard text/vtt ' +
  'application/json application/ld+json application/manifest+json application/rss+xml application/atom+xml ' +
  'application/xhtml+xml image/svg+xml';

/** Extensiones de recursos que suelen llevar una huella en el nombre (`app-3f9a1c2b.js`). */
const CON_HUELLA = 'css|js|mjs|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico|mp4|webm|mp3|wasm|json|map';

/** Lo que más pesa de una página y casi nunca cambia. */
const IMAGENES_Y_LETRAS = 'woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico';

/** Nombre de fichero dentro de una directiva de nginx: sin comillas ni nada que cierre la directiva. */
function nombreParaNginx(nombre: string): string | null {
  return /^[A-Za-z0-9 ._()áéíóúüñÁÉÍÓÚÜÑ@+,=~-]+$/.test(nombre) && !nombre.includes('..') ? nombre : null;
}

/** Configuración principal de nginx (`/etc/nginx/nginx.conf`). No depende de la web. */
export const NGINX_CONF = `# Generado por Skyway para una web estática.
user nginx;
# Dos procesos bastan para servir ficheros: con «auto» serían uno por núcleo del
# servidor en cada web, y en un servidor con muchas webs eso es memoria parada.
worker_processes 2;
error_log /var/log/nginx/error.log warn;
pid /tmp/nginx.pid;

events {
    worker_connections 1024;
}

http {
    default_type application/octet-stream;
    sendfile on;
    tcp_nopush on;
    keepalive_timeout 65;
    server_tokens off;

    # La web está detrás de Traefik: la IP del visitante llega en
    # X-Forwarded-For, y así es la que queda en el registro.
    set_real_ip_from 10.0.0.0/8;
    set_real_ip_from 172.16.0.0/12;
    set_real_ip_from 192.168.0.0/16;
    set_real_ip_from fc00::/7;
    real_ip_header X-Forwarded-For;
    real_ip_recursive on;

    access_log /var/log/nginx/access.log combined;

    include /etc/nginx/conf.d/*.conf;
}
`;

export interface DatosConf {
  opciones: OpcionesWeb;
  /** Página de inicio distinta de index.html (la única página de la raíz), o null. */
  indice: string | null;
  /** La web trae su propia `404.html` en la raíz. */
  pagina404: boolean;
  /** Redirecciones que se pueden publicar (`reglasPublicables`), en su orden. */
  reglas?: ReglaNginx[];
}

/**
 * Plantilla del servidor (`default.conf.template`). La imagen de nginx la
 * procesa al arrancar y solo sustituye `\${PORT}`: la web escucha en el puerto
 * interno que el servicio tenga configurado, sea cual sea.
 */
export function confServidor(datos: DatosConf): string {
  const { opciones } = datos;
  const indice = datos.indice ? nombreParaNginx(datos.indice) : null;
  const inicio = indice ? `/${indice}` : '/index.html';
  const no404 = datos.pagina404 ? '/404.html' : '/.skyway/404.html';
  const reglas = datos.reglas ?? [];
  // Con redirecciones, lo que no es un archivo pasa por ellas antes de darse por no encontrado.
  const siNoExiste = reglas.length > 0 ? '@redirecciones' : '=404';
  const portada = inicio.includes(' ') ? `"${inicio}"` : inicio;
  const rutas = opciones.spa
    ? `$uri $uri/ ${reglas.length > 0 ? siNoExiste : portada}`
    : opciones.cleanUrls
      ? `$uri $uri/ $uri.html ${siNoExiste}`
      : `$uri $uri/ ${siNoExiste}`;
  const lineas = [
    '# Generado por Skyway para una web estática.',
    ...(reglas.length > 0 ? mapaRedirecciones(reglas) : []),
    'server {',
    '    listen ${PORT};',
    '    server_name _;',
    '    root /srv/www;',
    `    index index.html index.htm${indice ? ` "${indice}"` : ''};`,
    '    charset utf-8;',
    `    charset_types ${TIPOS_DE_TEXTO};`,
    // Las redirecciones de carpeta (/docs → /docs/) salen relativas: detrás de
    // Traefik, una absoluta llevaría el esquema y el puerto del contenedor.
    '    absolute_redirect off;',
    '',
    '    gzip on;',
    '    gzip_comp_level 5;',
    '    gzip_min_length 512;',
    '    gzip_proxied any;',
    '    gzip_vary on;',
    `    gzip_types ${TIPOS_DE_TEXTO} application/wasm font/ttf font/otf;`,
    '',
    '    types {',
    ...TIPOS.map(([tipo, ext]) => `        ${tipo} ${ext};`),
    '    }',
    '',
  ];
  const alcance = opciones.auth ? 'private' : 'public';
  if (opciones.auth) {
    lineas.push('    auth_basic "Acceso restringido";', '    auth_basic_user_file /etc/nginx/skyway.htpasswd;', '');
  }
  lineas.push(
    // Sonda de Skyway: responde siempre, también con la web protegida o vacía.
    '    location = /.skyway/health {',
    '        access_log off;',
    '        auth_basic off;',
    '        default_type text/plain;',
    '        return 200 "ok\\n";',
    '    }',
    '',
  );
  // Páginas de error propias (ver `PAGINAS_DE_ERROR`): solo se llega a ellas
  // desde `error_page`. La de 404 no hace falta si la web trae la suya, ni la
  // de 401 si la web no pide contraseña.
  const propias = CODIGOS_DE_ERROR_PROPIOS.filter((codigo) => (codigo === 404 ? !datos.pagina404 : codigo === 401 ? !!opciones.auth : true));
  for (const codigo of propias) {
    lineas.push(
      `    location = /.skyway/${codigo}.html {`,
      '        internal;',
      // Quien no ha escrito la contraseña tiene que poder ver la página que se
      // lo dice. Las demás tampoco la piden: no enseñan nada de la web, y pedirla
      // dentro de una página de error dejaría a la vista la de nginx.
      ...(opciones.auth ? ['        auth_basic off;'] : []),
      `        alias /usr/share/skyway/${codigo}.html;`,
      '    }',
      '',
    );
  }
  lineas.push(
    `    error_page 404 ${no404};`,
    // Una carpeta sin página de inicio responde 403 en nginx: para quien visita es un «no encontrado».
    // Con redirecciones pasa antes por ellas; `recursive_error_pages` hace que el 404 que venga después conserve su página.
    ...(reglas.length > 0 ? ['    recursive_error_pages on;', '    error_page 403 = @redirecciones;'] : [`    error_page 403 =404 ${no404};`]),
    ...propias.filter((codigo) => codigo !== 404).map((codigo) => `    error_page ${codigo} /.skyway/${codigo}.html;`),
    '',
    // Ficheros y carpetas ocultos (.git, .env, .htpasswd…): nunca se sirven.
    '    location ~ /\\.(?!well-known/) {',
    '        return 404;',
    '    }',
    '',
    // Recursos con huella en el nombre: su contenido no cambia nunca. En una web con contraseña solo los guarda el
    // navegador de quien la ha escrito, nunca una caché compartida.
    `    location ~* "[.-][0-9a-f]{8,}\\.(?:${CON_HUELLA})$" {`,
    `        add_header Cache-Control "${alcance}, max-age=31536000, immutable";`,
    '        add_header X-Content-Type-Options nosniff always;',
    `        try_files $uri ${siNoExiste};`,
    '    }',
    '',
    // Imágenes y letras sin huella: diez minutos sin preguntar y, durante un día, la guardada mientras se pide la
    // nueva. Una foto sustituida con el mismo nombre se ve, como tarde, en la segunda visita.
    `    location ~* "\\.(?:${IMAGENES_Y_LETRAS})$" {`,
    `        add_header Cache-Control "${alcance}, max-age=600, stale-while-revalidate=86400";`,
    '        add_header X-Content-Type-Options nosniff always;',
    `        try_files $uri ${siNoExiste};`,
    '    }',
    '',
    // Lo demás se revalida siempre: lo que se publica se ve al momento.
    '    location / {',
    `        add_header Cache-Control "${alcance}, max-age=0, must-revalidate";`,
    '        add_header X-Content-Type-Options nosniff always;',
    `        try_files ${rutas};`,
    '    }',
    ...(reglas.length > 0
      ? [
          '',
          '    location @redirecciones {',
          // Un navegador guarda un 301 sin plazo: con una hora, corregir una regla se nota.
          `        add_header Cache-Control "${alcance}, max-age=3600";`,
          '        if ($skyway_redireccion) {',
          '            return 301 $skyway_redireccion;',
          '        }',
          opciones.spa ? `        rewrite ^ ${portada} last;` : '        return 404;',
          '    }',
        ]
      : []),
    '}',
    '',
  );
  return lineas.join('\n');
}

// ---------- páginas propias ----------

function pagina(titulo: string, texto: string): string {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${titulo}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #f6f7f9; color: #1c2024; }
  main { max-width: 32rem; padding: 2rem; text-align: center; }
  h1 { margin: 0 0 .5rem; font-size: 1.375rem; font-weight: 600; }
  p { margin: 0; color: #60646c; }
  @media (prefers-color-scheme: dark) { body { background: #111113; color: #edeef0; } p { color: #b0b4ba; } }
</style>
</head>
<body>
<main>
<h1>${titulo}</h1>
<p>${texto}</p>
</main>
</body>
</html>
`;
}

/**
 * Los errores que nginx puede responder en una web estática y que salen con la
 * página de Skyway (`paginaerror.ts`, la misma de las demás webs alojadas) en
 * lugar de con la de nginx: pedir la contraseña (401), una dirección que no
 * existe (404, y 403 de una carpeta sin página de inicio), un método que una
 * web estática no admite (405) y un fallo del servidor (500). Las páginas van
 * dentro de la imagen: se sirven aunque Skyway no esté.
 */
export const CODIGOS_DE_ERROR_PROPIOS = [401, 404, 405, 500] as const;

/** El HTML de cada una, por su código. */
export const PAGINAS_DE_ERROR: ReadonlyMap<number, string> = new Map(
  CODIGOS_DE_ERROR_PROPIOS.map((codigo) => [codigo, paginaDeError(fichaDe(codigo))]),
);

export const PAGINA_VACIA = pagina('Web en preparación', 'Esta web todavía no tiene contenido publicado.');

// ---------- contexto de compilación ----------

export interface ContextoWeb {
  files: number;
  bytes: number;
  /** Página que se sirve en la raíz, o null si no hay ninguna. */
  indice: string | null;
  /** Sin archivos: se publica la página «Web en preparación». */
  vacia: boolean;
  avisos: string[];
}

/** Nombres que nunca se publican aunque no estén ocultos. */
function seOmite(nombre: string, rel: string): boolean {
  // Lo oculto no se serviría (nginx responde 404) y puede llevar secretos
  // (`.env`, `.git`): ni siquiera entra en la imagen. `.well-known` sí.
  if (nombre.startsWith('.') && nombre !== '.well-known') return true;
  return esBasura(rel);
}

/**
 * Copia el contenido de `origen` a `destino`, solo ficheros y carpetas. Un
 * enlace simbólico se sigue si su destino está dentro del origen (un
 * repositorio puede tenerlos); si apunta fuera, se omite: seguirlo metería en
 * la imagen ficheros del servidor.
 */
async function copiarContenido(
  origen: string,
  destino: string,
  ctx: { files: number; bytes: number; avisos: string[]; omitidosEnlace: number },
): Promise<void> {
  const raizReal = await fs.promises.realpath(origen);
  const pendientes: string[] = [''];
  // Los permisos se fijan con chmod y no con el modo de mkdir/writeFile, que
  // pasa por la máscara del proceso: con una máscara estricta, nginx (que sirve
  // con otro usuario) no podría leer la web.
  await fs.promises.mkdir(destino, { recursive: true });
  await fs.promises.chmod(destino, 0o755);
  while (pendientes.length > 0) {
    const rel = pendientes.pop()!;
    const entradas = await fs.promises.readdir(path.join(origen, rel), { withFileTypes: true });
    for (const entrada of entradas) {
      const hijo = rel ? `${rel}/${entrada.name}` : entrada.name;
      if (seOmite(entrada.name, hijo)) continue;
      const desde = path.join(origen, hijo);
      const hasta = path.join(destino, hijo);
      let st: fs.Stats;
      if (entrada.isSymbolicLink()) {
        try {
          const real = await fs.promises.realpath(desde);
          if (!insideDir(raizReal, real)) throw new Error('fuera');
          st = await fs.promises.stat(desde);
        } catch {
          ctx.omitidosEnlace += 1;
          continue;
        }
      } else {
        st = await fs.promises.lstat(desde);
      }
      if (st.isDirectory()) {
        // Un enlace a una carpeta no se recorre: podría ser un ciclo.
        if (entrada.isSymbolicLink()) {
          ctx.omitidosEnlace += 1;
          continue;
        }
        await fs.promises.mkdir(hasta, { recursive: true });
        await fs.promises.chmod(hasta, 0o755);
        pendientes.push(hijo);
      } else if (st.isFile()) {
        await fs.promises.copyFile(desde, hasta);
        // nginx sirve con otro usuario: lectura para todos, y la fecha original
        // para que un archivo que no ha cambiado conserve su ETag entre publicaciones.
        await fs.promises.chmod(hasta, 0o644);
        await fs.promises.utimes(hasta, st.atime, st.mtime);
        ctx.files += 1;
        ctx.bytes += st.size;
      }
    }
  }
}

async function existeFichero(ruta: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(ruta)).isFile();
  } catch {
    return false;
  }
}

/**
 * Deja en `destino` todo lo que `docker build` necesita: `site/` con los
 * archivos, la configuración de nginx, las páginas propias y el Dockerfile.
 */
export async function prepararContexto(opts: {
  origen: string;
  destino: string;
  opciones: StaticSiteOptions | null | undefined;
}): Promise<ContextoWeb> {
  const opciones = opcionesWeb(opts.opciones);
  const sitio = path.join(opts.destino, 'site');
  const ctx = { files: 0, bytes: 0, avisos: [] as string[], omitidosEnlace: 0 };
  await fs.promises.rm(opts.destino, { recursive: true, force: true });
  await fs.promises.mkdir(opts.destino, { recursive: true });
  if (fs.existsSync(opts.origen)) await copiarContenido(opts.origen, sitio, ctx);
  else {
    await fs.promises.mkdir(sitio, { recursive: true });
    await fs.promises.chmod(sitio, 0o755);
  }
  if (ctx.omitidosEnlace > 0) {
    ctx.avisos.push(`Se han omitido ${ctx.omitidosEnlace} enlaces simbólicos (a una carpeta o a un destino fuera de la web).`);
  }

  /** Escribe un fichero generado, legible por el usuario con el que sirve nginx. */
  const escribir = async (ruta: string, contenido: string) => {
    await fs.promises.writeFile(ruta, contenido);
    await fs.promises.chmod(ruta, 0o644);
  };
  const vacia = ctx.files === 0;
  if (vacia) await escribir(path.join(sitio, 'index.html'), PAGINA_VACIA);

  // Página de inicio: index.html; si no hay y la raíz tiene UNA sola página, esa.
  let indice: string | null = null;
  let indicePropio: string | null = null;
  if (await existeFichero(path.join(sitio, 'index.html'))) indice = 'index.html';
  else if (await existeFichero(path.join(sitio, 'index.htm'))) indice = 'index.htm';
  else {
    const paginas = (await fs.promises.readdir(sitio, { withFileTypes: true }))
      .filter((e) => e.isFile() && /\.html?$/i.test(e.name))
      .map((e) => e.name);
    if (paginas.length === 1 && nombreParaNginx(paginas[0])) {
      indice = indicePropio = paginas[0];
      ctx.avisos.push(`No hay index.html: «${paginas[0]}» se sirve como página de inicio.`);
    } else {
      ctx.avisos.push(
        'No hay index.html en la raíz: la dirección principal de la web responderá «Página no encontrada». ' +
          'Las páginas siguen disponibles por su nombre.',
      );
    }
  }
  if (opciones.spa && !indice) {
    ctx.avisos.push('El modo de aplicación de una sola página necesita una página de inicio (index.html): sin ella no tiene efecto.');
  }
  const pagina404 = await existeFichero(path.join(sitio, '404.html'));
  const { reglas, avisos } = reglasPublicables(opciones.redirecciones, sitio, { cleanUrls: opciones.cleanUrls, indicePropio });
  // El registro no necesita la lista entera para que se entienda el problema.
  ctx.avisos.push(...avisos.slice(0, 20), ...(avisos.length > 20 ? [`Hay otras ${avisos.length - 20} redirecciones sin publicar.`] : []));

  await fs.promises.mkdir(path.join(opts.destino, 'skyway'), { recursive: true });
  await fs.promises.chmod(path.join(opts.destino, 'skyway'), 0o755);
  for (const [codigo, html] of PAGINAS_DE_ERROR) await escribir(path.join(opts.destino, 'skyway', `${codigo}.html`), html);
  await escribir(path.join(opts.destino, 'nginx.conf'), NGINX_CONF);
  await escribir(
    path.join(opts.destino, 'default.conf.template'),
    confServidor({ opciones: { ...opciones, spa: opciones.spa && !!indice }, indice: indicePropio, pagina404, reglas }),
  );
  const dockerfile = [
    `FROM ${imagenServidorWeb()}`,
    'LABEL skyway.static="1"',
    // PORT por defecto para quien arranque la imagen a mano; Skyway lo fija al
    // puerto interno del servicio. El filtro limita la sustitución a ${PORT}
    // (el `$` va escapado: en un Dockerfile abre una variable).
    'ENV PORT=80',
    'ENV NGINX_ENVSUBST_FILTER="^PORT\\$"',
    'COPY nginx.conf /etc/nginx/nginx.conf',
    'COPY default.conf.template /etc/nginx/templates/default.conf.template',
    'COPY skyway/ /usr/share/skyway/',
  ];
  if (opciones.auth) {
    await escribir(path.join(opts.destino, 'htpasswd'), `${opciones.auth.user}:${opciones.auth.hash}\n`);
    dockerfile.push('COPY htpasswd /etc/nginx/skyway.htpasswd');
  }
  dockerfile.push('COPY site/ /srv/www/', 'EXPOSE 80', '');
  await fs.promises.writeFile(path.join(opts.destino, 'Dockerfile'), dockerfile.join('\n'));
  return { files: ctx.files, bytes: ctx.bytes, indice, vacia, avisos: ctx.avisos };
}

// ---------- detección en repositorios ----------

/** Ficheros que delatan una aplicación con servidor o con paso de compilación. */
const MARCAS_DE_APLICACION = [
  'package.json', 'requirements.txt', 'pyproject.toml', 'Pipfile', 'go.mod', 'Cargo.toml', 'Gemfile',
  'composer.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'mix.exs', 'deno.json', 'deno.jsonc',
  'bun.lockb', 'Procfile', 'nixpacks.toml', 'index.php', 'main.py', 'app.py', 'manage.py',
];

/**
 * ¿La carpeta es una web de solo ficheros? Tiene una página de inicio y nada
 * que indique una aplicación (un `package.json` puede ser un generador que hay
 * que ejecutar: eso es trabajo de Nixpacks o de un Dockerfile).
 */
export function pareceWebEstatica(dir: string): boolean {
  const hay = (nombre: string) => fs.existsSync(path.join(dir, nombre));
  if (!hay('index.html') && !hay('index.htm')) return false;
  return !MARCAS_DE_APLICACION.some(hay);
}
