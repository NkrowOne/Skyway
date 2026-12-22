/**
 * El puerto que Skyway detecta en el primer despliegue se guarda cuando acaba la
 * compilación, minutos después de leer el servicio. Lo que se haya cambiado en
 * Ajustes mientras tanto (un dominio, el nombre, el propio puerto) se conserva.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/docker/containers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/containers')>()),
  imageExposedPorts: vi.fn(async () => [8080]),
}));

import * as db from '../src/db';
import { resolveGitPort } from '../src/deploy/deployer';
import type { GitConfig, ServiceRow } from '../src/types';

const BASE: GitConfig = {
  repoUrl: 'https://github.com/acme/web',
  branch: 'main',
  port: 3000,
  portAuto: true,
  domains: [],
  webhookSecret: 'x',
} as unknown as GitConfig;

let n = 0;
let antes: ServiceRow;
const ahora = () => db.getService(antes.id)!;

beforeAll(() => db.initDb());
beforeEach(() => {
  n += 1;
  const project = db.createProject(`Puerto ${n}`, `puerto-${n}`);
  antes = db.createService(project.id, 'web', 'web', 'git', { ...BASE });
});

describe('puerto detectado en el primer despliegue', () => {
  it('guarda el puerto de la imagen', async () => {
    expect(await resolveGitPort(antes, antes.config as GitConfig, 'img', () => {})).toBe(8080);
    expect(ahora().config).toMatchObject({ port: 8080 });
    expect((ahora().config as GitConfig).portAuto).toBeUndefined();
  });

  it('conserva el dominio y el nombre cambiados durante la compilación', async () => {
    db.updateService(antes.id, 'Tienda', { ...BASE, domains: ['tienda.example'] });
    expect(await resolveGitPort(antes, antes.config as GitConfig, 'img', () => {})).toBe(8080);
    expect(ahora().name).toBe('Tienda');
    expect(ahora().config).toMatchObject({ port: 8080, domains: ['tienda.example'] });
  });

  it('respeta el puerto elegido durante la compilación', async () => {
    db.updateService(antes.id, 'web', { ...BASE, port: 5000, portAuto: undefined });
    expect(await resolveGitPort(antes, antes.config as GitConfig, 'img', () => {})).toBe(5000);
    expect(ahora().config).toMatchObject({ port: 5000 });
  });
});
