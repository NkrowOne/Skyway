/**
 * Tras un reinicio, Skyway enciende lo que Docker no ha vuelto a encender, y
 * Traefik nunca se queda parado (`trasreinicio.ts`). El 23-12-2026 faltó solo
 * Traefik y no respondió ninguna web durante más de dos horas. Con Docker de
 * verdad lo prueba `scripts/reinicio/prueba-real.sh`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Falso {
  estado: string;
  fin?: string;
  inicio?: string;
  politica?: string;
  etiquetas?: Record<string, string>;
  /** Si está, encenderlo falla con este texto. */
  error?: string;
}
const docker = vi.hoisted(() => ({ hay: new Map<string, Falso>(), arrancados: [] as string[], responde: true }));

vi.mock('../src/docker/client', () => {
  const no = (nombre: string) => Object.assign(new Error(`No such container: ${nombre}`), { statusCode: 404 });
  const cliente = {
    getContainer: (nombre: string) => ({
      inspect: async () => {
        const c = docker.hay.get(nombre);
        if (!c) throw no(nombre);
        return {
          Created: '2026-12-01T00:00:00Z',
          State: { Status: c.estado, Running: c.estado === 'running', FinishedAt: c.fin ?? '0001-01-01T00:00:00Z', StartedAt: c.inicio ?? c.fin, ExitCode: 0 },
          HostConfig: { RestartPolicy: { Name: c.politica ?? 'unless-stopped' } },
        };
      },
      start: async () => {
        const c = docker.hay.get(nombre);
        if (!c) throw no(nombre);
        if (c.error) throw new Error(c.error);
        c.estado = 'running';
        docker.arrancados.push(nombre);
      },
    }),
    listContainers: async () => [...docker.hay].map(([nombre, c]) => ({ Names: [`/${nombre}`], State: c.estado, Labels: c.etiquetas ?? {} })),
  };
  return { docker: cliente, dockerQuery: cliente, dockerAvailable: async () => docker.responde };
});

import { carpetaCopias } from '../src/copiasexternas';
import { closeDb, createProject, createService, initDb, listAlerts, setServiceStopped, setSetting } from '../src/db';
import { marcarEnOtroServidor, quitarEnOtroServidor } from '../src/enotroservidor';
import { ponerEnEspera, quitarEspera } from '../src/espera';
import { MARGEN_TRAEFIK_MS, encenderLoQueFalta, repasarTraefik } from '../src/trasreinicio';

const PARADA = Date.parse('2026-12-23T04:30:02Z');
const a = (segundos: number) => new Date(PARADA + segundos * 1000).toISOString();
const poner = (c: Record<string, Falso>) => {
  for (const [nombre, x] of Object.entries(c)) docker.hay.set(nombre, x);
};
const estadoCopias = (enCurso: object | null) => {
  fs.mkdirSync(carpetaCopias(), { recursive: true });
  fs.writeFileSync(path.join(carpetaCopias(), 'estado.json'), JSON.stringify({ formato: 1, enCurso }));
};
const alertas = () => listAlerts({ limit: 50 }).filter((x) => ['traefik_parado', 'tras_reinicio'].includes(x.type));

beforeAll(() => initDb());
afterAll(() => closeDb());
beforeEach(() => {
  docker.hay.clear();
  docker.arrancados.length = 0;
  docker.responde = true;
  estadoCopias(null);
  poner({ skyway: { estado: 'running', fin: a(0), inicio: a(100) } });
});

describe('tras un reinicio', () => {
  it('enciende lo que se paró a la vez que Skyway, con Traefik primero', async () => {
    poner({
      'mailway-mail': { estado: 'exited', fin: a(95) },
      'skyway-otra': { estado: 'exited', fin: a(-2) },
      'skyway-traefik': { estado: 'exited', fin: a(-1) },
      'skyway-medidor': { estado: 'running', fin: a(0) },
    });
    expect(await encenderLoQueFalta()).toEqual({ encendidos: ['skyway-traefik', 'mailway-mail', 'skyway-otra'], errores: [] });
  });

  it('no toca lo que ya estaba parado, lo que termina porque quiere ni lo de un despliegue', async () => {
    poner({
      'maqueta-origen': { estado: 'exited', fin: a(-8 * 3600) },
      'mailway-trasladado': { estado: 'exited', fin: a(-200) },
      tarea: { estado: 'exited', fin: a(-1), politica: 'no' },
      'tarea-si-falla': { estado: 'exited', fin: a(-1), politica: 'on-failure' },
      'skyway-web--next': { estado: 'exited', fin: a(-1) },
      'skyway-web--prev': { estado: 'exited', fin: a(-1) },
      sonda: { estado: 'exited', fin: a(-1), etiquetas: { 'skyway.probe': 'true' } },
      'nunca-arrancado': { estado: 'created' },
    });
    expect(await encenderLoQueFalta()).toEqual({ encendidos: [], errores: [] });
  });

  it('lo que alguien detiene después de volver Skyway sigue parado', async () => {
    poner({
      'mailway-stalwart': { estado: 'exited', fin: a(100 + 61) },
      'skyway-web': { estado: 'exited', fin: a(100 + 5) },
    });
    expect((await encenderLoQueFalta()).encendidos).toEqual(['skyway-web']);
  });

  it('un servicio que alguien detuvo, o que ya no existe, sigue parado', async () => {
    const p = createProject('Reinicio', 'reinicio');
    const detenido = createService(p.id, 'Detenida', 'detenida', 'image', { image: 'nginx' } as never);
    const normal = createService(p.id, 'Normal', 'normal', 'image', { image: 'nginx' } as never);
    setServiceStopped(detenido.id, true);
    poner({
      'skyway-detenida': { estado: 'exited', fin: a(-1), etiquetas: { 'skyway.service': detenido.id } },
      'skyway-normal': { estado: 'exited', fin: a(-1), etiquetas: { 'skyway.service': normal.id } },
      'skyway-eliminada': { estado: 'exited', fin: a(-1), etiquetas: { 'skyway.service': 'svc_no_existe' } },
    });
    expect((await encenderLoQueFalta()).encendidos).toEqual(['skyway-normal']);
  });

  it('lo que se está trasladando a otro servidor sigue parado, también el correo', async () => {
    const web = createProject('Trasladada', 'trasladada');
    const base = createService(web.id, 'Base', 'base', 'image', { image: 'nginx' } as never);
    const correo = createProject('Mailway', 'mailway');
    const panel = createService(correo.id, 'Panel', 'panel', 'image', { image: 'nginx' } as never);
    setSetting('mailway.serviceId', panel.id);
    const caido = () => {
      docker.hay.clear();
      poner({
        skyway: { estado: 'running', fin: a(0) },
        'mailway-mail': { estado: 'exited', fin: a(-20) },
        'skyway-otra': { estado: 'exited', fin: a(-1) },
        'skyway-trasladada-base': { estado: 'exited', fin: a(-20), etiquetas: { 'skyway.service': base.id } },
      });
    };
    const marca = { servidor: '203.0.113.9', desde: PARADA, enMarcha: [] };
    caido();
    marcarEnOtroServidor(web.id, marca);
    marcarEnOtroServidor(correo.id, marca);
    expect((await encenderLoQueFalta()).encendidos).toEqual(['skyway-otra']);
    caido();
    quitarEnOtroServidor(web.id);
    quitarEnOtroServidor(correo.id);
    expect((await encenderLoQueFalta()).encendidos).toEqual(['mailway-mail', 'skyway-otra', 'skyway-trasladada-base']);
    setSetting('mailway.serviceId', null);
  });

  it('tras una actualización (contenedor nuevo) no enciende nada', async () => {
    poner({ skyway: { estado: 'running' }, 'skyway-otra': { estado: 'exited', fin: a(-1) } });
    expect((await encenderLoQueFalta()).encendidos).toEqual([]);
  });

  it('con una restauración no toca nada; con una copia en marcha, espera; si la cortó el reinicio, enciende', async () => {
    poner({ 'mailway-mail': { estado: 'exited', fin: a(-1) } });
    const uptime = vi.spyOn(os, 'uptime').mockReturnValue(3600);
    const hace = (minutos: number) => new Date(Date.now() - minutos * 60_000).toISOString();
    estadoCopias({ accion: 'restauracion', inicio: hace(90), paso: 'Correo' });
    expect(await encenderLoQueFalta()).toEqual({ encendidos: [], errores: [] });
    estadoCopias({ accion: 'copia', inicio: hace(5), paso: 'Correo' });
    expect(await encenderLoQueFalta()).toEqual({ encendidos: [], errores: [], repetir: true });
    estadoCopias({ accion: 'copia', inicio: hace(90), paso: 'Correo' });
    expect((await encenderLoQueFalta()).encendidos).toEqual(['mailway-mail']);
    uptime.mockRestore();
  });

  it('un servidor en espera no enciende nada, tampoco Traefik', async () => {
    poner({ 'mailway-mail': { estado: 'exited', fin: a(-1) }, 'skyway-traefik': { estado: 'exited', fin: a(-1) } });
    ponerEnEspera('mudanza');
    try {
      expect((await encenderLoQueFalta()).encendidos).toEqual([]);
      expect(await repasarTraefik(PARADA + 3_600_000)).toBe('esperar');
    } finally {
      quitarEspera();
    }
    expect(docker.arrancados).toEqual([]);
  });

  it('si uno no arranca, sigue con los demás y lo dice', async () => {
    poner({
      'skyway-traefik': { estado: 'exited', fin: a(-1), error: 'port is already allocated' },
      'skyway-otra': { estado: 'exited', fin: a(-1) },
    });
    const r = await encenderLoQueFalta();
    expect(r.encendidos).toEqual(['skyway-otra']);
    expect(r.errores).toEqual(['skyway-traefik: port is already allocated']);
  });
});

describe('Traefik, siempre en marcha', () => {
  it('espera un margen, lo enciende y lo deja en el historial', async () => {
    poner({ 'skyway-traefik': { estado: 'exited', fin: a(0) } });
    expect(await repasarTraefik(PARADA + MARGEN_TRAEFIK_MS - 1)).toBe('esperar');
    expect(docker.arrancados).toEqual([]);
    expect(await repasarTraefik(PARADA + 138 * 60_000)).toBe('encendido');
    expect(docker.arrancados).toEqual(['skyway-traefik']);
    const [alerta] = alertas();
    expect(alerta.message).toContain('138 minutos');
    expect(alerta.resolved_at).not.toBeNull();
    expect(await repasarTraefik()).toBe('en marcha');
  });

  it('si no arranca, una sola alerta grave, que se cierra cuando vuelve', async () => {
    const antes = alertas().length;
    poner({ 'skyway-traefik': { estado: 'exited', fin: a(0), error: 'port is already allocated' } });
    expect(await repasarTraefik(PARADA + 60_000)).toBe('no arranca');
    expect(await repasarTraefik(PARADA + 80_000)).toBe('no arranca');
    const abiertas = alertas().filter((x) => !x.resolved_at);
    expect(abiertas).toHaveLength(1);
    expect(abiertas[0].severity).toBe('critical');
    expect(alertas()).toHaveLength(antes + 1);
    poner({ 'skyway-traefik': { estado: 'running', fin: a(0) } });
    expect(await repasarTraefik()).toBe('en marcha');
    expect(alertas().filter((x) => !x.resolved_at)).toHaveLength(0);
  });

  it('durante una restauración, sigue parado', async () => {
    poner({ 'skyway-traefik': { estado: 'exited', fin: a(0) } });
    estadoCopias({ accion: 'restauracion', inicio: new Date().toISOString(), paso: 'Certificados' });
    expect(await repasarTraefik(PARADA + 3_600_000)).toBe('esperar');
  });

  it('sin Traefik, en pausa o con Docker sin responder, no hace nada', async () => {
    expect(await repasarTraefik()).toBe('en marcha');
    poner({ 'skyway-traefik': { estado: 'paused' } });
    expect(await repasarTraefik()).toBe('en marcha');
    docker.responde = false;
    poner({ 'skyway-traefik': { estado: 'exited', fin: a(0) } });
    expect(await repasarTraefik()).toBe('esperar');
    expect(docker.arrancados).toEqual([]);
  });
});
