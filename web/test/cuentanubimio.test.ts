import { describe, expect, it } from 'vitest';
import {
  RUTA_SALTO_CORREO,
  RUTA_SALTO_PANEL,
  destinoTrasAcceder,
  estadoDePanel,
  estadoParaAcceder,
  fraseDeAcceso,
  urlDeCorreo,
  urlDePanel,
} from '../src/cuentanubimio';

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

describe('cuenta Nubimio: seguir hacia el panel de Nubimio tras acceder', () => {
  const ESTADO = 'estado-del-panel-0123456789';

  it('quien llegó sin sesión conserva su estado y vuelve a la misma página', () => {
    const state = estadoParaAcceder(RUTA_SALTO_PANEL, `?estado=${ESTADO}`);
    expect(state).toEqual({ seguir: RUTA_SALTO_PANEL, estado: ESTADO });
    expect(destinoTrasAcceder(state)).toBe(`${RUTA_SALTO_PANEL}?estado=${ESTADO}`);
    expect(fraseDeAcceso(state)).toBe('Accede para continuar al panel de Nubimio.');
    expect(fraseDeAcceso(undefined)).toBe('Una sola cuenta para Skyway y para el correo.');
  });

  it('sin un estado con la forma esperada no hay adónde seguir', () => {
    for (const search of ['', '?estado=', '?estado=corto', '?estado=con%20espacios%200123456789', `?estado=${'a'.repeat(129)}`, '?otro=1']) {
      expect(estadoDePanel(search)).toBeNull();
      expect(estadoParaAcceder(RUTA_SALTO_PANEL, search)).toBeUndefined();
    }
    expect(estadoParaAcceder(RUTA_SALTO_PANEL)).toBeUndefined();
  });

  it('el estado no sirve para llevar a otra página ni para añadir parámetros', () => {
    for (const estado of ['x&ticket=robado-0123456789', '../../settings-0123456789', 'https://otro.example/0123456789', '', 7, null, undefined]) {
      expect(destinoTrasAcceder({ seguir: RUTA_SALTO_PANEL, estado })).toBe('/');
    }
    expect(destinoTrasAcceder({ seguir: `${RUTA_SALTO_PANEL}?estado=${ESTADO}` })).toBe('/');
    expect(destinoTrasAcceder({ seguir: '/settings', estado: ESTADO })).toBe('/');
  });

  it('la ruta es la que enlaza la web pública desde su panel', () => {
    expect(RUTA_SALTO_PANEL).toBe('/cuenta/panel');
    expect(urlDePanel('https://nubimio.test/panel/acceso?ticket=abc&estado=def')).toBe('https://nubimio.test/panel/acceso?ticket=abc&estado=def');
    expect(urlDePanel('javascript:alert(1)')).toBeNull();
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
