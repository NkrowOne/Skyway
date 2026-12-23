/**
 * Los dos ficheros SQLite de la analítica completa, en su propio volumen y
 * aparte de `skyway.db`: un envío masivo no puede bloquear ni llenar la base
 * donde están las facturas.
 *
 * - `medicion.db`: permisos (la prueba del consentimiento), totales por día y
 *   la prueba del permiso de cookies de las webs con contenido de otras empresas.
 *   Entra en las copias externas.
 * - `recorridos.db`: visitas y pasos. NO entra: restaurar una copia devolvería
 *   los recorridos de quien ha retirado el permiso.
 *
 * Los abren dos procesos: el medidor, que escribe, y Skyway, que consulta y
 * borra. Sin IP, sin navegador exacto y sin nada que diga quién es la persona.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { exigirFicherosNormales } from './fichero';

export interface Almacen {
  medicion: Database.Database;
  recorridos: Database.Database;
}

export const FICHEROS = { medicion: 'medicion.db', recorridos: 'recorridos.db', webs: 'webs.json', estado: 'estado.json', zonas: 'zonas.bin' } as const;

const ESQUEMA_MEDICION = `
  CREATE TABLE IF NOT EXISTS permisos (
    numero TEXT PRIMARY KEY,
    web TEXT NOT NULL,
    cuenta TEXT,
    version TEXT NOT NULL,
    at INTEGER NOT NULL,
    retirado_at INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_permisos_web ON permisos(web);
  CREATE INDEX IF NOT EXISTS idx_permisos_at ON permisos(at);
  CREATE TABLE IF NOT EXISTS totales_dia (
    web TEXT NOT NULL,
    dia TEXT NOT NULL,
    cuenta TEXT,
    aceptados INTEGER NOT NULL DEFAULT 0,
    rechazados INTEGER NOT NULL DEFAULT 0,
    retirados INTEGER NOT NULL DEFAULT 0,
    visitantes INTEGER NOT NULL DEFAULT 0,
    nuevos INTEGER NOT NULL DEFAULT 0,
    visitas INTEGER NOT NULL DEFAULT 0,
    paginas INTEGER NOT NULL DEFAULT 0,
    contactos INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (web, dia)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_totales_dia ON totales_dia(dia);
  -- El número lo crea el navegador: aparte de 'permisos', para que nunca valga para medir.
  CREATE TABLE IF NOT EXISTS pruebas_cookies (
    numero TEXT PRIMARY KEY,
    web TEXT NOT NULL,
    cuenta TEXT,
    version TEXT NOT NULL,
    opciones TEXT NOT NULL,
    una_vez INTEGER NOT NULL,
    at INTEGER NOT NULL,
    retirado_at INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_pruebas_web_at ON pruebas_cookies(web, at);
  CREATE INDEX IF NOT EXISTS idx_pruebas_web_version ON pruebas_cookies(web, version);
  CREATE TABLE IF NOT EXISTS textos_aviso (
    web TEXT NOT NULL,
    version TEXT NOT NULL,
    texto TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (web, version)
  ) WITHOUT ROWID;
`;

const ESQUEMA_RECORRIDOS = `
  CREATE TABLE IF NOT EXISTS visitas (
    id INTEGER PRIMARY KEY,
    web TEXT NOT NULL,
    cuenta TEXT,
    numero TEXT NOT NULL,
    dia TEXT NOT NULL,
    hora INTEGER NOT NULL,
    inicio INTEGER NOT NULL,
    fin INTEGER NOT NULL,
    nueva INTEGER NOT NULL,
    paginas INTEGER NOT NULL DEFAULT 0,
    segundos INTEGER NOT NULL DEFAULT 0,
    contactos INTEGER NOT NULL DEFAULT 0,
    pasos INTEGER NOT NULL DEFAULT 0,
    entrada TEXT NOT NULL,
    salida TEXT NOT NULL,
    origen TEXT NOT NULL,
    fuente TEXT NOT NULL,
    medio TEXT NOT NULL,
    campana TEXT NOT NULL,
    dispositivo TEXT NOT NULL,
    navegador TEXT NOT NULL,
    sistema TEXT NOT NULL,
    idioma TEXT NOT NULL,
    pantalla TEXT NOT NULL,
    pais TEXT,
    provincia TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_visitas_web_dia ON visitas(web, dia);
  CREATE INDEX IF NOT EXISTS idx_visitas_numero ON visitas(numero, fin);
  CREATE INDEX IF NOT EXISTS idx_visitas_dia ON visitas(dia);
  -- Una fila por página vista (tipo 'pagina') o acción; 'pagina' es su id en el navegador.
  CREATE TABLE IF NOT EXISTS pasos (
    visita INTEGER NOT NULL REFERENCES visitas(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    tipo TEXT NOT NULL,
    pagina TEXT NOT NULL,
    ruta TEXT NOT NULL,
    nombre TEXT NOT NULL DEFAULT '',
    segundos INTEGER NOT NULL DEFAULT 0,
    bajado INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (visita, n)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_pasos_pagina ON pasos(pagina) WHERE tipo = 'pagina';
`;

function abrir(fichero: string, esquema: string): Database.Database {
  exigirFicherosNormales(fichero);
  const db = new Database(fichero);
  // Dos procesos con el mismo fichero: el que llega segundo espera, no falla.
  db.pragma('busy_timeout = 5000');
  // Para devolver al disco lo borrado; solo cuenta en un fichero nuevo.
  db.pragma('auto_vacuum = INCREMENTAL');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  // El medidor no puede escribir fuera de su carpeta.
  db.pragma('temp_store = MEMORY');
  // Lo borrado se sobrescribe: retirar el permiso no deja el recorrido en el fichero.
  db.pragma('secure_delete = ON');
  db.exec(esquema);
  return db;
}

const marca = (db: Database.Database): number => db.pragma('user_version', { simple: true }) as number;

/**
 * Los dos ficheros llevan la misma marca. `recorridos.db` nunca va en las copias:
 * si falta o no es su pareja, `medicion.db` viene de una copia restaurada y puede
 * dar por vigente un permiso que se retiró después. No hay forma de saber cuáles,
 * así que se retiran todos: la web vuelve a preguntar. `pruebas_cookies` no se
 * toca: ahí el permiso lo guarda el navegador, y esto solo es su prueba.
 */
function emparejar(a: Almacen): void {
  a.medicion
    .transaction(() => {
      if (marca(a.medicion) !== 0 && marca(a.medicion) === marca(a.recorridos)) return;
      const nueva = crypto.randomInt(1, 2 ** 31);
      a.medicion.prepare('UPDATE permisos SET retirado_at = ? WHERE retirado_at IS NULL').run(Date.now());
      a.recorridos.exec('DELETE FROM visitas');
      // La última escritura es la de `medicion.db`: si se corta antes, se repite.
      a.recorridos.pragma(`user_version = ${nueva}`);
      a.medicion.pragma(`user_version = ${nueva}`);
    })
    .immediate();
}

export function abrirAlmacen(carpeta: string): Almacen {
  fs.mkdirSync(carpeta, { recursive: true });
  const a = {
    medicion: abrir(path.join(carpeta, FICHEROS.medicion), ESQUEMA_MEDICION),
    recorridos: abrir(path.join(carpeta, FICHEROS.recorridos), ESQUEMA_RECORRIDOS),
  };
  emparejar(a);
  return a;
}

export function cerrarAlmacen(a: Almacen): void {
  a.medicion.close();
  a.recorridos.close();
}

/** Lo que ocupa un fichero, sin lo ya libre dentro de él. */
export function bytesUsados(db: Database.Database): number {
  const n = (p: string) => db.pragma(p, { simple: true }) as number;
  return (n('page_count') - n('freelist_count')) * n('page_size');
}

const POR_TANDA = 500;
const respiro = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Borra por tandas, sin acaparar el fichero ni el hilo: puede haber cientos de miles de filas. */
async function borrarPorTandas(db: Database.Database, tabla: string, clave: string, donde: string, ...valores: unknown[]): Promise<number> {
  const borrar = db.prepare(`DELETE FROM ${tabla} WHERE ${clave} IN (SELECT ${clave} FROM ${tabla} WHERE ${donde} LIMIT ${POR_TANDA})`);
  let total = 0;
  for (;;) {
    const n = borrar.run(...valores).changes;
    total += n;
    if (n < POR_TANDA) break;
    await respiro();
  }
  if (total > 0) db.pragma('incremental_vacuum(4000)');
  return total;
}

export const borrarRecorridos = (a: Almacen, donde: 'web = ?' | 'numero = ?' | 'dia < ?', valor: string): Promise<number> =>
  borrarPorTandas(a.recorridos, 'visitas', 'id', donde, valor);

/** Todo lo de una web: al eliminarla o al suprimir su cuenta. Los permisos primero: sin ellos no entra nada nuevo. */
export async function borrarWeb(a: Almacen, web: string): Promise<void> {
  await borrarPorTandas(a.medicion, 'permisos', 'numero', 'web = ?', web);
  a.medicion.prepare('DELETE FROM totales_dia WHERE web = ?').run(web);
  await borrarPorTandas(a.medicion, 'pruebas_cookies', 'numero', 'web = ?', web);
  a.medicion.prepare('DELETE FROM textos_aviso WHERE web = ?').run(web);
  await borrarRecorridos(a, 'web = ?', web);
}

/** Las webs que tienen algo guardado. */
export function websGuardadas(a: Almacen): string[] {
  // De web en web por el índice: se pregunta cada minuto y `DISTINCT` recorrería todas las filas.
  const de = (db: Database.Database, tabla: string) =>
    (
      db
        .prepare(
          `WITH RECURSIVE w(web) AS (
             SELECT MIN(web) FROM ${tabla} UNION ALL SELECT (SELECT MIN(web) FROM ${tabla} WHERE web > w.web) FROM w WHERE w.web IS NOT NULL)
           SELECT web FROM w WHERE web IS NOT NULL`,
        )
        .all() as { web: string }[]
    ).map((f) => f.web);
  return [...new Set([...de(a.medicion, 'permisos'), ...de(a.medicion, 'totales_dia'), ...de(a.medicion, 'pruebas_cookies'), ...de(a.recorridos, 'visitas')])];
}

/** Las pruebas de permisos terminados antes de esa fecha, y los textos del aviso que ya no usa ninguna. */
export async function borrarPruebas(a: Almacen, finAntesDe: number, permisoMs: number): Promise<number> {
  const fin = 'MIN(at + ?, COALESCE(retirado_at, at + ?))';
  const permisos = await borrarPorTandas(a.medicion, 'permisos', 'numero', `${fin} < ?`, permisoMs, permisoMs, finAntesDe);
  // El del botón de un contenido termina en el momento.
  const cookies = await borrarPorTandas(a.medicion, 'pruebas_cookies', 'numero', `CASE una_vez WHEN 1 THEN at ELSE ${fin} END < ?`, permisoMs, permisoMs, finAntesDe);
  a.medicion.exec('DELETE FROM textos_aviso WHERE NOT EXISTS (SELECT 1 FROM pruebas_cookies p WHERE p.web = textos_aviso.web AND p.version = textos_aviso.version)');
  return permisos + cookies;
}

export const borrarTotales = (a: Almacen, dia: string): number => a.medicion.prepare('DELETE FROM totales_dia WHERE dia < ?').run(dia).changes;
