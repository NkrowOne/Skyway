/**
 * Recibe la lectura diaria de los accesos al servidor (SSH y puertos abiertos) y la
 * guarda; el panel avisa si hay algo que revisar (`vigiaaccesos.ts`). La envía
 * `scripts/accesos/accesos.sh`, que es quien puede leer el host:
 *
 *   docker exec -i skyway node server/dist/tools/accesos.js < lectura.json
 */
import fs from 'fs';
import { initDb } from '../db';
import { guardarLectura } from '../vigiaaccesos';
import { mensajeDeError } from './argumentos';

if (require.main === module) {
  try {
    const datos: unknown = JSON.parse(fs.readFileSync(0, 'utf8'));
    initDb();
    guardarLectura(datos);
  } catch (err) {
    console.error(`No se ha podido guardar la lectura de los accesos: ${mensajeDeError(err)}`);
    process.exit(1);
  }
}
