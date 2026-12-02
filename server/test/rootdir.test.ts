/**
 * Directorio raíz (`rootDir`) leído al desplegar. Railway enseña la raíz como
 * «/» y los subdirectorios como «/apps/api»; `path.resolve` tomaba esa barra
 * por la raíz del servidor y todos los despliegues fallaban con «rootDir fuera
 * del repositorio». Los servicios ya guardados así tienen que desplegar sin
 * editarlos, y lo que se sale del clon tiene que seguir rechazándose.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildImage } from '../src/deploy/builder';
import { scanRepoEnvFiles } from '../src/deploy/envimport';
import { readRailwayRepoConfig } from '../src/deploy/railwayconfig';
import { ghFetch } from '../src/github/client';
import { detectNeeds, detectNeedsFromGithub } from '../src/needs';
import { resolveRootDir } from '../src/paths';

// detectNeedsFromGithub lee el repositorio por la API: aquí no hay red.
vi.mock('../src/github/client', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/github/client')>();
  return { ...mod, ghFetch: vi.fn() };
});

const PKG = JSON.stringify({ dependencies: { pg: '^8.0.0' } });

let repo = '';

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-rootdir-'));
  fs.mkdirSync(path.join(repo, 'apps', 'api'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'apps', 'api', 'package.json'), PKG);
  fs.writeFileSync(path.join(repo, 'apps', 'api', '.env.example'), 'API_KEY=\n');
  fs.writeFileSync(path.join(repo, 'apps', 'api', 'railway.json'), JSON.stringify({ deploy: { drainingSeconds: 20 } }));
  fs.writeFileSync(path.join(repo, '.env.example'), 'RAIZ=1\n');
});

afterAll(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('buildImage', () => {
  const opts = { repoDir: '', imageTag: 'skyway/prueba:1' };
  const log = () => {};

  it('«/no-existe» se busca dentro del clon, no en la raíz del servidor', async () => {
    await expect(buildImage({ ...opts, repoDir: repo, rootDir: '/no-existe' }, log)).rejects.toThrow(
      'El directorio raíz "no-existe" no existe en el repositorio',
    );
  });

  it('rechaza un rootDir que se sale del repositorio', async () => {
    for (const fuera of ['..', '../x', 'a/../../b', '/../etc']) {
      await expect(buildImage({ ...opts, repoDir: repo, rootDir: fuera }, log), fuera).rejects.toThrow('rootDir fuera del repositorio');
    }
  });
});

describe('lectura del checkout con el rootDir guardado', () => {
  it('importa los .env de «/apps/api» y de «/»', () => {
    expect(scanRepoEnvFiles(repo, resolveRootDir(repo, '/apps/api')).map((f) => f.file)).toEqual([
      '.env.example',
      'apps/api/.env.example',
    ]);
    expect(scanRepoEnvFiles(repo, resolveRootDir(repo, '/')).map((f) => f.file)).toEqual(['.env.example']);
  });

  it('lee el railway.json de «/apps/api/»', () => {
    expect(readRailwayRepoConfig(repo, '/apps/api/').drainingSeconds).toBe(20);
    expect(readRailwayRepoConfig(repo, '/').drainingSeconds).toBeNull();
    expect(() => readRailwayRepoConfig(repo, '..')).toThrow('rootDir fuera del repositorio');
  });

  it('detecta las dependencias de «/apps/api»', () => {
    expect(detectNeeds(repo, '/apps/api')?.engines.map((e) => e.template)).toEqual(['postgres']);
    expect(detectNeeds(repo, './apps/api/')?.sources).toContain('apps/api/package.json');
    expect(() => detectNeeds(repo, '../x')).toThrow('rootDir fuera del repositorio');
  });
});

describe('detectNeedsFromGithub', () => {
  it('pide los ficheros de «/apps/api» como apps/api', async () => {
    vi.mocked(ghFetch).mockImplementation(async (url: string) => {
      if (url.includes('/git/trees/')) {
        return new Response(JSON.stringify({ tree: [{ path: 'apps/api/package.json', type: 'blob' }] }));
      }
      if (url.includes('/contents/apps/api/package.json')) {
        return new Response(JSON.stringify({ content: Buffer.from(PKG).toString('base64'), encoding: 'base64', size: PKG.length }));
      }
      return new Response('{}', { status: 404 });
    });
    const needs = await detectNeedsFromGithub(null, 'acme', 'mono', 'main', '/apps/api');
    expect(needs?.engines.map((e) => e.template)).toEqual(['postgres']);
  });

  it('rechaza un rootDir que se sale del repositorio sin llamar a GitHub', async () => {
    vi.mocked(ghFetch).mockClear();
    await expect(detectNeedsFromGithub(null, 'acme', 'mono', 'main', '..')).rejects.toThrow('rootDir fuera del repositorio');
    expect(ghFetch).not.toHaveBeenCalled();
  });
});
