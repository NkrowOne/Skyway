/** Acuse de recibo a quien rellena el formulario de la web (`acusesolicitud.ts`). */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; text: string; replyTo?: string }[], fallar: false }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: { to: string; subject: string; text: string }) => {
      if (correo.fallar) throw new real.MailError('servidor caído');
      correo.enviados.push(msg);
    },
  };
});

import { ACUSES_POR_HORA, acusesTick } from '../src/acusesolicitud';
import { savePortalSettings } from '../src/brandmail';
import { setSmtpSettings } from '../src/company';
import { closeDb, initDb, negocioRun } from '../src/db';
import { getQuoteSettings, saveQuoteSettings } from '../src/quotes';
import { _resetRequestMailThrottle, createRequest, updateRequest } from '../src/requests';

const HORA = 3_600_000;
const base = { kind: 'quote' as const, source: 'web_form' as const, name: 'Ana López', email: 'ana@cliente.test', message: 'TEXTO DEL FORMULARIO' };
const respira = () => new Promise((r) => setTimeout(r, 20));

beforeAll(() => {
  initDb();
  setSmtpSettings({ host: 'smtp.test', port: 587, from: 'hola@nubimio.test' });
  savePortalSettings({ supportEmail: 'hola@nubimio.test', publicUrl: 'https://nubimio.test' });
});
beforeEach(() => {
  negocioRun('DELETE FROM requests');
  correo.enviados.length = 0;
  correo.fallar = false;
  saveQuoteSettings({ acuseSolicitudes: true });
});
afterAll(() => {
  _resetRequestMailThrottle();
  closeDb();
});

describe('acuse de una solicitud', () => {
  it('apagado por defecto y, al encenderlo, no escribe a los anteriores', async () => {
    saveQuoteSettings({ acuseSolicitudes: undefined as never });
    expect(getQuoteSettings().acuseSolicitudes).toBe(false);
    createRequest(base);
    saveQuoteSettings({ acuseSolicitudes: true });
    await acusesTick();
    expect(correo.enviados).toHaveLength(0);
  });

  it('uno por solicitud, con respuesta a hola@ y sin repetir el mensaje', async () => {
    createRequest({ ...base, externalId: 'acuse-0001' });
    createRequest({ ...base, externalId: 'acuse-0001' });
    await respira();
    await acusesTick();
    expect(correo.enviados).toHaveLength(1);
    expect(correo.enviados[0]).toMatchObject({ to: 'ana@cliente.test', subject: 'Hemos recibido tu solicitud · Nubimio', replyTo: 'hola@nubimio.test' });
    expect(correo.enviados[0].text).toContain('Hola:');
    expect(correo.enviados[0].text).toContain('Si no la has enviado tú, responde a este mensaje y eliminamos los datos.');
    expect(correo.enviados[0].text).toContain('https://nubimio.test/privacidad');
  });

  it('las del Área de clientes no lo reciben', async () => {
    createRequest({ ...base, source: 'portal' });
    await respira();
    expect(correo.enviados).toHaveLength(0);
  });

  it('no lleva nada de lo escrito: no sirve para enviar un texto a otra persona', async () => {
    createRequest({ ...base, name: 'GANA http://malo.test', company: 'EMPRESA MALA', subject: 'ASUNTO MALO', phone: '666123123', meta: { web: 'malo.test' } });
    await respira();
    expect(correo.enviados).toHaveLength(1);
    const todo = JSON.stringify(correo.enviados[0]);
    for (const escrito of ['GANA', 'malo.test', 'EMPRESA MALA', 'ASUNTO MALO', '666123123', 'TEXTO DEL FORMULARIO']) expect(todo).not.toContain(escrito);
  });

  it('una dirección recibe uno al día y hay un tope por hora', async () => {
    createRequest(base);
    createRequest({ ...base, email: 'ANA@cliente.test' });
    for (let i = 0; i < ACUSES_POR_HORA + 5; i++) createRequest({ ...base, email: `p${i}@cliente.test` });
    await respira();
    await acusesTick();
    expect(correo.enviados).toHaveLength(ACUSES_POR_HORA);
    expect(correo.enviados.filter((c) => c.to === 'ana@cliente.test')).toHaveLength(1);
    await acusesTick(Date.now() + HORA + 1000);
    expect(correo.enviados).toHaveLength(ACUSES_POR_HORA + 6);
  });

  it('si el correo falla se repite; pasadas seis horas, atendida o apagado, no', async () => {
    correo.fallar = true;
    createRequest(base);
    const b = createRequest({ ...base, email: 'b@cliente.test' });
    await respira();
    updateRequest(b.id, { status: 'in_progress' });
    correo.fallar = false;
    await acusesTick(Date.now() + HORA);
    expect(correo.enviados.map((c) => c.to)).toEqual(['ana@cliente.test']);
    correo.fallar = true;
    createRequest({ ...base, email: 'c@cliente.test' });
    await respira();
    correo.fallar = false;
    await acusesTick(Date.now() + 7 * HORA);
    correo.fallar = true;
    createRequest({ ...base, email: 'd@cliente.test' });
    await respira();
    saveQuoteSettings({ acuseSolicitudes: false });
    correo.fallar = false;
    await acusesTick();
    expect(correo.enviados).toHaveLength(1);
  });
});
