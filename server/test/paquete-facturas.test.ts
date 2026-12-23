/**
 * Paquete anual de facturas (`paquetefacturas.ts`): lo que el servidor deja en
 * `<DATA_DIR>/copias/facturas/` para que el host lo suba con bloqueo de 6 años.
 *
 * - Solo entran las facturas expedidas del año (ni borradores ni las de otro año).
 * - El descriptor dice el sha256 y el tamaño reales del ZIP.
 * - Un paquete ya creado no se regenera; un año sin facturas no deja nada.
 * - El CSV del paquete es el mismo libro que la exportación de Contabilidad.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createUser, initDb, insertApiToken, listAlerts, listAudit, updateInvoice } from '../src/db';
import { facturasDelLibro, libroRegistroCsv } from '../src/libroregistro';
import {
  carpetaPaquetesFacturas,
  generarPaqueteFacturas,
  paqueteFacturasTick,
  reiniciarPaqueteFacturasTick,
} from '../src/paquetefacturas';
import { hashPassword, randomToken } from '../src/util';
import { leerEntradaZip, leerIndiceZip } from '../src/zip';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const ANIO = 2025;
let app: FastifyInstance;
let headers: Record<string, string>;

async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: unknown): Promise<{ status: number; json: Json; body: string }> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin cuerpo JSON */
  }
  return { status: r.statusCode, json, body: r.body };
}

async function factura(wsId: string, cents: number, expedida: boolean): Promise<string> {
  const ahora = Date.now();
  let r = await call('POST', `/api/workspaces/${wsId}/invoices`, {
    lines: [{ label: 'Servicio', qty: 1, unitCents: cents }],
    taxRate: 0,
    periodStart: ahora - 30 * 86_400_000,
    periodEnd: ahora,
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const id = r.json.invoice.id as string;
  if (expedida) {
    r = await call('PATCH', `/api/invoices/${id}`, { status: 'issued' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
  }
  return id;
}

function descriptor(anio: number): Json {
  return JSON.parse(fs.readFileSync(path.join(carpetaPaquetesFacturas(), `facturas-${anio}.json`), 'utf8'));
}

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${secret}` };
  app = buildApp();
  await app.ready();

  let r = await call('PUT', '/api/billing/profile', { companyName: 'Emisor SL', taxId: 'B12345678', currency: 'EUR', vatRate: 0 });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  r = await call('POST', '/api/workspaces', { name: 'Alfa' });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const ws = r.json.workspace.id as string;
  r = await call('PATCH', `/api/workspaces/${ws}`, { billingTaxId: 'A11111119', billingAddress: 'Calle Mayor 1, 28001 Madrid' });
  expect(r.status).toBe(200);

  // Dos expedidas en 2025 (una el 31 de diciembre por la noche, hora de Madrid),
  // un borrador y una expedida en 2026: solo las dos primeras van al paquete.
  const a = await factura(ws, 10000, true);
  const b = await factura(ws, 20000, true);
  const borrador = await factura(ws, 5000, false);
  const otroAnio = await factura(ws, 7000, true);
  updateInvoice(a, { issued_at: new Date(ANIO, 5, 15, 12).getTime() });
  updateInvoice(b, { issued_at: Date.parse(`${ANIO}-12-31T23:30:00+01:00`) });
  updateInvoice(borrador, { period_start: new Date(ANIO, 3, 1).getTime() });
  updateInvoice(otroAnio, { issued_at: Date.parse(`${ANIO + 1}-01-01T00:30:00+01:00`) });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('paquete anual de facturas', () => {
  it('la exportación de Contabilidad sigue dando el mismo libro', async () => {
    const r = await call('GET', '/api/accounting/export.csv');
    expect(r.status).toBe(200);
    expect(r.body).toBe(libroRegistroCsv(facturasDelLibro()));
    // Tres expedidas (las de los dos años) y la cabecera; el borrador no consta.
    expect(r.body.split('\n')).toHaveLength(4);
  });

  it('un año sin facturas expedidas no deja nada', async () => {
    expect(await generarPaqueteFacturas(ANIO - 1)).toBeNull();
    expect(fs.existsSync(path.join(carpetaPaquetesFacturas(), `facturas-${ANIO - 1}.json`))).toBe(false);
    expect(fs.existsSync(path.join(carpetaPaquetesFacturas(), `facturas-${ANIO - 1}.zip`))).toBe(false);
  });

  it('genera el ZIP y su descriptor con las facturas expedidas del año', async () => {
    const d = await generarPaqueteFacturas(ANIO);
    expect(d).not.toBeNull();
    const leido = descriptor(ANIO);
    expect(leido).toEqual(d);
    expect(Object.keys(leido).sort()).toEqual(['anio', 'creado', 'facturas', 'fichero', 'formato', 'gastos', 'sha256', 'tamano']);
    expect(leido).toMatchObject({ formato: 1, anio: ANIO, fichero: `facturas-${ANIO}.zip`, facturas: 2, gastos: 0 });
    expect(new Date(leido.creado).toISOString()).toBe(leido.creado);

    const rutaZip = path.join(carpetaPaquetesFacturas(), leido.fichero);
    const bytes = fs.readFileSync(rutaZip);
    expect(leido.tamano).toBe(bytes.length);
    expect(leido.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(fs.statSync(rutaZip).mode & 0o777).toBe(0o600);
    // Sin temporales a la vista.
    expect(fs.readdirSync(carpetaPaquetesFacturas()).sort()).toEqual([`facturas-${ANIO}.json`, `facturas-${ANIO}.zip`]);

    const fh = await fs.promises.open(rutaZip, 'r');
    try {
      const entradas = await leerIndiceZip(fh, bytes.length, 100);
      const nombres = entradas.map((e) => e.nombre);
      const pdfs = nombres.filter((n) => n.startsWith('facturas/'));
      expect(nombres).toContain('LEEME.txt');
      expect(nombres).toContain(`libro-registro-${ANIO}.csv`);
      expect(nombres).toContain(`libros/libros-registro-${ANIO}.xlsx`);
      expect(pdfs).toHaveLength(2);
      expect(pdfs.every((n) => /^facturas\/factura-[A-Za-z0-9._-]+\.pdf$/.test(n))).toBe(true);
      const pdf = await leerEntradaZip(fh, bytes.length, entradas.find((e) => e.nombre === pdfs[0])!, 10 * 1024 * 1024);
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      const csv = (await leerEntradaZip(fh, bytes.length, entradas.find((e) => e.nombre === `libro-registro-${ANIO}.csv`)!, 1024 * 1024)).toString('utf8');
      const filas = csv.split('\n');
      expect(filas).toHaveLength(3);
      expect(csv).toBe(libroRegistroCsv(facturasDelLibro({ desdeMs: Date.parse(`${ANIO}-01-01T00:00:00+01:00`), hastaMs: Date.parse(`${ANIO + 1}-01-01T00:00:00+01:00`) })));
      expect(filas.slice(1).every((f) => f.includes(',issued,'))).toBe(true);
    } finally {
      await fh.close();
    }
    expect(listAudit({ limit: 50 }).some((e: Json) => e.action === 'invoice_archive_created' && e.actor === 'sistema')).toBe(true);
  });

  it('un paquete ya creado no se regenera', async () => {
    const antes = descriptor(ANIO);
    const bytes = fs.readFileSync(path.join(carpetaPaquetesFacturas(), antes.fichero));
    expect(await generarPaqueteFacturas(ANIO)).toBeNull();
    reiniciarPaqueteFacturasTick();
    await paqueteFacturasTick(new Date(ANIO + 1, 1, 2, 5));
    expect(descriptor(ANIO)).toEqual(antes);
    expect(fs.readFileSync(path.join(carpetaPaquetesFacturas(), antes.fichero)).equals(bytes)).toBe(true);
  });

  it('un fallo se avisa y se reintenta al día siguiente', async () => {
    // El año que el tick empaqueta es el anterior al de la fecha: se le impide
    // escribir dejando un fichero donde iría la carpeta.
    const carpeta = carpetaPaquetesFacturas();
    const apartada = `${carpeta}.apartada`;
    fs.renameSync(carpeta, apartada);
    fs.writeFileSync(carpeta, 'no es una carpeta');
    try {
      reiniciarPaqueteFacturasTick();
      await paqueteFacturasTick(new Date(ANIO + 2, 1, 2, 5));
      expect(listAlerts().some((a: Json) => a.type === 'invoice_archive_failed' && !a.resolved_at)).toBe(true);
    } finally {
      fs.rmSync(carpeta);
      fs.renameSync(apartada, carpeta);
    }
    // El mismo día no se vuelve a intentar; al día siguiente sí, y el aviso se cierra.
    await paqueteFacturasTick(new Date(ANIO + 2, 1, 2, 6));
    expect(fs.existsSync(path.join(carpeta, `facturas-${ANIO + 1}.json`))).toBe(false);
    await paqueteFacturasTick(new Date(ANIO + 2, 1, 3, 5));
    expect(descriptor(ANIO + 1)).toMatchObject({ anio: ANIO + 1, facturas: 1 });
    expect(listAlerts().some((a: Json) => a.type === 'invoice_archive_failed' && !a.resolved_at)).toBe(false);
  });
});
