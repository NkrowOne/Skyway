/**
 * Deja junto a cada fichero de texto de `dist` su copia en brotli y gzip.
 * El servidor las sirve tal cual (`preCompressed` en `server/src/app.ts`):
 * comprimir aquí, una vez y al máximo, no gasta procesador en cada visita.
 *
 * Sin copia los ficheros pequeños y las que no ahorran al menos un 10 %.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const TEXTO = /\.(js|css|svg|json|webmanifest|txt|xml)$/;
const MINIMO = 1024;

export function comprimirCarpeta(raiz) {
  const total = { ficheros: 0, antes: 0, despues: 0 };
  for (const nombre of fs.readdirSync(raiz, { recursive: true })) {
    const fichero = path.join(raiz, nombre);
    if (!TEXTO.test(nombre) || !fs.statSync(fichero).isFile()) continue;
    const datos = fs.readFileSync(fichero);
    if (datos.length < MINIMO) continue;
    const br = zlib.brotliCompressSync(datos, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: datos.length },
    });
    const gz = zlib.gzipSync(datos, { level: 9 });
    for (const [ext, copia] of [['.br', br], ['.gz', gz]]) {
      if (copia.length < datos.length * 0.9) fs.writeFileSync(fichero + ext, copia);
    }
    total.ficheros += 1;
    total.antes += datos.length;
    total.despues += Math.min(br.length, datos.length);
  }
  return total;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const t = comprimirCarpeta(path.resolve('dist'));
  if (t.ficheros === 0) {
    console.error('No hay nada que comprimir en dist: ¿ha fallado la compilación?');
    process.exit(1);
  }
  const kb = (n) => `${Math.round(n / 1024)} kB`;
  console.log(`Panel comprimido: ${t.ficheros} ficheros, de ${kb(t.antes)} a ${kb(t.despues)} con brotli.`);
}
