import { afterEach, describe, expect, it, vi } from 'vitest';
import { caducidadDe, ponerModoRenovacionDd, renovacionManualDd, renovarDd, vigenciaDd } from '../src/registradores/dondominio';

const cred = { usuario: 'simulado', clave: 'simulada' };
const dominio = 'example.es';
const expira = Date.UTC(2027, 0, 20);
const posterior = Date.UTC(2028, 0, 20);
const fila = { name: dominio, domainID: 42, status: 'active', tsExpir: '2027-01-20', renewable: true, renewalMode: 'manual' };
const respuesta = (responseData: unknown) => new Response(JSON.stringify({ success: true, errorCode: 0, responseData }), { status: 200 });

function proveedor(...datos: unknown[]) {
  const peticiones: { orden: string; args: Record<string, string> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    expect(u.origin).toBe('https://simple-api.dondominio.net');
    expect(init?.method).toBe('POST');
    peticiones.push({ orden: u.pathname, args: Object.fromEntries(new URLSearchParams(String(init?.body))) });
    if (!datos.length) throw new Error('Petición imprevista');
    const dato = datos.shift();
    if (dato instanceof Error) throw dato;
    return respuesta(dato);
  }));
  return peticiones;
}
afterEach(() => vi.unstubAllGlobals());

describe('DonDominio: modo de renovación confirmado por lectura', () => {
  it('pone manual y verifica renewalMode con getinfo(status)', async () => {
    const p = proveedor({ name: dominio }, fila);
    await renovacionManualDd(cred, dominio);
    expect(p.map(x => x.orden)).toEqual(['/domain/update/', '/domain/getinfo/']);
    expect(p[0].args).toMatchObject({ domain: dominio, updateType: 'renewalMode', renewalMode: 'manual' });
    expect(p[1].args).toMatchObject({ domain: dominio, infoType: 'status' });
  });
  it('permite pedir no renovación explícita sin borrar el dominio', async () => {
    const p = proveedor({}, { ...fila, renewalMode: 'letexpire' });
    await ponerModoRenovacionDd(cred, dominio, 'letexpire');
    expect(p.map(x => x.orden)).toEqual(['/domain/update/', '/domain/getinfo/']);
    expect(p[0].args.renewalMode).toBe('letexpire');
  });
  it.each([{ ...fila, renewalMode: 'autorenew' }, { ...fila, renewalMode: undefined }, { ...fila, name: 'other.es' }, new Error('timeout')])('no certifica un ACK sin modo observado (%j)', async (lectura) => {
    proveedor({}, lectura);
    await expect(renovacionManualDd(cred, dominio)).rejects.toMatchObject({ tipo: 'red' });
  });
});

describe('DonDominio: consulta de vigencia', () => {
  it('proyecta solo la identidad, modo y fecha observados', async () => {
    proveedor(fila);
    expect(await vigenciaDd(cred, dominio)).toEqual({ expiraMs: expira, renovable: true, estado: 'active', modo: 'manual', referencia: '42' });
  });
  it.each([undefined, null, false, 'true', 1])('renewable no explícito (%j) no autoriza', async (renewable) => {
    proveedor({ ...fila, renewable });
    expect((await vigenciaDd(cred, dominio)).renovable).toBe(false);
  });
  it.each([{ ...fila, name: 'another.es' }, { ...fila, name: undefined }, { domains: [fila, fila] }])('rechaza identidad ausente, ajena o ambigua', async (dato) => {
    proveedor(dato);
    await expect(vigenciaDd(cred, dominio)).rejects.toMatchObject({ tipo: 'red' });
  });
  it('acepta el nombre Unicode para un dominio IDNA', async () => {
    proveedor({ ...fila, name: 'ñandú.es' });
    expect((await vigenciaDd(cred, 'xn--and-6ma2c.es')).referencia).toBe('42');
  });
  it('no desplaza una caducidad imposible al mes siguiente', () => {
    expect(caducidadDe({ tsExpir: '2027-02-31' })).toBe(null);
    expect(caducidadDe({ tsExpir: '2027-01-20 15:10:00' })).toBe(expira);
  });
});

describe('DonDominio: renovación sin certificar prematuramente', () => {
  it('usa la fecha vigente, conserva el importe declarado y confirma solo estado activo + fecha posterior', async () => {
    const p = proveedor({ billing: { total: 15.95, currency: 'EUR' }, domains: [{ ...fila, tsExpir: '2028-01-20' }] });
    expect(await renovarDd(cred, dominio, expira)).toEqual({ expiraMs: posterior, estado: 'active', costeCents: 1595, moneda: 'EUR' });
    expect(p).toHaveLength(1);
    expect(p[0].args).toMatchObject({ domain: dominio, curExpDate: '20270120', period: '1' });
  });
  it.each([{ ...fila, status: 'renewed', tsExpir: '2028-01-20' }, { ...fila, tsExpir: '' }, { ...fila, tsExpir: '2027-01-20' }, { ...fila, status: undefined, tsExpir: '2028-01-20' }])('no inventa fecha ni da por hecha una renovación no confirmada (%j)', async (dato) => {
    proveedor({ domains: [dato] });
    expect((await renovarDd(cred, dominio, expira)).expiraMs).toBeNull();
  });
  it('ignora billing sin moneda EUR y no lo convierte en importe 0', async () => {
    proveedor({ billing: { total: 19, currency: 'USD' }, domains: [{ ...fila, tsExpir: '2028-01-20' }] });
    expect(await renovarDd(cred, dominio, expira)).toMatchObject({ costeCents: null, moneda: 'USD' });
  });
  it('considera respuesta sin dominio correcto un resultado incierto, no un rechazo que autorice repetir', async () => {
    proveedor({ domains: [{ ...fila, name: 'other.es' }] });
    await expect(renovarDd(cred, dominio, expira)).rejects.toMatchObject({ tipo: 'red' });
  });
});
