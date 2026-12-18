import { describe, expect, it } from 'vitest';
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
