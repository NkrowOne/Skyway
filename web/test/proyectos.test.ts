import { describe, expect, it } from 'vitest';
import { buscarProyectos, porCliente } from '../src/proyectos';
import type { Project } from '../src/types';

const p = (id: string, name: string, client: string | null, extra: Partial<Project> = {}): Project => ({ id, name, slug: id, client, workspace_id: client && `w-${client}`, created_at: 0, ...extra });
const TODOS = [
  p('1', 'Reservas', 'Óptica Sol'),
  p('2', 'Suelto', null),
  p('3', 'Web', 'Óptica Sol', { openAlerts: 1, services: [{ id: 's', name: 'Tienda', type: 'git', config: {} }] }),
  p('4', 'Web', 'Bar Luna'),
];

describe('proyectos por cliente', () => {
  it('un grupo por cuenta, en orden alfabético, y lo que no tiene cuenta al final', () => {
    expect(porCliente(TODOS).map((g) => [g.cliente, g.cuentaId, g.proyectos.map((x) => x.id)])).toEqual([
      ['Bar Luna', 'w-Bar Luna', ['4']],
      ['Óptica Sol', 'w-Óptica Sol', ['3', '1']],
      [null, null, ['2']],
    ]);
  });

  it('dos cuentas con el mismo nombre no se mezclan', () => {
    expect(porCliente([p('1', 'A', 'Bar Luna', { workspace_id: 'w1' }), p('2', 'B', 'Bar Luna', { workspace_id: 'w2' })])).toHaveLength(2);
  });

  it('busca por cliente, proyecto o servicio, sin tildes', () => {
    expect(buscarProyectos(TODOS, 'optica').map((x) => x.id)).toEqual(['1', '3']);
    expect(buscarProyectos(TODOS, 'tienda').map((x) => x.id)).toEqual(['3']);
  });
});
