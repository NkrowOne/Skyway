/**
 * Libros registro en el Excel oficial de la Agencia Tributaria
 * (`librosregistro.ts`, `xlsx.ts`). Todos los datos son inventados.
 */
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { config } from '../src/config';
import { setBillingProfile, getBillingProfile } from '../src/company';
import { closeDb, createInvoice, createUser, initDb, insertApiToken, listAudit, negocioRun } from '../src/db';
import { anioMadrid, diaMadrid, inicioDiaMadrid } from '../src/fechamadrid';
import { DatosGasto, anularGasto, cierreDelAnio, crearGasto } from '../src/gastos';
import { ClaveComprobacion, LibrosRegistro, libroXlsx, librosRegistro, nombreDelLibro, sumasDelLibro } from '../src/librosregistro';
import { facturasDelLibro, libroRegistroCsv } from '../src/libroregistro';
import { InvoiceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { Celda, columna, escribirXlsx } from '../src/xlsx';
import { leerEntradaZip, leerIndiceZip } from '../src/zip';

let app: FastifyInstance;
let headers: Record<string, string>;
let ws = '';

/** Un instante en Madrid: día AAAA-MM-DD, hora y minuto. */
const madrid = (dia: string, h = 12, m = 0): number => {
  const [a, mes, d] = dia.split('-').map(Number);
  return inicioDiaMadrid(a, mes, d) + (h * 60 + m) * 60_000;
};

let n = 0;
function factura(cambios: Partial<InvoiceRow> = {}): InvoiceRow {
  n += 1;
  return createInvoice({
    workspace_id: ws,
    period_start: madrid('2027-01-01'),
    period_end: madrid('2027-02-01'),
    status: 'issued',
    currency: 'EUR',
    subtotal_cents: 10000,
    tax_cents: 2100,
    tax_rate: 21,
    tax_breakdown: JSON.stringify([{ rate: 21, base_cents: 10000, quota_cents: 2100 }]),
    total_cents: 12100,
    lines: '[]',
    number: `FRA-2027-${String(n).padStart(4, '0')}`,
    client_name: 'Panadería Ejemplo',
    client_tax_id: 'B12345674',
    client_country: 'ES',
    issued_at: madrid('2027-02-10'),
    locked: 1,
    ...cambios,
  });
}

const gasto = (cambios: Partial<DatosGasto> = {}): DatosGasto => ({
  fecha: '2027-02-10',
  proveedor: 'Proveedor Ejemplo',
  nif: 'B12345674',
  pais: 'ES',
  numeroFactura: `R-${++n}`,
  concepto: 'Servicio',
  categoria: 'otros',
  baseCents: 10000,
  tipoIva: 21,
  cuotaIvaCents: 2100,
  clase: 'interior',
  deduciblePct: 100,
  retencionPct: 0,
  retencionCents: 0,
  retencionClase: null,
  workspaceId: null,
  periodicidad: 'unico',
  ...cambios,
});
const apuntar = (cambios: Partial<DatosGasto> = {}, dia = '2027-02-15') => crearGasto(gasto(cambios), null, 'finanzas', madrid(dia));

/** Una celda por su columna («A», «AF»), en claro. */
function celda(fila: { celdas: Celda[] }, col: string): string | number | null {
  const i = fila.celdas.findIndex((_, k) => columna(k) === col);
  const c = fila.celdas[i];
  if (c === null || typeof c === 'string') return c === '' ? null : c;
  return 'dia' in c ? c.dia : 'n' in c ? c.n : c.importe;
}
const claves = (l: LibrosRegistro): ClaveComprobacion[] => l.comprobaciones.map((c) => c.clave);

async function xlsxA(buf: Buffer, entrada: string): Promise<string> {
  const ruta = path.join(config.dataDir, `libro-${++n}.xlsx`);
  fs.writeFileSync(ruta, buf);
  const fh = await fs.promises.open(ruta, 'r');
  try {
    const e = (await leerIndiceZip(fh, buf.length, 50)).find((x) => x.nombre === entrada)!;
    return (await leerEntradaZip(fh, buf.length, e, 5_000_000)).toString('utf8');
  } finally {
    await fh.close();
  }
}

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${secreto}` };
  setBillingProfile({ ...getBillingProfile(), companyName: 'Muñoz Ejemplo, Ana', taxId: '12345678-Z' });
  app = buildApp();
  await app.ready();
  const r = await app.inject({ method: 'POST', url: '/api/workspaces', headers, payload: { name: 'Cliente' } });
  ws = r.json().workspace.id as string;
});
beforeEach(() => {
  n = 0;
  negocioRun('DELETE FROM workspace_invoices');
  // Los gastos no se borran (disparador): en las pruebas se quita para empezar cada una de cero.
  negocioRun('DROP TRIGGER IF EXISTS gastos_no_se_borra');
  negocioRun('DELETE FROM gastos WHERE anula_id IS NOT NULL');
  negocioRun('DELETE FROM gastos');
});
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('días de Madrid', () => {
  it('no dependen de la zona del servidor ni del cambio de hora', () => {
    expect(new Date(inicioDiaMadrid(2027, 4, 1)).toISOString()).toBe('2027-03-31T22:00:00.000Z');
    expect(new Date(inicioDiaMadrid(2028, 1, 1)).toISOString()).toBe('2027-12-31T23:00:00.000Z');
    for (const [m, d] of [[3, 28], [3, 29], [10, 31], [11, 1]]) expect(diaMadrid(inicioDiaMadrid(2027, m, d))).toBe(`2027-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
    expect(anioMadrid(Date.parse('2027-12-31T23:30:00Z'))).toBe(2028);
    expect(new Date(cierreDelAnio(2027)).toISOString()).toBe('2028-01-31T23:00:00.000Z');
  });
});

describe('facturas emitidas', () => {
  it('una factura con dos tipos de IVA da dos filas que suman el total', () => {
    factura({ subtotal_cents: 15000, tax_cents: 2600, total_cents: 17600, tax_breakdown: JSON.stringify([{ rate: 21, base_cents: 10000, quota_cents: 2100 }, { rate: 10, base_cents: 5000, quota_cents: 500 }]) });
    const l = librosRegistro(2027, 1);
    expect(l.emitidas.map((f) => [celda(f, 'U'), celda(f, 'V'), celda(f, 'W'), celda(f, 'X')])).toEqual([[121, 100, 21, 21], [55, 50, 10, 5]]);
    expect(sumasDelLibro(l.emitidas, 1).total).toEqual({ baseCents: 15000, ivaCents: 2600, retencionCents: 0, totalCents: 17600 });
    expect(celda(l.emitidas[0], 'F')).toBe('F1');
    expect(celda(l.emitidas[0], 'S')).toBe('S1');
    expect(celda(l.emitidas[0], 'P')).toBe('B12345674');
    expect(claves(l)).toEqual(['actividad']);
  });

  it('el trimestre sale del día de Madrid', () => {
    factura({ issued_at: madrid('2027-04-01', 0, 30) });
    factura({ issued_at: madrid('2027-12-31', 23, 30) });
    expect(librosRegistro(2027, 1).emitidas).toHaveLength(0);
    const filas = librosRegistro(2027, 4).emitidas;
    expect(filas.map((f) => [celda(f, 'A'), celda(f, 'B'), celda(f, 'I')])).toEqual([[2027, '2T', '2027-04-01'], [2027, '4T', '2027-12-31']]);
    expect(librosRegistro(2028, 1).emitidas).toHaveLength(0);
    expect(libroRegistroCsv(facturasDelLibro())).toContain(',2027-04-01,');
  });

  it('manda la fecha de la operación, y solo se escribe si es otra', () => {
    factura({ issued_at: madrid('2027-04-03'), operation_date: madrid('2027-03-31') });
    factura({ issued_at: madrid('2027-02-03'), operation_date: madrid('2027-02-03', 9) });
    const filas = librosRegistro(2027, 1).emitidas;
    expect(filas.map((f) => celda(f, 'J'))).toEqual([null, '2027-03-31']);
  });

  it('una rectificativa va en negativo, con su causa', () => {
    const original = factura();
    const simplificada = factura({ invoice_type: 'simplificada', client_tax_id: null, client_name: null });
    const negativa = { invoice_type: 'rectificativa', subtotal_cents: -10000, tax_cents: -2100, total_cents: -12100, tax_breakdown: JSON.stringify([{ rate: 21, base_cents: -10000, quota_cents: -2100 }]) } as const;
    factura({ ...negativa, number: 'REC-2027-0001', rectifies_invoice_id: original.id });
    factura({ ...negativa, number: 'REC-2027-0002', rectifies_invoice_id: original.id, rectify_cause: 'R3' });
    factura({ ...negativa, number: 'REC-2027-0003', rectifies_invoice_id: simplificada.id, rectify_cause: 'R4', client_tax_id: null });
    const l = librosRegistro(2027, 1);
    expect(l.emitidas.map((f) => [celda(f, 'F'), celda(f, 'U')])).toEqual([['F1', 121], ['F2', 121], ['R1', -121], ['R3', -121], ['R5', -121]]);
    expect(celda(l.emitidas[1], 'Q')).toBe('VENTAS A CONSUMIDOR FINAL');
    expect(claves(l)).toEqual(['actividad']);
  });

  it('la retención sale una sola vez', () => {
    factura({ subtotal_cents: 15000, tax_cents: 2600, irpf_rate: 15, irpf_cents: 2250, total_cents: 15350, tax_breakdown: JSON.stringify([{ rate: 21, base_cents: 10000, quota_cents: 2100 }, { rate: 10, base_cents: 5000, quota_cents: 500 }]) });
    const l = librosRegistro(2027, 1);
    expect(l.emitidas.map((f) => [celda(f, 'AE'), celda(f, 'AF')])).toEqual([[15, 22.5], [null, null]]);
    expect(claves(l)).not.toContain('sumas');
  });

  it('cada régimen lleva su calificación o su exención, y la identificación que le toca', () => {
    const sinIva = { tax_cents: 0, total_cents: 10000, tax_breakdown: JSON.stringify([{ rate: 0, base_cents: 10000, quota_cents: 0 }]) };
    factura({ ...sinIva, vat_regime: 'exento_intracom_art25', client_country: 'DE', client_tax_id: '123456789' });
    factura({ ...sinIva, vat_regime: 'exento_export_art21', client_country: 'US', client_tax_id: '98-7654321' });
    factura({ ...sinIva, vat_regime: 'inversion_sujeto_pasivo' });
    factura({ ...sinIva, vat_regime: 'no_sujeto', client_country: 'GR', client_tax_id: 'EL123456789' });
    factura({ ...sinIva, vat_regime: 'exento_otros' });
    const l = librosRegistro(2027, 1);
    expect(l.emitidas.map((f) => ['R', 'S', 'T', 'N', 'O', 'P'].map((c) => celda(f, c)))).toEqual([
      ['01', null, 'E5', '02', null, 'DE123456789'],
      ['02', null, 'E2', '04', 'US', '987654321'],
      ['01', 'S2', null, null, null, 'B12345674'],
      ['01', 'N2', null, '02', null, 'EL123456789'],
      ['01', null, 'E6', null, null, 'B12345674'],
    ]);
    expect(claves(l)).toEqual(['actividad', 'exento_otros']);
  });

  it('pedir el 2T trae también el 1T', () => {
    factura();
    factura({ issued_at: madrid('2027-05-10') });
    const s = sumasDelLibro(librosRegistro(2027, 2).emitidas, 2);
    expect(s.trimestres.map((t) => t.baseCents)).toEqual([10000, 10000]);
    expect(s.total.baseCents).toBe(20000);
  });

  it('una anulada no suma y explica el hueco; un número que falta se avisa', () => {
    factura();
    factura({ status: 'void' });
    n += 1;
    factura({ tax_cents: 2110, total_cents: 12110, tax_breakdown: JSON.stringify([{ rate: 21, base_cents: 10000, quota_cents: 2110 }]), client_tax_id: null });
    factura({ currency: 'USD' });
    factura({ status: 'draft', number: null, issued_at: null });
    const l = librosRegistro(2027, 1);
    expect(l.emitidas).toHaveLength(2);
    expect(claves(l)).toEqual(['actividad', 'numero_anulado', 'numero_sin_factura', 'moneda', 'nif_cliente', 'cuota']);
    expect(l.comprobaciones[2].detalle).toContain('FRA-2027-0003');
  });
});

describe('gastos', () => {
  it('la inversión del sujeto pasivo se calcula según el país del proveedor', async () => {
    const isp = { clase: 'inversion_sujeto_pasivo', cuotaIvaCents: 0 } as const;
    await apuntar({ ...isp, pais: 'US', nif: '98-7654321' });
    await apuntar({ ...isp, pais: 'IE', nif: 'IE1234567T' });
    const l = librosRegistro(2027, 1);
    expect(l.recibidas.map((f) => ['T', 'V', 'P', 'Z', 'AA', 'AB', 'AC', 'AD'].map((c) => celda(f, c)))).toEqual([
      ['01', 'S', '04', 100, 100, 21, 21, 21],
      ['09', 'N', '02', 100, 100, 21, 21, 21],
    ]);
    expect(claves(l)).toEqual(['actividad', 'sin_pdf', 'sin_pdf']);
  });

  it('el concepto, la deducción, la retención y la numeración', async () => {
    await apuntar({ categoria: 'autonomos', nif: '', numeroFactura: '', clase: 'exenta', tipoIva: 0, cuotaIvaCents: 0 }, '2027-02-11');
    await apuntar({ numeroFactura: 'DOS-TIPOS', deduciblePct: 50 }, '2027-02-12');
    await apuntar({ numeroFactura: 'DOS-TIPOS', tipoIva: 10, cuotaIvaCents: 1000 }, '2027-02-12');
    await apuntar({ clase: 'no_deducible', deduciblePct: 0 }, '2027-02-13');
    await apuntar({ retencionPct: 19, retencionCents: 1900, retencionClase: 'alquiler' }, '2027-02-14');
    await apuntar({ baseCents: -10000, cuotaIvaCents: -2100 }, '2027-02-15');
    const l = librosRegistro(2027, 1);
    expect(l.recibidas.map((f) => ['F', 'G', 'H', 'N', 'AC', 'AD', 'AK', 'AL'].map((c) => celda(f, c)))).toEqual([
      ['F6', 'G45', 100, '1', null, null, null, null],
      ['F1', 'G22', 100, '2', 21, 10.5, null, null],
      ['F1', 'G22', 100, '2', 10, 10, null, null],
      ['F1', null, null, '3', 21, 0, null, null],
      ['F1', 'G12', 100, '4', 21, 21, 19, 19],
      ['R4', 'G22', -100, '5', -21, -21, null, null],
    ]);
    expect(claves(l)).not.toContain('sumas');
  });

  it('manda el día en que se apunta; el atraso se avisa', async () => {
    await apuntar({ fecha: '2027-03-30' }, '2027-04-02');
    expect(librosRegistro(2027, 1).recibidas).toHaveLength(0);
    const l = librosRegistro(2027, 2);
    expect([celda(l.recibidas[0], 'B'), celda(l.recibidas[0], 'I'), celda(l.recibidas[0], 'M')]).toEqual(['2T', '2027-03-30', '2027-04-02']);
    expect(claves(l)).toContain('trimestre_anterior');
  });

  it('un gasto y su anulación se quitan si son del mismo trimestre; si no, cada uno en el suyo', async () => {
    const a = await apuntar();
    anularGasto(a.id, 'Repetido', 'finanzas', madrid('2027-03-01'));
    const b = await apuntar();
    anularGasto(b.id, 'Repetido', 'finanzas', madrid('2027-04-01'));
    expect(librosRegistro(2027, 1).recibidas.map((f) => celda(f, 'AA'))).toEqual([100]);
    const l = librosRegistro(2027, 2);
    expect(l.recibidas.map((f) => [celda(f, 'B'), celda(f, 'AA'), celda(f, 'N')])).toEqual([['1T', 100, '1'], ['2T', -100, '2']]);
    expect(claves(l)).toEqual(['actividad']);
  });
});

describe('el Excel', () => {
  it('un texto que empieza por «=» se guarda como texto, y sale lo que se ve', async () => {
    factura({ client_name: '=1+1 & <Hijos>\u0007' });
    const buf = await libroXlsx(librosRegistro(2027, 1));
    const textos = await xlsxA(buf, 'xl/sharedStrings.xml');
    expect(textos).toContain('=1+1 &amp; &lt;Hijos&gt;</t>');
    const hoja = await xlsxA(buf, 'xl/worksheets/sheet1.xml');
    expect(hoja).not.toContain('<f>');
    expect(hoja).toContain('<mergeCell ref="A1:B1"/>');
    expect(hoja).toContain('<mergeCell ref="AH1:AI1"/>');
    // 10-02-2027 en la numeración de Excel.
    expect(hoja).toContain('<c r="I4" s="3"><v>46428</v></c>');
    expect(await xlsxA(buf, 'xl/workbook.xml')).toMatch(/EXPEDIDAS_INGRESOS.*RECIBIDAS_GASTOS/);
  });

  it('las columnas llegan hasta AJ y AP, como en el diseño oficial', async () => {
    factura();
    await apuntar();
    const l = librosRegistro(2027, 1);
    expect([columna(l.emitidas[0].celdas.length - 1), columna(l.recibidas[0].celdas.length - 1)]).toEqual(['AJ', 'AP']);
    const buf = await libroXlsx(l);
    expect(await xlsxA(buf, 'xl/worksheets/sheet1.xml')).toMatch(/r="AJ1"/);
    expect(await xlsxA(buf, 'xl/worksheets/sheet2.xml')).toMatch(/r="AP1"/);
    expect((await escribirXlsx([{ nombre: 'X', cabecera: 0, filas: [] }])).length).toBeGreaterThan(0);
  });
});

describe('rutas', () => {
  const pedir = (url: string, method: 'GET' | 'PUT' = 'GET', payload?: object) => app.inject({ method, url, headers, payload });

  it('sumas, descarga con el nombre oficial y auditoría sin datos personales', async () => {
    factura();
    const r = await pedir('/api/accounting/libros?year=2027&q=2');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ year: 2027, q: 2, hasta: '2027-06-30', emitidas: { filas: 1, total: { baseCents: 10000 } }, recibidas: { filas: 0 } });
    expect((await pedir('/api/accounting/libros?year=2027')).statusCode).toBe(400);

    const x = await pedir('/api/accounting/libros.xlsx?year=2027&q=2');
    expect(x.statusCode).toBe(200);
    expect(nombreDelLibro(2027)).toBe('202712345678ZTMuñoz Ejemplo, Ana.xlsx');
    expect(x.headers['content-disposition']).toContain("filename*=UTF-8''202712345678ZTMu%C3%B1oz%20Ejemplo%2C%20Ana.xlsx");
    expect(x.headers['cache-control']).toBe('no-store');
    expect(x.rawPayload.subarray(0, 2).toString()).toBe('PK');
    const auditada = listAudit({ limit: 5 }).find((a) => a.action === 'accounting_books_exported')!;
    expect(auditada.detail).toBe('2027, hasta el 2T: 1 filas de emitidas y 0 de recibidas');
  });

  it('la actividad se cambia con la sesión o con un token de la administración', async () => {
    const r = await pedir('/api/accounting/actividad', 'PUT', { codigo: 'A', tipo: '05', epigrafe: '763' });
    expect(r.statusCode).toBe(200);
    expect((await pedir('/api/accounting/actividad')).json()).toEqual({ actividad: { codigo: 'A', tipo: '05', epigrafe: '763' } });
  });
});
