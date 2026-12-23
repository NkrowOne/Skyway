/**
 * El servidor en espera (`espera.ts`), desde la terminal del servidor.
 *
 *   docker run --rm --network none … -e DATA_DIR=/data -v <volumen>:/data <imagen> \
 *     node server/dist/tools/espera.js poner --motivo <restauracion|mudanza> [--copia <ejecución>]
 *   docker exec skyway node server/dist/tools/espera.js estado
 *     → stdout: {"ok":true,"enEspera":true,"motivo":"restauracion","desde":"…","copia":"…"}
 *   docker exec skyway node server/dist/tools/espera.js activar [--sin-comprobar si]
 *     → stdout: {"ok":true,"enEspera":false}
 *
 * `poner` la usa quien restaura una copia, antes de arrancar Skyway, y quien
 * cierra un servidor para mudarlo. No abre la base de datos ni sale a la red.
 *
 * `activar` es para una persona que no puede entrar en el panel (sin su segundo
 * factor, sin certificado todavía). Hace la misma comprobación que el botón: si
 * otro servidor atiende el nombre del panel, no activa nada. Ningún programa la
 * ejecuta: empezar a cobrar y a escribir a los clientes lo decide una persona.
 *
 * El panel en marcha lee la marca en cada uso: no hay que reiniciarlo. Código 1
 * y el motivo en stderr si algo falla.
 */
import { z } from 'zod';
import { config } from '../config';
import { COPIA_RE, enEspera, ponerEnEspera, quitarEspera } from '../espera';
import { impedimentoParaActivar, quienAtiende } from '../esperavigia';
import { ENTRADA_SALIDA_PROCESO, EntradaSalida, ErrorHerramienta, leerOpciones, mensajeDeError } from './argumentos';

const USO = [
  'Uso:',
  '  espera poner --motivo <restauracion|mudanza> [--copia <ejecución>]',
  '  espera estado',
  '  espera activar [--sin-comprobar si]',
].join('\n');

const ponerSchema = z.object({
  motivo: z.enum(['restauracion', 'mudanza'], { errorMap: () => ({ message: 'Indica el motivo con --motivo: «restauracion» o «mudanza».' }) }),
  copia: z.string().regex(COPIA_RE, 'La ejecución de --copia no es válida.').optional(),
});

const activarSchema = z.object({
  'sin-comprobar': z.literal('si', { errorMap: () => ({ message: 'El único valor de --sin-comprobar es «si».' }) }).optional(),
});

function estado(io: EntradaSalida): void {
  const e = enEspera();
  io.out(JSON.stringify(e ? { ok: true, enEspera: true, ...e, desde: new Date(e.desde).toISOString() } : { ok: true, enEspera: false }));
}

/** El identificador de este arranque lo tiene el panel en marcha, que es otro proceso. */
async function instanciaDelPanel(): Promise<string> {
  try {
    const r = await fetch(`http://127.0.0.1:${config.port}/api/health`, { signal: AbortSignal.timeout(5000) });
    return z.object({ instancia: z.string() }).parse(await r.json()).instancia;
  } catch {
    throw new ErrorHerramienta('El panel no responde en este servidor. Inícialo y vuelve a intentarlo.');
  }
}

async function activar(argv: readonly string[], io: EntradaSalida): Promise<void> {
  const opts = activarSchema.parse(leerOpciones(argv, ['sin-comprobar']));
  if (enEspera()) {
    const impedimento = impedimentoParaActivar(await quienAtiende(await instanciaDelPanel()), opts['sin-comprobar'] === 'si');
    if (impedimento?.code === 'sin_comprobar') throw new ErrorHerramienta(`${impedimento.error} Para activarlo de todas formas, añade: --sin-comprobar si`);
    if (impedimento) throw new ErrorHerramienta(impedimento.error);
    quitarEspera();
  }
  estado(io);
}

/** Ejecuta la herramienta y devuelve el código de salida. */
export async function ejecutarEspera(argv: readonly string[], io: EntradaSalida): Promise<number> {
  const [orden, ...resto] = argv;
  try {
    if (orden === 'poner') {
      const { motivo, copia } = ponerSchema.parse(leerOpciones(resto, ['motivo', 'copia']));
      ponerEnEspera(motivo, copia ?? null);
      estado(io);
    } else if (orden === 'estado' && resto.length === 0) estado(io);
    else if (orden === 'activar') await activar(resto, io);
    else throw new ErrorHerramienta(USO);
    return 0;
  } catch (err) {
    io.err(mensajeDeError(err));
    return 1;
  }
}

if (require.main === module) {
  void ejecutarEspera(process.argv.slice(2), ENTRADA_SALIDA_PROCESO).then((code) => process.exit(code));
}
