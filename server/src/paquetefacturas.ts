import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { carpetaCopias } from './copiasexternas';
import { resolveAlertsByDedupe } from './db';
import { anioMadrid, diaMadrid, inicioDiaMadrid } from './fechamadrid';
import { cierreDelAnio, ficheroGasto, gastosCsv, gastosDelLibro, leerPdfGasto } from './gastos';
import { facturasDelLibro, libroRegistroCsv } from './libroregistro';
import { librosRegistro, libroXlsx } from './librosregistro';
import { invoiceFilename, invoicePdf } from './routes/billing';
import { escribirZip } from './zip';

/**
 * Paquete anual de facturas para la conservación obligatoria (6 años).
 *
 * Cada año, desde el 1 de febrero, el servidor deja en `<DATA_DIR>/copias/facturas/`
 * el paquete del año anterior: `facturas-AAAA.zip` (libro registro en CSV y en el
 * Excel oficial, el PDF de cada factura expedida, libro de gastos en CSV con sus justificantes, y
 * un LEEME) y su descriptor `facturas-AAAA.json`. No antes de febrero: las
 * facturas de los proveedores de diciembre llegan en enero, y el paquete no se
 * puede cambiar una vez subido. Mientras, todo va en las copias diarias. El host
 * (`scripts/copias/`) lo sube a un bucket con bloqueo COMPLIANCE: por eso el
 * paquete es inmutable una vez creado y nunca se reescribe.
 *
 * El descriptor se escribe el último (temporal + rename): el host solo mira
 * los `.json`, así que nunca ve un paquete a medias. Un `.zip` sin su `.json`
 * es un resto de un intento interrumpido y se vuelve a generar.
 *
 * Año de una factura: el de su `issued_at` en Madrid, el mismo con el que se
 * numera la serie (`anioMadrid`, en `routes/billing.ts`). Así la factura
 * «2027-0042» va siempre en el paquete de 2027, también la expedida el 31 de
 * diciembre por la noche, sea cual sea la zona del servidor.
 */

export const FORMATO_PAQUETE_FACTURAS = 1;
const DEDUPE_FALLO = 'system:paquete-facturas';

export interface DescriptorPaqueteFacturas {
  formato: number;
  anio: number;
  fichero: string;
  sha256: string;
  tamano: number;
  facturas: number;
  /** Filas del libro de gastos (en los paquetes anteriores a «Gastos» no está). */
  gastos: number;
  creado: string;
}

export function carpetaPaquetesFacturas(): string {
  return path.join(carpetaCopias(), 'facturas');
}

function nombres(anio: number): { zip: string; json: string } {
  return { zip: `facturas-${anio}.zip`, json: `facturas-${anio}.json` };
}

/** Inicio y fin (excluido) del año en Madrid, el de la numeración de las series. */
function rangoDelAnio(anio: number): { desdeMs: number; hastaMs: number } {
  return { desdeMs: inicioDiaMadrid(anio, 1, 1), hastaMs: inicioDiaMadrid(anio + 1, 1, 1) };
}

function leeme(anio: number, n: number, gastos: number, sinJustificante: number): string {
  return [
    `Facturas y gastos de ${anio}`,
    '',
    'Paquete generado por Skyway para la conservación de las facturas (6 años).',
    '',
    `- libro-registro-${anio}.csv: libro registro de facturas emitidas del año, el mismo`,
    '  formato que la exportación de Contabilidad. Incluye las anuladas, que conservan',
    '  su número.',
    `- libros/: los libros registro de emitidas y recibidas de ${anio}, en el Excel oficial`,
    '  de la Agencia Tributaria.',
    '- facturas/: el PDF de cada factura del libro.',
    `- libro-gastos-${anio}.csv: facturas recibidas y cuotas del año. Una corrección es`,
    '  otra fila en negativo; «anula_a» dice cuál corrige.',
    '- gastos/: el justificante de cada gasto, con el nombre que da el libro.',
    '',
    `Facturas: ${n}. El año de cada factura es el de su fecha de expedición.`,
    `Gastos: ${gastos}${sinJustificante ? ` (${sinJustificante} sin justificante en PDF)` : ''}. El año de cada gasto es el de la fecha de su factura.`,
    'Este paquete no se modifica una vez creado.',
    '',
  ].join('\n');
}

async function sincronizar(ruta: string): Promise<void> {
  const fh = await fs.promises.open(ruta, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function sha256De(ruta: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const trozo of fs.createReadStream(ruta)) hash.update(trozo as Buffer);
  return hash.digest('hex');
}

/**
 * Genera el paquete del año si no existe y hay alguna factura o algún gasto en él.
 * Devuelve el descriptor creado, o null si no había nada que hacer.
 */
export async function generarPaqueteFacturas(anio: number): Promise<DescriptorPaqueteFacturas | null> {
  const carpeta = carpetaPaquetesFacturas();
  const { zip, json } = nombres(anio);
  const rutaJson = path.join(carpeta, json);
  // Inmutable: un paquete ya creado (su descriptor) no se vuelve a tocar.
  if (fs.existsSync(rutaJson)) return null;
  const rango = rangoDelAnio(anio);
  const facturas = facturasDelLibro(rango);
  const gastos = gastosDelLibro({ desde: `${anio}-01-01`, hasta: `${anio}-12-31` });
  if (facturas.length === 0 && gastos.length === 0) return null;
  const conPdf = gastos.filter((g) => g.pdf_sha256);
  const sinJustificante = gastos.filter((g) => !g.pdf_sha256 && !g.anula_id && !g.anulado_por).length;

  fs.mkdirSync(carpeta, { recursive: true, mode: 0o700 });
  const rutaZip = path.join(carpeta, zip);
  const temporalZip = path.join(carpeta, `.${zip}.tmp`);
  const temporalJson = path.join(carpeta, `.${json}.tmp`);
  try {
    const salida = fs.createWriteStream(temporalZip, { mode: 0o600 });
    const cerrado = new Promise<void>((resolve, reject) => {
      salida.on('close', resolve);
      salida.on('error', reject);
    });
    const usados = new Set<string>();
    let paso = 0;
    try {
      await escribirZip(salida, async () => {
        if (paso === 0) {
          paso++;
          return { nombre: 'LEEME.txt', contenido: Buffer.from(leeme(anio, facturas.length, gastos.length, sinJustificante), 'utf8') };
        }
        if (paso === 1) {
          paso++;
          return { nombre: `libro-registro-${anio}.csv`, contenido: Buffer.from(libroRegistroCsv(facturas), 'utf8') };
        }
        if (paso === 2) {
          paso++;
          return { nombre: `libro-gastos-${anio}.csv`, contenido: Buffer.from(gastosCsv(gastos), 'utf8') };
        }
        if (paso === 3) {
          paso++;
          return { nombre: `libros/libros-registro-${anio}.xlsx`, contenido: await libroXlsx(librosRegistro(anio, 4)) };
        }
        const inv = facturas[paso - 4];
        if (!inv) {
          // Un justificante ilegible detiene el paquete y avisa: es inmutable y no puede salir incompleto.
          const g = conPdf[paso - 4 - facturas.length];
          if (!g) return null;
          paso++;
          return { nombre: `gastos/${ficheroGasto(g)}`, contenido: await leerPdfGasto(g), mtimeMs: g.apuntado_at };
        }
        paso++;
        // Se cede el bucle entre factura y factura: pintar cientos de PDF seguidos
        // no debe dejar el panel sin responder.
        await new Promise((r) => setImmediate(r));
        let nombre = invoiceFilename(inv);
        // El número es único en su serie, pero si dos se sanean igual no se pisan.
        if (usados.has(nombre)) nombre = nombre.replace(/\.pdf$/, `-${inv.id}.pdf`);
        usados.add(nombre);
        return { nombre: `facturas/${nombre}`, contenido: await invoicePdf(inv), mtimeMs: inv.issued_at ?? undefined };
      });
    } finally {
      salida.end();
      await cerrado;
    }
    await sincronizar(temporalZip);
    fs.renameSync(temporalZip, rutaZip);

    const descriptor: DescriptorPaqueteFacturas = {
      formato: FORMATO_PAQUETE_FACTURAS,
      anio,
      fichero: zip,
      sha256: await sha256De(rutaZip),
      tamano: fs.statSync(rutaZip).size,
      facturas: facturas.length,
      gastos: gastos.length,
      creado: new Date().toISOString(),
    };
    fs.writeFileSync(temporalJson, `${JSON.stringify(descriptor, null, 2)}\n`, { mode: 0o600 });
    await sincronizar(temporalJson);
    // El descriptor, lo último: con él el paquete existe para el host.
    fs.renameSync(temporalJson, rutaJson);
    auditSystem('invoice_archive_created', `${zip}: ${facturas.length} facturas y ${gastos.length} gastos, sha256 ${descriptor.sha256}`, {
      type: 'system',
      id: 'facturas',
    });
    return descriptor;
  } catch (err) {
    fs.rmSync(temporalZip, { force: true });
    fs.rmSync(temporalJson, { force: true });
    throw err;
  }
}

let ultimoDia: string | null = null;
let enCurso = false;

/**
 * Comprobación diaria del scheduler: el paquete del año anterior, desde que se
 * cierra (`cierreDelAnio`, el mismo día en que deja de admitir gastos). Un fallo se
 * avisa y se reintenta al día siguiente. Nunca lanza.
 */
export async function paqueteFacturasTick(ahora: Date): Promise<void> {
  const dia = diaMadrid(ahora.getTime());
  const anio = anioMadrid(ahora.getTime()) - 1;
  if (enCurso || ultimoDia === dia || ahora.getTime() < cierreDelAnio(anio)) return;
  ultimoDia = dia;
  enCurso = true;
  try {
    await generarPaqueteFacturas(anio);
    resolveAlertsByDedupe(DEDUPE_FALLO);
  } catch (err: any) {
    fireAlert({
      severity: 'warning',
      type: 'invoice_archive_failed',
      title: `Paquete de facturas de ${anio} fallido`,
      message: `No se ha podido generar el paquete anual de facturas de ${anio}: ${(err?.message || err).toString().slice(0, 300)}`,
      explanation:
        'El paquete reúne los libros y los PDF de las facturas y los gastos del año para conservarlos 6 años en las copias externas. Se reintenta cada día. Causas habituales: disco lleno o un justificante de gasto dañado.',
      dedupeKey: DEDUPE_FALLO,
    });
  } finally {
    enCurso = false;
  }
}

/** Solo para las pruebas: olvida la última comprobación. */
export function reiniciarPaqueteFacturasTick(): void {
  ultimoDia = null;
}
