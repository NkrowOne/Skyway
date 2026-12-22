/**
 * Descarga la tabla de direcciones IP de DB-IP y la reduce a países y provincias
 * (`medicion/geo.ts`). La lanza Skyway una vez al mes:
 *
 *   node server/dist/tools/zonas.js <fichero de salida>
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import zlib from 'node:zlib';
import { escribirCompartido } from '../medicion/fichero';
import { localizador, reducir } from '../medicion/geo';

const direccion = (mes: string): string => `https://download.db-ip.com/free/dbip-city-lite-${mes}.csv.gz`;

async function descargar(): Promise<Readable> {
  const ahora = new Date();
  // El fichero del mes sale el día 1; si aún no está, vale el del mes anterior.
  for (const atras of [0, 1]) {
    const mes = new Date(Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth() - atras, 1)).toISOString().slice(0, 7);
    const r = await fetch(direccion(mes), { signal: AbortSignal.timeout(10 * 60_000) });
    if (r.ok && r.body) return Readable.fromWeb(r.body as ReadableStream);
  }
  throw new Error('La tabla de direcciones no está disponible');
}

async function principal(salida: string): Promise<void> {
  const municipios = fs.readFileSync(path.resolve(__dirname, '../../medicion/municipios.bin'));
  const crudo = await descargar();
  const csv = zlib.createGunzip();
  // Una descarga cortada tiene que fallar, no dejar una tabla a medias.
  crudo.on('error', (e) => csv.destroy(e));
  const datos = await reducir(crudo.pipe(csv), municipios);
  const madrid = localizador(datos)('217.12.24.33');
  if (datos.length < 1_000_000 || madrid.pais === null) throw new Error('La tabla de direcciones está incompleta');
  escribirCompartido(salida, datos);
}

if (require.main === module) {
  principal(process.argv[2]).catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
