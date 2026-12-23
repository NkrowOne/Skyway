/** El escudo falla abierto: que deje de proteger tiene que avisar, y cerrarse solo al volver. */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initDb, negocioAll } from '../src/db';
import { ESCUDO_ALERT_TYPE, fijarSondaEscudoParaPruebas, vigilarEscudoTick } from '../src/vigiaescudo';

const abiertas = () =>
  negocioAll<{ severity: string; message: string }>(
    'SELECT severity, message FROM alerts WHERE type = ? AND resolved_at IS NULL',
    ESCUDO_ALERT_TYPE,
  );
async function sondear(...salidas: (number | null | Error)[]): Promise<void> {
  for (const s of salidas) {
    siguiente = s;
    await vigilarEscudoTick();
  }
}
let siguiente: number | null | Error = 0;

beforeAll(() => initDb());
beforeEach(async () => {
  fijarSondaEscudoParaPruebas(async () => {
    if (siguiente instanceof Error) throw siguiente;
    return siguiente;
  });
  await sondear(0);
});

describe('vigía del escudo', () => {
  it('avisa al segundo fallo seguido, una sola vez, y se cierra al volver a proteger', async () => {
    await sondear(4);
    expect(abiertas()).toEqual([]);
    await sondear(4, 4, 4);
    expect(abiertas()).toEqual([{ severity: 'critical', message: expect.stringContaining('CrowdSec no responde') }]);
    await sondear(0);
    expect(abiertas()).toEqual([]);
  });

  it('un reinicio breve no avisa', async () => {
    await sondear(4, 0, 4, 0);
    expect(abiertas()).toEqual([]);
  });

  it('también avisa si está apagado en .env o si no corta el ataque de prueba', async () => {
    await sondear(3, 3);
    expect(abiertas()[0].message).toContain('SKYWAY_ESCUDO');
    await sondear(0, 5, 5);
    expect(abiertas()[0].message).toContain('no bloquea');
  });

  it('si no se puede preguntar, ni avisa ni da por bueno el escudo', async () => {
    await sondear(null, new Error('sin Docker'), 127, 127);
    expect(abiertas()).toEqual([]);
    await sondear(4, null, 4);
    expect(abiertas()).toHaveLength(1);
    await sondear(null);
    expect(abiertas()).toHaveLength(1);
  });
});
