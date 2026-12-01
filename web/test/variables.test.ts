import { describe, expect, it } from 'vitest';
import { formatEnvLine, parseEnvText, parseEnvValue, upperKey } from '../src/components/tabs/VariablesTab';

describe('upperKey', () => {
  it('pasa a mayúsculas los nombres nuevos', () => {
    expect(upperKey('database_url', new Set())).toBe('DATABASE_URL');
    expect(upperKey('next.public-api', new Set())).toBe('NEXT.PUBLIC-API');
    expect(upperKey('PORT', new Set())).toBe('PORT');
  });

  it('respeta los nombres que ya existen con minúsculas', () => {
    const keepCase = new Set(['http_proxy']);
    expect(upperKey('http_proxy', keepCase)).toBe('http_proxy');
    expect(upperKey('no_proxy', keepCase)).toBe('NO_PROXY');
  });

  it('en un .env pegado solo cambia lo anterior al primer «=»: los valores no se tocan', () => {
    const keepCase = new Set(['legacy_key']);
    const vars = parseEnvText('api_key=abc_Def\nlegacy_key=x=y\nexport token="Hola Mundo"').map((v) => ({
      key: upperKey(v.key, keepCase),
      value: v.value,
    }));
    expect(vars).toEqual([
      { key: 'API_KEY', value: 'abc_Def' },
      { key: 'legacy_key', value: 'x=y' },
      { key: 'TOKEN', value: 'Hola Mundo' },
    ]);
  });
});

/*
 * Lectura de un .env pegado (reglas de docker compose: comillas que envuelven
 * el valor, comentarios tras « #», `export`) y vuelta: lo que escribe la vista
 * .env o «Copiar .env» tiene que leerse igual al pegarlo de nuevo.
 */
describe('parseEnvText: .env reales', () => {
  it('lee comillas, comentarios, export y espacios como docker compose', () => {
    const text = [
      '# Comentario',
      'export DATABASE_URL=postgres://u:p@h:5432/db?sslmode=require',
      'API_KEY="abc def"',
      "SINGLE='x y'",
      'WITH_COMMENT=valor # nota',
      'QUOTED_COMMENT="a #b" # nota',
      'SPACED = hola ',
      '',
      'EMPTY=',
      'URL=https://x.com/#/ruta',
      'A=1 B=2',
      'CMD="run --opt X=1"',
      'Windows=1\r',
    ].join('\n');
    expect(parseEnvText(text)).toEqual([
      { key: 'DATABASE_URL', value: 'postgres://u:p@h:5432/db?sslmode=require' },
      { key: 'API_KEY', value: 'abc def' },
      { key: 'SINGLE', value: 'x y' },
      { key: 'WITH_COMMENT', value: 'valor' },
      { key: 'QUOTED_COMMENT', value: 'a #b' },
      { key: 'SPACED', value: 'hola' },
      { key: 'EMPTY', value: '' },
      { key: 'URL', value: 'https://x.com/#/ruta' },
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
      { key: 'CMD', value: 'run --opt X=1' },
      { key: 'Windows', value: '1' },
    ]);
  });
});

describe('formatEnvLine ↔ parseEnvValue / parseEnvText', () => {
  const valores = ['', 'abc', ' lead', 'trail ', '"q"', "'s'", '"a" #b', 'p #1', '--opt X=1', 'x" Y=1', "it's", '#hash', 'a=b=c', '${{pg.DATABASE_URL}}', '"', "'", '"abc', 'a\'b"c', '   '];
  for (const v of valores) {
    it(`vista .env conserva ${JSON.stringify(v)}`, () => {
      expect(parseEnvValue(formatEnvLine('K', v).slice(2))).toBe(v);
    });
    it(`pegar conserva ${JSON.stringify(v)}`, () => {
      const text = ['A=1', formatEnvLine('K', v), 'Z=2'].join('\n');
      expect(parseEnvText(text)).toEqual([{ key: 'A', value: '1' }, { key: 'K', value: v }, { key: 'Z', value: '2' }]);
    });
  }
});
