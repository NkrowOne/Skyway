/**
 * Un guarda que rechaza (`reply.code(403).send(…)`) detiene la petición solo si la
 * respuesta termina en ese momento. Un gancho `onSend` asíncrono la retrasa: con
 * dos, el manejador se ejecuta después del 401 o del 403 (visto el 23-12-2026).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';

const SRC = path.join(__dirname, '../src');

it('ningún gancho «onSend» es asíncrono', () => {
  const ganchos = (readdirSync(SRC, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts'))
    .flatMap((f) => [...readFileSync(path.join(SRC, f), 'utf8').matchAll(/addHook\(\s*['"`](?:onSend|preSerialization)['"`]\s*,\s*([^\n]*)/g)].map((m) => `${f}: ${m[1]}`));
  expect(ganchos.length).toBeGreaterThan(0);
  expect(ganchos.filter((g) => !/: \([^)]*\bdone\) =>/.test(g))).toEqual([]);
});

it('con ganchos síncronos, lo que rechaza un guarda no llega al manejador', async () => {
  const ejecuta = async (asincronos: boolean) => {
    const app = Fastify();
    for (let i = 0; i < 3; i++) {
      if (asincronos) app.addHook('onSend', async () => undefined);
      else app.addHook('onSend', (_req, _reply, cuerpo, done) => done(null, cuerpo));
    }
    let veces = 0;
    app.get('/', { preHandler: async (_req, reply) => void reply.code(403).send({}) }, async () => ++veces);
    expect((await app.inject('/')).statusCode).toBe(403);
    await app.close();
    return veces;
  };
  expect(await ejecuta(false)).toBe(0);
  // Si deja de cumplirse, Fastify ya lo resuelve por su cuenta y la norma sobra.
  expect(await ejecuta(true)).toBe(1);
});
