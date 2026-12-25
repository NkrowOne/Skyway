import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { sendMail } from '../src/mailer';

type Modo = 'antes' | 'despues' | 'rechazo' | 'ok';
/** SMTP local, sin credenciales ni red exterior; corta justo donde lo indica el caso. */
async function servidor(modo: Modo, probar: (puerto: number) => Promise<void>): Promise<void> {
  const vivos = new Set<net.Socket>();
  const s = net.createServer((con) => {
    vivos.add(con);
    con.on('close', () => vivos.delete(con));
    con.on('error', () => undefined);
    con.setEncoding('utf8');
    con.write('220 local ESMTP\r\n');
    let datos = '';
    let cuerpo = false;
    con.on('data', (trozo) => {
      datos += trozo;
      for (;;) {
        const fin = datos.indexOf('\r\n');
        if (fin < 0) break;
        const linea = datos.slice(0, fin);
        datos = datos.slice(fin + 2);
        if (cuerpo) {
          if (linea !== '.') continue;
          cuerpo = false;
          if (modo === 'despues') con.destroy();
          else con.write(modo === 'rechazo' ? '451 No aceptado\r\n' : '250 Aceptado\r\n');
        } else if (linea === 'DATA') {
          if (modo === 'antes') con.destroy();
          else { cuerpo = true; con.write('354 Fin con punto\r\n'); }
        } else if (linea === 'QUIT') con.end('221 Adios\r\n');
        else con.write('250 OK\r\n');
      }
    });
  });
  await new Promise<void>((resolver, rechazar) => { s.once('error', rechazar); s.listen(0, '127.0.0.1', resolver); });
  try {
    await probar((s.address() as net.AddressInfo).port);
  } finally {
    for (const con of vivos) con.destroy();
    await new Promise<void>((resolver) => s.close(() => resolver()));
  }
}
const enviar = (port: number) => sendMail({ host: '127.0.0.1', port, secure: false, user: '', pass: '', from: 'a@origen.test', timeoutMs: 2000 }, { to: 'b@destino.test', subject: 'Sintético', text: 'Prueba local' });

describe('incertidumbre de aceptación SMTP', () => {
  it('el corte antes de DATA no acepta el mensaje', async () => servidor('antes', async (p) => {
    await expect(enviar(p)).rejects.toMatchObject({ entregaIncierta: false });
  }));
  it('el corte tras el punto final sin respuesta es incierto', async () => servidor('despues', async (p) => {
    await expect(enviar(p)).rejects.toMatchObject({ entregaIncierta: true });
  }));
  it('rechazo explícito 451 tras DATA no es una aceptación', async () => servidor('rechazo', async (p) => {
    await expect(enviar(p)).rejects.toMatchObject({ entregaIncierta: false });
  }));
  it('aceptación explícita 250 conserva el éxito', async () => servidor('ok', async (p) => {
    await expect(enviar(p)).resolves.toBeUndefined();
  }));
});
