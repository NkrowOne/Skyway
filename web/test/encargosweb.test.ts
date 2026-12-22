import { describe, expect, it } from 'vitest';
import { FichaEncargo, detalleEvento, faltaParaPublicar, puedeAprobar, tituloEvento } from '../src/encargosweb';

const COMMIT = 'a'.repeat(40);
const ficha = (cambios: Partial<FichaEncargo> = {}): FichaEncargo => ({
  id: 'enc_1',
  titulo: 'Web PRUEBA',
  tipo: 'web',
  rasgos: [],
  etapa: 'cliente',
  bloqueo: null,
  equipo: null,
  reservadoHasta: null,
  repositorio: 'NkrowOne/prueba',
  commit: COMMIT,
  urlPrueba: 'https://prueba.test',
  controlesExigidos: ['pruebas', 'diseno', 'calidad'],
  creado: 1,
  actualizado: 1,
  entregado: null,
  pasos: ['publicacion', 'construccion'],
  controlesPendientes: [],
  controles: [],
  conformidad: false,
  aprobacion: false,
  publicable: false,
  minutos: { agente: 0, persona: 0 },
  devoluciones: 0,
  eventos: [],
  ...cambios,
});

describe('aprobar la publicación', () => {
  it('solo con la versión en manos del cliente o por publicar, sin bloqueo y sin aprobar', () => {
    expect(puedeAprobar(ficha())).toBe(true);
    expect(puedeAprobar(ficha({ etapa: 'publicacion' }))).toBe(true);
    for (const no of [{ etapa: 'revision' }, { etapa: 'entregado' }, { bloqueo: 'Motivo' }, { aprobacion: true }, { commit: null }] as const) {
      expect(puedeAprobar(ficha(no))).toBe(false);
    }
  });
  it('dice qué falta', () => {
    expect(faltaParaPublicar(ficha())).toBe('Faltan la conformidad del cliente y la aprobación de Nubimio.');
    expect(faltaParaPublicar(ficha({ controlesPendientes: ['legal'], conformidad: true, aprobacion: true }))).toBe('Faltan controles (Legal).');
    expect(faltaParaPublicar(ficha({ controlesPendientes: ['diseno', 'legal'] }))).toBe('Faltan controles (Diseño, Legal), la conformidad del cliente y la aprobación de Nubimio.');
    expect(faltaParaPublicar(ficha({ conformidad: true }))).toBe('Falta la aprobación de Nubimio.');
    expect(faltaParaPublicar(ficha({ conformidad: true, aprobacion: true, publicable: true }))).toBe('La versión puede publicarse.');
    expect(faltaParaPublicar(ficha({ bloqueo: 'Motivo' }))).toBe('El encargo está bloqueado.');
    expect(faltaParaPublicar(ficha({ etapa: 'construccion' }))).toBe('');
  });
});

describe('historial', () => {
  it('sin códigos internos', () => {
    expect(tituloEvento({ tipo: 'etapa', etapa: 'cliente' })).toBe('Etapa: Revisión del cliente');
    expect(tituloEvento({ tipo: 'otro', etapa: 'cliente' })).toBe('Cambio en el encargo');
    expect(detalleEvento({ tipo: 'aprobacion', detalle: COMMIT })).toBe('Versión aaaaaaa');
    expect(detalleEvento({ tipo: 'control_fallido', detalle: 'diseno: El menú tapa el título' })).toBe('Diseño: El menú tapa el título');
    expect(detalleEvento({ tipo: 'rasgos', detalle: 'ia, pagos' })).toBe('Inteligencia artificial, Pagos');
    expect(detalleEvento({ tipo: 'creado', detalle: null })).toBe('');
  });
});
