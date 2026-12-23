/**
 * El medidor: recibe lo que envía `medir.js` desde las webs que tienen la
 * analítica completa (docs/ANALITICA.md).
 *
 * Es un proceso aparte, con la misma imagen y otro arranque
 * (`docker-compose.yml`), porque Skyway controla Docker y es de un solo hilo:
 * las visitas de todas las webs no deben entrar ahí. No tiene docker.sock, ni
 * `/data`, ni secretos, ni carga nada que los necesite. Si se para, las webs
 * siguen igual.
 *
 * Tres rutas, que Traefik le lleva desde el dominio de cada web:
 * `GET /.nubimio/medir.js` y `POST /.nubimio/m` si tiene la analítica completa, y
 * `POST /.nubimio/p` si guarda la prueba del permiso de cookies. Con cada petición llegan
 * también las cookies de la propia web: aquí solo se lee la de medición, y ni
 * una cabecera ni un cuerpo se escriben nunca en el registro.
 */
import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6 } from './cloudflarerangos';
import { FICHEROS, abrirAlmacen, borrarPruebas, borrarRecorridos, borrarTotales, cerrarAlmacen } from './medicion/almacen';
import { escribirCompartido, leerCompartido } from './medicion/fichero';
import { SIN_ZONAS, abrirZonas } from './medicion/geo';
import { PruebaCookies } from './medicion/prueba';
import { NUMERO_RE, Recogida, WebMedida } from './medicion/recogida';
import { PLAZOS_MEDICION, TOPES } from './medicion/topes';
import { diaDe } from './visitasdatos';

export const RUTA_PROGRAMA = '/.nubimio/medir.js';
export const RUTA_ENVIO = '/.nubimio/m';
export const RUTA_PRUEBA = '/.nubimio/p';
const RUTA_COOKIE = '/.nubimio/';
const COOKIE = 'nubimio_visitante';

const PROGRAMA = path.resolve(__dirname, '../medicion/medir.js');

/** `::ffff:10.0.0.1` (IPv4 en un socket IPv6) es `10.0.0.1`. */
const normal = (ip: string): string => (ip.startsWith('::ffff:') && ip.includes('.') ? ip.slice(7) : ip);

const cloudflare = new net.BlockList();
for (const [lista, tipo] of [[CLOUDFLARE_IPV4, 'ipv4'], [CLOUDFLARE_IPV6, 'ipv6']] as const) {
  for (const cidr of lista) {
    const [red, bits] = cidr.split('/');
    cloudflare.addSubnet(red, Number(bits), tipo);
  }
}
const esCloudflare = (ip: string): boolean => net.isIP(ip) !== 0 && cloudflare.check(ip, net.isIPv4(ip) ? 'ipv4' : 'ipv6');

/**
 * La IP de quien visita. Solo se cree la cabecera si la petición llega de
 * Traefik, y dentro de ella, la primera por la derecha que no es de Cloudflare.
 */
export function ipDe(remota: string, reenviada: string, esProxy: (ip: string) => boolean): string {
  const directa = normal(remota);
  if (!esProxy(directa)) return directa;
  const saltos = reenviada.split(',').map((s) => normal(s.trim())).filter((s) => net.isIP(s) !== 0);
  while (saltos.length > 1 && esCloudflare(saltos[saltos.length - 1])) saltos.pop();
  return saltos.at(-1) ?? directa;
}

/** Las direcciones de Traefik, por el nombre de su contenedor. Cambian cuando se recrea. */
export class ProxyDeConfianza {
  private ips = new Set<string>();
  private leido = 0;

  constructor(private readonly nombre: string) {}

  readonly es = (ip: string): boolean => {
    if (!this.ips.has(ip) && Date.now() - this.leido > 5000) void this.leer();
    return this.ips.has(ip);
  };

  async leer(): Promise<void> {
    this.leido = Date.now();
    try {
      this.ips = new Set((await dns.lookup(this.nombre, { all: true })).map((d) => normal(d.address)));
    } catch {
      /* sin Traefik todavía: se conservan las conocidas y se reintenta */
    }
  }
}

function cookieDe(cabecera: string | undefined): string | null {
  for (const c of (cabecera ?? '').split(';')) {
    const [nombre, valor] = c.trim().split('=');
    if (nombre === COOKIE) return NUMERO_RE.test(valor ?? '') ? valor : '';
  }
  return null;
}

const ponerCookie = (numero: string | null): string =>
  `${COOKIE}=${numero ?? ''}; Path=${RUTA_COOKIE}; Max-Age=${numero ? PLAZOS_MEDICION.permisoMs / 1000 : 0}; HttpOnly; Secure; SameSite=Strict`;

/** El cuerpo, o null si pasa del tope. */
async function leerCuerpo(req: http.IncomingMessage, max: number): Promise<string | null> {
  const partes: Buffer[] = [];
  let bytes = 0;
  for await (const p of req as AsyncIterable<Buffer>) {
    bytes += p.length;
    if (bytes > max) return null;
    partes.push(p);
  }
  return Buffer.concat(partes).toString('utf8');
}

export interface OpcionesServidor {
  recogida: Recogida;
  prueba: PruebaCookies;
  webDe: (host: string) => WebMedida | undefined;
  esProxy: (ip: string) => boolean;
  programa: Buffer;
}

export function crearServidor(o: OpcionesServidor): http.Server {
  const comprimido = zlib.gzipSync(o.programa, { level: 9 });
  const etag = `"${createHash('sha256').update(o.programa).digest('hex').slice(0, 16)}"`;

  const servirPrograma = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    // Una hora: un arreglo llega el mismo día sin que cada página lo vuelva a pedir.
    const cabeceras = { 'Cache-Control': 'public, max-age=3600', ETag: etag, Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff' };
    if (req.headers['if-none-match'] === etag) return void res.writeHead(304, cabeceras).end();
    const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    const cuerpo = gz ? comprimido : o.programa;
    res
      .writeHead(200, { ...cabeceras, 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': cuerpo.length, ...(gz ? { 'Content-Encoding': 'gzip' } : {}) })
      .end(cuerpo);
  };

  /** Lo que llega de una página de la propia web, o null: ni otro sitio, ni otro formato, ni más del tope. */
  const envioPropio = async (req: http.IncomingMessage, host: string, max: number): Promise<{ ip: string; cuerpo: string } | null> => {
    const cuerpo = await leerCuerpo(req, max);
    const sitio = req.headers['sec-fetch-site'];
    // Los navegadores envían siempre `Origin` en un POST; `Sec-Fetch-Site` falta en los antiguos.
    const propia = req.headers.origin === `https://${host}` && (sitio === undefined || sitio === 'same-origin');
    const json = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim() === 'application/json';
    if (cuerpo === null || !propia || !json) return null;
    return { ip: ipDe(req.socket.remoteAddress ?? '', String(req.headers['x-forwarded-for'] ?? ''), o.esProxy), cuerpo };
  };

  /** Un envío descartado responde igual que uno guardado; la excepción, en `recibirPrueba`. */
  const contestar = (res: http.ServerResponse, json?: object, mas: http.OutgoingHttpHeaders = {}): void => {
    const cabeceras: http.OutgoingHttpHeaders = { 'Cache-Control': 'no-store', ...mas };
    if (json) res.writeHead(200, { ...cabeceras, 'Content-Type': 'application/json' }).end(JSON.stringify(json));
    else res.writeHead(204, cabeceras).end();
  };

  const recibir = async (req: http.IncomingMessage, res: http.ServerResponse, web: WebMedida, host: string): Promise<void> => {
    const e = await envioPropio(req, host, TOPES.bytesEnvio);
    const r = e
      ? o.recogida.recibir({ web, ...e, navegador: String(req.headers['user-agent'] ?? '').slice(0, 500), numero: cookieDe(req.headers.cookie) })
      : {};
    contestar(res, r.json, r.cookie !== undefined ? { 'Set-Cookie': ponerCookie(r.cookie) } : {});
  };

  /** Sin cookies: ni las lee ni las crea. */
  const recibirPrueba = async (req: http.IncomingMessage, res: http.ServerResponse, web: WebMedida, host: string): Promise<void> => {
    const e = await envioPropio(req, host, TOPES.bytesPrueba);
    const r = e ? o.prueba.recibir({ web, host, ...e }) : {};
    if (r.repetir) return void res.writeHead(429, { 'Cache-Control': 'no-store' }).end();
    contestar(res, r.texto ? r : undefined);
  };

  const servidor = http.createServer({ requestTimeout: 10_000, headersTimeout: 10_000, maxHeaderSize: 32 * 1024 }, (req, res) => {
    const ruta = (req.url ?? '').split('?', 1)[0];
    if (req.method === 'GET' && ruta === '/salud') return void res.writeHead(204).end();
    const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
    const web = o.webDe(host);
    const mide = web && !web.soloPrueba;
    if (mide && req.method === 'GET' && ruta === RUTA_PROGRAMA) return servirPrograma(req, res);
    const atender = req.method !== 'POST' ? null : mide && ruta === RUTA_ENVIO ? recibir : web?.prueba && ruta === RUTA_PRUEBA ? recibirPrueba : null;
    if (web && atender) {
      atender(req, res, web, host).catch(() => {
        // Sin detalle a propósito: el error podría llevar el cuerpo o una cabecera.
        if (!res.headersSent) res.writeHead(204);
        res.end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  servidor.maxConnections = 1000;
  return servidor;
}

/** Las webs que miden o guardan la prueba del permiso, de `webs.json`: lo escribe Skyway y aquí se relee cuando cambia. */
export class WebsActivas {
  private porHost = new Map<string, WebMedida>();
  private leida = '';

  constructor(private readonly fichero: string) {}

  readonly de = (host: string): WebMedida | undefined => this.porHost.get(host);

  releer(): void {
    const texto = leerCompartido(this.fichero, TOPES.bytesWebs);
    // Sin fichero, Skyway aún no lo ha escrito.
    if (texto === null || texto === this.leida) return;
    const { webs } = JSON.parse(texto) as { webs: WebMedida[] };
    this.porHost = new Map(webs.flatMap((w) => w.hosts.map((h) => [h, w] as const)));
    this.leida = texto;
  }
}

/** Borra lo que ha pasado su plazo, por tandas. */
export async function purgar(a: Parameters<typeof borrarTotales>[0], ahora = Date.now()): Promise<void> {
  const hace = (meses: number): number => {
    const d = new Date(ahora);
    d.setUTCMonth(d.getUTCMonth() - meses);
    return d.getTime();
  };
  await borrarRecorridos(a, 'dia < ?', diaDe(hace(PLAZOS_MEDICION.mesesRecorridos)));
  await borrarPruebas(a, hace(PLAZOS_MEDICION.mesesPrueba), PLAZOS_MEDICION.permisoMs);
  borrarTotales(a, diaDe(hace(PLAZOS_MEDICION.mesesTotales)));
}

async function arrancar(): Promise<void> {
  const carpeta = process.env.MEDICION_DIR || '/medicion';
  const almacen = abrirAlmacen(carpeta);
  const en = (f: keyof typeof FICHEROS): string => path.join(carpeta, FICHEROS[f]);
  const recogida = new Recogida(almacen, SIN_ZONAS);
  const prueba = new PruebaCookies(almacen, () => recogida.lleno);
  const webs = new WebsActivas(en('webs'));
  const proxy = new ProxyDeConfianza(process.env.MEDIDOR_PROXY || 'skyway-traefik');
  await proxy.leer();

  // Un fallo que se repite se anota una vez, no en cada vuelta.
  let ultimoFallo = '';
  const sinCaer = (que: string, fn: () => unknown) => async (): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      const fallo = `${que}: ${(err as { code?: string }).code ?? 'error'}`;
      if (fallo !== ultimoFallo) console.error(`Medidor: fallo al ${fallo}`);
      ultimoFallo = fallo;
    }
  };

  let zonasDe = 0;
  const releerZonas = (): void => {
    const cuando = fs.statSync(en('zonas'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (cuando === zonasDe) return;
    recogida.usarZonas(abrirZonas(en('zonas')));
    zonasDe = cuando;
  };
  const cadaMinuto = (): void => {
    recogida.revisarTamano();
    releerZonas();
    const estado = JSON.stringify({ at: Date.now(), lleno: recogida.lleno, descartados: recogida.descartados, enTope: prueba.websEnTope() });
    escribirCompartido(en('estado'), estado);
  };
  const tareas = [
    [sinCaer('leer las webs', () => webs.releer()), 5000],
    [sinCaer('guardar', () => recogida.guardar()), 500],
    [sinCaer('anotar el estado', cadaMinuto), 60_000],
    [sinCaer('borrar lo caducado', () => purgar(almacen)), 6 * 3_600_000],
  ] as const;
  const relojes = tareas.map(([fn, ms]) => {
    void fn();
    return setInterval(() => void fn(), ms);
  });

  const servidor = crearServidor({ recogida, prueba, webDe: webs.de, esProxy: proxy.es, programa: fs.readFileSync(PROGRAMA) });
  servidor.listen(Number(process.env.PORT) || 4010, () => console.log('Medidor en marcha'));

  const parar = (): void => {
    relojes.forEach(clearInterval);
    servidor.close(() => {
      recogida.guardar();
      cerrarAlmacen(almacen);
      process.exit(0);
    });
    servidor.closeIdleConnections();
  };
  process.once('SIGTERM', parar);
  process.once('SIGINT', parar);
}

if (require.main === module) {
  arrancar().catch((err: Error) => {
    console.error(`El medidor no ha podido arrancar: ${err.message}`);
    process.exit(1);
  });
}
