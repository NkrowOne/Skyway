/**
 * Los registros de los despliegues van en su tabla. Una base de una versión
 * anterior los tiene en la fila del despliegue: se leen igual, se trasladan por
 * lotes aunque se interrumpa, y las columnas antiguas no se tocan.
 */
import Database from 'better-sqlite3';
import path from 'path';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { config } from '../src/config';
import {
  closeDb, createProject, createService, deleteService, getDeployment, initDb, createDeployment, negocioAll, negocioGet, negocioRun,
  saveDeploymentRuntimeLogs, updateDeployment,
} from '../src/db';
import { detenerTraslado, trasladarLote, trasladarRegistros } from '../src/trasladoregistros';

let servicio: string;

/** Un despliegue como lo dejaba la versión anterior: sin fila en `deployment_logs`. */
function antiguo(logs: string, ejecucion: string | null): string {
  const { id } = createDeployment(servicio, 'manual');
  negocioRun('DELETE FROM deployment_logs WHERE deployment_id = ?', id);
  negocioRun('UPDATE deployments SET logs = ?, runtime_logs = ? WHERE id = ?', logs, ejecucion, id);
  return id;
}
const leido = (id: string) => {
  const d = getDeployment(id)!;
  return [d.logs, d.runtime_logs ?? null];
};
const trasladados = () => negocioGet<{ n: number }>('SELECT count(*) AS n FROM deployment_logs')!.n;

initDb();
beforeEach(() => {
  negocioRun('DELETE FROM deployments');
  if (!servicio) {
    const p = createProject('Registros', 'registros');
    servicio = createService(p.id, 'web', 'web', 'image', { image: 'nginx:1' } as never).id;
  }
});
afterAll(() => closeDb());

it('uno nuevo escribe y lee en su tabla; la fila del despliegue queda sin registros', () => {
  const { id } = createDeployment(servicio, 'manual');
  updateDeployment(id, { logs: 'compilando\n', status: 'building' });
  saveDeploymentRuntimeLogs(id, 'escuchando');
  expect(leido(id)).toEqual(['compilando\n', 'escuchando']);
  expect(getDeployment(id)!.status).toBe('building');
  expect(negocioGet('SELECT logs, runtime_logs FROM deployments WHERE id = ?', id)).toEqual({ logs: '', runtime_logs: null });
});

it('uno antiguo se lee sin trasladar, y escribir una parte conserva la otra', () => {
  const id = antiguo('log viejo', null);
  expect(leido(id)).toEqual(['log viejo', null]);
  saveDeploymentRuntimeLogs(id, 'salida');
  expect(leido(id)).toEqual(['log viejo', 'salida']);
});

it('el traslado interrumpido sigue donde quedó y todo se lee igual', async () => {
  const ids = Array.from({ length: 7 }, (_, i) => antiguo(`registro ${i} ñ`, i % 2 ? `salida ${i}` : null));
  const antes = ids.map(leido);
  expect(trasladarLote(0, 3)).not.toBeNull();
  expect(trasladados()).toBe(3);
  // Otro arranque: empieza desde el principio y completa lo que falta.
  await trasladarRegistros();
  expect(trasladados()).toBe(7);
  expect(ids.map(leido)).toEqual(antes);
  expect(negocioAll<{ logs: string }>('SELECT logs FROM deployments ORDER BY rowid').map((f) => f.logs)).toEqual(antes.map(([l]) => l));
});

it('el apagado detiene el traslado', async () => {
  for (let i = 0; i < 120; i++) antiguo('x', null);
  const fin = trasladarRegistros();
  detenerTraslado();
  await fin;
  expect(trasladados()).toBe(50);
});

it('una versión anterior abre la base y encuentra los registros antiguos', async () => {
  const id = antiguo('de antes', 'salida');
  await trasladarRegistros();
  const otra = new Database(path.join(config.dataDir, 'skyway.db'), { readonly: true });
  expect(otra.prepare('SELECT logs, runtime_logs FROM deployments WHERE id = ?').get(id)).toEqual({ logs: 'de antes', runtime_logs: 'salida' });
  otra.close();
});

it('al borrar el servicio se borran sus registros', () => {
  createDeployment(servicio, 'manual');
  deleteService(servicio);
  expect(trasladados()).toBe(0);
  servicio = '';
});
