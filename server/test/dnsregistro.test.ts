/** La delegación de un dominio según el registro (`dnsregistro.ts`), con respuestas escritas por otra biblioteca. */
import dgram from 'dgram';
import dns from 'dns';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { leerDelegacion, preguntaNs, servidoresEnRegistro } from '../src/dnsregistro';

const ID = 0x1234;
const PREGUNTA = '12340000000100000000000007656a656d706c6f0265730000020001';
/** La del registro: los NS van en «authority», con nombres comprimidos y una dirección añadida. */
const REFERIDA = '12348000000100000002000107656a656d706c6f0265730000020001c00c00020001000151800018046f70616c026e730a636c6f7564666c61726503636f6d00c00c0002000100015180000a0747617272657474c02dc028000100010000003c0004c0000201';
const NO_EXISTE = '12348403000100000000000007656a656d706c6f0265730000020001';
const NO_EXISTE_SIN_AUTORIDAD = '12348003000100000000000007656a656d706c6f0265730000020001';
const FALLO = '12348002000100000000000007656a656d706c6f0265730000020001';
const DE_LA_TERMINACION = '12348000000100000001000007656a656d706c6f0265730000020001c014000200010000003c00080161036e6963c014';
const NUEVOS = ['garrett.ns.cloudflare.com', 'opal.ns.cloudflare.com'];

const leer = (hex: string, dominio = 'ejemplo.es', id = ID) => leerDelegacion(Buffer.from(hex, 'hex'), dominio, id);

describe('la respuesta del registro', () => {
  it('pregunta sin recursión', () => expect(preguntaNs('ejemplo.es', ID).toString('hex')).toBe(PREGUNTA));

  it('da los servidores de la delegación', () => expect(leer(REFERIDA)?.sort()).toEqual(NUEVOS));

  it('un dominio que no existe da una lista vacía, y solo si lo dice quien manda', () => {
    expect(leer(NO_EXISTE)).toEqual([]);
    expect(leer(NO_EXISTE_SIN_AUTORIDAD)).toBeNull();
  });

  it('lo que no se puede asegurar es null', () => {
    expect(leer(FALLO)).toBeNull();
    expect(leer(DE_LA_TERMINACION)).toBeNull();
    expect(leer(REFERIDA, 'otro.es')).toBeNull();
    expect(leer(REFERIDA, 'ejemplo.es', 7)).toBeNull();
    // Cortada en cualquier punto, o con un nombre que se señala a sí mismo.
    for (let n = 0; n < REFERIDA.length / 2; n++) expect(() => leer(REFERIDA.slice(0, n * 2))).not.toThrow();
    expect(leer(REFERIDA.slice(0, 24) + 'c00c')).toBeNull();
  });
});

describe('la consulta', () => {
  let servidor: dgram.Socket | null = null;
  afterEach(() => {
    vi.restoreAllMocks();
    servidor?.close();
    servidor = null;
  });

  async function registro(hex: string | null): Promise<number> {
    vi.spyOn(dns.promises.Resolver.prototype, 'resolveNs').mockResolvedValue(['a.nic.es']);
    vi.spyOn(dns.promises.Resolver.prototype, 'resolve4').mockResolvedValue(['127.0.0.1'] as never);
    const s = (servidor = dgram.createSocket('udp4'));
    s.on('message', (m, de) => {
      if (!hex) return;
      const r = Buffer.from(hex, 'hex');
      m.copy(r, 0, 0, 2);
      s.send(r, de.port, de.address);
    });
    await new Promise<void>((ok) => s.bind(0, '127.0.0.1', ok));
    return s.address().port;
  }

  it('pregunta al registro y no al resolutor del servidor', async () => {
    expect((await servidoresEnRegistro('Ejemplo.es.', await registro(REFERIDA)))?.sort()).toEqual(NUEVOS);
  });

  it('si la red falla al conectar, null, y no detiene el proceso', async () => {
    const puerto = await registro(REFERIDA);
    const sueltos: unknown[] = [];
    const anotar = (e: unknown) => void sueltos.push(e);
    process.on('uncaughtException', anotar);
    vi.spyOn(dgram.Socket.prototype, 'connect').mockImplementation(function (this: dgram.Socket, _p: number, _ip?: unknown, cb?: unknown) {
      setImmediate(() => (cb as (e: Error) => void)(new Error('connect ENETUNREACH')));
    } as never);
    expect(await servidoresEnRegistro('ejemplo.es', puerto)).toBeNull();
    await new Promise((ok) => setTimeout(ok, 50));
    process.off('uncaughtException', anotar);
    expect(sueltos).toEqual([]);
  });

  it('sin respuesta, o con un nombre que no vale, null', async () => {
    const puerto = await registro(null);
    expect(await servidoresEnRegistro('ejemplo.es', puerto)).toBeNull();
    for (const d of ['es', '', '.es', 'a..es', 'mal/nombre.es']) expect(await servidoresEnRegistro(d, puerto)).toBeNull();
  });
});
