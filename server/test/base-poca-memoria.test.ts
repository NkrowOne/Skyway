import { describe, expect, it } from 'vitest';
import { comandoDeBase, getTemplate, MUY_POCA_MEMORIA_MB, POCA_MEMORIA_MB } from '../src/templates';

describe('arranque de una base con poca memoria', () => {
  const mysql = getTemplate('mysql')!;
  it('MySQL con límite pequeño arranca sin performance_schema', () => {
    expect(comandoDeBase(mysql, MUY_POCA_MEMORIA_MB + 1)).toEqual(['mysqld', '--performance-schema=OFF']);
    expect(comandoDeBase(mysql, POCA_MEMORIA_MB)).toEqual(['mysqld', '--performance-schema=OFF']);
  });
  it('MySQL con hasta 512 MB, además, reduce sus memorias', () => {
    expect(comandoDeBase(mysql, MUY_POCA_MEMORIA_MB)).toEqual([
      'mysqld',
      '--performance-schema=OFF',
      '--loose-mysqlx=OFF',
      '--innodb-buffer-pool-size=64M',
      '--innodb-log-buffer-size=8M',
      '--table-open-cache=400',
      '--table-definition-cache=400',
      '--max-connections=60',
    ]);
    // El búfer es un octavo del límite, con un mínimo de 32 MB.
    expect(comandoDeBase(mysql, 384)).toContain('--innodb-buffer-pool-size=48M');
    expect(comandoDeBase(mysql, 128)).toContain('--innodb-buffer-pool-size=32M');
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
