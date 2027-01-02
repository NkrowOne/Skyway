import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { BloquePendiente } from '../src/components/pendientes/BloquePendiente';
import type { RespuestaPendientes } from '../src/components/pendientes/tipos';
import { GRUPOS, textoTotales } from '../src/components/pendientes/tipos';

describe('textoTotales', () => {
  it('concuerda en número y calla lo que está a cero', () => {
    expect(textoTotales({ urgente: 1, atencion: 1, info: 4, total: 6 })).toEqual({ urgentes: '1 urgente', atencion: '1 requiere atención' });
    expect(textoTotales({ urgente: 3, atencion: 12, info: 0, total: 15 })).toEqual({ urgentes: '3 urgentes', atencion: '12 requieren atención' });
    // Lo informativo (la puesta en marcha) no es trabajo de hoy: no sale en la cabecera.
    expect(textoTotales({ urgente: 0, atencion: 0, info: 7, total: 7 })).toEqual({ urgentes: null, atencion: null });
  });
});

describe('GRUPOS', () => {
  it('pone el dinero primero y deja la puesta en marcha fuera, que va en su propia lista', () => {
    const claves = GRUPOS.map((g) => g.clave);
    expect(claves[0]).toBe('cobros');
    expect(claves).toEqual(['cobros', 'servicios', 'ventas', 'facturacion', 'correo', 'ia', 'plataforma']);
    expect(claves).not.toContain('puesta_en_marcha');
    expect(new Set(GRUPOS.map((g) => g.nombre)).size).toBe(GRUPOS.length);
  });
});


describe('BloquePendiente: el estado vacío exige una revisión completa', () => {
  function pintar(flags: Partial<Pick<RespuestaPendientes, 'hayMas' | 'incompleta'>>): string {
    const client = new QueryClient();
    client.setQueryData(['pendientes', 'vivos'], {
      pendientes: [], totales: { urgente: 0, atencion: 0, info: 0, total: 0 }, omitidos: 0, generadoEn: 1, ...flags,
    });
    // El componente usa sus consultas reales con datos ya en caché, sin red ni navegador.
    const aviso = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      return renderToStaticMarkup(h(QueryClientProvider, { client }, h(MemoryRouter, null, h(BloquePendiente))));
    } finally { aviso.mockRestore(); client.clear(); }
  }

  it('solo afirma «Sin pendientes» con datos completos, también para el formato anterior', () => {
    expect(pintar({ hayMas: false, incompleta: false })).toContain('Sin pendientes');
    expect(pintar({})).toContain('Sin pendientes');
  });

  it('no afirma que todo esté resuelto si hay más datos por comprobar, aunque no vea filas', () => {
    const html = pintar({ hayMas: true, incompleta: false });
    expect(html).not.toContain('Sin pendientes');
    expect(html).toContain('Lista parcial: puede haber más asuntos por revisar.');
  });

  it('no afirma que todo esté resuelto ante una lectura fallida', () => {
    const html = pintar({ hayMas: false, incompleta: true });
    expect(html).not.toContain('Sin pendientes');
    expect(html).toContain('No se ha podido revisar todo');
  });

  it('con las dos cosas a la vez, muestra un solo aviso', () => {
    const html = pintar({ hayMas: true, incompleta: true });
    expect(html).toContain('No se ha podido revisar todo');
    expect(html).not.toContain('Lista parcial');
  });
});
