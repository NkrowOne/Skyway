/**
 * Skyway se apaga de golpe en cualquier punto. Mientras se vigila, cada vez que
 * algo queda escrito de verdad en la base (una escritura suelta o el final de
 * una transacción) se guarda una copia: es justo lo que encontraría el proceso
 * al volver a arrancar si se hubiera cortado la luz ahí.
 *
 * Se importa antes de `initDb()`: cambia `prepare` y `transaction` de better-sqlite3.
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { config } from '../src/config';
import { closeDb, initDb, negocioAll } from '../src/db';
import { reiniciarAvisosParaPruebas } from '../src/requests';
import { olvidarSesionesParaPruebas } from '../src/sesionesstripe';
import { olvidarLecturaParaPruebas } from '../src/transferencias';

type Base = Database.Database;
const proto = Database.prototype as unknown as { prepare: (this: Base, sql: string) => Database.Statement; transaction: (this: Base, fn: (...a: unknown[]) => unknown) => (...a: unknown[]) => unknown };
const original = { prepare: proto.prepare, transaction: proto.transaction };

export interface Corte {
  /** Lo último que se escribió antes del corte. */
  tras: string;
  base: Buffer;
}
let cortes: Corte[] | null = null;
let abierta: Base | null = null;
let ultima = '';

const resumen = (sql: string) => sql.replace(/\s+/g, ' ').trim().slice(0, 70);
function anotar(base: Base, tras: string): void {
  if (!cortes || base.inTransaction) return;
  cortes.push({ tras, base: base.serialize() });
}

proto.prepare = function (sql) {
  const s = original.prepare.call(this, sql);
  abierta = this;
  if (s.readonly) return s;
  const base = this;
  for (const metodo of ['run', 'get', 'all'] as const) {
    const hacer = s[metodo].bind(s) as (...a: unknown[]) => unknown;
    (s as unknown as Record<string, unknown>)[metodo] = (...a: unknown[]) => {
      const r = hacer(...a);
      ultima = resumen(sql);
      anotar(base, ultima);
      return r;
    };
  }
  return s;
};
proto.transaction = function (fn) {
  const tx = original.transaction.call(this, fn);
  const base = this;
  return (...a: unknown[]) => {
    const r = tx(...a);
    anotar(base, `transacción (${ultima})`);
    return r;
  };
};

/** Copias de la base en cada punto donde la operación ha dejado algo escrito. La primera, sin nada hecho. */
export async function cortesDe(operacion: () => Promise<unknown>): Promise<Corte[]> {
  const lista: Corte[] = [{ tras: 'nada', base: abierta!.serialize() }];
  cortes = lista;
  try {
    await operacion();
  } finally {
    cortes = null;
  }
  return lista;
}

/** Vuelve a arrancar con la base tal como estaba en el corte. */
export function arrancarCon(base: Buffer): void {
  closeDb();
  reiniciarAvisosParaPruebas();
  olvidarLecturaParaPruebas();
  olvidarSesionesParaPruebas();
  for (const cola of ['', '-wal', '-shm']) fs.rmSync(path.join(config.dataDir, `skyway.db${cola}`), { force: true });
  fs.writeFileSync(path.join(config.dataDir, 'skyway.db'), base);
  initDb();
}

/** Ids, claves y fechas cambian en cada intento: se cambian por su clase. */
function limpio(valor: unknown): unknown {
  if (typeof valor === 'number') return valor > 1_500_000_000_000 ? '<fecha>' : valor;
  if (typeof valor !== 'string') return valor;
  return valor
    .replace(/\b([a-z]{2,5})_[0-9a-f]{10,}\b/g, '$1_*')
    .replace(/\bSOL-[A-Z0-9]{4}\b/g, 'SOL-*')
    .replace(/\[ALTA-[0-9A-F]+\]/g, '[ALTA]')
    .replace(/\b[0-9a-f]{24,}\b/g, '<clave>')
    .replace(/[A-Za-z0-9_-]{40,}/g, '<clave>')
    .replace(/\b1[5-9]\d{11}\b/g, '<fecha>')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<fecha>');
}

/** Lo que cambia de un intento a otro sin decir nada: contadores, marcas de tiempo y el código de cliente, que es al azar. */
const COLUMNAS_SIN_VALOR = new Set(['attempts', 'intentos', 'updated_at', 'next_attempt_at', 'siguiente_at', 'last_used_at', 'client_code']);

/** Todo lo que hay en la base, sin lo que cambia de un intento a otro: una lista de filas por tabla. */
export function contenido(sin: readonly string[] = []): Record<string, string[]> {
  const tablas = negocioAll<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((t) => t.name);
  const r: Record<string, string[]> = {};
  for (const t of tablas.filter((x) => !sin.includes(x)).sort()) {
    const filas = negocioAll<Record<string, unknown>>(`SELECT * FROM "${t}"`);
    if (!filas.length) continue;
    r[t] = filas
      .map((f) =>
        JSON.stringify(
          Object.fromEntries(
            Object.entries(f)
              .filter(([k]) => !COLUMNAS_SIN_VALOR.has(k))
              .map(([k, v]) => [k, Buffer.isBuffer(v) ? '<datos>' : limpio(v)]),
          ),
        ),
      )
      .sort();
  }
  return r;
}

/** En qué se diferencian dos bases: las filas que faltan y las que sobran en cada tabla. */
export function diferencias(esperado: Record<string, string[]>, visto: Record<string, string[]>): string[] {
  const lista: string[] = [];
  for (const t of new Set([...Object.keys(esperado), ...Object.keys(visto)])) {
    const resto = [...(visto[t] ?? [])];
    for (const fila of esperado[t] ?? []) {
      const i = resto.indexOf(fila);
      if (i < 0) lista.push(`falta en ${t}: ${fila}`);
      else resto.splice(i, 1);
    }
    for (const fila of resto) lista.push(`sobra en ${t}: ${fila}`);
  }
  return lista;
}
