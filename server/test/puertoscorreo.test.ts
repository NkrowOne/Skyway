/**
 * Lo que se compara del correo antes de cambiar el DNS en un traslado: el
 * saludo de cada puerto y su certificado, sin enviar nada.
 */
import net from 'net';
import tls from 'tls';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { respuestaDePuerto, respuestasDelCorreo } from '../src/puertoscorreo';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-puertos-'));
const servidores: net.Server[] = [];
const recibido: string[] = [];

async function escuchar(servidor: net.Server): Promise<number> {
  servidores.push(servidor);
  await new Promise<void>((r) => servidor.listen(0, '127.0.0.1', r));
  return (servidor.address() as net.AddressInfo).port;
}
const saluda = (texto: string) => (s: net.Socket) => {
  s.on('error', () => undefined);
  s.on('data', (d) => recibido.push(d.toString()));
  s.write(texto);
};
function certificado(nombre: string) {
  const [clave, cert] = [path.join(dir, `${nombre}.key`), path.join(dir, `${nombre}.crt`)];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${nombre}`, '-keyout', clave, '-out', cert], { stdio: 'ignore' });
  return { key: fs.readFileSync(clave), cert: fs.readFileSync(cert) };
}

let smtp = 0, imap = 0, imapOtro = 0, mudo = 0;
beforeAll(async () => {
  smtp = await escuchar(net.createServer(saluda('220 mail.prueba.test Stalwart ESMTP at your service\r\n')));
  imap = await escuchar(tls.createServer(certificado('uno'), saluda('* OK [CAPABILITY IMAP4rev2] Stalwart IMAP4rev2 at your service.\r\n')));
  imapOtro = await escuchar(tls.createServer(certificado('dos'), saluda('* OK [CAPABILITY IMAP4rev2] Stalwart IMAP4rev2 at your service.\r\n')));
  mudo = await escuchar(net.createServer((s) => s.on('error', () => undefined)));
});
afterAll(() => {
  for (const s of servidores) s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const de = (puerto: number, conTls = false, plazo?: number) => respuestaDePuerto('127.0.0.1', 'mail.prueba.test', { puerto, tls: conTls }, plazo);

describe('respuestas del correo', () => {
  it('lee el saludo sin el nombre ni la versión, y no envía nada', async () => {
    expect(await de(smtp)).toBe('220');
    expect(await de(imap, true)).toMatch(/^\* OK · certificado [0-9a-f]{16}$/);
    expect(recibido).toEqual([]);
  });

  it('distingue otro certificado con el mismo saludo', async () => {
    expect(await de(imap, true)).toBe(await de(imap, true));
    expect(await de(imapOtro, true)).not.toBe(await de(imap, true));
  });

  it('un puerto sin nadie, que no saluda o que no habla TLS está cerrado', async () => {
    const libre = await escuchar(net.createServer());
    await new Promise((r) => servidores.pop()!.close(r));
    expect(await de(libre)).toBe('cerrado');
    expect(await de(mudo, false, 200)).toBe('cerrado');
    expect(await de(smtp, true, 500)).toBe('cerrado');
  });

  it('los devuelve por número de puerto', async () => {
    expect(await respuestasDelCorreo('127.0.0.1', 'mail.prueba.test', [{ puerto: smtp, tls: false }, { puerto: mudo, tls: false }], 300))
      .toEqual({ [smtp]: '220', [mudo]: 'cerrado' });
  });
});
