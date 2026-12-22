/**
 * Registros de los contenedores: 90 días como máximo (la política de privacidad
 * lo dice) y con tope de tamaño en todos los servicios. El recorte se prueba
 * sobre ficheros como los de Docker; el lanzamiento, con Docker simulado.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const d = vi.hoisted(() => ({
  creado: null as null | { Cmd: string[]; HostConfig: Record<string, unknown> },
  salida: '{"revisados":2,"recortados":1,"bytes":2048,"errores":0}\n',
  codigo: 0,
  borrados: 0,
}));
vi.mock('../src/docker/client', async (importOriginal) => {
  const contenedor = {
    id: 'c1',
    inspect: async () => ({ Image: 'sha256:propia' }),
    start: async () => undefined,
    wait: async () => ({ StatusCode: d.codigo }),
    logs: async () => Buffer.from(d.salida),
    remove: async () => void (d.borrados += 1),
  };
  const falso = {
    getContainer: () => contenedor,
    info: async () => ({ DockerRootDir: '/srv/docker' }),
    createContainer: async (o: typeof d.creado) => ((d.creado = o), contenedor),
  };
  return { ...(await importOriginal<object>()), docker: falso, dockerQuery: falso, dockerAvailable: async () => true };
});

import { closeDb, initDb, negocioAll } from '../src/db';
import { registrosContenedoresTick } from '../src/registroscontenedores';
import { recortarFichero, recortarRegistros } from '../src/tools/recortar-registros';

const DIA = 86_400_000;
const AHORA = Date.parse('2027-04-01T00:00:00Z');
const CORTE = AHORA - 90 * DIA;
const linea = (dias: number, texto: string) => `${JSON.stringify({ log: `${texto}\n`, stream: 'stdout', time: new Date(AHORA - dias * DIA).toISOString() })}\n`;

let dir = '';
beforeAll(() => {
  initDb();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registros-'));
});
afterAll(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fichero(nombre: string, contenido: string): string {
  const ruta = path.join(dir, nombre);
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, contenido);
  return ruta;
}

describe('recortar un fichero', () => {
  it('quita solo lo anterior a 90 días y quien lo tiene abierto sigue escribiendo en él', () => {
    const ruta = fichero('uno.log', linea(200, 'vieja 203.0.113.7') + linea(91, 'caducada') + linea(89, 'vigente') + linea(0, 'hoy ñ'));
    const daemon = fs.openSync(ruta, 'a'); // como Docker: O_APPEND
    const inodo = fs.statSync(ruta).ino;
    expect(recortarFichero(ruta, CORTE)).toBeGreaterThan(0);
    fs.writeSync(daemon, linea(0, 'después'));
    fs.closeSync(daemon);
    expect(fs.readFileSync(ruta, 'utf8')).toBe(linea(89, 'vigente') + linea(0, 'hoy ñ') + linea(0, 'después'));
    expect(fs.statSync(ruta).ino).toBe(inodo);
  });

  it('con todo vigente no lo toca; con todo caducado lo deja vacío; sin fechas no es de Docker y no se toca', () => {
    const vigente = fichero('vigente.log', linea(10, 'a') + linea(1, 'b'));
    expect(recortarFichero(vigente, CORTE)).toBe(0);
    const caducado = fichero('caducado.log', linea(300, 'a') + linea(200, 'b'));
    recortarFichero(caducado, CORTE);
    expect(fs.readFileSync(caducado, 'utf8')).toBe('');
    const ajeno = fichero('ajeno.log', 'no es json\notra línea\n');
    expect(recortarFichero(ajeno, CORTE)).toBe(0);
    expect(fs.readFileSync(ajeno, 'utf8')).toBe('no es json\notra línea\n');
  });

  it('ficheros de varios MB, con las líneas partidas entre lecturas y una dañada en medio', () => {
    const relleno = 'x'.repeat(700);
    const viejas = Array.from({ length: 4000 }, (_, i) => linea(120, `${i} ${relleno}`)).join('');
    const nuevas = Array.from({ length: 4000 }, (_, i) => linea(5, `${i} ${relleno}`)).join('');
    const ruta = fichero('grande.log', `${viejas}{"log":"cortada\n${nuevas}`);
    recortarFichero(ruta, CORTE);
    expect(fs.readFileSync(ruta, 'utf8') === nuevas).toBe(true);
  });
});

it('recorre todos los contenedores, con los rotados y los comprimidos, y nada más', () => {
  const raiz = path.join(dir, 'containers');
  fichero('containers/aaa/aaa-json.log', linea(1, 'hoy'));
  fichero('containers/aaa/aaa-json.log.1', linea(100, 'vieja') + linea(80, 'vale'));
  const gz = fichero('containers/bbb/bbb-json.log.2.gz', 'comprimido');
  fs.utimesSync(gz, new Date(CORTE - DIA), new Date(CORTE - DIA));
  fichero('containers/bbb/config.v2.json', linea(500, 'no es un registro'));
  expect(recortarRegistros(raiz, CORTE)).toMatchObject({ revisados: 3, recortados: 2, errores: 0 });
  expect(fs.readFileSync(path.join(raiz, 'aaa/aaa-json.log.1'), 'utf8')).toBe(linea(80, 'vale'));
  expect(fs.existsSync(gz)).toBe(false);
  expect(fs.readFileSync(path.join(raiz, 'bbb/config.v2.json'), 'utf8')).toBe(linea(500, 'no es un registro'));
});

describe('la tarea diaria', () => {
  beforeEach(() => {
    d.creado = null;
    d.borrados = 0;
  });

  it('lanza la propia imagen sin red ni permisos, con una sola carpeta, y una vez al día', async () => {
    expect(await registrosContenedoresTick(AHORA)).toMatchObject({ recortados: 1 });
    expect(d.creado).toMatchObject({
      Image: 'sha256:propia',
      Cmd: ['node', 'server/dist/tools/recortar-registros.js', '/registros', String(CORTE)],
      HostConfig: { NetworkMode: 'none', Binds: ['/srv/docker/containers:/registros'], ReadonlyRootfs: true, CapDrop: ['ALL'] },
    });
    expect(d.borrados).toBe(2); // el resto de antes y el de ahora
    d.creado = null;
    expect(await registrosContenedoresTick(AHORA + DIA - 1)).toBeNull();
    expect(d.creado).toBeNull();
  });

  it('si falla, avisa, limpia y lo reintenta en una hora; al ir bien, el aviso se cierra', async () => {
    const abiertas = () => negocioAll("SELECT id FROM alerts WHERE type = 'registros_contenedores' AND resolved_at IS NULL").length;
    d.codigo = 1;
    d.salida = 'EACCES';
    expect(await registrosContenedoresTick(AHORA + 2 * DIA)).toBeNull();
    expect(abiertas()).toBe(1);
    expect(d.borrados).toBe(2);
    d.codigo = 0;
    d.salida = '{"revisados":2,"recortados":0,"bytes":0,"errores":0}\n';
    expect(await registrosContenedoresTick(AHORA + 2 * DIA + 60 * 60_000)).toMatchObject({ recortados: 0 });
    expect(abiertas()).toBe(0);
  });
});

it('todos los servicios del compose llevan el tope de tamaño', () => {
  const texto = fs.readFileSync(path.resolve(__dirname, '../../docker-compose.yml'), 'utf8');
  const servicios = texto.split(/^services:\n/m)[1].split(/^\S/m)[0].split(/^(?= {2}[a-z][\w-]*:\s*$)/m).filter((b) => /^ {2}[a-z]/.test(b));
  expect(servicios.length).toBeGreaterThanOrEqual(2);
  for (const s of servicios) expect(s, s.split('\n')[0]).toMatch(/^ {4}logging: \*registros$/m);
  expect(texto).toMatch(/max-size: 10m\n\s+max-file: "3"/);
});
