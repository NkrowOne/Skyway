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
    const r = ejecutar('separar_excluidos', inventario, `${A}::`);
    expect(r.ajuste).toBe(`${A}:svc_a1,svc_a2:a-datos`);
    expect(r.inventario.proyectos.map((p: { id: string }) => p.id)).toEqual([B]);
    expect(r.volumenes).toEqual(['a-datos']);
    expect(r.carpetas).toEqual(['backups/svc_a1', 'backups/svc_a2']);
  });

  it('admite varios proyectos y uno que ya no existe', () => {
    const r = ejecutar('separar_excluidos', inventario, `${A}:: ${B}:: prj_00000000000000cc::`);
    expect(r.inventario.proyectos).toEqual([]);
    expect(r.volumenes).toEqual(['a-datos', 'b-datos', 'comun']);
  });

  it('sigue dejando fuera lo anotado cuando el inventario ya no lo nombra', () => {
    const { ajuste } = ejecutar('separar_excluidos', inventario, `${A}::`);
    const sinA = { proyectos: [inventario.proyectos[1]] };
    const r = ejecutar('separar_excluidos', sinA, ajuste);
    expect(r).toMatchObject({ ajuste, volumenes: ['a-datos'], carpetas: ['backups/svc_a1', 'backups/svc_a2'] });
    // Y si se borra solo uno de sus servicios.
    const sinA1 = { proyectos: [{ id: A, servicios: [inventario.proyectos[0].servicios[1]] }, inventario.proyectos[1]] };
    expect(ejecutar('separar_excluidos', sinA1, ajuste)).toMatchObject({ ajuste, volumenes: ['a-datos'] });
  });

  it('no retira un volumen que también usa otro proyecto', () => {
    const manifiesto = {
      skyway: { inventario },
      elementos: [
        { tipo: 'volumen', nombre: 'a-datos', proyecto: A, snapshot: 's1' },
        { tipo: 'volumen', nombre: 'comun', proyecto: A, snapshot: 's2' },
        { tipo: 'volcado', proyecto: A, snapshot: 's3' },
        { tipo: 'volumen', nombre: 'b-datos', proyecto: B, snapshot: 's4' },
      ],
    };
    expect(ejecutar('por_retirar', manifiesto, A)).toEqual({ instantaneas: ['s1', 's3'], compartidos: ['comun'] });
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
        { tipo: 'volumen', nombre: 'comun', proyecto: A, snapshot: 's3' },
        { tipo: 'volumen', proyecto: B, snapshot: 's2' },
      ],
    };
    fs.writeFileSync(quedan, JSON.stringify([{ id: 's0' }, { id: 's1' }, { id: 's2' }, { id: 's3' }]));
    expect(ejecutar('quitar_retirados', manifiesto, quedan)).toEqual(manifiesto);
    fs.writeFileSync(quedan, JSON.stringify([{ id: 's0' }, { id: 's2' }, { id: 's3' }]));
    const r = ejecutar('quitar_retirados', manifiesto, quedan);
    expect(r.retirados).toEqual([A]);
    expect(r.elementos.map((e: { tipo: string }) => e.tipo)).toEqual(['config', 'volumen', 'volumen']);
    expect(r.skyway.inventario.proyectos.map((p: { id: string }) => p.id)).toEqual([B]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
