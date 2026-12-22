/**
 * Ficheros de la carpeta que comparten Skyway y el medidor. El medidor recibe
 * envíos de internet y Skyway puede escribir en `/data`: si alguien lo tomara,
 * un enlace simbólico, una tubería o un fichero enorme dejados aquí no deben
 * servirle para sobrescribir, colgar ni llenar la memoria de Skyway.
 */
import fs from 'node:fs';

/** Escritura atómica. Si hay algo en el temporal se elimina y se crea otro: nunca se escribe a través de un enlace. */
export function escribirCompartido(ruta: string, datos: string | Buffer): void {
  const temporal = `${ruta}.nuevo`;
  fs.rmSync(temporal, { recursive: true, force: true });
  fs.writeFileSync(temporal, datos, { flag: 'wx' });
  fs.renameSync(temporal, ruta);
}

/** El texto, o null si no está, no es un fichero normal o pasa del tope. */
export function leerCompartido(ruta: string, maxBytes: number): string | null {
  let fd: number;
  try {
    // Se comprueba lo ya abierto, para que no se pueda cambiar entre medias. Sin bloqueo: abrir una tubería no espera.
    fd = fs.openSync(ruta, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    // Solo lo que medía al abrirlo: aunque crezca mientras se lee, no ocupa más.
    const datos = Buffer.alloc(st.size);
    let n = 0;
    while (n < datos.length) {
      const leidos = fs.readSync(fd, datos, n, datos.length - n, null);
      if (leidos === 0) break;
      n += leidos;
    }
    return datos.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

/** Antes de abrir una base de datos: ni ella ni sus ficheros auxiliares pueden ser otra cosa que ficheros normales. */
export function exigirFicherosNormales(ruta: string): void {
  for (const f of [ruta, `${ruta}-wal`, `${ruta}-shm`, `${ruta}-journal`]) {
    const st = fs.lstatSync(f, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error(`«${f}» no es un fichero normal`);
  }
}
