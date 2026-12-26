/**
 * ¿Contesta de verdad la web de un cliente en su dominio? Que el DNS apunte aquí
 * no basta para decirle que está publicada: falta que termine el despliegue y
 * que haya certificado.
 */
import { tlsEnabled } from './tls';

const TIMEOUT_MS = 8_000;

/** Solo se llama con el DNS ya comprobado: la petición sale hacia este servidor. */
export async function webResponde(dominio: string, ruta = '/.skyway/health'): Promise<boolean> {
  try {
    // La ruta de salud solo la sirven las webs de Skyway (y la suya, sus tiendas): el 200 no puede ser de otro alojamiento.
    const r = await fetch(`${tlsEnabled() ? 'https' : 'http'}://${dominio}${ruta}`, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    await r.body?.cancel();
    return r.status === 200;
  } catch {
    return false;
  }
}
