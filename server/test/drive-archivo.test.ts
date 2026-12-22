/**
 * El archivo de Drive (scripts/copias/drive-archivo.gs) corre en Google Apps
 * Script, fuera del servidor: aquí se ejecuta con un Drive simulado (API v3)
 * para comprobar la rotación y las reglas de borrado (docs/COPIAS.md §1.6).
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'copias', 'drive-archivo.gs');
const CARPETA = 'application/vnd.google-apps.folder';
const DIA = 24 * 60 * 60 * 1000;

interface Fichero {
  name: string;
  mimeType: string;
  parents: string[];
  size?: string;
  createdTime: string;
}

let ficheros: Record<string, Fichero>;
let siguiente: number;
let ahora: number;
let correos: string[];
let props: Record<string, string>;

function nuevo(name: string, padre: string, mimeType = 'application/octet-stream', size?: number): string {
  const id = `f${++siguiente}`;
  ficheros[id] = { name, mimeType, parents: [padre], size: size === undefined ? undefined : String(size), createdTime: new Date(ahora).toISOString() };
  return id;
}

function borrar(id: string): void {
  for (const [hijo, f] of Object.entries(ficheros)) if (f.parents.includes(id)) borrar(hijo);
  delete ficheros[id];
}

const Drive = {
  Files: {
    list(o: { q: string }) {
      const m = o.q.match(/^'([^']+)' in parents and trashed = false and mimeType (=|!=) '([^']+)'$/);
      if (!m) throw new Error(`consulta inesperada: ${o.q}`);
      const files = Object.entries(ficheros)
        .filter(([, f]) => f.parents.includes(m[1]) && (f.mimeType === CARPETA) === (m[2] === '='))
        .map(([id, f]) => ({ id, name: f.name, size: f.size, createdTime: f.createdTime }));
      return { files };
    },
    copy(meta: { name: string; parents: string[] }, id: string) {
      const s = ficheros[id];
      return { id: nuevo(meta.name, meta.parents[0], s.mimeType, Number(s.size)) };
    },
    create(meta: { name: string; parents: string[]; mimeType: string }) {
      return { id: nuevo(meta.name, meta.parents[0], meta.mimeType) };
    },
    get(id: string) {
      return { id, parents: ficheros[id].parents };
    },
    remove: borrar,
  },
};

/** Ejecuta archivarCopias con las constantes cambiadas que se indiquen. */
function ejecutar(cambios: Record<string, string> = {}): void {
  let codigo = fs.readFileSync(SCRIPT, 'utf8');
  for (const [k, v] of Object.entries(cambios)) codigo = codigo.replace(new RegExp(`const ${k} = [^;]+;`), `const ${k} = ${v};`);
  class Fecha extends Date {
    constructor(...a: unknown[]) {
      if (a.length) super(...(a as [string]));
      else super(ahora);
    }
    static now() {
      return ahora;
    }
  }
  const contexto = vm.createContext({
    Drive,
    Date: Fecha,
    console: { log() {} },
    ScriptApp: { getProjectTriggers: () => [] },
    MailApp: { sendEmail: (_d: string, asunto: string) => correos.push(asunto) },
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: (k: string) => props[k] ?? null, setProperty: (k: string, v: string) => (props[k] = v) }),
    },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'copias@example.com' }) },
  });
  vm.runInContext(`${codigo}\narchivarCopias();`, contexto);
}

/** El repositorio de restic que deja el servidor: skyway-copias/srv1/… */
function origen(): string {
  const raiz = nuevo('skyway-copias', 'root', CARPETA);
  const srv = nuevo('srv1', raiz, CARPETA);
  nuevo('config', srv, undefined, 10);
  for (const d of ['keys', 'index', 'locks']) nuevo(`${d}1`, nuevo(d, srv, CARPETA), undefined, 5);
  nuevo('snap1', nuevo('snapshots', srv, CARPETA), undefined, 3);
  nuevo('pack1', nuevo('ab', nuevo('data', srv, CARPETA), CARPETA), undefined, 1000);
  return srv;
}

const manifiesto = () =>
  JSON.parse(props.manifiesto) as {
    archivo: string;
    rotaciones: { id: string; completa: boolean; ficheros: number; instantaneas: number }[];
    registro: { accion: string; ids: string[] }[];
  };

beforeEach(() => {
  ficheros = { root: { name: 'root', mimeType: CARPETA, parents: [], createdTime: '' } };
  siguiente = 0;
  ahora = Date.parse('2027-01-01T00:00:00Z');
  correos = [];
  props = {};
});

describe('archivo de Google Drive', () => {
  it('la primera ejecución copia el repositorio entero, sin los cerrojos', () => {
    origen();
    ejecutar();
    const m = manifiesto();
    expect(m.rotaciones).toHaveLength(1);
    expect(m.rotaciones[0]).toMatchObject({ completa: true, ficheros: 5, instantaneas: 1 });
    expect(Object.values(ficheros).filter((f) => f.name === 'locks1')).toHaveLength(1);
    expect(Object.values(ficheros).filter((f) => f.name === 'pack1')).toHaveLength(2);
  });

  it('una copia cortada por tiempo no cuenta como completa', () => {
    origen();
    ejecutar({ LIMITE_MS: '-1' });
    expect(manifiesto().rotaciones[0].completa).toBe(false);
    ejecutar();
    expect(manifiesto().rotaciones[0].completa).toBe(true);
  });

  it('sin autorización, al rotar avisa y no borra nada', () => {
    origen();
    ejecutar();
    ahora += 31 * DIA;
    ejecutar();
    const m = manifiesto();
    expect(m.rotaciones).toHaveLength(2);
    expect(m.rotaciones[1].completa).toBe(true);
    expect(ficheros[m.rotaciones[0].id]).toBeDefined();
    expect(correos.some((c) => c.includes('rotación antigua'))).toBe(true);
  });

  it('con autorización, borra la rotación anterior y todo su contenido cuando la nueva está completa', () => {
    origen();
    ejecutar();
    const primera = manifiesto().rotaciones[0].id;
    ahora += 31 * DIA;
    ejecutar({ BORRADO_AUTORIZADO: 'true' });
    expect(manifiesto().rotaciones).toHaveLength(1);
    expect(ficheros[primera]).toBeUndefined();
    expect(Object.values(ficheros).some((f) => f.parents.includes(primera))).toBe(false);
    expect(manifiesto().registro.some((r) => r.accion === 'rotacion-borrada' && r.ids[0] === primera)).toBe(true);
  });

  it('si alguien vacía las copias del servidor, no borra la rotación buena y avisa', () => {
    const srv = origen();
    ejecutar();
    borrar(srv);
    ahora += 31 * DIA;
    ejecutar({ BORRADO_AUTORIZADO: 'true' });
    const m = manifiesto();
    expect(m.rotaciones).toHaveLength(2);
    expect(ficheros[m.rotaciones[0].id]).toBeDefined();
    expect(correos.some((c) => c.includes('mucho más pequeña'))).toBe(true);
  });

  it('una carpeta que ya no está en el archivo no se borra', () => {
    origen();
    ejecutar();
    ahora += 31 * DIA;
    ejecutar();
    const m = manifiesto();
    ficheros[m.rotaciones[0].id].parents = ['root'];
    expect(() => ejecutar({ BORRADO_AUTORIZADO: 'true' })).toThrow(/ya no está/);
    expect(ficheros[m.rotaciones[0].id]).toBeDefined();
  });
});
