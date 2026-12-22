import { describe, expect, it } from 'vitest';
import { nifEspanolValido, normalizarNif } from '../src/nif';

describe('NIF español', () => {
  it('admite DNI, NIE y CIF con su control, con o sin separadores', () => {
    for (const n of ['12345678Z', '12.345.678-z', 'X1234567L', 'Y1234567X', 'B12345674', 'A58818501', 'P2800000H', 'Q2826000H', 'ES12345678Z']) {
      expect(nifEspanolValido(n), n).toBe(true);
    }
  });
  it('rechaza el control equivocado y lo que no es un NIF', () => {
    for (const n of ['12345678A', 'X1234567A', 'B12345670', 'P2800000A', '', 'hola', '1234']) {
      expect(nifEspanolValido(n), n).toBe(false);
    }
  });
  it('normaliza', () => {
    expect(normalizarNif(' es-12.345.678 z ')).toBe('12345678Z');
  });
});
