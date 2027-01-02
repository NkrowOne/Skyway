import { describe, expect, it } from 'vitest';
import { ApiError, reintentarLectura } from '../src/api';
import { rutaDelEnlace } from '../src/precarga';

const enlace = (href: string, mas: { target?: string; download?: boolean } = {}) => ({
  href,
  target: mas.target ?? '',
  hasAttribute: (n: string) => n === 'download' && !!mas.download,
});

describe('adelantar la página de un enlace señalado', () => {
  it('solo la de un enlace que se abre en este panel', () => {
    const o = 'https://panel.test';
    expect(rutaDelEnlace(enlace(`${o}/quotes?orden=-fecha#x`), o)).toBe('/quotes');
    expect(rutaDelEnlace(enlace('https://otra.test/quotes'), o)).toBeNull();
    expect(rutaDelEnlace(enlace(`${o}/quotes`, { target: '_blank' }), o)).toBeNull();
    expect(rutaDelEnlace(enlace(`${o}/a.pdf`, { download: true }), o)).toBeNull();
    expect(rutaDelEnlace(enlace('mailto:a@b.test'), o)).toBeNull();
    expect(rutaDelEnlace(enlace(''), o)).toBeNull();
  });
});

describe('repetir una lectura fallida', () => {
  it('una vez si no ha llegado o falla el servidor; nunca con un 4xx', () => {
    expect(reintentarLectura(0, new Error('sin conexión'))).toBe(true);
    expect(reintentarLectura(0, new ApiError(503, 'x'))).toBe(true);
    expect(reintentarLectura(1, new ApiError(503, 'x'))).toBe(false);
    for (const estado of [400, 403, 404, 429]) expect(reintentarLectura(0, new ApiError(estado, 'x'))).toBe(false);
  });
});
