import { beforeEach, describe, expect, it, vi } from 'vitest';
import { imageTagsOf, olvidarEtiquetas } from '../src/docker/etiquetas';

const m = vi.hoisted(() => ({ tags: ['skyway/a:v1'], listImages: vi.fn() }));
vi.mock('../src/docker/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/client')>()),
  dockerQuery: { listImages: m.listImages },
}));

const REPO = 'skyway/a';

beforeEach(() => {
  vi.useRealTimers();
  olvidarEtiquetas();
  m.tags = ['skyway/a:v1'];
  m.listImages.mockReset();
  m.listImages.mockImplementation(async () => [{ RepoTags: [...m.tags] }]);
});

describe('imágenes de cada servicio', () => {
  it('pregunta a Docker una vez y después responde con lo recordado', async () => {
    await Promise.all([imageTagsOf(REPO, 'd1'), imageTagsOf(REPO, 'd1')]);
    expect([...(await imageTagsOf(REPO, 'd1'))]).toEqual(['skyway/a:v1']);
    expect(m.listImages).toHaveBeenCalledTimes(1);
  });

  it('pasados unos segundos responde al momento y actualiza la lista por detrás', async () => {
    vi.useFakeTimers();
    await imageTagsOf(REPO, 'd1');
    m.tags = [];
    vi.advanceTimersByTime(15_000);
    expect((await imageTagsOf(REPO, 'd1')).has('skyway/a:v1')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect((await imageTagsOf(REPO, 'd1')).size).toBe(0);
    expect(m.listImages).toHaveBeenCalledTimes(2);
  });

  it('una versión nueva y una imagen borrada obligan a preguntar otra vez', async () => {
    await imageTagsOf(REPO, 'd1');
    m.tags = ['skyway/a:v1', 'skyway/a:v2'];
    expect((await imageTagsOf(REPO, 'd2')).has('skyway/a:v2')).toBe(true);
    m.tags = ['skyway/a:v2'];
    olvidarEtiquetas();
    expect((await imageTagsOf(REPO, 'd2')).has('skyway/a:v1')).toBe(false);
  });

  it('una lista pedida antes de un borrado no se guarda después', async () => {
    let soltar!: (v: unknown) => void;
    m.listImages.mockImplementationOnce(() => new Promise((r) => (soltar = r)));
    const vieja = imageTagsOf(REPO, 'd1');
    olvidarEtiquetas();
    m.tags = [];
    soltar([{ RepoTags: ['skyway/a:v1'] }]);
    await vieja;
    expect((await imageTagsOf(REPO, 'd1')).size).toBe(0);
  });

  it('si Docker falla sin lista previa, el error llega a quien pregunta', async () => {
    m.listImages.mockRejectedValueOnce(new Error('sin respuesta'));
    await expect(imageTagsOf(REPO, 'd1')).rejects.toThrow('sin respuesta');
    expect((await imageTagsOf(REPO, 'd1')).size).toBe(1);
  });
});
