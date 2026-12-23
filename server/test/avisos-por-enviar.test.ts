/**
 * Un aviso a la administración llega aunque el correo no funcione justo entonces
 * o Skyway se reinicie a mitad (`avisosporenviar.ts`, `avisosTick`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Correo = { to: string; subject: string; text: string };

const correo = vi.hoisted(() => ({ enviados: [] as Correo[], fallar: false, espera: null as Promise<void> | null }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: Correo) => {
      if (correo.espera) await correo.espera;
      if (correo.fallar) throw new real.MailError('servidor caído');
      correo.enviados.push(msg);
    },
  };
});

import { _olvidarAvisosEnMarcha, claveDeEnvio, quitarAvisosDeCuenta } from '../src/avisosporenviar';
import { _reiniciarAvisos, avisosTick } from '../src/avisoseguro';
import { notifyAdmin, savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, createWorkspaceRow, initDb, listAlerts, negocioAll, negocioRun, resolveAlertsByDedupe, setSetting } from '../src/db';
import { guardarDocumentoLegal } from '../src/legal';
import { activarLegalWeb, sincronizarLegalWeb } from '../src/legalweb';

const HORA = 3_600_000;
const TRANSFERENCIA = {
  subject: 'Transferencia notificada · presupuesto PRE-2027-0001',
  heading: 'El cliente indica que ha realizado la transferencia',
  paragraphs: ['Comprueba el ingreso en el banco.'],
  details: [{ label: 'Importe', value: '242,00 €' }],
  dedupeKey: 'quote:q1:transfer',
};
const pendientes = () => negocioAll<{ id: string; correo: string; workspace_id: string | null }>('SELECT * FROM avisos_por_enviar ORDER BY created_at, rowid');
const sinCorreo = () => listAlerts({ openOnly: true }).filter((a) => a.type === 'aviso_sin_correo');

beforeAll(() => {
  initDb();
  setBillingProfile({ ...DEFAULT_PROFILE, email: 'admin@nubimio.test' });
  setSmtpSettings({ host: 'smtp.test', port: 587, user: 'u', pass: 'p', from: 'hola@nubimio.test' } as never);
});

beforeEach(() => {
  negocioRun('DELETE FROM avisos_por_enviar');
  negocioRun('DELETE FROM alerts');
  Object.assign(correo, { fallar: false, espera: null });
  correo.enviados.length = 0;
  _reiniciarAvisos();
  _olvidarAvisosEnMarcha();
});

afterAll(() => closeDb());

describe('avisos a la administración', () => {
  it('caso normal: sale una vez y no queda nada guardado', async () => {
    expect(await notifyAdmin(TRANSFERENCIA)).toBe(true);
    await avisosTick(Date.now() + HORA);
    expect(correo.enviados).toHaveLength(1);
    expect(pendientes()).toEqual([]);
  });

  it('la web deja de responder: cada lectura vuelve a fallar y el correo sale una vez por incidencia', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    try {
      savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
      for (const id of ['encargo', 'dominios'] as const) guardarDocumentoLegal(id, { version: '1.0', url: `https://www.nubimio.test/${id}` });
      activarLegalWeb(true);
      setSetting('legal_web', JSON.stringify({ enlazada: true, leidaAt: Date.now() - 2 * HORA }));
      const leer = async (veces: number) => {
        for (let i = 0; i < veces; i++) await sincronizarLegalWeb();
        await new Promise((r) => setTimeout(r, 30));
      };
      await leer(6);
      expect(correo.enviados.map((c) => c.subject)).toEqual(['No se pueden leer los documentos legales de la web']);
      expect(pendientes()).toEqual([]);

      // Resuelta y caída otra vez: es otra incidencia.
      for (const a of listAlerts({ openOnly: true })) resolveAlertsByDedupe(a.dedupe_key!);
      await leer(3);
      expect(correo.enviados).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('el correo no funciona: se repite igual hasta que sale, una sola vez', async () => {
    correo.fallar = true;
    expect(await notifyAdmin(TRANSFERENCIA)).toBe(true);
    await avisosTick();
    expect(correo.enviados).toEqual([]);
    expect(sinCorreo()).toHaveLength(1);
    expect(sinCorreo()[0].title).toBe('Hay un aviso sin enviar');

    correo.fallar = false;
    await avisosTick(Date.now() + 60_000);
    expect(correo.enviados, 'tras un fallo se espera').toEqual([]);
    await avisosTick(Date.now() + HORA);
    await avisosTick(Date.now() + 2 * HORA);
    expect(correo.enviados).toHaveLength(1);
    expect(correo.enviados[0].subject).toBe(TRANSFERENCIA.subject);
    expect(correo.enviados[0].text).toContain('242,00 €');
    expect(pendientes()).toEqual([]);
    expect(sinCorreo()).toEqual([]);
  });

  it('Skyway se reinicia mientras sale: mientras se envía no se repite, y al volver sí', async () => {
    correo.espera = new Promise(() => undefined);
    void notifyAdmin(TRANSFERENCIA);
    // Guardado sin esperar a nada: a la vez que lo que se avisa.
    expect(pendientes()).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 50));
    correo.espera = null;
    await avisosTick();
    expect(correo.enviados).toEqual([]);

    _olvidarAvisosEnMarcha();
    await avisosTick();
    expect(correo.enviados).toHaveLength(1);
    expect(pendientes()).toEqual([]);
  });

  it('el envío repetido lleva la misma clave que el primero: si llegó a salir, no se duplica', () => {
    const { dedupeKey: _, ...datos } = TRANSFERENCIA;
    const primero = { ...datos, preheader: undefined, action: undefined, workspaceId: null };
    const guardado = JSON.parse(JSON.stringify(primero));
    expect(claveDeEnvio('avisos', 'admin@nubimio.test', ['avs_1'], guardado)).toBe(claveDeEnvio('avisos', 'admin@nubimio.test', ['avs_1'], primero));
    expect(claveDeEnvio('avisos', 'admin@nubimio.test', ['avs_2'], guardado)).not.toBe(claveDeEnvio('avisos', 'admin@nubimio.test', ['avs_1'], primero));
  });

  it('varios sin salir llegan juntos en un correo', async () => {
    correo.fallar = true;
    for (let i = 1; i <= 23; i++) await notifyAdmin({ subject: `Aviso ${i}`, heading: `Aviso ${i}`, paragraphs: ['Texto'], dedupeKey: `aviso:${i}` });
    correo.fallar = false;
    await avisosTick();
    expect(correo.enviados).toHaveLength(1);
    expect(correo.enviados[0].subject).toBe('23 avisos que no se pudieron enviar');
    expect(correo.enviados[0].text).toContain('· Aviso 20');
    expect(correo.enviados[0].text).not.toContain('· Aviso 21');
    expect(correo.enviados[0].text).toContain('Y 3 más.');
    expect(pendientes()).toEqual([]);
  });

  it('al mes se deja de intentar, y con la cuenta suprimida se borran los suyos', async () => {
    correo.fallar = true;
    const ws = createWorkspaceRow('PRUEBA Taller');
    await notifyAdmin({ ...TRANSFERENCIA, workspaceId: ws.id });
    await notifyAdmin(TRANSFERENCIA);
    expect(pendientes().map((f) => f.workspace_id)).toEqual([ws.id, null]);
    quitarAvisosDeCuenta(ws.id);
    expect(pendientes().map((f) => f.workspace_id)).toEqual([null]);
    correo.fallar = false;
    await avisosTick(Date.now() + 31 * 24 * HORA);
    expect(pendientes()).toEqual([]);
    expect(correo.enviados).toEqual([]);
  });

  it('sin correo configurado no se guarda nada', async () => {
    setBillingProfile({ ...DEFAULT_PROFILE, email: '' });
    await notifyAdmin(TRANSFERENCIA);
    setBillingProfile({ ...DEFAULT_PROFILE, email: 'admin@nubimio.test' });
    expect(pendientes()).toEqual([]);
  });
});
