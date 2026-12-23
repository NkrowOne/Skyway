/**
 * PDF guardados cifrados en `DATA_DIR/<carpeta>`: los contratos
 * (`documentos.ts`) y los justificantes de los gastos (`gastos.ts`).
 *
 * Cada fichero es `iv (12) | etiqueta (16) | cifrado`, con AES-256-GCM y la
 * clave de su archivo (`DATA_DIR/<clave>`, un `*.key`: la prueba de restauración
 * de las copias comprueba que va en ellas). Protege una copia de la carpeta sin
 * la clave; no protege de quien ya ha entrado en el servidor.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from './config';

/** Tope de un PDF. Un contrato o una factura escaneados a buena calidad caben de sobra. */
export const MAX_PDF_BYTES = 10 * 1024 * 1024;

export const sha256 = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');

/**
 * Un PDF de verdad por su contenido, sin contraseña ni nada que se ejecute.
 * Devuelve el error o null. Con `adjuntos` admite ficheros incrustados: las
 * facturas electrónicas europeas (ZUGFeRD, Factur-X) llevan dentro su XML, y una
 * factura recibida no se puede rehacer para quitárselo.
 */
export function errorPdf(b: Buffer, admite: { adjuntos?: boolean } = {}): string | null {
  if (b.length === 0) return 'El fichero está vacío.';
  if (b.length > MAX_PDF_BYTES) return `El PDF no puede pasar de ${MAX_PDF_BYTES / 1024 / 1024} MB.`;
  if (b.subarray(0, 5).toString('latin1') !== '%PDF-' || !b.subarray(-2048).includes('%%EOF')) return 'El fichero no es un PDF válido.';
  if (b.includes('/Encrypt')) return 'El PDF está protegido con contraseña. Guárdalo sin protección y vuelve a subirlo.';
  if (b.includes('/JavaScript') || b.includes('/Launch') || (!admite.adjuntos && b.includes('/EmbeddedFile'))) return 'El PDF lleva programas o ficheros incrustados. Guárdalo como PDF simple y vuelve a subirlo.';
  return null;
}

export interface OpcionesArchivo {
  /** Carpeta dentro de `DATA_DIR`. */
  carpeta: string;
  /** Fichero de la clave dentro de `DATA_DIR`; acaba en `.key`. */
  clave: string;
  /** ¿Hay ya algo guardado? Con ficheros, una clave nueva los dejaría ilegibles sin avisar. */
  hayFicheros: () => boolean;
  /** Error de la clave: falta con ficheros guardados, o no se ha podido crear. */
  errorClave: (motivo: 'falta' | 'no_creada') => Error;
}

export interface ArchivoCifrado {
  /** Cifra y guarda. `contexto` ata el fichero a su dueño: cambiar uno por otro en el disco no cuela. */
  guardar(nombre: string, contexto: string, datos: Buffer): Promise<{ sha256: string; bytes: number }>;
  /** El contenido, o null si no está, no se puede descifrar o no coincide con su huella. */
  leer(nombre: string, contexto: string, huella: string): Promise<Buffer | null>;
  borrar(nombre: string): void;
  /**
   * Borra lo que ningún registro usa: un corte entre `guardar` y anotar la fila
   * deja el fichero (o su `.tmp`) sin nadie que lo elimine. `antesDe` deja en paz
   * lo que se está guardando en ese momento. Devuelve cuántos ha borrado.
   */
  borrarSueltos(enUso: ReadonlySet<string>, antesDe: number): number;
  /** La clave que ya existe, para lo que la use además de cifrar (`documentos.ts` ata con ella sus códigos). */
  clave(): Buffer;
}

export function archivoCifrado(o: OpcionesArchivo): ArchivoCifrado {
  const ruta = (nombre: string): string => path.join(config.dataDir, o.carpeta, `${nombre}.enc`);

  function clave(crear: boolean): Buffer {
    const fichero = path.join(config.dataDir, o.clave);
    const leerClave = (): Buffer | null => {
      try {
        const hex = fs.readFileSync(fichero, 'utf8').trim();
        return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
      } catch {
        return null;
      }
    };
    const hay = leerClave();
    if (hay) return hay;
    if (!crear || o.hayFicheros()) throw o.errorClave('falta');
    try {
      fs.writeFileSync(fichero, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    } catch {
      /* la ha creado otra llamada: se lee la suya */
    }
    const creada = leerClave();
    if (!creada) throw o.errorClave('no_creada');
    return creada;
  }

  return {
    async guardar(nombre, contexto, datos) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', clave(true), iv);
      c.setAAD(Buffer.from(contexto));
      const cifrado = Buffer.concat([c.update(datos), c.final()]);
      await fs.promises.mkdir(path.join(config.dataDir, o.carpeta), { recursive: true, mode: 0o700 });
      const destino = ruta(nombre);
      // Con otro nombre y luego renombrado: un corte a medias no deja un fichero roto.
      const temporal = `${destino}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.promises.writeFile(temporal, Buffer.concat([iv, c.getAuthTag(), cifrado]), { mode: 0o600 });
      await fs.promises.rename(temporal, destino);
      return { sha256: sha256(datos), bytes: datos.length };
    },
    async leer(nombre, contexto, huella) {
      const k = clave(false);
      try {
        const crudo = await fs.promises.readFile(ruta(nombre));
        const d = crypto.createDecipheriv('aes-256-gcm', k, crudo.subarray(0, 12));
        d.setAAD(Buffer.from(contexto));
        d.setAuthTag(crudo.subarray(12, 28));
        const datos = Buffer.concat([d.update(crudo.subarray(28)), d.final()]);
        return sha256(datos) === huella ? datos : null;
      } catch {
        return null;
      }
    },
    borrar(nombre) {
      fs.rmSync(ruta(nombre), { force: true });
    },
    borrarSueltos(enUso, antesDe) {
      const carpeta = path.join(config.dataDir, o.carpeta);
      if (!fs.existsSync(carpeta)) return 0;
      let borrados = 0;
      for (const f of fs.readdirSync(carpeta)) {
        const suelto = f.endsWith('.tmp') || (f.endsWith('.enc') && !enUso.has(f.slice(0, -'.enc'.length)));
        const completa = path.join(carpeta, f);
        const info = suelto ? fs.statSync(completa, { throwIfNoEntry: false }) : undefined;
        if (!info || info.mtimeMs >= antesDe) continue;
        fs.rmSync(completa, { force: true });
        borrados++;
      }
      return borrados;
    },
    clave: () => clave(false),
  };
}
