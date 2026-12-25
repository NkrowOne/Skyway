import assert from 'node:assert/strict';
import { it } from 'vitest';
import { diagnosticoCloudflare, zonaDiagnostico, resumenDiagnosticoAgente } from '../src/cloudflarediagnostic';

const id = 'a'.repeat(32);
const secret = 'token-privado-de-prueba';
const date = new Date('2026-12-25T01:00:00Z');
const json = (v: unknown, status = 200) => Response.json(v, { status });
const rest = (result: unknown) => json({ success: true, result });

function doble(options: { direct?: boolean; analytics?: 'denied' | 'graphql_error' | 'empty' | 'invalid'; badZone?: boolean; sslDenied?: boolean } = {}) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    assert.equal(url.origin, 'https://api.cloudflare.com');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + secret);
    if (url.pathname.endsWith('/zones')) return rest([{ name: options.badZone ? 'other.test' : 'example.test', id, status: 'active', account: { name: 'no-return' } }]);
    if (url.pathname.endsWith('/dns_records')) {
      const hostname = url.searchParams.get('name');
      assert.ok(hostname === 'example.test' || hostname === 'www.example.test');
      return rest([{ name: hostname, type: 'A', content: '203.0.113.8', proxied: !options.direct }]);
    }
    if (url.pathname.endsWith('/settings/ssl')) return options.sslDenied ? json({}, 403) : rest({ value: 'strict' });
    if (url.pathname.endsWith('/graphql')) {
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.variables.zoneTag, id);
      assert.equal(body.variables.filter.datetime_geq, '2026-12-25T00:00:00.000Z');
      assert.equal(body.variables.filter.datetime_leq, '2026-12-25T01:00:00.000Z');
      assert.doesNotMatch(body.query, /clientIP|clientRequestPath|mutation/);
      if (options.analytics === 'denied') return json({},403);
      if (options.analytics === 'graphql_error') return json({ data: null, errors: [{ message: secret }] });
      const events = options.analytics === 'empty' ? [] : options.analytics === 'invalid' ? [{}] : [
        { action: 'block', userAgent: 'Googlebot/2.1 raw-private' },
        { action: 'managedchallenge', userAgent: 'Googlebot/2.1 raw-private' },
        { action: 'block', userAgent: 'Other crawler' },
      ];
      return json({ data: { viewer: { zones: [{ firewallEventsAdaptive: events }] } }, errors: null });
    }
    throw new Error('unexpected path');
  };
  return { f, calls };
}

it('zona inválida o no habilitada y token ausente no provocan llamadas', async () => {
  const d = doble();
  assert.equal(zonaDiagnostico('https://example.test/x'), null);
  assert.equal(zonaDiagnostico('*.example.test'), null);
  assert.equal(zonaDiagnostico('EXAMPLE.TEST'), 'example.test');
  assert.equal((await diagnosticoCloudflare(undefined, secret, d.f)).estado, 'zona_no_configurada');
  assert.equal((await diagnosticoCloudflare('example.test', null, d.f)).estado, 'token_no_configurado');
  assert.equal(d.calls.length, 0);
});
it('lee solamente la zona exacta, sin clientes ni fallback parent', async () => {
  const d = doble({ badZone: true });
  assert.equal((await diagnosticoCloudflare('example.test', secret, d.f)).estado, 'zona_no_verificada');
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0].url.searchParams.get('name'), 'example.test');
});
it('proyecta estado DNS, SSL y recuentos de muestra sin IP, UA, ID ni token', async () => {
  const d = doble();
  const r = await diagnosticoCloudflare('example.test', secret, d.f, date);
  assert.equal(r.estado, 'ok');
  if (r.estado !== 'ok' || !('seguridad' in r)) throw new Error('no summary');
  assert.equal(r.ssl.modo,'strict');
  assert.equal(r.coberturaProxy,'ambos_nombres_proxy_configurado');
  assert.equal(r.seguridad.googlebotDeclarado, 2);
  assert.equal(r.seguridad.bloqueosMuestra, 1);
  assert.equal(r.seguridad.desafiosMuestra, 1);
  assert.equal(r.seguridad.cobertura, 'muestra_zona_no_verificada');
  assert.doesNotMatch(JSON.stringify(r), /raw-private|203\.0\.113\.8|no-return|token-privado|aaaaaaaaaaaaaaaaaaaa/);
  assert.equal(d.calls.length, 5);
  assert.equal(d.calls.filter(x => x.init?.method === 'POST').length,1);
});
it('permiso, error GraphQL, respuesta inválida y proxy directo no afirman cero', async () => {
  for (const analytics of ['denied','graphql_error','invalid'] as const) {
    const d = doble({ analytics, direct: true, sslDenied: true });
    const r = await diagnosticoCloudflare('example.test', secret, d.f, date);
    if (r.estado !== 'ok' || !('seguridad' in r)) throw new Error('no summary');
    assert.notEqual(r.seguridad.estado, 'ok');
    assert.equal(r.seguridad.bloqueosMuestra, undefined);
    assert.equal(r.ssl.estado, 'sin_permiso');
    assert.equal(r.coberturaProxy, 'parcial_o_desconocida');
  }
});
it('una muestra vacía solo es cero en la muestra, nunca prueba ausencia de bloqueo', async () => {
  const d = doble({ analytics: 'empty' });
  const r = await diagnosticoCloudflare('example.test', secret, d.f, date);
  if (r.estado !== 'ok' || !('seguridad' in r)) throw new Error('no summary');
  assert.equal(r.seguridad.eventosMuestra,0);
  assert.equal(r.seguridad.cobertura,'muestra_zona_no_verificada');
});

it('el agente recibe resumen de clase nadie sin zona ni hostnames', async () => {
  const d = doble();
  const r = resumenDiagnosticoAgente(await diagnosticoCloudflare('example.test', secret, d.f, date));
  assert.doesNotMatch(JSON.stringify(r), /example\.test|hostname|token-privado/);
  assert.match(JSON.stringify(r), /"nombre":"apex"/);
  assert.match(JSON.stringify(r), /"nombre":"www"/);
  const sin = resumenDiagnosticoAgente(await diagnosticoCloudflare('example.test', null, d.f, date));
  assert.deepEqual(sin, {estado: 'token_no_configurado'});
});
