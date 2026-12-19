import { describe, expect, it } from 'vitest';
import { RUTA_SALTO_CORREO, fraseDeAcceso } from '../src/cuentanubimio';
import {
  NOMBRE_FICHERO_CODIGOS,
  codigoCompleto,
  contenidoFicheroCodigos,
  normalizarCodigo,
  quedanPocos,
} from '../src/recuperacion';

describe('cuenta Nubimio: la frase de la pantalla de acceso', () => {
  it('quien llega desde el correo ve que continúa allí; el resto, que es una sola cuenta', () => {
    expect(fraseDeAcceso({ seguir: RUTA_SALTO_CORREO })).toBe('Accede para continuar al correo.');
    expect(fraseDeAcceso(undefined)).toBe('Una sola cuenta para Skyway y para el correo.');
    expect(fraseDeAcceso({ seguir: '/settings' })).toBe('Una sola cuenta para Skyway y para el correo.');
  });
});

describe('códigos de recuperación: lo que se teclea', () => {
  it('admite el código con o sin guiones, con espacios y en minúsculas', () => {
    for (const entrada of ['ABCD-EFGH-2345-6789', 'abcdefgh23456789', ' abcd efgh 2345 6789 ', 'ABCD–EFGH—2345-6789']) {
      expect(normalizarCodigo(entrada)).toBe('ABCD-EFGH-2345-6789');
      expect(codigoCompleto(entrada)).toBe(true);
    }
  });

  it('un código incompleto o demasiado largo no se da por bueno', () => {
    for (const entrada of ['', 'ABCD-EFGH', 'ABCD-EFGH-2345-678', 'ABCD-EFGH-2345-67890', '----']) {
      expect(codigoCompleto(entrada)).toBe(false);
    }
    expect(normalizarCodigo('abcd-ef')).toBe('ABCDEF');
  });
});

describe('códigos de recuperación: el fichero que se descarga', () => {
  it('una cabecera y un código por línea', () => {
    const codigos = ['AAAA-BBBB-CCCC-DDDD', 'EEEE-FFFF-GGGG-HHHH'];
    const lineas = contenidoFicheroCodigos(codigos, '19 dic 2026').split('\n');
    expect(lineas[0]).toContain('cuenta Nubimio');
    expect(lineas[0]).toContain('19 dic 2026');
    expect(lineas.filter((l) => /^[A-Z]{4}(-[A-Z]{4}){3}$/.test(l))).toEqual(codigos);
    expect(NOMBRE_FICHERO_CODIGOS).toBe('codigos-recuperacion-nubimio.txt');
  });

  it('avisa con 2 o menos', () => {
    expect(quedanPocos(3)).toBe(false);
    expect(quedanPocos(2)).toBe(true);
    expect(quedanPocos(0)).toBe(true);
  });
});
