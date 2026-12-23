/**
 * Borrado real: que lo suprimido ya no esté en ningún fichero del servicio.
 * Borrar una fila o un buzón lo quita al momento, pero su contenido sigue un
 * tiempo en los ficheros. El certificado de una supresión espera a que deje de
 * estar (`supresion.ts`) y falla cerrado: lo que no se pueda comprobar cuenta
 * como no hecho.
 *
 * - `skyway.db` sobrescribe lo borrado (`secure_delete`, en `initDb`), se
 *   compactó una vez para lo anterior a ese ajuste y vacía aquí su registro de
 *   escritura, que guarda páginas antiguas.
 * - Mailway hace lo suyo (motor, correo web y sus bases) y publica cuándo en
 *   `GET /api/integrations/info` (`borradoReal`, Mailway 1.17+). Skyway pregunta;
 *   Mailway nunca llama a Skyway.
 */
import { compactarBase, getSetting, setSetting, vaciarRegistroDeEscritura } from './db';
import { MailwayInfo, getInfo, mailwayConfigured } from './mailway';

const AJUSTE_COMPACTADA = 'baseCompactadaAt';

/**
 * Una sola vez, al arrancar y antes de atender peticiones: bloquea la base
 * mientras dura. Si falla (sin espacio), el panel arranca igual, los
 * certificados esperan y se repite en el siguiente arranque.
 */
export function compactarBaseUnaVez(ahora = Date.now()): 'ya' | 'hecha' | 'fallo' {
  if (getSetting(AJUSTE_COMPACTADA)) return 'ya';
  try {
    compactarBase();
  } catch {
    return 'fallo';
  }
  setSetting(AJUSTE_COMPACTADA, String(ahora));
  return 'hecha';
}

/** Por qué lo borrado aún puede estar en `skyway.db`, o null si ya no está. */
export function faltaEnLaBase(): string | null {
  if (!getSetting(AJUSTE_COMPACTADA)) return 'La base de datos de Skyway no se ha compactado todavía. Se hace al reiniciar el panel.';
  return vaciarRegistroDeEscritura() ? null : 'La base de datos de Skyway está en uso. Se volverá a comprobar.';
}

/**
 * Por qué el correo eliminado en `desde` puede seguir en los ficheros de
 * Mailway, o null si ya no está. Una limpieza vale si empezó después, o si
 * desde la última no se ha eliminado nada más.
 */
export function faltaEnMailway(info: MailwayInfo, desde: number): string | null {
  const b = info.borradoReal;
  if (info.features?.borradoReal !== true || !b) return 'La versión de Mailway no informa del borrado completo del correo. Hay que actualizarla.';
  const limpio = (at: number | null | undefined, pendiente: boolean | undefined) => typeof at === 'number' && (at > desde || pendiente === false);
  if (b.correo?.motoresAnteriores !== 0) {
    return b.correo?.motoresAnteriores
      ? 'Mailway conserva los datos de un motor de correo anterior, que también guardan correo eliminado.'
      : 'Mailway no ha comprobado todavía si quedan datos de un motor de correo anterior.';
  }
  if (typeof b.correo.terminadoAt !== 'number' || !limpio(b.correo.inicioAt, b.correo.pendiente)) {
    return 'El correo eliminado sigue en los ficheros del motor hasta la próxima limpieza, durante la copia externa.';
  }
  if (!limpio(b.webmail?.limpioAt, b.webmail?.pendiente)) return 'El correo web guarda datos de los buzones eliminados hasta la próxima copia externa.';
  // El panel de Mailway vacía su registro cada hora, haya borrado algo o no.
  if (!(typeof b.bases?.limpiasAt === 'number' && b.bases.limpiasAt > desde)) return 'La base de datos de Mailway se limpia en la próxima hora.';
  return null;
}

/** Lo que falta para dar por borrado de verdad, o null. `correoDesde`: cuándo se eliminó su correo; null si no tenía. */
export async function faltaPorBorrar(correoDesde: number | null): Promise<string | null> {
  const base = faltaEnLaBase();
  if (base) return base;
  if (correoDesde === null) return null;
  if (!mailwayConfigured()) return 'La conexión con Mailway no está configurada: no se puede comprobar el borrado del correo.';
  try {
    return faltaEnMailway(await getInfo({ fresh: true }), correoDesde);
  } catch {
    return 'Mailway no responde: no se puede comprobar el borrado del correo.';
  }
}
