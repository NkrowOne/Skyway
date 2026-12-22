import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// La parte de la restauración de prueba que lee los volcados de los proyectos
// (scripts/copias/prueba-volcados.sh), con un restic de mentira que entrega
// ficheros locales. El circuito con restic de verdad está en prueba-real.sh.

const MODULO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/copias/prueba-volcados.sh');
const FIN_PG = '--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict abc\n';
const RELLENO = 'insert into clientes values (1);\n'.repeat(5000);

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volcados-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

interface Volcado { plantilla: string; datos: Buffer | null; estado?: string }

function comprobar(volcados: Volcado[]) {
  const elementos = volcados.map((v, i) => {
    if (v.datos) fs.writeFileSync(path.join(dir, `snap${i}`), v.datos);
    else fs.rmSync(path.join(dir, `snap${i}`), { force: true });
    return { tipo: 'volcado', servicio: `svc_${i}`, plantilla: v.plantilla, estado: v.estado ?? 'ok', snapshot: `snap${i}`, ruta: `/volcados/svc_${i}/v.gz` };
  });
  const servicios = volcados.map((_, i) => ({ id: `svc_${i}`, slug: `db${i}` }));
  const manifiesto = path.join(dir, 'manifiesto.json');
  fs.writeFileSync(manifiesto, JSON.stringify({ skyway: { inventario: { proyectos: [{ slug: 'demo', servicios }] } }, elementos: [{ tipo: 'config', estado: 'ok' }, ...elementos] }));
  const guion = `set -Eeuo pipefail; restic_() { cat "$DIR/$3"; }; source "$MODULO"; comprobar_volcados_copia "$DIR/manifiesto.json"`;
  const r = spawnSync('bash', ['-c', guion], { env: { ...process.env, DIR: dir, MODULO }, encoding: 'utf8' });
  return { codigo: r.status, texto: r.stdout, error: r.stderr };
}

describe('lectura de los volcados en la restauración de prueba', () => {
  it('da por buenos los volcados completos de cada motor', () => {
    const r = comprobar([
      { plantilla: 'postgres', datos: gzipSync(RELLENO + FIN_PG) },
      { plantilla: 'mysql', datos: gzipSync(`${RELLENO}-- Dump completed on 2026-12-22  3:30:00\n`) },
      { plantilla: 'mongo', datos: gzipSync(Buffer.from([0x6d, 0xe2, 0x99, 0x81, 0, 0, 1, 2])) },
    ]);
    expect(r).toEqual({ codigo: 0, texto: ' Bases de los proyectos leídas enteras: 3.', error: '' });
  });

  it('falla con un volcado que termina antes de tiempo y dice cuál es', () => {
    const r = comprobar([
      { plantilla: 'postgres', datos: gzipSync(RELLENO + FIN_PG) },
      { plantilla: 'postgres', datos: gzipSync(RELLENO) },
    ]);
    expect(r.codigo).toBe(1);
    expect(r.texto).toContain('leídas enteras: 1.');
    expect(r.texto).toContain('No se pueden leer enteras: demo/db1.');
  });

  it('falla con un fichero cortado, vacío o que no está', () => {
    const entero = gzipSync(RELLENO + FIN_PG);
    for (const datos of [entero.subarray(0, entero.length - 20), gzipSync(''), null]) {
      expect(comprobar([{ plantilla: 'postgres', datos }]).codigo).toBe(1);
      expect(comprobar([{ plantilla: 'mongo', datos }]).codigo).toBe(1);
    }
  });

  it('avisa, sin fallar, de las bases que no tienen volcado', () => {
    const r = comprobar([{ plantilla: 'postgres', datos: null, estado: 'omitido' }]);
    expect(r.codigo).toBe(0);
    expect(r.texto).toBe(' Bases de los proyectos leídas enteras: 0. Sin volcado en esta copia: 1.');
  });
});
