/**
 * Certificados de un proyecto que cambia de servidor (`skyway mudanza`).
 *
 * Let's Encrypt comprueba cada nombre en el servidor al que apunta su DNS, así
 * que el nuevo no puede pedir el suyo hasta después del cambio de direcciones, y
 * Traefik no repite por sí mismo una petición fallida. Para que la web no pase
 * ese rato con un aviso de seguridad, viaja el certificado que ya tiene: se une al
 * `acme.json` del Traefik de destino, que lo renovará cuando le toque.
 *
 * El fichero lleva claves privadas: nada de su contenido sale en un mensaje.
 */
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { ErrorTraslado } from './trasladoproyecto';

/** El único resolutor del `docker-compose.yml` (`--certificatesresolvers.le…`). */
const RESOLUTOR = 'le';

const certificadoSchema = z
  .object({ domain: z.object({ main: z.string(), sans: z.array(z.string()).nullish() }).passthrough(), certificate: z.string(), key: z.string() })
  .passthrough();
const resolutorSchema = z.object({ Account: z.unknown().optional(), Certificates: z.array(certificadoSchema).nullish() }).passthrough();
const acmeSchema = z.record(z.string(), resolutorSchema.nullable());

export type Acme = z.infer<typeof acmeSchema>;
type Certificado = z.infer<typeof certificadoSchema>;

/** El `acme.json` de un Traefik; vacío si todavía no ha pedido ningún certificado. */
export function leerAcme(fichero: string): Acme {
  if (!fs.existsSync(fichero)) return {};
  const texto = fs.readFileSync(fichero, 'utf8').trim();
  if (!texto) return {};
  try {
    return acmeSchema.parse(JSON.parse(texto));
  } catch {
    throw new ErrorTraslado(`No se reconoce el fichero de certificados ${fichero}.`);
  }
}

/** Entero o como estaba, y con los permisos que exige Traefik. */
export function guardarAcme(fichero: string, acme: Acme): void {
  const temporal = `${fichero}.traslado`;
  fs.writeFileSync(temporal, JSON.stringify(acme, null, 2), { mode: 0o600 });
  fs.chmodSync(temporal, 0o600);
  fs.renameSync(temporal, fichero);
}

const certificadosDe = (acme: Acme): Certificado[] => Object.values(acme).flatMap((r) => r?.Certificates ?? []);

/** Hasta cuándo vale un certificado para un nombre: 0 si no es suyo, no se lee o ha caducado. */
function valeHasta(c: Certificado, nombre: string, ahora: number): number {
  try {
    const x = new X509Certificate(Buffer.from(c.certificate, 'base64'));
    const hasta = Date.parse(x.validTo);
    return x.checkHost(nombre) && hasta > ahora ? hasta : 0;
  } catch {
    return 0;
  }
}

function mejor(certificados: Certificado[], nombre: string, ahora: number): { c: Certificado | null; hasta: number } {
  return certificados.reduce<{ c: Certificado | null; hasta: number }>(
    (m, c) => {
      const hasta = valeHasta(c, nombre, ahora);
      return hasta > m.hasta ? { c, hasta } : m;
    },
    { c: null, hasta: 0 },
  );
}

const mismosNombres = (a: Certificado, b: Certificado) =>
  a.domain.main === b.domain.main && [...(a.domain.sans ?? [])].sort().join() === [...(b.domain.sans ?? [])].sort().join();

export interface UnionCertificados {
  acme: Acme;
  /** Nombres que reciben un certificado mejor que el que había. */
  nuevos: string[];
  /** Nombres sin certificado en ninguno de los dos: se pedirá al cambiar sus direcciones. */
  sin: string[];
}

/** Lleva a `destino` los certificados de `origen` para esos nombres. No quita ni empeora ninguno de los que hay. */
export function unirCertificados(destino: Acme, origen: Acme, nombres: readonly string[], ahora = Date.now()): UnionCertificados {
  const propio = destino[RESOLUTOR] ?? { Account: null, Certificates: [] };
  let lista = [...(propio.Certificates ?? [])];
  const nuevos: string[] = [];
  const sin: string[] = [];
  for (const nombre of nombres) {
    // Un comodín no se valida por HTTP: Traefik no tiene certificado para él.
    if (nombre.startsWith('*')) continue;
    const aqui = mejor(lista, nombre, ahora);
    const alli = mejor(certificadosDe(origen), nombre, ahora);
    if (alli.c && alli.hasta > aqui.hasta) {
      const llega = alli.c;
      lista = [...lista.filter((c) => !mismosNombres(c, llega)), llega];
      nuevos.push(nombre);
    } else if (!aqui.c) {
      sin.push(nombre);
    }
  }
  return { acme: { ...destino, [RESOLUTOR]: { ...propio, Certificates: lista } }, nuevos, sin };
}
