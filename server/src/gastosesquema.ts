/**
 * Esquema de los gastos y facturas recibidas (`gastos.ts`). Va aparte porque lo
 * crea `initDb` (`db.ts`), que no puede importar la lógica.
 *
 * Un gasto apuntado no cambia ni se borra: corregirlo es anularlo con otra fila
 * en negativo y apuntarlo bien. Lo impiden dos disparadores; lo único que se
 * puede añadir después es el justificante que faltaba.
 *
 * Sin clave foránea a `workspaces`: el gasto se conserva seis años aunque la
 * cuenta del cliente se borre. Por eso lleva también su código (`NB-XXXX`).
 */
import type Database from 'better-sqlite3';

export function crearEsquemaGastos(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gastos (
      id TEXT PRIMARY KEY,
      -- Fecha de la factura, AAAA-MM-DD: un día del calendario, sin hora ni zona.
      fecha TEXT NOT NULL CHECK (fecha GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      proveedor TEXT NOT NULL,
      nif TEXT NOT NULL DEFAULT '',
      pais TEXT NOT NULL,
      numero_factura TEXT NOT NULL DEFAULT '',
      concepto TEXT NOT NULL,
      categoria TEXT NOT NULL,
      -- Siempre en euros: lo que se declara es el contravalor.
      base_cents INTEGER NOT NULL,
      tipo_iva REAL NOT NULL,
      cuota_iva_cents INTEGER NOT NULL,
      clase TEXT NOT NULL CHECK (clase IN ('interior', 'inversion_sujeto_pasivo', 'exenta', 'no_deducible')),
      deducible_pct REAL NOT NULL CHECK (deducible_pct BETWEEN 0 AND 100),
      -- IRPF que se retiene al proveedor y se ingresa por él: en negativo si el gasto va en negativo, 0 si no hay.
      retencion_pct REAL NOT NULL DEFAULT 0 CHECK (retencion_pct BETWEEN 0 AND 100),
      retencion_cents INTEGER NOT NULL DEFAULT 0,
      retencion_clase TEXT CHECK (retencion_clase IN ('profesional', 'alquiler')),
      -- Solo si el gasto es de un cliente (su dominio, su comisión).
      workspace_id TEXT,
      cliente TEXT NOT NULL DEFAULT '',
      periodicidad TEXT NOT NULL CHECK (periodicidad IN ('unico', 'mensual', 'anual')),
      -- La fila que esta anula, con los importes en negativo. Una vez como mucho.
      anula_id TEXT UNIQUE REFERENCES gastos(id),
      motivo TEXT NOT NULL DEFAULT '',
      -- El PDF, cifrado en DATA_DIR/gastos/<id>.enc.
      pdf_nombre TEXT NOT NULL DEFAULT '',
      pdf_sha256 TEXT,
      pdf_bytes INTEGER,
      apuntado_por TEXT NOT NULL,
      apuntado_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gastos_fecha ON gastos(fecha, apuntado_at);
    CREATE INDEX IF NOT EXISTS idx_gastos_ws ON gastos(workspace_id, fecha);
    CREATE INDEX IF NOT EXISTS idx_gastos_factura ON gastos(numero_factura, fecha);
    CREATE TRIGGER IF NOT EXISTS gastos_no_cambia BEFORE UPDATE ON gastos
      WHEN OLD.pdf_sha256 IS NOT NULL
        OR NEW.id IS NOT OLD.id OR NEW.fecha IS NOT OLD.fecha OR NEW.proveedor IS NOT OLD.proveedor OR NEW.nif IS NOT OLD.nif
        OR NEW.pais IS NOT OLD.pais OR NEW.numero_factura IS NOT OLD.numero_factura OR NEW.concepto IS NOT OLD.concepto
        OR NEW.categoria IS NOT OLD.categoria OR NEW.base_cents IS NOT OLD.base_cents OR NEW.tipo_iva IS NOT OLD.tipo_iva
        OR NEW.cuota_iva_cents IS NOT OLD.cuota_iva_cents OR NEW.clase IS NOT OLD.clase OR NEW.deducible_pct IS NOT OLD.deducible_pct
        OR NEW.retencion_pct IS NOT OLD.retencion_pct OR NEW.retencion_cents IS NOT OLD.retencion_cents OR NEW.retencion_clase IS NOT OLD.retencion_clase
        OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.cliente IS NOT OLD.cliente OR NEW.periodicidad IS NOT OLD.periodicidad
        OR NEW.anula_id IS NOT OLD.anula_id OR NEW.motivo IS NOT OLD.motivo
        OR NEW.apuntado_por IS NOT OLD.apuntado_por OR NEW.apuntado_at IS NOT OLD.apuntado_at
      BEGIN SELECT RAISE(ABORT, 'un gasto apuntado no cambia: se anula y se apunta otro'); END;
    CREATE TRIGGER IF NOT EXISTS gastos_no_se_borra BEFORE DELETE ON gastos
      BEGIN SELECT RAISE(ABORT, 'un gasto apuntado no se borra: se anula'); END;
  `);
}
