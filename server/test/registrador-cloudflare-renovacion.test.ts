import { afterEach, describe, expect, it, vi } from 'vitest';
import { caducidadCf, renovacionAutomaticaCf } from '../src/registradores/cloudflare';

const cred = { accountId: '0123456789abcdef0123456789abcdef', token: 'token-ficticio' };
const dominio = 'ejemplo.test';
const recurso = `/client/v4/accounts/${cred.accountId}/registrar/registrations/${dominio}`;
const estado = `${recurso}/update-status`;
const respuesta = (result: unknown, status = 200) => new Response(JSON.stringify({ success: true, result }), { status });
const sinOrden = () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: `No workflow found for ${dominio}` }], result: null }), { status: 404 });
const registro = (auto_renew: unknown, domain_name = dominio) => ({ domain_name, auto_renew, expires_at: '2027-01-15T00:00:00Z', status: 'active' });
const orden = (state: string, completed: boolean, domain_name = dominio) => ({ state, completed, context: { domain_name } });
function doble(...respuestas: { method: string; path: string; response: Response | Error }[]) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const paso = respuestas.shift();
    if (!paso) throw new Error('Llamada no prevista');
    expect(new URL(url).pathname).toBe(paso.path);
    expect(new URL(url).host).toBe('api.cloudflare.com');
    expect(init?.method).toBe(paso.method);
    if (paso.response instanceof Error) throw paso.response;
    return paso.response;
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
afterEach(() => vi.unstubAllGlobals());

describe('Confirmar el auto-renew de Cloudflare sin suponer el resultado de PATCH', () => {
  for (const activa of [true, false]) {
    it(`no cambia un ajuste ya confirmado: ${activa}`, async () => {
      const fetch = doble({ method: 'GET', path: estado, response: sinOrden() }, { method: 'GET', path: recurso, response: respuesta(registro(activa)) });
      await renovacionAutomaticaCf(cred, dominio, activa);
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    it(`confirma un cambio síncrono a ${activa} mediante lectura independiente`, async () => {
      const fetch = doble({ method: 'GET', path: estado, response: sinOrden() }, { method: 'GET', path: recurso, response: respuesta(registro(!activa)) }, { method: 'PATCH', path: recurso, response: respuesta(orden('succeeded', true)) }, { method: 'GET', path: recurso, response: respuesta(registro(activa)) });
      await renovacionAutomaticaCf(cred, dominio, activa);
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({ auto_renew: activa });
    });
  }
  it('un 202 no confirmado queda pendiente; la siguiente pasada consulta el workflow sin repetir PATCH', async () => {
    const fetch = doble({ method: 'GET', path: estado, response: sinOrden() }, { method: 'GET', path: recurso, response: respuesta(registro(true)) }, { method: 'PATCH', path: recurso, response: respuesta(orden('in_progress', false), 202) }, { method: 'GET', path: estado, response: respuesta(orden('in_progress', false)) }, { method: 'GET', path: estado, response: respuesta(orden('succeeded', true)) }, { method: 'GET', path: recurso, response: respuesta(registro(false)) });
    await expect(renovacionAutomaticaCf(cred, dominio, false)).rejects.toMatchObject({ tipo: 'red' });
    await renovacionAutomaticaCf(cred, dominio, false);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
  });
  it('una actualización pendiente puede tener dirección contraria; no se cambia aunque la lectura previa fuera favorable', async () => {
    const fetch = doble({ method: 'GET', path: estado, response: respuesta(orden('pending', false)) });
    await expect(renovacionAutomaticaCf(cred, dominio, false)).rejects.toMatchObject({ tipo: 'red' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('una respuesta de actualización asíncrona ya terminada se confirma sin otra orden', async () => {
    const fetch = doble({ method: 'GET', path: estado, response: sinOrden() }, { method: 'GET', path: recurso, response: respuesta(registro(true)) }, { method: 'PATCH', path: recurso, response: respuesta(orden('in_progress', false), 202) }, { method: 'GET', path: estado, response: respuesta(orden('succeeded', true)) }, { method: 'GET', path: recurso, response: respuesta(registro(false)) });
    await renovacionAutomaticaCf(cred, dominio, false);
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it('un 202 cuyo workflow acaba rechazado requiere revisión, no repetición', async () => {
    const fetch = doble({ method: 'GET', path: estado, response: sinOrden() }, { method: 'GET', path: recurso, response: respuesta(registro(false)) }, { method: 'PATCH', path: recurso, response: respuesta(orden('in_progress', false), 202) }, { method: 'GET', path: estado, response: respuesta(orden('failed', true)) });
    await expect(renovacionAutomaticaCf(cred, dominio, true)).rejects.toMatchObject({ tipo: 'proveedor' });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it.each([registro('false'), registro(false, 'otro.test'), { auto_renew: false }])('no confía en un recurso de lectura incompleto o ajeno: %j', async (r) => {
    const fetch = doble({ method: 'GET', path: estado, response: sinOrden() }, { method: 'GET', path: recurso, response: respuesta(r) });
    await expect(renovacionAutomaticaCf(cred, dominio, false)).rejects.toMatchObject({ tipo: 'red' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('si el GET posterior contradice al workflow no confirma el cambio', async () => {
    doble({ method: 'GET', path: estado, response: sinOrden() }, { method: 'GET', path: recurso, response: respuesta(registro(true)) }, { method: 'PATCH', path: recurso, response: respuesta(orden('succeeded', true)) }, { method: 'GET', path: recurso, response: respuesta(registro(true)) });
    await expect(renovacionAutomaticaCf(cred, dominio, false)).rejects.toMatchObject({ tipo: 'red' });
  });
  it('una orden rechazada no se repite automáticamente', async () => {
    const fetch = doble({ method: 'GET', path: estado, response: respuesta(orden('failed', true)) }, { method: 'GET', path: recurso, response: respuesta(registro(true)) });
    await expect(renovacionAutomaticaCf(cred, dominio, false)).rejects.toMatchObject({ tipo: 'proveedor' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each(['action_required', 'blocked'])('no emite PATCH si el workflow exige atención o espera a terceros: %s', async s => {
    const fetch = doble({ method: 'GET', path: estado, response: respuesta(orden(s, false)) });
    await expect(renovacionAutomaticaCf(cred, dominio, true)).rejects.toMatchObject({ tipo: s === 'action_required' ? 'proveedor' : 'red' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('una pérdida de respuesta no se trata como confirmación y un workflow pendiente evita repetir la mutación', async () => {
    const fetch = doble({ method: 'GET', path: estado, response: sinOrden() }, { method: 'GET', path: recurso, response: respuesta(registro(false)) }, { method: 'PATCH', path: recurso, response: new TypeError('conexión perdida') }, { method: 'GET', path: estado, response: respuesta(orden('in_progress', false)) });
    await expect(renovacionAutomaticaCf(cred, dominio, true)).rejects.toMatchObject({ tipo: 'red' });
    await expect(renovacionAutomaticaCf(cred, dominio, true)).rejects.toMatchObject({ tipo: 'red' });
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
  });
  it('rechaza workflow de otro dominio', async () => {
    const fetch = doble({ method: 'GET', path: estado, response: respuesta(orden('succeeded', true, 'otro.test')) });
    await expect(renovacionAutomaticaCf(cred, dominio, true)).rejects.toMatchObject({ tipo: 'red' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('un GET de update-status con permiso insuficiente no provoca otro PATCH', async () => {
    const fetch = doble({ method: 'GET', path: estado, response: new Response('{}', { status: 403 }) });
    await expect(renovacionAutomaticaCf(cred, dominio, true)).rejects.toMatchObject({ tipo: 'auth' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('un 2xx vacío no equivale a completado', async () => {
    doble({ method: 'GET', path: estado, response: sinOrden() }, { method: 'GET', path: recurso, response: respuesta(registro(true)) }, { method: 'PATCH', path: recurso, response: respuesta(null) });
    await expect(renovacionAutomaticaCf(cred, dominio, false)).rejects.toMatchObject({ tipo: 'red' });
  });
});

describe('Confirmar la caducidad y el estado del dominio', () => {
  it('no activa la renovación de un dominio sin estado activo comprobado', async () => {
    const fetch = doble({method:'GET',path:estado,response:sinOrden()}, {method:'GET',path:recurso,response:respuesta({...registro(false), status:'pending'})});
    await expect(renovacionAutomaticaCf(cred, dominio, true)).rejects.toMatchObject({tipo:'red'});
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('rechaza una fecha de otro dominio', async () => {
    doble({method:'GET',path:recurso,response:respuesta(registro(false,'otro.test'))});
    await expect(caducidadCf(cred, dominio)).rejects.toMatchObject({tipo:'red'});
  });
  it('no acredita una renovación si el registro no está activo', async () => {
    doble({method:'GET',path:recurso,response:respuesta({...registro(false),status:'pending'})});
    await expect(caducidadCf(cred, dominio)).resolves.toBeNull();
  });
});
