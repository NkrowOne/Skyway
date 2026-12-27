import { describe, expect, it } from 'vitest';
import { comandoDeBase, getTemplate, POCA_MEMORIA_MB } from '../src/templates';

describe('arranque de una base con poca memoria', () => {
  const mysql = getTemplate('mysql')!;
  it('MySQL con límite pequeño arranca sin performance_schema', () => {
    expect(comandoDeBase(mysql, 512)).toEqual(['mysqld', '--performance-schema=OFF']);
    expect(comandoDeBase(mysql, POCA_MEMORIA_MB)).toEqual(['mysqld', '--performance-schema=OFF']);
  });
  it('sin límite o con uno amplio se queda como la imagen', () => {
    expect(comandoDeBase(mysql, null)).toBeNull();
    expect(comandoDeBase(mysql, 2048)).toBeNull();
  });
  it('las demás bases conservan su comando', () => {
    expect(comandoDeBase(getTemplate('postgres')!, 256)).toBeNull();
    expect(comandoDeBase(getTemplate('redis')!, 256)).toEqual(getTemplate('redis')!.cmd);
  });
});
