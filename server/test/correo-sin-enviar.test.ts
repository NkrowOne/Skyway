/**
 * Un correo a un cliente que no sale tiene que verlo la administración: los
 * envíos automáticos descartan el resultado de `sendBrandMail`, y hasta ahora el
 * fallo de la bienvenida o del enlace de acceso solo constaba en el registro.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ fallar: false }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async () => {
      if (smtp.fallar) throw new real.MailError('550 <cliente@ejemplo.test>: buzón desconocido');
    },
  };
});

import { esAvisoInterno, esAvisoParaCliente, savePortalSettings, sendBrandMail } from '../src/brandmail';
import { sendPortalWelcome } from '../src/clientaccounts';
import { setSmtpSettings } from '../src/company';
import { closeDb, createUser, createWorkspaceRow, initDb, negocioAll, negocioRun } from '../src/db';
import type { AlertRow } from '../src/types';
import { hashPassword } from '../src/util';

const abiertas = () => negocioAll<AlertRow & { workspace_id: string | null }>("SELECT * FROM alerts WHERE type = 'portal_mail_failed' AND resolved_at IS NULL");
const correo = (extra: object = {}) =>
  sendBrandMail({ to: 'cliente@ejemplo.test', subject: 'Tu acceso', heading: 'Tu acceso', paragraphs: ['Hola'], kind: 'portal_access', ...extra });

beforeAll(() => {
  initDb();
  setSmtpSettings({ host: 'smtp.ejemplo.test', port: 587, from: 'hola@ejemplo.test' });
  savePortalSettings({ publicUrl: 'https://nubimio.test' });
});
afterAll(() => closeDb());
beforeEach(() => {
  smtp.fallar = false;
  negocioRun('DELETE FROM alerts');
});

describe('alerta de un correo a un cliente sin enviar', () => {
  it('la bienvenida que falla abre una alerta de la cuenta y la siguiente correcta la cierra', async () => {
    const ws = createWorkspaceRow('Clínica Prueba');
    const dueno = createUser('dueno@ejemplo.test', hashPassword('secreto123'), 'owner', ws.id);
    smtp.fallar = true;
    expect(await sendPortalWelcome(dueno.id)).toBe(false);
    expect(await sendPortalWelcome(dueno.id)).toBe(false);
    const [a, ...resto] = abiertas();
    expect(resto).toHaveLength(0);
    expect(a.workspace_id).toBe(ws.id);
    expect(a.severity).toBe('warning');
    expect(a.title).toContain('Clínica Prueba');
    expect(a.message).toContain('buzón desconocido');
    expect(a.message).not.toContain('@');
    smtp.fallar = false;
    expect(await sendPortalWelcome(dueno.id)).toBe(true);
    expect(abiertas()).toHaveLength(0);
  });

  it('un envío correcto de otro tipo o de otra cuenta no cierra la alerta', async () => {
    const uno = createWorkspaceRow('Uno');
    const dos = createWorkspaceRow('Dos');
    smtp.fallar = true;
    await correo({ workspaceId: uno.id });
    smtp.fallar = false;
    await correo({ workspaceId: uno.id, kind: 'services_active' });
    await correo({ workspaceId: dos.id });
    expect(abiertas()).toHaveLength(1);
  });

  it('una dirección no válida también avisa', async () => {
    const ws = createWorkspaceRow('Sin dirección');
    expect((await correo({ to: 'no-es-un-correo', workspaceId: ws.id })).ok).toBe(false);
    expect(abiertas()).toHaveLength(1);
  });

  it('sin cuenta, la alerta no lleva ni el asunto ni la dirección', async () => {
    smtp.fallar = true;
    await correo({ subject: 'Asunto con datos', kind: 'password' });
    expect(abiertas()).toHaveLength(1);
    expect(JSON.stringify(abiertas()[0])).not.toMatch(/Asunto con datos|@/);
  });

  it('no duplica los que ya tienen su aviso ni cuenta los internos', async () => {
    const ws = createWorkspaceRow('Con aviso propio');
    smtp.fallar = true;
    for (const kind of ['invoice', 'quote', 'renewal_reminder', 'admin_notice', 'test']) await correo({ workspaceId: ws.id, kind });
    await correo({ workspaceId: ws.id, internal: true });
    expect(abiertas()).toHaveLength(0);
  });

  it('es un aviso interno: el cliente no lo ve', () => {
    expect(esAvisoInterno('portal_mail_failed')).toBe(true);
    expect(esAvisoParaCliente('portal_mail_failed')).toBe(false);
  });
});
