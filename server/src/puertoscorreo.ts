/**
 * Cómo responde un servidor de correo en cada uno de sus puertos, visto desde
 * fuera: el saludo del protocolo y el certificado que presenta. En un traslado
 * se compara el servidor que estaba en uso con el nuevo antes de cambiar el DNS
 * (`scripts/copias/mudanza-correo.sh`).
 *
 * Solo se lee el saludo: no se envía ninguna orden ni se inicia sesión, para que
 * el motor no lo cuente como un intento de acceso.
 */
import net from 'net';
import tls from 'tls';

interface Puerto {
  puerto: number;
  /** TLS desde el primer byte. En los demás, el certificado llega después de STARTTLS y no se mira. */
  tls: boolean;
}

/** Los que publica Mailway (`deploy/docker-compose.mail.yml`). */
export const PUERTOS_DE_CORREO: readonly Puerto[] = [
  { puerto: 25, tls: false },
  { puerto: 465, tls: true },
  { puerto: 587, tls: false },
  { puerto: 993, tls: true },
  { puerto: 4190, tls: false },
];

const PLAZO_MS = 10_000;

/** `220`, `* OK`, `"IMPLEMENTATION"`: la primera palabra o dos, sin el nombre ni la versión. */
function saludoDe(linea: string): string {
  const imap = /^\* [A-Z]+/.exec(linea);
  return (imap ? imap[0] : (linea.split(/[\s-]/)[0] ?? '')).slice(0, 40);
}

/** «220», «220 · certificado 3f2a…», o «cerrado» si no contesta. */
export function respuestaDePuerto(ip: string, nombre: string, { puerto, tls: conTls }: Puerto, plazoMs = PLAZO_MS): Promise<string> {
  return new Promise((resolve) => {
    const socket: net.Socket = conTls
      ? // El certificado se compara, no se valida: el de un servidor de pruebas también vale.
        tls.connect({ host: ip, port: puerto, servername: nombre, rejectUnauthorized: false })
      : net.connect({ host: ip, port: puerto });
    const acabar = (r: string) => {
      clearTimeout(plazo);
      socket.destroy();
      resolve(r);
    };
    const plazo = setTimeout(() => acabar('cerrado'), plazoMs);
    socket.on('error', () => acabar('cerrado'));
    socket.on('close', () => acabar('cerrado'));
    socket.once('data', (d: Buffer) => {
      const huella = socket instanceof tls.TLSSocket ? socket.getPeerCertificate().fingerprint256 : undefined;
      acabar(saludoDe(d.toString('latin1')) + (huella ? ` · certificado ${huella.replace(/:/g, '').slice(0, 16).toLowerCase()}` : ''));
    });
  });
}

/** Todos a la vez: `{"25":"220","993":"* OK · certificado 3f2a…"}`. */
export async function respuestasDelCorreo(
  ip: string, nombre: string, puertos: readonly Puerto[] = PUERTOS_DE_CORREO, plazoMs?: number,
): Promise<Record<string, string>> {
  const pares = await Promise.all(puertos.map(async (p) => [String(p.puerto), await respuestaDePuerto(ip, nombre, p, plazoMs)] as const));
  return Object.fromEntries(pares);
}
