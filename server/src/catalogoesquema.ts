/**
 * Esquema del catálogo ordenado por servicios: el tipo «Correo» y el servicio al
 * que pertenece cada producto (`catalog_products.service_group`).
 *
 * Un producto tiene una sola forma de cobro. Por eso un servicio que lleva un
 * pago único y una cuota («Solo correo Negocio») son dos productos, y sin nada
 * que los una aparecían sueltos: el alta en un sitio y los buzones en otro.
 * `service_group` guarda el nombre del servicio que comparten.
 *
 * Una base anterior tiene la restricción de `category` sin «correo», y SQLite no
 * deja cambiar un CHECK con ALTER: se rehace la tabla con el procedimiento que
 * documenta SQLite (tabla nueva, copia, borrado y renombrado), con las claves
 * ajenas apagadas para que borrar la tabla vieja no afecte a los tramos, a las
 * suscripciones ni a los cargos que la nombran. En ese mismo paso, y una sola
 * vez, los productos de correo que estaban en «A medida» pasan a su tipo y cada
 * producto recibe el servicio que dice su nombre. Después todo se cambia desde
 * el catálogo: un arranque posterior no vuelve a tocar nada.
 */
import type Database from 'better-sqlite3';

/** La restricción de `category`, con los tipos que admita la base. */
const CHECK_TIPOS = /CHECK\s*\(\s*category\s+IN\s*\(([^)]*)\)\s*\)/i;
const CHECK_NUEVO = "CHECK (category IN ('web','correo','ia','app','hosting','bbdd','dominio','soporte','custom'))";

/** Lo que añade al nombre del servicio cada forma de cobro: «…, alta», «…: buzón al año», «…, cuota anual». */
const SUFIJO_DE_COBRO = /^(.*\S)\s*[:,]\s*(?:alta|cuota(?:\s+(?:mensual|anual))?|buzón al (?:año|mes)|año|mes)$/iu;

/** «Web Esencial, cuota anual» → «Web Esencial». Null si el nombre no lleva forma de cobro. */
export function servicioDelNombre(nombre: string): string | null {
  return SUFIJO_DE_COBRO.exec(nombre.trim())?.[1] ?? null;
}

/** Idempotente: solo actúa en una base cuyo catálogo no conoce todavía el tipo «Correo». */
export function ordenarCatalogoPorServicios(db: Database.Database): void {
  const fila = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'catalog_products'").get() as { sql: string } | undefined;
  const tipos = fila && CHECK_TIPOS.exec(fila.sql)?.[1];
  if (!fila || !tipos || tipos.includes("'correo'")) return;
  const nueva = fila.sql.replace(CHECK_TIPOS, CHECK_NUEVO).replace(/^CREATE TABLE\s+("?)catalog_products\1/i, 'CREATE TABLE catalog_products_nueva');
  if (!/^CREATE TABLE catalog_products_nueva/.test(nueva)) return;
  const contar = (tabla: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${tabla}`).get() as { n: number }).n;
  const rotas = () => (db.pragma('foreign_key_check') as unknown[]).length;
  const antes = contar('catalog_products');
  const rotasAntes = rotas();
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS catalog_products_nueva');
      db.exec(nueva);
      db.exec('INSERT INTO catalog_products_nueva SELECT * FROM catalog_products');
      if (contar('catalog_products_nueva') !== antes) throw new Error('La copia del catálogo no cuadra: no se cambia nada.');
      db.exec('DROP TABLE catalog_products');
      db.exec('ALTER TABLE catalog_products_nueva RENAME TO catalog_products');
      // Es correo lo que activa el correo o crea buzones, y lo que se cobra por buzón.
      db.exec(`
        UPDATE catalog_products SET category = 'correo'
        WHERE category = 'custom'
          AND (CASE WHEN json_valid(provision) THEN json_extract(provision, '$.kind') END IN ('mail', 'mailboxes') OR lower(unit) = 'buzón')
      `);
      const poner = db.prepare('UPDATE catalog_products SET service_group = ? WHERE id = ? AND service_group IS NULL');
      for (const p of db.prepare('SELECT id, name FROM catalog_products').all() as { id: string; name: string }[]) {
        const servicio = servicioDelNombre(p.name);
        if (servicio) poner.run(servicio, p.id);
      }
      if (rotas() > rotasAntes) throw new Error('Las referencias al catálogo no cuadran: no se cambia nada.');
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}
