/** Número, canal y correo de «solicitud resuelta» (`requests.ts`, `cierresolicitud.ts`). */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; text: string }[], fallar: false, alEnviar: undefined as ((msg: { to: string; subject: string; text: string }) => void) | undefined }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: { to: string; subject: string; text: string }) => {
      if (correo.fallar) throw new real.MailError('servidor caído');
      correo.enviados.push(msg);
      correo.alEnviar?.(msg);
    },
  };
});

import { ESPERA_CIERRE_MS, cierresTick } from '../src/cierresolicitud';
import { savePortalSettings } from '../src/brandmail';
import { setSmtpSettings } from '../src/company';
import { closeDb, createProduct, createWorkspaceRow, initDb, negocioRun, updateProduct } from '../src/db';
import { tarifaCambios } from '../src/minutoscuenta';
import { _resetRequestMailThrottle, createRequest, getRequest, marcarRespondida, portalRequestSummaries, referenciaNueva, updateRequest } from '../src/requests';

let ws = '';
const base = { kind: 'change' as const, source: 'portal' as const, name: 'Ana López', email: 'ana@cliente.test', subject: 'Cambio en mi web', message: 'Cambia el horario del sábado.' };
const crear = (mas: Partial<Parameters<typeof createRequest>[0]> = {}) => createRequest({ ...base, workspaceId: ws, ...mas });
const luego = () => Date.now() + ESPERA_CIERRE_MS + 1000;
const alCliente = () => correo.enviados.filter((c) => c.to === base.email);

beforeAll(() => {
  initDb();
  setSmtpSettings({ host: 'smtp.test', port: 587, from: 'hola@nubimio.test' });
  savePortalSettings({ supportEmail: 'hola@nubimio.test', publicUrl: 'https://nubimio.test' });
  ws = createWorkspaceRow('Floristería Marta').id;
});
beforeEach(() => {
  negocioRun('DELETE FROM requests');
  correo.enviados.length = 0;
  correo.fallar = false;
  correo.alEnviar = undefined;
});
afterAll(() => {
  _resetRequestMailThrottle();
  closeDb();
});

describe('número y canal', () => {
  it('cada solicitud tiene un número propio que el cliente ve en su lista', () => {
    const a = crear({ externalId: 'cierre-0001' });
    const b = crear();
    expect(a.numero).toMatch(/^SOL-[A-Z\d]{4}$/);
    expect(b.numero).not.toBe(a.numero);
    expect(crear({ externalId: 'cierre-0001' })).toEqual({ id: a.id, created: false, numero: a.numero });
    expect(portalRequestSummaries(ws).map((r) => r.numero).sort()).toEqual([a.numero, b.numero].sort());
  });

  it('con código para las fotografías, el número es ese mismo código', () => {
    const referencia = referenciaNueva();
    expect(crear({ referencia }).numero).toBe(referencia);
  });

  it('todos los canales llegan a la misma lista y se distinguen', () => {
    const canal = (mas: Partial<Parameters<typeof createRequest>[0]>) => getRequest(crear(mas).id)!.canal;
    expect(canal({})).toBe('area');
    expect(canal({ meta: { canal: 'Nubi' } })).toBe('nubi');
    expect(canal({ meta: { canal: 'WhatsApp' } })).toBe('whatsapp');
    expect(canal({ source: 'admin' })).toBe('panel');
    // El formulario público no puede hacerse pasar por otro canal.
    expect(canal({ source: 'web_form', workspaceId: null, meta: { canal: 'WhatsApp' } })).toBe('web');
  });
});

describe('aviso de solicitud resuelta', () => {
  it('sale una sola vez, pasado el margen', async () => {
    const r = crear();
    updateRequest(r.id, { status: 'done' });
    await cierresTick();
    expect(alCliente()).toHaveLength(0);
    await cierresTick(luego());
    await cierresTick(luego());
    expect(alCliente()).toHaveLength(1);
    expect(alCliente()[0].subject).toContain(r.numero);
    expect(alCliente()[0].text).toContain('https://nubimio.test/clientes/solicitudes');
    // Reabrirla y volver a resolverla no lo repite.
    updateRequest(r.id, { status: 'in_progress' });
    updateRequest(r.id, { status: 'done' });
    await cierresTick(luego());
    expect(alCliente()).toHaveLength(1);
  });

  it('marcada por error y devuelta a «En curso», no sale', async () => {
    const r = crear();
    updateRequest(r.id, { status: 'done' });
    updateRequest(r.id, { status: 'in_progress' });
    await cierresTick(luego());
    expect(alCliente()).toHaveLength(0);
  });

  it('si ya se le ha contestado por correo, no recibe otro', async () => {
    const antes = crear();
    marcarRespondida(antes.id);
    updateRequest(antes.id, { status: 'done' });
    const despues = crear();
    updateRequest(despues.id, { status: 'done' });
    marcarRespondida(despues.id, Date.now() + 1000);
    await cierresTick(luego());
    expect(alCliente()).toHaveLength(0);
  });

  it('ni los presupuestos, ni el formulario público, ni las bajas, ni las archivadas', async () => {
    for (const id of [crear({ kind: 'quote' }).id, crear({ source: 'web_form', workspaceId: null }).id]) updateRequest(id, { status: 'done' });
    updateRequest(crear().id, { status: 'archived' });
    const baja = crear({ kind: 'support' }).id;
    negocioRun('UPDATE requests SET meta = ? WHERE id = ?', JSON.stringify({ gestionPortal: 'finalizar' }), baja);
    updateRequest(baja, { status: 'done' });
    await cierresTick(luego());
    expect(alCliente()).toHaveLength(0);
  });

  it('revisa cada solicitud tras la espera del correo anterior, sin avisar de cierres deshechos ni respuestas', async () => {
    const [primera, reabierta, respondida, resueltaOtraVez, ultima] = Array.from({ length: 5 }, () => crear());
    const ahora = Date.now();
    for (const [i, r] of [primera, reabierta, respondida, resueltaOtraVez, ultima].entries()) {
      updateRequest(r.id, { status: 'done' });
      negocioRun('UPDATE requests SET cierre_at = ? WHERE id = ?', ahora - ESPERA_CIERRE_MS - 1000 + i, r.id);
    }
    correo.alEnviar = (m) => {
      if (!m.subject.includes(primera.numero!)) return;
      correo.alEnviar = undefined;
      updateRequest(reabierta.id, { status: 'in_progress' });
      marcarRespondida(respondida.id, ahora);
      updateRequest(resueltaOtraVez.id, { status: 'in_progress' });
      updateRequest(resueltaOtraVez.id, { status: 'done' });
    };
    await cierresTick(ahora);
    expect(alCliente().map((m) => m.subject)).toEqual([
      `Tu solicitud ${primera.numero} está resuelta`,
      `Tu solicitud ${ultima.numero} está resuelta`,
    ]);
    await cierresTick(ahora + ESPERA_CIERRE_MS + 1000);
    expect(alCliente().map((m) => m.subject)).toEqual([
      `Tu solicitud ${primera.numero} está resuelta`,
      `Tu solicitud ${ultima.numero} está resuelta`,
      `Tu solicitud ${resueltaOtraVez.numero} está resuelta`,
    ]);
  });

  it('con el correo caído se repite, y a los dos días ya no', async () => {
    const r = crear();
    updateRequest(r.id, { status: 'done' });
    correo.fallar = true;
    await cierresTick(luego());
    correo.fallar = false;
    await cierresTick(luego() + 60_000);
    expect(alCliente()).toHaveLength(1);
    updateRequest(crear().id, { status: 'done' });
    await cierresTick(Date.now() + 49 * 3_600_000);
    expect(alCliente()).toHaveLength(1);
  });
});

describe('precio de un cambio', () => {
  it('sale del catálogo, por tramos de 30 minutos; sin precio, null', () => {
    expect(tarifaCambios(ws)).toBeNull();
    const hora = createProduct({ name: 'Desarrollo a medida, hora', billing_model: 'flat_one_off', price_cents: 3900, currency: 'EUR' });
    updateProduct(hora.id, { change_minutes: 60 });
    expect(tarifaCambios(ws)).toEqual({ blockMinutes: 30, blockCents: 1950, currency: 'EUR', minutesLeft: 0, included: null, billing: 'once', card: false });
  });
});
