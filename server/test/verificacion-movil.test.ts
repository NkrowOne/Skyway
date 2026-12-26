/** Verificación del móvil por SMS: apagada de fábrica, con topes e intentos contados. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { guardarSecreto } from '../src/ajustessecretos';
import { closeDb, createWorkspaceRow, initDb } from '../src/db';
import {
  MAX_INTENTOS,
  comprobarCodigo,
  estadoMovil,
  guardarAjustesSms,
  movilEspanol,
  pedirCodigo,
  probarSms,
} from '../src/verificacionmovil';

const pedidas: URL[] = [];
let respuesta = '1';
function simularLabsMobile(): void {
  vi.stubGlobal('fetch', async (url: URL) => {
    pedidas.push(url);
    return new Response(respuesta, { status: 200 });
  });
}
const activar = (): void => {
  guardarSecreto('sms.labsmobileToken', 'token-de-prueba');
  guardarAjustesSms({ activo: true, usuario: 'prueba@ejemplo.com', remitente: '', exigirCodigo: false });
};

let n = 0;
const cuenta = (): string => createWorkspaceRow(`Cuenta SMS ${++n}`).id;

beforeAll(() => initDb());
afterAll(() => closeDb());
afterEach(() => {
  vi.unstubAllGlobals();
  pedidas.length = 0;
  respuesta = '1';
});

describe('verificación del móvil', () => {
  it('solo admite móviles españoles', () => {
    expect(movilEspanol('612 34 56 78')).toBe('34612345678');
    expect(movilEspanol('+34 712-345-678')).toBe('34712345678');
    expect(movilEspanol('912345678')).toBeNull();
    expect(movilEspanol('+1 612 345 6789')).toBeNull();
  });

  it('apagada no envía nada; la prueba de Ajustes nunca cobra', async () => {
    simularLabsMobile();
    const ws = cuenta();
    await expect(pedirCodigo(ws, '612345678')).rejects.toMatchObject({ code: 'sms_no_disponible' });
    expect(pedidas).toHaveLength(0);
    activar();
    await probarSms('34612345678');
    expect(pedidas[0].searchParams.get('test')).toBe('1');
  });

  it('verifica el número y lo pierde al cambiarlo', async () => {
    simularLabsMobile();
    activar();
    const ws = cuenta();
    await pedirCodigo(ws, '612345678');
    expect(pedidas[0].searchParams.get('test')).toBeNull();
    expect(estadoMovil(ws, '612345678')).toMatchObject({ pendiente: true, verificado: false });
    await comprobarCodigo(ws, '612345678', '123456');
    expect(estadoMovil(ws, '+34 612 345 678').verificado).toBe(true);
    expect(estadoMovil(ws, '699999999').verificado).toBe(false);
  });

  it('frena el reenvío, los topes y los intentos', async () => {
    simularLabsMobile();
    activar();
    const ws = cuenta();
    const t = Date.now();
    await pedirCodigo(ws, '644000002', t);
    await expect(pedirCodigo(ws, '644000002', t + 1000)).rejects.toMatchObject({ code: 'sms_espera' });
    respuesta = '0';
    for (let i = 0; i < MAX_INTENTOS; i++) await expect(comprobarCodigo(ws, '644000002', '000000', t)).rejects.toMatchObject({ code: 'codigo_incorrecto' });
    respuesta = '1';
    await expect(comprobarCodigo(ws, '644000002', '123456', t)).rejects.toMatchObject({ code: 'codigo_caducado' });
    await pedirCodigo(ws, '644000002', t + 120_000);
    await pedirCodigo(ws, '644000002', t + 240_000);
    await expect(pedirCodigo(ws, '644000002', t + 360_000)).rejects.toMatchObject({ code: 'sms_tope' });
  });

  it('si no sale el SMS no queda un código pendiente ni espera, pero el envío cuenta', async () => {
    simularLabsMobile();
    activar();
    const t = Date.now() + 6 * 86_400_000;
    const ws = cuenta();
    respuesta = '0';
    for (let i = 0; i < 3; i++) await expect(pedirCodigo(ws, '633000001', t + i)).rejects.toMatchObject({ code: 'sms_no_enviado' });
    expect(estadoMovil(ws, '633000001', t + 3).pendiente).toBe(false);
    await expect(pedirCodigo(ws, '633000001', t + 4)).rejects.toMatchObject({ code: 'sms_tope' });
  });

  it('no reenvía a un móvil verificado y cuenta los envíos también por número', async () => {
    simularLabsMobile();
    activar();
    const t = Date.now() + 3 * 86_400_000;
    const ws = cuenta();
    await pedirCodigo(ws, '655000001', t);
    await comprobarCodigo(ws, '655000001', '123456', t);
    await expect(pedirCodigo(ws, '655000001', t + 120_000)).rejects.toMatchObject({ code: 'movil_ya_verificado' });
    for (let i = 0; i < 2; i++) await pedirCodigo(cuenta(), '655000001', t + 120_000);
    await expect(pedirCodigo(cuenta(), '655000001', t + 120_000)).rejects.toMatchObject({ code: 'sms_tope' });
  });
});
