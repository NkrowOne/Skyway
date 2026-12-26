/**
 * Los servidores DNS de un dominio, según el registro de su terminación (los servidores de .es, .com…).
 *
 * El resolutor del servidor guarda la respuesta anterior hasta seis horas (el plazo que ponen algunos proveedores):
 * un cliente que acaba de cambiarlos esperaría ese tiempo sin motivo. El registro da la delegación en la parte
 * «authority» de su respuesta, que `dns.Resolver` no enseña: por eso la consulta va aparte, en un paquete propio.
 */
import { randomInt } from 'crypto';
import dgram from 'dgram';
import dns from 'dns';

const ESPERA_MS = 2_500;
const MAX_SERVIDORES = 3;
const TIPO_NS = 2;

/** La pregunta «NS de este dominio», sin recursión: solo interesa lo que sabe el registro. */
export function preguntaNs(dominio: string, id: number): Buffer {
  const cabecera = Buffer.alloc(12);
  cabecera.writeUInt16BE(id, 0);
  cabecera.writeUInt16BE(1, 4);
  const etiquetas = dominio.split('.').map((e) => {
    const b = Buffer.from(e, 'ascii');
    if (b.length === 0 || b.length > 63) throw new Error('Nombre no válido');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([cabecera, ...etiquetas, Buffer.from([0, 0, TIPO_NS, 0, 1])]);
}

/** Un nombre del paquete, con sus saltos de compresión, y dónde sigue la lectura. */
function leerNombre(b: Buffer, desde: number): { nombre: string; fin: number } {
  const partes: string[] = [];
  let i = desde;
  let fin = -1;
  for (let saltos = 0; saltos < 32; ) {
    const n = b.readUInt8(i);
    if (n === 0) return { nombre: partes.join('.').toLowerCase(), fin: fin < 0 ? i + 1 : fin };
    if ((n & 0xc0) === 0xc0) {
      if (fin < 0) fin = i + 2;
      i = b.readUInt16BE(i) & 0x3fff;
      saltos++;
    } else {
      if (partes.length > 127) break;
      partes.push(b.toString('latin1', i + 1, i + 1 + n));
      i += 1 + n;
    }
  }
  throw new Error('Respuesta DNS no válida');
}

/** Los NS que da el registro para ese dominio. Vacío: no existe. `null`: no lo dice (error, otra pregunta o cortada). */
export function leerDelegacion(b: Buffer, dominio: string, id: number): string[] | null {
  try {
    const marcas = b.readUInt16BE(2);
    if (b.readUInt16BE(0) !== id || !(marcas & 0x8000) || b.readUInt16BE(4) !== 1) return null;
    const pregunta = leerNombre(b, 12);
    if (pregunta.nombre !== dominio || b.readUInt16BE(pregunta.fin) !== TIPO_NS) return null;
    const codigo = marcas & 0xf;
    // Solo quien manda en la terminación puede decir que un dominio no existe.
    if (codigo === 3) return marcas & 0x0400 ? [] : null;
    if (codigo !== 0 || marcas & 0x0200) return null;
    const ns: string[] = [];
    let i = pregunta.fin + 4;
    for (let n = b.readUInt16BE(6) + b.readUInt16BE(8); n > 0; n--) {
      const de = leerNombre(b, i);
      const datos = de.fin + 10;
      if (de.nombre === dominio && b.readUInt16BE(de.fin) === TIPO_NS) ns.push(leerNombre(b, datos).nombre);
      i = datos + b.readUInt16BE(de.fin + 8);
    }
    return ns.length > 0 ? ns : null;
  } catch {
    return null;
  }
}

function preguntarA(ip: string, dominio: string, puerto: number): Promise<string[] | null> {
  const id = randomInt(0x10000);
  // Antes de abrir nada: con un nombre que no vale, falla aquí y no dentro de un evento.
  const pregunta = preguntaNs(dominio, id);
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    let acabado = false;
    const acabar = (r: string[] | null): void => {
      if (acabado) return;
      acabado = true;
      clearTimeout(plazo);
      s.close();
      resolve(r);
    };
    const plazo = setTimeout(() => acabar(null), ESPERA_MS);
    s.on('error', () => acabar(null));
    // Conectado, el sistema solo entrega lo que llega de ese servidor.
    s.on('message', (m) => {
      if (m.length >= 2 && m.readUInt16BE(0) === id) acabar(leerDelegacion(m, dominio, id));
    });
    // Si `connect` falla, el error llega a esta misma función, y sin conexión `send` lanza.
    s.connect(puerto, ip, ((err?: Error) => {
      if (acabado) return;
      if (err) return acabar(null);
      try {
        s.send(pregunta, (e) => e && acabar(null));
      } catch {
        acabar(null);
      }
    }) as () => void);
  });
}

/** Los servidores DNS del dominio en este momento, sin caché. Vacío: no está registrado. `null`: no se ha podido saber. */
export async function servidoresEnRegistro(dominio: string, puerto = 53): Promise<string[] | null> {
  const d = dominio.trim().toLowerCase().replace(/\.$/, '');
  const terminacion = d.slice(d.indexOf('.') + 1);
  if (!/^[a-z0-9.-]+$/.test(d) || terminacion === d || !terminacion) return null;
  const r = new dns.promises.Resolver({ timeout: ESPERA_MS, tries: 2 });
  try {
    // Los de la terminación no cambian: aquí sí vale la caché.
    const nombres = (await r.resolveNs(terminacion)).slice(0, MAX_SERVIDORES);
    const ips = (await Promise.all(nombres.map((n) => r.resolve4(n).catch(() => [] as string[])))).map((x) => x[0]).filter(Boolean);
    for (const ip of ips) {
      const ns = await preguntarA(ip, d, puerto);
      if (ns) return ns;
    }
  } catch {
    // Sin respuesta: quien pregunta sigue con su resolutor.
  }
  return null;
}
