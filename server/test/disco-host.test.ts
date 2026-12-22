/**
 * Aviso del disco del servidor: llega a los canales (no solo a Pendientes),
 * sube a crítico al 95 % y se cierra por debajo del 85 %, sin parpadear entre
 * el 85 y el 90 %.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, initDb, listAlerts } from '../src/db';
import { DEDUPE_DISCO_HOST, DEDUPE_DISCO_HOST_CRITICO, vigilarDiscoHost } from '../src/monitor';

const GB = 1024 ** 3;
const TOTAL = 100 * GB;
/** Disco ocupado al `pct` %. */
const al = (pct: number) => vigilarDiscoHost(TOTAL, TOTAL * (1 - pct / 100));
const abiertas = () => listAlerts({ openOnly: true }).filter((a) => a.type === 'host_disk');

beforeAll(() => initDb());
afterAll(() => closeDb());

describe('disco del servidor', () => {
  it('por debajo del 90 % no avisa', () => {
    al(89);
    expect(abiertas()).toHaveLength(0);
  });

  it('al 90 % abre un aviso de atención, una sola vez', () => {
    al(91);
    al(92);
    const a = abiertas();
    expect(a).toHaveLength(1);
    expect(a[0].severity).toBe('warning');
    expect(a[0].dedupe_key).toBe(DEDUPE_DISCO_HOST);
    expect(a[0].title).toBe('Disco del servidor al 91 %');
    expect(a[0].explanation).toMatch(/libera espacio/);
  });

  it('al 95 % abre además el crítico', () => {
    al(96);
    const keys = abiertas().map((a) => a.dedupe_key).sort();
    expect(keys).toEqual([DEDUPE_DISCO_HOST, DEDUPE_DISCO_HOST_CRITICO].sort());
    expect(abiertas().find((a) => a.dedupe_key === DEDUPE_DISCO_HOST_CRITICO)?.severity).toBe('critical');
  });

  it('entre el 85 y el 90 % no cierra nada; por debajo del 85 % cierra los dos', () => {
    al(87);
    expect(abiertas()).toHaveLength(2);
    al(80);
    expect(abiertas()).toHaveLength(0);
  });

  it('un total de cero (lectura rara) no hace nada', () => {
    vigilarDiscoHost(0, 0);
    expect(abiertas()).toHaveLength(0);
  });
});
