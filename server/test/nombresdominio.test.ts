/** Nombres de dominio para el negocio (`nombresdominio.ts`): sin red ni base de datos. */
import { describe, expect, it } from 'vitest';
import { candidatosDominio, elegirOpciones, normalizarDominio } from '../src/nombresdominio';
import type { Disponibilidad } from '../src/registrador';

const libre = (dominio: string, precioCents: number, premium = false): Disponibilidad => ({
  dominio,
  libre: true,
  precioCents,
  registrador: dominio.endsWith('.es') ? 'dondominio' : 'cloudflare',
  premium,
});

describe('normalizarDominio', () => {
  it('limpia lo que escribe una persona', () => {
    expect(normalizarDominio('www.Panadería Ruiz.es')).toBe('panaderiaruiz.es');
    expect(normalizarDominio('https://www.Ñandú-Sur.com/inicio')).toBe('nandu-sur.com');
    expect(normalizarDominio('  CAFE_LUNA.COM. ')).toBe('cafeluna.com');
  });

  it('solo .es y .com, y etiquetas válidas', () => {
    expect(normalizarDominio('panaderia.net')).toBeNull();
    expect(normalizarDominio('panaderia')).toBeNull();
    expect(normalizarDominio('ab.es')).toBeNull();
    expect(normalizarDominio('-pan.es')).toBeNull();
    expect(normalizarDominio('pan--sur.es')).toBeNull();
    expect(normalizarDominio(`${'a'.repeat(64)}.es`)).toBeNull();
  });
});

describe('candidatosDominio', () => {
  it('nombre corto primero, con guiones y con el municipio; .es y .com', () => {
    expect(candidatosDominio('Panadería Ruiz S.L.', 'Sevilla')).toEqual([
      'panaderiaruiz.es',
      'panaderiaruiz.com',
      'panaderia-ruiz.es',
      'panaderia-ruiz.com',
      'panaderiaruizsevilla.es',
      'panaderiaruizsevilla.com',
      'panaderiaruiz-sevilla.es',
      'panaderiaruiz-sevilla.com',
    ]);
  });

  it('quita palabras vacías y el genérico si queda nombre propio', () => {
    const c = candidatosDominio('Bar de la Plaza', null);
    expect(c[0]).toBe('plaza.es');
    expect(c).toContain('barplaza.es');
    // «Bar Pi» se queda con «bar»: «pi» solo es demasiado corto.
    expect(candidatosDominio('Bar Pi')[0]).toBe('barpi.es');
    expect(candidatosDominio('Café & Té, S.A.U.')[0]).toBe('cafete.es');
  });

  it('de un nombre muy largo, también sus primeras palabras', () => {
    const c = candidatosDominio('PRUEBA Panadería y Pastelería Artesanal Hermanos Fernández de Villavicencio y Sucesores', 'Jerez');
    expect(c).toEqual(['pruebapanaderiapasteleria.es', 'pruebapanaderiapasteleria.com', 'pruebapanaderia.es', 'pruebapanaderia.com']);
  });

  it('nada de dominios no válidos ni repetidos', () => {
    const c = candidatosDominio('A', 'B');
    expect(c.every((d) => /^[a-z0-9-]{3,63}\.(es|com)$/.test(d))).toBe(true);
    expect(new Set(c).size).toBe(c.length);
  });
});

describe('elegirOpciones', () => {
  it('hasta 3 .es y 3 .com dentro del tope, en orden', () => {
    const d = [
      libre('uno.es', 695), libre('uno.com', 815), libre('dos.es', 695), libre('dos.com', 815),
      libre('tres.es', 695), libre('tres.com', 815), libre('cuatro.es', 695), libre('cuatro.com', 815),
      { dominio: 'ocupado.es', libre: false, precioCents: null, registrador: null, premium: false },
    ];
    const o = elegirOpciones(d, 1500);
    expect(o.map((x) => x.dominio)).toEqual(['uno.es', 'uno.com', 'dos.es', 'dos.com', 'tres.es', 'tres.com']);
    expect(o.every((x) => x.sobrecosteCents === 0)).toBe(true);
  });

  it('una sola opción cara, solo si es más corta, con el sobrecoste al euro', () => {
    const d = [libre('panaderiaruiz.es', 695), libre('pan.com', 4520, true), libre('ruiz.com', 2010), libre('panaderiaruiz.com', 1600)];
    const o = elegirOpciones(d, 1500);
    expect(o).toEqual([
      { dominio: 'panaderiaruiz.es', precioCents: 695, sobrecosteCents: 0, extension: 'es' },
      { dominio: 'pan.com', precioCents: 4520, sobrecosteCents: 3100, extension: 'com' },
    ]);
  });

  it('la cara no entra si no es más corta que la mejor normal', () => {
    const o = elegirOpciones([libre('pan.es', 695), libre('panes.com', 3000)], 1500);
    expect(o.map((x) => x.dominio)).toEqual(['pan.es']);
  });
});
