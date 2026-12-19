import { describe, expect, it } from 'vitest';
import { RUTA_SALTO_CORREO, destinoTrasAcceder, estadoParaAcceder, urlDeCorreo } from '../src/cuentanubimio';

describe('cuenta Nubimio: seguir hacia el correo tras acceder', () => {
  it('quien llegó a abrir el correo sin sesión sigue allí; el resto, al inicio', () => {
    expect(estadoParaAcceder(RUTA_SALTO_CORREO)).toEqual({ seguir: RUTA_SALTO_CORREO });
    expect(estadoParaAcceder('/quotes')).toBeUndefined();
    expect(destinoTrasAcceder(estadoParaAcceder(RUTA_SALTO_CORREO))).toBe(RUTA_SALTO_CORREO);
    expect(destinoTrasAcceder(undefined)).toBe('/');
    expect(destinoTrasAcceder(null)).toBe('/');
  });

  it('no es un «volver a» genérico: cualquier otro destino se ignora', () => {
    for (const seguir of ['/settings', 'https://otro.example', '//otro.example', '/cuenta/mailway/../x', `${RUTA_SALTO_CORREO}?a=1`, 7, {}]) {
      expect(destinoTrasAcceder({ seguir })).toBe('/');
    }
  });

  it('la ruta es la que enlaza Mailway desde su pantalla de acceso', () => {
    expect(RUTA_SALTO_CORREO).toBe('/cuenta/mailway');
  });
});

describe('cuenta Nubimio: la dirección a la que se lleva el navegador', () => {
  it('solo http(s)', () => {
    expect(urlDeCorreo('https://mailway.ejemplo.com/acceso/abc')).toBe('https://mailway.ejemplo.com/acceso/abc');
    expect(urlDeCorreo('http://127.0.0.1:4100/acceso/abc')).toBe('http://127.0.0.1:4100/acceso/abc');
    for (const mala of ['javascript:alert(1)', 'data:text/html,x', '/acceso/abc', '', null, undefined, 3]) {
      expect(urlDeCorreo(mala)).toBeNull();
    }
  });
});
