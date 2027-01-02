import { describe, expect, it } from 'vitest';
import { estadoDeLista, estadoDeWeb, fechaAmable, slugDe, urlDe } from '../src/hosting/estado';

describe('estado de una web, dicho sin tecnicismos', () => {
  it('en marcha y sin nada pendiente: en línea, sin aviso', () => {
    expect(estadoDeWeb({ state: 'running', ultimo: 'success', publicada: true, pendiente: false })).toEqual({
      estado: { texto: 'En línea', tono: 'ok' },
      aviso: null,
    });
  });

  it('mientras se publica, la web que ya estaba en línea sigue en línea', () => {
    const r = estadoDeWeb({ state: 'running', ultimo: 'building', publicada: true });
    expect(r.estado.texto).toBe('En línea');
    expect(r.aviso).toBe('publicando');
    expect(estadoDeWeb({ state: 'not_created', ultimo: 'queued', publicada: false }).estado.texto).toBe('Publicando…');
  });

  it('cambios hechos con credenciales: se están publicando solos', () => {
    expect(estadoDeWeb({ state: 'running', ultimo: 'success', publicada: true, programada: true }).aviso).toBe('publicando');
  });

  it('una publicación que falla no quita de en línea la versión anterior', () => {
    const r = estadoDeWeb({ state: 'running', ultimo: 'failed', publicada: true, pendiente: true });
    expect(r.estado.texto).toBe('En línea');
    expect(r.aviso).toBe('fallo');
  });

  it('la primera publicación falla: no publicada', () => {
    const r = estadoDeWeb({ state: 'not_created', ultimo: 'failed', publicada: false, pendiente: true });
    expect(r.estado).toEqual({ texto: 'No publicada', tono: 'mal' });
    expect(r.aviso).toBe('fallo');
  });

  it('cambios sin publicar y web en pausa', () => {
    expect(estadoDeWeb({ state: 'running', ultimo: 'success', publicada: true, pendiente: true }).aviso).toBe('cambios');
    expect(estadoDeWeb({ state: 'exited', ultimo: 'success', publicada: true, pendiente: false })).toEqual({
      estado: { texto: 'En pausa', tono: 'neutro' },
      aviso: 'pausa',
    });
    expect(estadoDeWeb({ state: 'not_created', ultimo: null, publicada: false }).estado.texto).toBe('Sin publicar');
  });

  it('parada a propósito es gris; interrumpida sola, roja', () => {
    const web = { state: 'exited' as const, ultimo: 'success' as const, publicada: true, pendiente: false };
    expect(estadoDeWeb({ ...web, exitCode: 137, stoppedAt: 1 }).estado).toEqual({ texto: 'En pausa', tono: 'neutro' });
    expect(estadoDeWeb({ ...web, exitCode: 0 }).estado.texto).toBe('En pausa');
    expect(estadoDeWeb({ ...web, exitCode: 1 })).toEqual({ estado: { texto: 'Con incidencia', tono: 'mal' }, aviso: 'caida' });
    const tarjeta = { state: 'exited' as const, lastDeploy: { status: 'success' as const } };
    expect(estadoDeLista({ ...tarjeta, exitCode: 1 }).texto).toBe('Con incidencia');
    expect(estadoDeLista({ ...tarjeta, exitCode: 1, stoppedAt: 1 }).texto).toBe('En pausa');
  });

  it('en la lista, con lo que trae cada tarjeta', () => {
    expect(estadoDeLista({ state: 'running', lastDeploy: { status: 'failed' } }).texto).toBe('En línea');
    expect(estadoDeLista({ state: 'not_created', lastDeploy: { status: 'deploying' } }).texto).toBe('Publicando…');
    expect(estadoDeLista({ state: 'not_created', lastDeploy: { status: 'failed' } }).texto).toBe('No publicada');
    expect(estadoDeLista({ state: 'not_created', lastDeploy: null }).texto).toBe('Sin publicar');
    expect(estadoDeLista({ state: 'exited', lastDeploy: { status: 'success' } }).texto).toBe('En pausa');
  });
});

describe('dirección y fechas', () => {
  it('el nombre de la web pasa a su dirección igual que en el servidor', () => {
    expect(slugDe('Floristería Luna')).toBe('floristeria-luna');
    expect(slugDe('  ¡Mi Web 2.0!  ')).toBe('mi-web-2-0');
    expect(slugDe('---')).toBe('');
  });

  it('https solo si el servidor lo tiene', () => {
    expect(urlDe('web.example.com', true)).toBe('https://web.example.com');
    expect(urlDe('web.example.com', false)).toBe('http://web.example.com');
  });

  it('las fechas se dicen como se dirían en voz alta', () => {
    const ahora = new Date(2026, 2, 12, 18, 0).getTime();
    expect(fechaAmable(new Date(2026, 2, 12, 10, 32).getTime(), ahora)).toMatch(/^hoy a las 10:32$/);
    expect(fechaAmable(new Date(2026, 2, 11, 18, 5).getTime(), ahora)).toMatch(/^ayer a las 18:05$/);
    expect(fechaAmable(new Date(2026, 1, 3, 9, 0).getTime(), ahora)).toMatch(/^3 de febrero a las 9:00$/);
  });
});
