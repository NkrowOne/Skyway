import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Las dos transformaciones de scripts/copias/proyectos-excluidos.sh. El
// circuito entero, con restic y un S3, está en prueba-real.sh.

const MODULO = path.join(__dirname, '../../scripts/copias/proyectos-excluidos.sh');
const A = 'prj_00000000000000aa';
const B = 'prj_00000000000000bb';

function ejecutar(orden: string, entrada: unknown, ...args: string[]) {
  const r = spawnSync('bash', ['-c', `source "$0"; ${orden} "$@"`, MODULO, ...args], { input: JSON.stringify(entrada), encoding: 'utf8' });
  expect(r.stderr).toBe('');
  return JSON.parse(r.stdout);
}

const inventario = {
  proyectos: [
    { id: A, servicios: [{ id: 'svc_a1', volumenes: ['a-datos', 'comun'] }, { id: 'svc_a2', volumenes: [] }] },
    { id: B, servicios: [{ id: 'svc_b1', volumenes: ['b-datos', 'comun'] }] },
  ],
};

describe('proyectos fuera de las copias externas', () => {
  it('separa el proyecto, sus volúmenes propios y las copias locales de sus bases', () => {
    const r = ejecutar('separar_excluidos', inventario, A);
    expect(r.inventario.proyectos.map((p: { id: string }) => p.id)).toEqual([B]);
    expect(r.volumenes).toEqual(['a-datos']);
    expect(r.carpetas).toEqual(['backups/svc_a1', 'backups/svc_a2']);
  });

  it('admite varios proyectos y uno que ya no existe', () => {
    const r = ejecutar('separar_excluidos', inventario, `${A} ${B} prj_00000000000000cc`);
    expect(r.inventario.proyectos).toEqual([]);
    expect(r.volumenes).toEqual(['a-datos', 'b-datos', 'comun']);
  });

  it('quita del manifiesto el proyecto retirado y deja intacto el resto', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excluidos-'));
    const quedan = path.join(dir, 'instantaneas.json');
    const manifiesto = {
      skyway: { inventario },
      elementos: [
        { tipo: 'config', snapshot: 's0' },
        { tipo: 'volcado', proyecto: A, snapshot: 's1' },
        { tipo: 'imagen', proyecto: A, snapshot: null },
        { tipo: 'volumen', proyecto: B, snapshot: 's2' },
      ],
    };
    fs.writeFileSync(quedan, JSON.stringify([{ id: 's0' }, { id: 's1' }, { id: 's2' }]));
    expect(ejecutar('quitar_retirados', manifiesto, quedan)).toEqual(manifiesto);
    fs.writeFileSync(quedan, JSON.stringify([{ id: 's0' }, { id: 's2' }]));
    const r = ejecutar('quitar_retirados', manifiesto, quedan);
    expect(r.retirados).toEqual([A]);
    expect(r.elementos.map((e: { tipo: string }) => e.tipo)).toEqual(['config', 'volumen']);
    expect(r.skyway.inventario.proyectos.map((p: { id: string }) => p.id)).toEqual([B]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
