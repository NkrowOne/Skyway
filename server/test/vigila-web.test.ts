/**
 * Vigilancia de las webs (`vigilaweb.ts`): qué cuenta como caída, contra un
 * servidor de verdad en lugar de Traefik, y cómo llega a «Pendiente».
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, createDeployment, createProject, createService, createWorkspaceRow, getService, initDb, listAlerts, negocioGet, resolveAlert, setServiceStopped, updateDeployment } from '../src/db';
import { fijarLectorDiscoParaPruebas, listarPendientes } from '../src/pendientes';
import { sincronizarAlertas } from '../src/resumendiario';
import { fijarSondasDominioParaPruebas, vigilarDominiosTick } from '../src/vigiladominios';
import { fijarSondaWebParaPruebas, SondeoWeb, sondearWebLocal, vigilarWebsTick } from '../src/vigilaweb';

const WEB = 'www.panaderia.test';
const MIN = 60_000;

describe('qué cuenta como caída', () => {
  let servidor: http.Server;
  let puerto = 0;
  const pedidas: { host?: string; url?: string }[] = [];
  let responder: http.RequestListener = (_q, r) => r.end('ok');

  beforeAll(async () => {
    servidor = http.createServer((q, r) => {
      pedidas.push({ host: q.headers.host, url: q.url });
      responder(q, r);
    });
    await new Promise<void>((ok) => servidor.listen(0, '127.0.0.1', ok));
    puerto = (servidor.address() as AddressInfo).port;
  });
  afterAll(() => {
    servidor.closeAllConnections();
    servidor.close();
  });
  beforeEach(() => void (pedidas.length = 0));

  const sondear = (plazoMs = 2000) => sondearWebLocal(WEB, { destino: '127.0.0.1', puerto, tls: false, plazoMs });
  const con = (codigo: number, location?: string) => {
    responder = (_q, r) => {
      r.writeHead(codigo, location ? { location } : {});
      r.end();
    };
    return sondear();
  };

  it('responde bien, pide una contraseña o redirige a otro dominio: funciona', async () => {
    for (const [codigo, a] of [[200], [204], [401], [403], [429], [301, 'https://otra.test/']] as [number, string?][]) {
      expect((await con(codigo, a)).estado, String(codigo)).toBe('ok');
    }
    expect(pedidas.every((p) => p.host === WEB && p.url === '/')).toBe(true);
  });

  it('un 404 o un error del servidor: caída', async () => {
    expect(await con(404)).toEqual({ estado: 'mal', detalle: 'Ha respondido con un error 404.' });
    expect((await con(502)).estado).toBe('mal');
  });

  it('sigue las redirecciones del mismo dominio, con un tope', async () => {
    responder = (q, r) => {
      r.writeHead(q.url === '/' ? 302 : 500, { location: '/es/?a=1' });
      r.end();
    };
    expect((await sondear()).estado).toBe('mal');
    expect(pedidas.map((p) => p.url)).toEqual(['/', '/es/?a=1']);
    expect((await con(302, '/')).detalle).toBe('Encadena demasiadas redirecciones.');
  });

  it('conecta y no responde a tiempo: caída; sin poder conectar con Traefik, no se sabe', async () => {
    responder = () => undefined;
    expect((await sondear(200)).estado).toBe('mal');
    expect((await sondearWebLocal(WEB, { destino: '127.0.0.1', puerto: 1, tls: false })).estado).toBe('desconocido');
  });

  it('por TLS manda el nombre del dominio, y un certificado no válido no la da por caída', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-web-'));
    const [clave, cert] = ['key.pem', 'cert.pem'].map((f) => path.join(dir, f));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', clave, '-out', cert, '-days', '2', '-subj', '/CN=otro.test'], { stdio: 'ignore' });
    const nombres: unknown[] = [];
    const seguro = https.createServer({ key: fs.readFileSync(clave), cert: fs.readFileSync(cert) }, (q, r) => {
      nombres.push((q.socket as unknown as { servername: string }).servername);
      r.end('ok');
    });
    await new Promise<void>((ok) => seguro.listen(0, '127.0.0.1', ok));
    try {
      const r = await sondearWebLocal(WEB, { destino: '127.0.0.1', puerto: (seguro.address() as AddressInfo).port, tls: true, plazoMs: 2000 });
      expect(r.estado).toBe('ok');
      expect(nombres).toEqual([WEB]);
    } finally {
      seguro.closeAllConnections();
      seguro.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('aviso en «Pendiente»', () => {
  let ahora = Date.UTC(2026, 11, 1, 9);
  let servicio = '';
  let respuesta: SondeoWeb = { estado: 'ok', detalle: '' };
  const MAL: SondeoWeb = { estado: 'mal', detalle: 'Ha respondido con un error 502.' };
  const mirar = async (r: SondeoWeb) => {
    respuesta = r;
    ahora += 10 * MIN;
    await vigilarWebsTick(ahora);
  };
  const avisos = async () => (await listarPendientes({ ahora })).pendientes.filter((i) => i.tipo === 'web_caida');
  const fila = () => negocioGet<{ web: string; web_fails: number }>('SELECT web, web_fails FROM domain_watch WHERE host = ?', WEB);

  beforeAll(async () => {
    initDb();
    fijarLectorDiscoParaPruebas(async () => null);
    fijarSondaWebParaPruebas(async () => respuesta);
    fijarSondasDominioParaPruebas({
      dns: async (domain) => ({ domain, status: 'ok', resolvedIps: [], expectedIp: '203.0.113.10', message: '' }),
      tls: async () => ({ estado: 'ok', detalle: '', motivo: null, caduca: null }),
      tlsActivo: () => true,
    });
    const ws = createWorkspaceRow('Panadería', {});
    const p = createProject('Web', 'web-panaderia', null, ws.id);
    const s = createService(p.id, 'web', 'web', 'image', { image: 'nginx:1.27.0', port: 80, domains: [WEB] });
    updateDeployment(createDeployment(s.id, 'manual').id, { status: 'success', finished_at: Date.now() });
    servicio = s.id;
    await vigilarDominiosTick(ahora);
  });
  afterAll(() => {
    fijarSondaWebParaPruebas(null);
    fijarSondasDominioParaPruebas(null);
    fijarLectorDiscoParaPruebas(null);
    closeDb();
  });

  it('una web que nunca ha respondido bien no avisa', async () => {
    await mirar(MAL);
    await mirar(MAL);
    expect(fila()).toMatchObject({ web: 'mal', web_fails: 2 });
    expect(await avisos()).toEqual([]);
  });

  it('una que funcionaba avisa al segundo fallo seguido y el aviso se cierra al volver', async () => {
    await mirar({ estado: 'ok', detalle: '' });
    await mirar(MAL);
    expect(await avisos()).toEqual([]);
    // Sin poder preguntar no cambia nada.
    await mirar({ estado: 'desconocido', detalle: '' });
    expect(fila()).toMatchObject({ web: 'mal', web_fails: 1 });
    await mirar(MAL);
    const [a] = await avisos();
    expect(a).toMatchObject({ id: `dominio:${WEB}:web`, gravedad: 'urgente', titulo: `La web ${WEB} no responde` });
    expect(a.detalle).toContain('error 502');
    await mirar({ estado: 'ok', detalle: '' });
    expect(await avisos()).toEqual([]);
  });

  it('si vuelve a caer, avisa otra vez: no espera una hora ni cuenta que una persona cerrara la alerta', async () => {
    const pasada = async () => sincronizarAlertas(await listarPendientes({ ahora }));
    const cae = async () => {
      await mirar(MAL);
      await mirar(MAL);
      return pasada();
    };
    const vuelve = async () => {
      await mirar({ estado: 'ok', detalle: '' });
      return pasada();
    };
    expect(await cae()).toEqual({ abiertas: 1, cerradas: 0 });
    expect(await vuelve()).toEqual({ abiertas: 0, cerradas: 1 });
    expect(await cae()).toEqual({ abiertas: 1, cerradas: 0 });

    // La cierra una persona: mientras siga caída no se repite, y al volver a caer es otra.
    for (const a of listAlerts({ openOnly: true })) resolveAlert(a.id);
    expect(await pasada()).toEqual({ abiertas: 0, cerradas: 0 });
    await vuelve();
    expect(await cae()).toEqual({ abiertas: 1, cerradas: 0 });
    await vuelve();
  });

  it('un servicio detenido a mano no avisa', async () => {
    await mirar(MAL);
    await mirar(MAL);
    expect(await avisos()).toHaveLength(1);
    setServiceStopped(servicio, true);
    expect(getService(servicio)?.stopped_at).toBeTruthy();
    expect(await avisos()).toEqual([]);
  });
});
