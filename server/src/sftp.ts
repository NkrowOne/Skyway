/**
 * Acceso SFTP (FileZilla, WinSCP) a los archivos de las webs estáticas.
 *
 * Es un traductor: cada operación SFTP es una petición al WebDAV del panel
 * (`routes/webdav.ts`) con el usuario y la contraseña de quien conecta. Así las
 * comprobaciones (credenciales, cuenta suspendida, archivos protegidos, cuota,
 * copia previa y publicación) están en un solo sitio, y este proceso, que da a
 * Internet, no tiene disco de las webs, ni base de datos, ni secretos, ni Docker.
 *
 * Solo atiende el subsistema «sftp»: ni consola, ni órdenes, ni túneles.
 * No importa nada de Skyway a propósito.
 */
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { AuthContext, Connection, Server, SFTPWrapper, utils } from 'ssh2';
import type { Attributes, FileEntry } from 'ssh2';

const { STATUS_CODE, OPEN_MODE } = utils.sftp;

export const MAX_BYTES = 100 * 1024 * 1024;
const MAX_CONEXIONES = 40;
const MAX_POR_IP = 8;
const MAX_ABIERTOS = 20;
const INACTIVIDAD_MS = 10 * 60_000;
const MAX_TEMPORAL = 220 * 1024 * 1024;

export interface OpcionesSftp {
  /** Dirección interna del panel. */
  panel: string;
  claveServidor: string | Buffer;
}

interface Entrada {
  nombre: string;
  carpeta: boolean;
  tamano: number;
  fecha: number;
}

class Fallo extends Error {
  constructor(public codigo: number, mensaje = '') {
    super(mensaje);
  }
}

/** Ruta relativa a la raíz de la web; `..` no sube nunca por encima. */
export function limpiarRuta(p: string): string {
  return path.posix.normalize(`/${p}`).replace(/^\/+|\/+$/g, '');
}

const urlDe = (panel: string, rel: string, carpeta = false): string =>
  `${panel}/dav/${rel.split('/').filter(Boolean).map(encodeURIComponent).join('/')}${carpeta && rel ? '/' : ''}`;

const desescapar = (t: string): string => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

export function leerPropfind(xml: string): Entrada[] {
  return [...xml.matchAll(/<D:response>([\s\S]*?)<\/D:response>/g)].map(([, r]) => ({
    nombre: desescapar(/<D:displayname>([\s\S]*?)<\/D:displayname>/.exec(r)?.[1] ?? ''),
    carpeta: r.includes('<D:collection/>'),
    tamano: Number(/<D:getcontentlength>(\d+)</.exec(r)?.[1] ?? 0),
    fecha: Math.floor(Date.parse(/<D:getlastmodified>([^<]+)</.exec(r)?.[1] ?? '') / 1000) || 0,
  }));
}

/** Las peticiones de una sesión ya autenticada. */
class Web {
  constructor(private panel: string, private autorizacion: string, private ip: string) {}

  private async pedir(metodo: string, url: string, cabeceras: Record<string, string> = {}, cuerpo?: Readable): Promise<Response> {
    return fetch(url, {
      method: metodo,
      headers: { authorization: this.autorizacion, 'x-forwarded-for': this.ip, ...cabeceras },
      body: cuerpo ? (Readable.toWeb(cuerpo) as ReadableStream) : undefined,
      ...(cuerpo ? { duplex: 'half' } : {}),
      signal: AbortSignal.timeout(5 * 60_000),
    } as RequestInit);
  }

  private async comprobar(res: Response): Promise<Response> {
    if (res.ok) return res;
    const texto = (res.headers.get('content-type') ?? '').startsWith('text/plain') ? (await res.text()).slice(0, 200) : '';
    if (res.status === 404) throw new Fallo(STATUS_CODE.NO_SUCH_FILE, 'No existe');
    if (res.status === 401 || res.status === 403) throw new Fallo(STATUS_CODE.PERMISSION_DENIED, texto || 'Sin permiso');
    throw new Fallo(STATUS_CODE.FAILURE, texto || 'No se ha podido completar');
  }

  async entrar(): Promise<boolean> {
    const res = await this.pedir('PROPFIND', urlDe(this.panel, ''), { depth: '0' });
    await res.arrayBuffer();
    return res.status === 207;
  }

  /** La propia entrada y, si es una carpeta y `hijos`, lo que contiene. */
  async mirar(rel: string, hijos = false): Promise<Entrada[]> {
    const res = await this.comprobar(await this.pedir('PROPFIND', urlDe(this.panel, rel), { depth: hijos ? '1' : '0' }));
    return leerPropfind(await res.text());
  }

  async bajar(rel: string, destino: string): Promise<void> {
    const res = await this.comprobar(await this.pedir('GET', urlDe(this.panel, rel)));
    if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new Fallo(STATUS_CODE.FAILURE, 'El archivo es demasiado grande');
    await fs.promises.writeFile(destino, res.body ? Readable.fromWeb(res.body as never) : Buffer.alloc(0));
  }

  async subir(rel: string, origen: string): Promise<void> {
    const { size } = await fs.promises.stat(origen);
    await this.comprobar(await this.pedir('PUT', urlDe(this.panel, rel), { 'content-length': String(size) }, fs.createReadStream(origen)));
  }

  async orden(metodo: 'DELETE' | 'MKCOL', rel: string): Promise<void> {
    await this.comprobar(await this.pedir(metodo, urlDe(this.panel, rel)));
  }

  async mover(de: string, a: string): Promise<void> {
    await this.comprobar(await this.pedir('MOVE', urlDe(this.panel, de), { destination: urlDe(this.panel, a), overwrite: 'F' }));
  }
}

type Abierto =
  | { tipo: 'carpeta'; entradas: FileEntry[]; enviado: boolean }
  | { tipo: 'archivo'; rel: string; fd: fs.promises.FileHandle; tmp: string; cambiado: boolean; escribir: boolean; alFinal: boolean };

function atributos(e: Entrada): Attributes {
  return {
    mode: e.carpeta ? 0o040755 : 0o100644,
    uid: 0,
    gid: 0,
    size: e.carpeta ? 4096 : e.tamano,
    atime: e.fecha,
    mtime: e.fecha,
  };
}

const linea = (e: Entrada): FileEntry => ({
  filename: e.nombre,
  longname: `${e.carpeta ? 'drwxr-xr-x' : '-rw-r--r--'} 1 web web ${String(e.tamano).padStart(10)} ${new Date(e.fecha * 1000).toISOString().slice(0, 10)} ${e.nombre}`,
  attrs: atributos(e),
});

/** Lo que ocupan en /tmp las transferencias en curso de todas las sesiones. */
let temporalUsado = 0;

function atender(sftp: SFTPWrapper, web: Web, carpetaTmp: string): () => Promise<void> {
  const abiertos = new Map<number, Abierto>();
  const tamanos = new Map<number, number>();
  let siguiente = 0;
  // En orden: un WRITE no puede adelantarse a su OPEN ni un CLOSE a sus WRITE.
  let cola: Promise<void> = Promise.resolve();

  const asa = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const de = (b: Buffer): [number, Abierto] => {
    const n = b.length === 4 ? b.readUInt32BE() : -1;
    const a = abiertos.get(n);
    if (!a) throw new Fallo(STATUS_CODE.FAILURE, 'Descriptor no válido');
    return [n, a];
  };
  const en = <T extends unknown[]>(evento: string, hacer: (id: number, ...a: T) => Promise<void>): void => {
    sftp.on(evento as never, ((id: number, ...a: T) => {
      cola = cola.then(() =>
        hacer(id, ...a).catch((err) => {
          sftp.status(id, err instanceof Fallo ? err.codigo : STATUS_CODE.FAILURE, err instanceof Fallo ? err.message : 'No se ha podido completar');
        }),
      );
    }) as never);
  };

  const soltar = async (n: number, a: Abierto): Promise<void> => {
    abiertos.delete(n);
    temporalUsado -= tamanos.get(n) ?? 0;
    tamanos.delete(n);
    if (a.tipo === 'archivo') {
      await a.fd.close().catch(() => undefined);
      await fs.promises.rm(a.tmp, { force: true });
    }
  };

  en<[string]>('REALPATH', async (id, p) => {
    const rel = limpiarRuta(p);
    sftp.name(id, [{ filename: `/${rel}`, longname: `/${rel}`, attrs: atributos({ nombre: rel, carpeta: true, tamano: 0, fecha: 0 }) }]);
  });
  const stat = async (id: number, p: string): Promise<void> => {
    const [e] = await web.mirar(limpiarRuta(p));
    sftp.attrs(id, atributos(e));
  };
  en<[string]>('STAT', stat);
  en<[string]>('LSTAT', stat);
  en<[Buffer]>('FSTAT', async (id, h) => {
    const [, a] = de(h);
    if (a.tipo !== 'archivo') throw new Fallo(STATUS_CODE.FAILURE);
    const st = await a.fd.stat();
    sftp.attrs(id, atributos({ nombre: '', carpeta: false, tamano: st.size, fecha: Math.floor(st.mtimeMs / 1000) }));
  });

  en<[string]>('OPENDIR', async (id, p) => {
    if (abiertos.size >= MAX_ABIERTOS) throw new Fallo(STATUS_CODE.FAILURE, 'Demasiados archivos abiertos');
    const [propia, ...hijos] = await web.mirar(limpiarRuta(p), true);
    if (!propia?.carpeta) throw new Fallo(STATUS_CODE.FAILURE, 'No es una carpeta');
    const n = ++siguiente;
    abiertos.set(n, { tipo: 'carpeta', entradas: hijos.map(linea), enviado: false });
    sftp.handle(id, asa(n));
  });
  en<[Buffer]>('READDIR', async (id, h) => {
    const [, a] = de(h);
    if (a.tipo !== 'carpeta') throw new Fallo(STATUS_CODE.FAILURE);
    if (a.enviado || a.entradas.length === 0) return void sftp.status(id, STATUS_CODE.EOF);
    // Por tandas: un paquete SFTP tiene tamaño máximo.
    sftp.name(id, a.entradas.splice(0, 100));
  });

  en<[string, number]>('OPEN', async (id, p, modo) => {
    if (abiertos.size >= MAX_ABIERTOS) throw new Fallo(STATUS_CODE.FAILURE, 'Demasiados archivos abiertos');
    const rel = limpiarRuta(p);
    if (!rel) throw new Fallo(STATUS_CODE.FAILURE, 'Indica un archivo');
    const escribir = (modo & (OPEN_MODE.WRITE | OPEN_MODE.APPEND)) !== 0;
    let existe: Entrada | null = null;
    try {
      [existe] = await web.mirar(rel);
    } catch (err) {
      if (!(err instanceof Fallo && err.codigo === STATUS_CODE.NO_SUCH_FILE) || !(modo & OPEN_MODE.CREAT)) throw err;
    }
    if (existe?.carpeta) throw new Fallo(STATUS_CODE.FAILURE, 'Es una carpeta');
    if (existe && modo & OPEN_MODE.EXCL) throw new Fallo(STATUS_CODE.FAILURE, 'Ya existe');
    const conservar = !!existe && !(modo & OPEN_MODE.TRUNC);
    if (conservar && temporalUsado + existe!.tamano > MAX_TEMPORAL) throw new Fallo(STATUS_CODE.FAILURE, 'Servidor ocupado: vuelve a intentarlo');
    const tmp = path.join(carpetaTmp, randomBytes(8).toString('hex'));
    const n = ++siguiente;
    if (conservar) {
      temporalUsado += existe!.tamano;
      tamanos.set(n, existe!.tamano);
      await web.bajar(rel, tmp);
    }
    const fd = await fs.promises.open(tmp, conservar ? 'r+' : 'w+');
    abiertos.set(n, { tipo: 'archivo', rel, fd, tmp, escribir, cambiado: escribir && !conservar, alFinal: (modo & OPEN_MODE.APPEND) !== 0 });
    sftp.handle(id, asa(n));
  });
  en<[Buffer, number, number]>('READ', async (id, h, offset, length) => {
    const [, a] = de(h);
    if (a.tipo !== 'archivo') throw new Fallo(STATUS_CODE.FAILURE);
    const buf = Buffer.alloc(Math.min(length, 64 * 1024));
    const { bytesRead } = await a.fd.read(buf, 0, buf.length, offset);
    if (bytesRead === 0) return void sftp.status(id, STATUS_CODE.EOF);
    sftp.data(id, buf.subarray(0, bytesRead));
  });
  en<[Buffer, number, Buffer]>('WRITE', async (id, h, offset, data) => {
    const [n, a] = de(h);
    if (a.tipo !== 'archivo' || !a.escribir) throw new Fallo(STATUS_CODE.PERMISSION_DENIED);
    const donde = a.alFinal ? (await a.fd.stat()).size : offset;
    const fin = donde + data.length;
    const antes = tamanos.get(n) ?? 0;
    if (fin > MAX_BYTES) throw new Fallo(STATUS_CODE.FAILURE, 'El archivo supera los 100 MB');
    if (fin > antes) {
      if (temporalUsado + fin - antes > MAX_TEMPORAL) throw new Fallo(STATUS_CODE.FAILURE, 'Servidor ocupado: vuelve a intentarlo');
      temporalUsado += fin - antes;
      tamanos.set(n, fin);
    }
    await a.fd.write(data, 0, data.length, donde);
    a.cambiado = true;
    sftp.status(id, STATUS_CODE.OK);
  });
  en<[Buffer]>('CLOSE', async (id, h) => {
    const [n, a] = de(h);
    try {
      // Se sube al cerrar: una transferencia cortada no deja un archivo a medias.
      if (a.tipo === 'archivo' && a.cambiado) await web.subir(a.rel, a.tmp);
    } finally {
      await soltar(n, a);
    }
    sftp.status(id, STATUS_CODE.OK);
  });

  en<[string]>('REMOVE', async (id, p) => {
    const rel = limpiarRuta(p);
    const [e] = await web.mirar(rel);
    if (!rel || e.carpeta) throw new Fallo(STATUS_CODE.FAILURE, 'No es un archivo');
    await web.orden('DELETE', rel);
    sftp.status(id, STATUS_CODE.OK);
  });
  en<[string]>('RMDIR', async (id, p) => {
    const rel = limpiarRuta(p);
    const [propia, ...hijos] = await web.mirar(rel, true);
    // WebDAV elimina con todo dentro; `rmdir`, nunca.
    if (!rel || !propia.carpeta || hijos.length > 0) throw new Fallo(STATUS_CODE.FAILURE, 'La carpeta no está vacía');
    await web.orden('DELETE', rel);
    sftp.status(id, STATUS_CODE.OK);
  });
  en<[string]>('MKDIR', async (id, p) => {
    await web.orden('MKCOL', limpiarRuta(p));
    sftp.status(id, STATUS_CODE.OK);
  });
  en<[string, string]>('RENAME', async (id, a, b) => {
    await web.mover(limpiarRuta(a), limpiarRuta(b));
    sftp.status(id, STATUS_CODE.OK);
  });
  // Fechas y permisos: FileZilla los envía tras subir. Se aceptan sin efecto.
  for (const e of ['SETSTAT', 'FSETSTAT']) en(e, async (id) => void sftp.status(id, STATUS_CODE.OK));
  for (const e of ['READLINK', 'SYMLINK', 'EXTENDED']) en(e, async (id) => void sftp.status(id, STATUS_CODE.OP_UNSUPPORTED));

  return async () => {
    await cola;
    for (const [n, a] of [...abiertos]) await soltar(n, a);
  };
}

export function crearServidorSftp(o: OpcionesSftp): Server {
  const carpetaTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-'));
  const porIp = new Map<string, number>();
  let total = 0;

  return new Server({ hostKeys: [o.claveServidor], ident: 'Skyway' }, (cliente: Connection, info) => {
    const ip = info.ip.replace(/^::ffff:/, '');
    cliente.on('error', () => undefined);
    total += 1;
    porIp.set(ip, (porIp.get(ip) ?? 0) + 1);
    let web: Web | null = null;
    let intentos = 0;
    const cierres: (() => Promise<void>)[] = [];
    let reloj: NodeJS.Timeout;
    const viva = (): void => {
      clearTimeout(reloj);
      reloj = setTimeout(() => cliente.end(), web ? INACTIVIDAD_MS : 30_000);
    };
    viva();
    cliente.on('close', () => {
      clearTimeout(reloj);
      total -= 1;
      const n = (porIp.get(ip) ?? 1) - 1;
      if (n > 0) porIp.set(ip, n);
      else porIp.delete(ip);
      for (const c of cierres) void c();
    });
    if (total > MAX_CONEXIONES || porIp.get(ip)! > MAX_POR_IP) return void cliente.end();

    cliente.on('authentication', (ctx: AuthContext) => {
      if (ctx.method !== 'password') return ctx.reject(['password']);
      if (++intentos > 3) return void cliente.end();
      const candidata = new Web(o.panel, `Basic ${Buffer.from(`${ctx.username}:${ctx.password}`).toString('base64')}`, ip);
      candidata
        .entrar()
        .then((ok) => {
          if (!ok) return ctx.reject(['password']);
          web = candidata;
          viva();
          ctx.accept();
        })
        .catch(() => ctx.reject(['password']));
    });
    cliente.on('ready', () => {
      cliente.on('session', (aceptar) => {
        const sesion = aceptar();
        sesion.on('sftp', (aceptarSftp) => {
          const sftp = aceptarSftp();
          cierres.push(atender(sftp, web!, carpetaTmp));
          for (const e of ['OPEN', 'READ', 'WRITE', 'READDIR', 'STAT', 'LSTAT']) sftp.on(e as never, viva as never);
        });
      });
    });
  });
}

/** La clave del servidor: se crea la primera vez y se conserva. */
function claveDelServidor(dir: string): Buffer {
  const fichero = path.join(dir, 'host_ed25519');
  if (!fs.existsSync(fichero)) fs.writeFileSync(fichero, utils.generateKeyPairSync('ed25519').private, { mode: 0o600 });
  return fs.readFileSync(fichero);
}

if (require.main === module) {
  const puerto = Number(process.env.SFTP_PORT) || 2222;
  const servidor = crearServidorSftp({
    panel: (process.env.SFTP_PANEL_URL || 'http://skyway:4000').replace(/\/+$/, ''),
    claveServidor: claveDelServidor(process.env.SFTP_KEY_DIR || '/claves'),
  });
  servidor.listen(puerto, '0.0.0.0', () => console.log(`SFTP a la escucha en el puerto ${puerto}`));
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => process.exit(0));
}
