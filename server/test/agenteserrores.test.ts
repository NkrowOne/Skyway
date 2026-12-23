/** Los errores de una aplicación, sin una sola palabra de su registro (`agenteserrores.ts`). */
import { describe, expect, it } from 'vitest';
import { erroresDelRegistro } from '../src/agenteserrores';

const registro = (texto: string) => texto.split('\n').map((line, i) => ({ cursor: `2026-12-23T10:00:${String(i).padStart(2, '0')}Z`, line }));

describe('qué dice de cada error', () => {
  it('la clase, el código y dónde ha ocurrido, contando los repetidos', () => {
    const uno = [
      'TypeError: Cannot read properties of undefined, cliente Ana García ana@cliente.test',
      '    at leerCliente (/app/dist/server/chunks/clientes_BX2.mjs:120:15)',
      '    at async file:///app/dist/server/entry.mjs:44:7',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
    ].join('\n');
    const errores = erroresDelRegistro(registro([uno, 'GET /clientes 200', uno, '[almacen] No se ha podido leer (ECONNREFUSED)'].join('\n')));
    expect(errores).toEqual([
      { modulo: 'almacen', clase: null, codigo: 'ECONNREFUSED', lugares: [], veces: 1, primera: '2026-12-23T10:00:09Z', ultima: '2026-12-23T10:00:09Z' },
      {
        modulo: null,
        clase: 'TypeError',
        codigo: null,
        lugares: ['dist/server/chunks/clientes_BX2.mjs:120', 'dist/server/entry.mjs:44', 'node:internal/process/task_queues:105'],
        veces: 2,
        primera: '2026-12-23T10:00:00Z',
        ultima: '2026-12-23T10:00:05Z',
      },
    ]);
  });

  it('el código que va debajo de la pila, y la línea con colores y hora de Astro', () => {
    const [e] = erroresDelRegistro(registro("\u001b[2m10:21:03\u001b[22m \u001b[31m[ERROR]\u001b[39m DatabaseError: secreto\n    at /app/src/db.ts:9:1 {\n  code: '23505',\n  errno: 1\n}"));
    expect(e).toMatchObject({ modulo: 'error', clase: 'DatabaseError', codigo: '23505', lugares: ['src/db.ts:9'] });
    const [otro] = erroresDelRegistro(registro("Error: connect\n    at TCPConnectWrap.afterConnect (node:net:1555:16)\n  errno: -111,\n  code: 'ECONNREFUSED',\n  address: '10.0.0.7'"));
    expect(otro).toMatchObject({ clase: 'Error', codigo: 'ECONNREFUSED', lugares: ['node:net:1555'] });
  });

  it('un error dentro de un paquete con ámbito dice cuál es', () => {
    const [e] = erroresDelRegistro(registro('TypeError: x\n    at f (/app/node_modules/@fastify/static/index.js:5:1)'));
    expect(e.lugares).toEqual(['node_modules/@fastify/static/index.js:5']);
  });

  it('un error en JSON, y nada de una línea corriente', () => {
    const linea = JSON.stringify({ level: 50, msg: 'Fallo de Ana', req: { remoteAddress: '88.1.2.3' }, err: { type: 'FetchError', message: 'x', code: 'ETIMEDOUT', stack: 'FetchError: x\n    at pedir (/app/dist/a.js:3:9)' } });
    const errores = erroresDelRegistro(registro(`${linea}\n{"level":30,"msg":"Error: de Ana"}\n{roto`));
    expect(errores).toHaveLength(1);
    expect(errores[0]).toMatchObject({ clase: 'FetchError', codigo: 'ETIMEDOUT', lugares: ['dist/a.js:3'] });
  });
});

describe('lo que no sale', () => {
  it('nada escrito por quien visita la web, aunque imite un error', () => {
    const ataque = [
      'AnaGarciaLopez: ana@cliente.test',
      'Ana Error: 600123123',
      '[Ana García] error de ana@cliente.test',
      '[gestion] error con el cliente Ana (ANA_GARCIA) 600123123 88.1.2.3',
      'Error: ana@cliente.test',
      '    at Ana (/app/../../etc/ana garcia:1:1)',
      '    at https://ana.test/app/ana-garcia:1:1',
      '    at x (/app/ana@cliente.test-600123123.js:1:1)',
      "  code: 'Ana García'",
      "  code: 'ANA_GARCIA'",
      '[gestion] error al avisar a (EDUARDO)',
    ].join('\n');
    const texto = JSON.stringify(erroresDelRegistro(registro(ataque)));
    expect(texto).not.toMatch(/ana@|garc|600123|88\.1|ana\.test|eduardo/i);
  });

  it('una línea enorme no bloquea el panel, y la lista tiene un tope', () => {
    const inicio = Date.now();
    const largas = ['Error: ' + 'a'.repeat(400_000), '    at ' + '/app/a'.repeat(600_000), '    at ' + ' '.repeat(200_000) + ':1', '[a' + '-a'.repeat(100_000), '(A'.repeat(100_000)].join('\n');
    erroresDelRegistro(registro(largas));
    expect(Date.now() - inicio).toBeLessThan(2000);
    const muchos = Array.from({ length: 200 }, (_, i) => `Error: x\n    at f (/app/f${i}.js:1:1)`).join('\n');
    expect(erroresDelRegistro(registro(muchos))).toHaveLength(40);
  });
});
