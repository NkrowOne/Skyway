/**
 * Una base creada antes de «al cobrar» tiene en `quotes` la restricción antigua
 * (`recurring_start` solo «al aceptar» o «manual»). Al arrancar, la tabla se
 * rehace con la restricción nueva sin perder un solo presupuesto ni lo que
 * cuelga de ellos (versiones, eventos), y una sola vez.
 */
import Database from 'better-sqlite3';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { config } from '../src/config';
import { closeDb, initDb, negocioAll, negocioGet } from '../src/db';
import { acceptQuote, createQuote, getQuote, sendQuote } from '../src/quotes';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

const VIEJA = "CHECK (recurring_start IN ('on_accept','manual'))";
const NUEVA = "CHECK (recurring_start IN ('on_accept','on_payment','manual'))";
const ruta = () => path.join(config.dataDir, 'skyway.db');
const sqlDeQuotes = (raw: Database.Database) => (raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'quotes'").get() as { sql: string }).sql;

/** Deja `quotes` como la creó la versión anterior: sin las columnas nuevas y con la restricción antigua. */
function envejecer(): void {
  const raw = new Database(ruta());
  raw.pragma('foreign_keys = OFF');
  raw.exec("UPDATE quotes SET recurring_start = 'on_accept' WHERE recurring_start = 'on_payment'");
  raw.exec('ALTER TABLE quotes DROP COLUMN payment_reminders');
  raw.exec('ALTER TABLE quotes DROP COLUMN payment_reminder_at');
  const sql = sqlDeQuotes(raw);
  expect(sql).toContain(NUEVA);
  raw.exec(sql.replace(NUEVA, VIEJA).replace(/^CREATE TABLE\s+("?)quotes\1/i, 'CREATE TABLE quotes_vieja'));
  raw.exec('INSERT INTO quotes_vieja SELECT * FROM quotes');
  raw.exec('DROP TABLE quotes');
  raw.exec('ALTER TABLE quotes_vieja RENAME TO quotes');
  raw.exec('CREATE INDEX IF NOT EXISTS idx_quotes_ws ON quotes(workspace_id, created_at)');
  raw.exec('CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes(status, valid_until)');
  expect(sqlDeQuotes(raw)).toContain(VIEJA);
  expect(() => raw.exec("UPDATE quotes SET recurring_start = 'on_payment'")).toThrow(/CHECK/);
  raw.close();
}

afterAll(() => {
  closeDb();
});

describe('la tabla de presupuestos se rehace con la restricción nueva', () => {
  it('conserva los presupuestos, sus versiones y sus eventos, y admite «al cobrar»', async () => {
    initDb();
    configurarLegal();
    setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21 });
    const lineas = [
      { label: 'Diseño web', qty: 1, unitCents: 90000, period: 'once' as const },
      { label: 'Mantenimiento', qty: 2, unitCents: 1500, period: 'monthly' as const },
    ];
    const borrador = createQuote({ customerName: 'Borrador SL', email: 'b@vieja.test', title: 'Borrador', lines: lineas, recurringStart: 'manual' }, 'admin', null);
    const enviado = await sendQuote(createQuote({ customerName: 'Enviada SL', email: 'e@vieja.test', title: 'Enviado', lines: lineas, recurringStart: 'on_accept' }, 'admin', null), { sendEmail: false }, 'admin');
    const aceptado = await sendQuote(createQuote({ customerName: 'Aceptada SL', email: 'a@vieja.test', title: 'Aceptado', lines: lineas, recurringStart: 'on_accept' }, 'admin', null), { sendEmail: false }, 'admin');
    acceptQuote(getQuote(aceptado.quote.id)!, { version: 1, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL }, { via: 'client_link', ip: '203.0.113.9', ua: 'pruebas' });

    const foto = () => ({
      quotes: negocioAll<Record<string, unknown>>('SELECT id, number, status, recurring_start, lines, workspace_id, accepted_at, recurring_activated_at, deposit_invoice_id, public_token_hash FROM quotes ORDER BY id'),
      versiones: negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM quote_versions')!.n,
      eventos: negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM quote_events')!.n,
    });
    const antes = foto();
    expect(antes.quotes).toHaveLength(3);
    expect(antes.versiones).toBeGreaterThanOrEqual(2);
    expect(antes.eventos).toBeGreaterThanOrEqual(3);

    closeDb();
    envejecer();
    initDb();
    configurarLegal();

    expect(foto()).toEqual(antes);
    const raw = new Database(ruta(), { readonly: true });
    try {
      const sql = sqlDeQuotes(raw);
      expect(sql).toContain(NUEVA);
      expect(sql).not.toContain(VIEJA);
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('quotes_inicio', 'quotes_vieja')").all()).toEqual([]);
      const indices = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'quotes'").all() as { name: string }[]).map((i) => i.name);
      expect(indices).toEqual(expect.arrayContaining(['idx_quotes_ws', 'idx_quotes_status']));
      expect(raw.pragma('foreign_key_check')).toEqual([]);
    } finally {
      raw.close();
    }
    // Las columnas nuevas vuelven con su valor por defecto.
    expect(getQuote(borrador.id)).toMatchObject({ payment_reminders: 0, payment_reminder_at: null });
    // Y ya se puede guardar «al cobrar» (lo que la restricción antigua rechazaba).
    const nuevo = createQuote({ customerName: 'Nueva SL', email: 'n@nueva.test', title: 'Nuevo', lines: lineas }, 'admin', null);
    expect(getQuote(nuevo.id)!.recurring_start).toBe('on_payment');
    // Las claves ajenas siguen vigentes tras rehacer la tabla.
    expect(negocioGet<{ foreign_keys: number }>('PRAGMA foreign_keys')!.foreign_keys).toBe(1);
    expect(enviado.quote.id).toBeTruthy();
  });

  it('un segundo arranque no vuelve a tocar la tabla', () => {
    const antes = negocioGet<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'quotes'")!.sql;
    closeDb();
    initDb();
    configurarLegal();
    expect(negocioGet<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'quotes'")!.sql).toBe(antes);
  });
});
