/** Calendario fiscal con avisos (`plazosfiscales.ts`). */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createInvoice, createUser, initDb, insertApiToken, negocioGet, negocioRun, setSetting } from '../src/db';
import { inicioDiaMadrid } from '../src/fechamadrid';
import { DatosGasto, anularGasto, crearGasto } from '../src/gastos';
import { idsOmitidos, listarPendientes, omitirPendiente } from '../src/pendientes';
import { AvisoFiscal, cambiarPlazo, diasEntre, listarPlazos, marcarPresentado, plazosFiscalesPendientes, setRegimenIva } from '../src/plazosfiscales';
import { crearEsquemaPlazos, idDePlazo, PLAZOS_SEMBRADOS } from '../src/plazosfiscalesesquema';
import { hashPassword, randomToken } from '../src/util';
import Database from 'better-sqlite3';

let app: FastifyInstance;
let headers: Record<string, string>;
let ws = '';

const madrid = (dia: string, h = 12): number => {
  const [a, m, d] = dia.split('-').map(Number);
  return inicioDiaMadrid(a, m, d) + h * 3_600_000;
};
const modelos = (anio: number): string[] => listarPlazos(anio).map((p) => `${p.modelo} ${p.periodo}`);
const avisos = (dia: string, h = 12): AvisoFiscal[] => plazosFiscalesPendientes(madrid(dia, h));

let n = 0;
const apuntar = (dia: string, cambios: Partial<DatosGasto> = {}) =>
  crearGasto(
    {
      fecha: dia, proveedor: 'Proveedor Ejemplo', nif: 'B12345674', pais: 'ES', numeroFactura: `R-${++n}`, concepto: 'Servicio', categoria: 'otros', baseCents: 10000, tipoIva: 21,
      cuotaIvaCents: 2100, clase: 'interior', deduciblePct: 100, retencionPct: 0, retencionCents: 0, retencionClase: null, workspaceId: null, periodicidad: 'unico', ...cambios,
    },
    null,
    'finanzas',
    madrid(dia),
  );

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${secreto}` };
  app = buildApp();
  await app.ready();
  ws = (await app.inject({ method: 'POST', url: '/api/workspaces', headers, payload: { name: 'Cliente' } })).json().workspace.id as string;
});
beforeEach(() => {
  setRegimenIva('trimestral');
  setSetting('pendientes.omitidos', null);
  negocioRun('DELETE FROM workspace_invoices');
  negocioRun('DROP TRIGGER IF EXISTS gastos_no_se_borra');
  negocioRun('DELETE FROM gastos WHERE anula_id IS NOT NULL');
  negocioRun('DELETE FROM gastos');
  negocioRun("UPDATE plazos_fiscales SET presentado_at = NULL, presentado_por = NULL, nota = ''");
});
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('qué plazos se aplican', () => {
  it('sin gastos ni ventas, solo los que tocan siempre', () => {
    expect(modelos(2027)).toEqual(['036 2027', '130 2027-1T', '303 2027-1T', '130 2027-2T', '303 2027-2T', '130 2027-3T', '303 2027-3T', '036 2028']);
    expect(modelos(2028)).toEqual(['130 2027-4T', '303 2027-4T', '390 2027']);
  });

  it('el 111 sale al apuntar un gasto con retención, en su trimestre, y se va al anularlo', async () => {
    const g = await apuntar('2027-05-10', { retencionPct: 15, retencionCents: 1500, retencionClase: 'profesional' });
    expect(modelos(2027).filter((m) => m.startsWith('111'))).toEqual(['111 2027-2T']);
    expect(modelos(2028)).toContain('190 2027');
    expect(modelos(2028)).not.toContain('180 2027');
    anularGasto(g.id, 'Repetido', 'finanzas', madrid('2027-05-11'));
    expect(modelos(2027).some((m) => m.startsWith('111'))).toBe(false);
  });

  it('con IVA anual desaparecen los 303 y aparece la declaración anual', () => {
    setRegimenIva('anual');
    expect([...modelos(2027), ...modelos(2028)].some((m) => m.startsWith('303') || m.startsWith('390'))).toBe(false);
    expect(modelos(2028)).toContain('IVA anual 2027');
  });

  it('el 349, con una compra o una venta en otro país de la Unión; el 347, al pasar de 3.005,06 €', async () => {
    await apuntar('2027-02-10', { pais: 'US', nif: '1' });
    expect(modelos(2027)).not.toContain('349 2027-1T');
    await apuntar('2027-02-10', { pais: 'IE', nif: 'IE1234567T' });
    expect(modelos(2027)).toContain('349 2027-1T');
    const venta = (cents: number, pais: string, dia: string) =>
      createInvoice({
        workspace_id: ws, period_start: 0, period_end: 0, status: 'issued', currency: 'EUR', subtotal_cents: cents, tax_cents: 0, tax_rate: 0, total_cents: cents, lines: '[]',
        client_country: pais, client_tax_id: 'B12345674', issued_at: madrid(dia),
      });
    venta(300_506, 'DE', '2027-08-01');
    expect(modelos(2027)).toContain('349 2027-3T');
    expect(modelos(2028)).not.toContain('347 2027');
    venta(1, 'ES', '2027-09-01');
    expect(modelos(2028)).toContain('347 2027');
  });
});

describe('avisos', () => {
  const del303 = (dia: string, h = 12): AvisoFiscal | undefined => avisos(dia, h).find((a) => a.id.startsWith('plazo:303-'));

  it('a 15, 7 y 2 días del límite para domiciliar, uno por escalón, y urgente al final', () => {
    expect(del303('2027-03-30')).toBeUndefined();
    expect(del303('2027-03-31')).toMatchObject({
      id: 'plazo:303-2027-1t:15',
      gravedad: 'atencion',
      titulo: 'Modelo 303: Declaración del IVA',
      detalle: 'El plazo del modelo 303 del primer trimestre termina el 20 de abril. Si domicilias el pago, termina el 15 de abril.',
      omitible: true,
    });
    expect(del303('2027-04-07')?.id).toBe('plazo:303-2027-1t:15');
    expect(del303('2027-04-08')).toMatchObject({ id: 'plazo:303-2027-1t:7', gravedad: 'atencion' });
    expect(del303('2027-04-13')).toMatchObject({ id: 'plazo:303-2027-1t:2', gravedad: 'urgente', omitible: false });
    expect(del303('2027-04-17')?.detalle).toBe('El plazo del modelo 303 del primer trimestre termina el 20 de abril. El plazo para domiciliar el pago terminó el 15 de abril.');
    expect(del303('2027-04-21')).toMatchObject({ id: 'plazo:303-2027-1t:pasado', gravedad: 'urgente', detalle: 'El plazo del modelo 303 del primer trimestre terminó el 20 de abril y no está marcado como presentado.' });
  });

  it('desaparece al marcarlo como presentado, y se puede deshacer', () => {
    const p = marcarPresentado('303-2027-1t', true, 'ana@example.com', madrid('2027-04-10'));
    expect(p).toMatchObject({ presentadoAt: madrid('2027-04-10'), presentadoPor: 'ana@example.com' });
    // Otra persona que lo marque después no cambia quién ni cuándo.
    expect(marcarPresentado('303-2027-1t', true, 'otra@example.com')).toMatchObject({ presentadoPor: 'ana@example.com' });
    expect(del303('2027-04-13')).toBeUndefined();
    marcarPresentado('303-2027-1t', false, 'ana@example.com');
    expect(del303('2027-04-13')).toBeDefined();
    expect(marcarPresentado('no-existe', true, 'ana@example.com')).toBeNull();
  });

  it('el cambio de hora de marzo no mueve el día de ningún aviso', () => {
    // El 28-3-2027 dura 23 horas. El 036 termina el 31: a las 00:30 y a las 23:30 faltan los mismos días.
    const escalon = (dia: string, h: number): string | undefined => avisos(dia, h).find((a) => a.id.startsWith('plazo:036-2027'))?.id;
    for (const h of [0.5, 23.5]) expect(escalon('2027-03-29', h)).toBe('plazo:036-2027:2');
    for (const h of [0.5, 12]) expect(escalon('2027-03-28', h)).toBe('plazo:036-2027:7');
    expect(diasEntre('2027-03-27', '2027-03-29')).toBe(2);
  });

  it('una fecha provisional lo dice, y en diciembre se pide revisar el calendario', () => {
    expect(avisos('2027-12-01').find((a) => a.tipo === 'calendario_fiscal')).toMatchObject({ id: 'calendario-fiscal:2028', gravedad: 'atencion' });
    expect(avisos('2027-11-30').some((a) => a.tipo === 'calendario_fiscal')).toBe(false);
    // Las de 2027 ya son oficiales.
    expect(avisos('2026-12-22')).toEqual([]);
    expect(avisos('2028-01-24').find((a) => a.id.startsWith('plazo:303-2027-4t'))?.detalle).toContain('La fecha es provisional');
  });

  it('entra en «Pendiente», y omitir un escalón no calla el siguiente', async () => {
    const ver = async (dia: string) => (await listarPendientes({ ahora: madrid(dia) })).pendientes.filter((p) => p.id.startsWith('plazo:303-'));
    expect(await ver('2027-04-01')).toMatchObject([{ grupo: 'facturacion', accion: 'Abrir el calendario fiscal' }]);
    setSetting('pendientes.omitidos', JSON.stringify(['plazo:303-2027-1t:15']));
    expect(idsOmitidos()).toHaveLength(1);
    expect(await ver('2027-04-02')).toEqual([]);
    expect(await ver('2027-04-08')).toHaveLength(1);
    expect(await omitirPendiente('plazo:no-existe', true)).toBe(false);
  });
});

describe('siembra y cambios', () => {
  it('sembrar dos veces no duplica ni pisa una fecha cambiada a mano', () => {
    expect(new Set(PLAZOS_SEMBRADOS.map(idDePlazo)).size).toBe(PLAZOS_SEMBRADOS.length);
    const db = new Database(':memory:');
    crearEsquemaPlazos(db);
    db.prepare("UPDATE plazos_fiscales SET hasta = '2027-04-22' WHERE id = '303-2027-1t'").run();
    crearEsquemaPlazos(db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM plazos_fiscales').get()).toEqual({ n: PLAZOS_SEMBRADOS.length });
    expect(db.prepare("SELECT hasta FROM plazos_fiscales WHERE id = '303-2027-1t'").get()).toEqual({ hasta: '2027-04-22' });
    db.close();
  });

  it('corrige el texto sembrado por una versión anterior, pero no uno cambiado a mano', () => {
    const db = new Database(':memory:');
    crearEsquemaPlazos(db);
    const concepto = () => db.prepare("SELECT concepto FROM plazos_fiscales WHERE id = '036-2028'").pluck().get();
    const poner = (texto: string) => db.prepare("UPDATE plazos_fiscales SET concepto = ? WHERE id = '036-2028'").run(texto);
    poner('Elegir o dejar la declaración anual del IVA para 2028');
    crearEsquemaPlazos(db);
    expect(concepto()).toBe('Elegir la declaración anual del IVA para 2028 o renunciar a ella');
    poner('Otro texto');
    crearEsquemaPlazos(db);
    expect(concepto()).toBe('Otro texto');
    db.close();
  });

  it('las fechas tienen que cuadrar entre sí', () => {
    expect(cambiarPlazo('130-2027-2t', { hasta: '2027-06-01' })).toBe('El plazo no puede terminar antes de empezar.');
    expect(cambiarPlazo('130-2027-2t', { domiciliarHasta: '2027-07-21' })).toBe('La fecha para domiciliar tiene que estar dentro del plazo.');
    expect(cambiarPlazo('130-2027-2t', { nota: 'Lo presenta el asesor' })).toMatchObject({ nota: 'Lo presenta el asesor', hasta: '2027-07-20' });
    expect(cambiarPlazo('no-existe', {})).toBeNull();
  });
});

describe('rutas', () => {
  it('leer, marcar y cambiar las fechas y el régimen con un token de la administración', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/accounting/plazos?year=2027', headers });
    expect(r.json()).toMatchObject({ year: 2027, regimenIva: 'trimestral' });
    expect(r.json().plazos).toHaveLength(8);
    const m = await app.inject({ method: 'POST', url: '/api/accounting/plazos/130-2027-1t/presentado', headers, payload: { presentado: true } });
    expect(m.json().plazo).toMatchObject({ presentadoPor: 'admin@test.local' });
    expect((await app.inject({ method: 'POST', url: '/api/accounting/plazos/xx/presentado', headers, payload: { presentado: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/accounting/plazos/130-2027-1t/presentado', headers, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/accounting/plazos/130-2027-1t', headers, payload: { nota: 'x' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/api/accounting/regimen-iva', headers, payload: { regimen: 'anual' } })).statusCode).toBe(200);
    expect(negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'tax_deadline_filed'")!.n).toBe(1);
  });
});
