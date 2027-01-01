/**
 * Tarjeta guardada y cobro de las renovaciones anuales (`tarjetaguardada.ts`,
 * `avisorenovacion.ts` y `cobrotarjeta.ts`).
 *
 * - `tarjetas_guardadas`: el permiso del cliente (texto, versión, fecha, IP y
 *   persona) y lo único que se guarda de su tarjeta: marca, cuatro últimas
 *   cifras y caducidad. El número lo tiene Stripe. Una fila no se borra al
 *   quitar la tarjeta: es la prueba del permiso y de su retirada. `solo_dominios` es
 *   el alcance de lo que autorizó. Una fila sin leer con `retirada_at` ya no vale:
 *   se lee solo para eliminar la tarjeta en Stripe.
 * - `avisos_renovacion`: el correo que anuncia el importe y la fecha, 30 días
 *   antes, y la tarjeta que nombra (vacía si no lleva). Sin uno enviado, o si el
 *   correo ha vuelto (`correo_id`), no se cobra con ella ni se aplica una subida.
 * - `cobros_tarjeta`: UNA fila por factura, escrita antes de pedir el cobro a
 *   Stripe: la clave única impide cobrarla dos veces.
 * - `cuotas_vigentes`: el último precio de cada cuota anual que conoce el cliente.
 * - `cargos_cuota`: el cargo de una factura del mes: importe, día y dónde, y cuándo
 *   salió el correo que lo anuncia. Sin `anunciado_at` no se cobra (`cargocuota.ts`).
 *
 * Una fila de `tarjetas_guardadas` puede ser también una cuenta bancaria (`tipo`
 * `sepa_debit`): `banco` y `ultimos4` son de su IBAN y `mandato`, la referencia de la
 * domiciliación en Stripe. `cuota`: autorizó también la factura de cada mes, y
 * `cuota_precios`, lo que costaba entonces cada cuota.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaTarjetaGuardada(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tarjetas_guardadas (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      session_id TEXT NOT NULL UNIQUE,
      invoice_id TEXT,
      customer_id TEXT NOT NULL,
      payment_method_id TEXT,
      marca TEXT,
      ultimos4 TEXT,
      caduca_mes INTEGER,
      caduca_anio INTEGER,
      modo TEXT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'por_leer', 'activa', 'retirada', 'descartada')),
      permiso_version TEXT NOT NULL,
      permiso_texto TEXT NOT NULL,
      solo_dominios INTEGER NOT NULL,
      permiso_at INTEGER NOT NULL,
      permiso_via TEXT NOT NULL,
      permiso_ip TEXT NOT NULL DEFAULT '',
      permiso_ua TEXT NOT NULL DEFAULT '',
      permiso_user_id TEXT,
      activa_at INTEGER,
      retirada_at INTEGER,
      retirada_por TEXT,
      quitar_en_stripe INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tarjetas_guardadas_activa ON tarjetas_guardadas(workspace_id) WHERE estado = 'activa';
    CREATE INDEX IF NOT EXISTS idx_tarjetas_guardadas_estado ON tarjetas_guardadas(estado);

    CREATE TABLE IF NOT EXISTS avisos_renovacion (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      vence_at INTEGER NOT NULL,
      dominio INTEGER NOT NULL,
      tarjeta_id TEXT NOT NULL DEFAULT '',
      lineas TEXT NOT NULL,
      total_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      cobrar_at INTEGER,
      estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'enviando', 'enviado')),
      intentos INTEGER NOT NULL DEFAULT 0,
      ultimo_error TEXT,
      intento_at INTEGER,
      enviado_at INTEGER,
      correo_id TEXT,
      created_at INTEGER NOT NULL,
      baja_at INTEGER,
      recordado_at INTEGER,
      UNIQUE (workspace_id, vence_at, dominio, tarjeta_id)
    );

    CREATE TABLE IF NOT EXISTS cobros_tarjeta (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL UNIQUE,
      workspace_id TEXT NOT NULL,
      tarjeta_id TEXT,
      estado TEXT NOT NULL CHECK (estado IN ('en_curso', 'cobrado', 'rechazado', 'confirmar', 'retenido', 'anulado')),
      importe_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      payment_intent_id TEXT,
      motivo TEXT,
      cliente_por_avisar INTEGER NOT NULL DEFAULT 0,
      cliente_intentos INTEGER NOT NULL DEFAULT 0,
      cliente_avisado_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cobros_tarjeta_estado ON cobros_tarjeta(estado);

    CREATE TABLE IF NOT EXISTS cargos_cuota (
      invoice_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      tarjeta_id TEXT NOT NULL,
      importe_cents INTEGER NOT NULL,
      cobrar_at INTEGER NOT NULL,
      anunciado_at INTEGER,
      correo_id TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cuotas_vigentes (
      subscription_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      unit_cents INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}
