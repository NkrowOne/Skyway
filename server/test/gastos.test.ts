/**
 * Gastos y facturas recibidas (`gastos.ts`, `routes/gastos.ts`): se apuntan con
 * su PDF, no cambian ni se borran, se anulan con otra fila y acaban en el
 * paquete anual con las facturas emitidas.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { config } from '../src/config';
import { closeDb, createUser, getWorkspace, initDb, insertApiToken } from '../src/db';
import { DatosGasto, anularGasto, cierreDelAnio, crearGasto, diaDe, getGasto } from '../src/gastos';
import { carpetaPaquetesFacturas, generarPaqueteFacturas, paqueteFacturasTick, reiniciarPaqueteFacturasTick } from '../src/paquetefacturas';
import { hashPassword, randomToken } from '../src/util';
import { leerEntradaZip, leerIndiceZip } from '../src/zip';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const RUTA = '/api/accounting/gastos';
const HOY = diaDe(Date.now());

let app: FastifyInstance;
let admin: Record<string, string>;
let otro: Record<string, string>;
let wsId = '';
let codigo = '';

function token(correo: string, rol: 'admin' | 'member'): Record<string, string> {
  const u = createUser(correo, hashPassword('secreto123'), rol);
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secreto}` };
}

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, headers = admin): Promise<{ status: number; json: Json; raw: Buffer; headers: Json }> {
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
  return { status: r.statusCode, json, raw: r.rawPayload, headers: r.headers };
}

let n = 0;
/** Un gasto correcto, con número de factura propio. */
const gasto = (cambios: Json = {}): Json => ({
  fecha: HOY,
  proveedor: 'Netcup GmbH',
  pais: 'DE',
  numeroFactura: `R-${++n}`,
  concepto: 'Servidor',
  categoria: 'alojamiento',
  baseCents: 2615,
  tipoIva: 21,
  cuotaIvaCents: 0,
  clase: 'inversion_sujeto_pasivo',
  deduciblePct: 100,
  periodicidad: 'mensual',
  ...cambios,
});
const pdf = (contenido: Buffer = PDF, nombre = 'factura.pdf'): Json => ({ nombre, contenido: contenido.toString('base64') });

async function apuntar(cambios: Json = {}): Promise<Json> {
  const r = await call('POST', RUTA, gasto(cambios));
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.gasto;
}

beforeAll(async () => {
  initDb();
  admin = token('admin@test.local', 'admin');
  otro = token('otro@test.local', 'member');
  app = buildApp();
  await app.ready();
  const r = await call('POST', '/api/workspaces', { name: 'Taller Prueba' });
  wsId = r.json.workspace?.id ?? r.json.id;
  codigo = getWorkspace(wsId)!.client_code!;
});
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('apuntar un gasto', () => {
  it('guarda los importes, el cliente y el PDF, y lo descarga igual', async () => {
    const g = await apuntar({ workspaceId: wsId, categoria: 'dominio', pdf: pdf(PDF, '../../Factura enero.pdf') });
    expect(g).toMatchObject({ baseCents: 2615, totalCents: 2615, workspaceId: wsId, cliente: codigo, apuntadoPor: 'admin@test.local', pdf: { nombre: 'Factura enero.pdf', bytes: PDF.length } });
    const d = await call('GET', `${RUTA}/${g.id}/pdf`);
    expect(d.raw.equals(PDF)).toBe(true);
    expect(d.headers['content-disposition']).toMatch(/^attachment; filename="\d{4}-\d\d-\d\d_netcup-gmbh_r-\d+_[0-9a-f]{6}\.pdf"$/);
    expect(d.headers['cache-control']).toBe('no-store');
    // En el disco no está en claro, y la clave es un *.key de la carpeta de datos.
    const disco = fs.readFileSync(path.join(config.dataDir, 'gastos', `${g.id}.enc`));
    expect(disco.includes('%PDF')).toBe(false);
    expect(fs.existsSync(path.join(config.dataDir, 'gastos.key'))).toBe(true);
  });

  it.each<[string, Json, string]>([
    ['una fecha que no existe', { fecha: '2026-02-30' }, 'fecha no es válida'],
    ['una fecha futura', { fecha: '2999-01-01' }, 'posterior a hoy'],
    ['un NIF español mal escrito', { pais: 'ES', nif: '12345678A' }, 'NIF'],
    ['una cuota que no cuadra', { clase: 'interior', cuotaIvaCents: 5490 }, 'no coincide'],
    ['cuota con inversión del sujeto pasivo', { cuotaIvaCents: 549 }, 'no lleva cuota'],
    ['signos distintos', { clase: 'interior', baseCents: -2615, cuotaIvaCents: 549 }, 'mismo signo'],
    ['deducible en uno no deducible', { clase: 'no_deducible', tipoIva: 0 }, '0 % deducible'],
    ['una retención sin su clase', { retencionPct: 15, retencionCents: 392 }, 'su importe y su clase'],
    ['una clase de retención sin importe', { retencionClase: 'alquiler' }, 'su importe y su clase'],
    ['una retención sobre el total con IVA', { clase: 'interior', baseCents: 30000, cuotaIvaCents: 6300, retencionPct: 15, retencionCents: 5445, retencionClase: 'profesional' }, 'retención no coincide'],
    ['una retención con otro signo', { retencionPct: 15, retencionCents: -392, retencionClase: 'profesional' }, 'retención no coincide'],
    ['una categoría inventada', { categoria: 'comida' }, 'categoría'],
    ['un cliente que no existe', { workspaceId: 'no-existe' }, 'cliente no existe'],
    ['un fichero que no es PDF', { pdf: pdf(Buffer.from('<html>')) }, 'no es un PDF'],
    ['un PDF con programas', { pdf: pdf(Buffer.concat([PDF, Buffer.from('/JavaScript %%EOF')])) }, 'programas'],
  ])('rechaza %s', async (_que, cambios, mensaje) => {
    const r = await call('POST', RUTA, gasto(cambios));
    expect(r.status).toBe(400);
    expect(r.json.error).toContain(mensaje);
  });

  it('admite la factura electrónica con su XML dentro', async () => {
    expect((await apuntar({ pdf: pdf(Buffer.concat([PDF, Buffer.from('/EmbeddedFile %%EOF')])) })).pdf).not.toBeNull();
  });

  it('la misma factura no entra dos veces, salvo que la primera esté anulada', async () => {
    const datos = gasto({ numeroFactura: 'UNICA-1' });
    const primera = (await call('POST', RUTA, datos)).json.gasto;
    const repetida = await call('POST', RUTA, { ...datos, proveedor: 'NETCUP  gmbh' });
    expect(repetida).toMatchObject({ status: 409, json: { code: 'duplicate' } });
    // La misma factura con otro tipo de IVA o para otro cliente es otra fila.
    expect((await call('POST', RUTA, { ...datos, workspaceId: wsId })).status).toBe(201);
    await call('POST', `${RUTA}/${primera.id}/anular`, { motivo: 'Importe equivocado' });
    expect((await call('POST', RUTA, datos)).status).toBe(201);
  });

  it('dos envíos a la vez del mismo formulario apuntan uno', async () => {
    const datos = gasto({ pdf: pdf() });
    const r = await Promise.all([call('POST', RUTA, datos), call('POST', RUTA, datos)]);
    expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
  });

  it('solo la administración', async () => {
    for (const cabeceras of [otro, {}]) {
      const r = await call('POST', RUTA, gasto(), cabeceras as Record<string, string>);
      expect([401, 403]).toContain(r.status);
      expect([401, 403]).toContain((await call('GET', RUTA, undefined, cabeceras as Record<string, string>)).status);
    }
  });
});

describe('justificante que llega después', () => {
  it('se añade una vez y no se cambia', async () => {
    const g = await apuntar();
    expect(g.pdf).toBeNull();
    expect((await call('GET', `${RUTA}/${g.id}/pdf`)).status).toBe(404);
    const a = await Promise.all([call('POST', `${RUTA}/${g.id}/pdf`, pdf()), call('POST', `${RUTA}/${g.id}/pdf`, pdf(Buffer.concat([PDF, PDF])))]);
    expect(a.map((x) => x.status).sort()).toEqual([200, 409]);
    const guardado = a.find((x) => x.status === 200)!.json.gasto.pdf.bytes;
    expect((await call('GET', `${RUTA}/${g.id}/pdf`)).raw.length).toBe(guardado);
    expect((await call('POST', `${RUTA}/${g.id}/pdf`, pdf())).json.code).toBe('pdf_exists');
  });

  it('un fichero alterado en el disco no se entrega', async () => {
    const g = await apuntar({ pdf: pdf() });
    const fichero = path.join(config.dataDir, 'gastos', `${g.id}.enc`);
    const crudo = fs.readFileSync(fichero);
    crudo[crudo.length - 1] ^= 1;
    fs.writeFileSync(fichero, crudo);
    expect(await call('GET', `${RUTA}/${g.id}/pdf`)).toMatchObject({ status: 500, json: { code: 'file_damaged' } });
  });
});

describe('corregir', () => {
  it('anular deja las dos filas y el total a cero, y solo una vez', async () => {
    const g = await apuntar({ concepto: 'Para anular', clase: 'interior', pais: 'ES', baseCents: 1000, cuotaIvaCents: 210 });
    const r = await call('POST', `${RUTA}/${g.id}/anular`, { motivo: 'Duplicado en papel' });
    expect(r.json.anulacion).toMatchObject({ baseCents: -1000, cuotaIvaCents: -210, anulaId: g.id, motivo: 'Duplicado en papel', fecha: HOY });
    expect(r.json.gasto.anuladoPor).toBe(r.json.anulacion.id);
    const lista = (await call('GET', `${RUTA}?q=${encodeURIComponent('para anular')}`)).json;
    expect(lista.totales).toMatchObject({ filas: 2, totalCents: 0, sinPdf: 0 });
    expect((await call('POST', `${RUTA}/${g.id}/anular`, { motivo: 'Otra vez' })).json.code).toBe('already_reversed');
    expect((await call('POST', `${RUTA}/${r.json.anulacion.id}/anular`, { motivo: 'La anulación' })).json.code).toBe('is_reversal');
  });

  it('la retención baja lo que se paga, no el gasto, y se anula con él', async () => {
    const asesor = { concepto: 'Con retención', clase: 'interior', pais: 'ES', baseCents: 10000, cuotaIvaCents: 2100, retencionPct: 15, retencionCents: 1500, retencionClase: 'profesional' };
    const g = await apuntar(asesor);
    expect(g).toMatchObject({ baseCents: 10000, retencionPct: 15, retencionCents: 1500, retencionClase: 'profesional', totalCents: 10600 });
    await apuntar({ ...asesor, baseCents: 50000, cuotaIvaCents: 10500, retencionPct: 19, retencionCents: 9500, retencionClase: 'alquiler' });
    const lista = async (): Promise<Json> => (await call('GET', `${RUTA}?q=${encodeURIComponent('con retención')}`)).json;
    expect(await lista()).toMatchObject({
      totales: { baseCents: 60000, retencionCents: 11000, totalCents: 61600 },
      porRetencion: [{ clase: 'profesional', baseCents: 10000, retencionCents: 1500 }, { clase: 'alquiler', baseCents: 50000, retencionCents: 9500 }],
    });
    const r = await call('POST', `${RUTA}/${g.id}/anular`, { motivo: 'Importe equivocado' });
    expect(r.json.anulacion).toMatchObject({ retencionPct: 15, retencionCents: -1500, retencionClase: 'profesional', totalCents: -10600 });
    expect((await lista()).porRetencion[0]).toEqual({ clase: 'profesional', baseCents: 0, retencionCents: 0 });
  });

  it('la base de datos no deja cambiar ni borrar un gasto', async () => {
    const g = await apuntar();
    const base = new Database(path.join(config.dataDir, 'skyway.db'));
    try {
      expect(() => base.prepare('UPDATE gastos SET base_cents = 1 WHERE id = ?').run(g.id)).toThrow(/no cambia/);
      expect(() => base.prepare('UPDATE gastos SET retencion_cents = 1 WHERE id = ?').run(g.id)).toThrow(/no cambia/);
      expect(() => base.prepare('DELETE FROM gastos WHERE id = ?').run(g.id)).toThrow(/no se borra/);
    } finally {
      base.close();
    }
  });
});

describe('año cerrado', () => {
  const datos = (cambios: Partial<DatosGasto> = {}): DatosGasto => ({ ...gasto(), nif: '', workspaceId: null, retencionPct: 0, retencionCents: 0, retencionClase: null, ...cambios });

  it('enero admite gastos del año anterior; desde febrero, no', async () => {
    const dic = datos({ fecha: '2030-12-20' });
    const g = await crearGasto(dic, { nombre: 'dic.pdf', contenido: PDF }, 'finanzas', new Date(2031, 0, 31, 12).getTime());
    await expect(crearGasto(datos({ fecha: '2030-12-21' }), null, 'finanzas', cierreDelAnio(2030))).rejects.toMatchObject({ code: 'year_closed' });
    // Anular un gasto de un mes pasado va con fecha de hoy: lo cerrado no se edita.
    expect(anularGasto(g.id, 'Error de importe', 'finanzas', new Date(2031, 2, 5, 12).getTime()).fecha).toBe('2031-03-05');
  });

  it('el paquete anual lleva el libro y los justificantes, y no se hace antes de febrero', async () => {
    const descriptor = path.join(carpetaPaquetesFacturas(), 'facturas-2030.json');
    reiniciarPaqueteFacturasTick();
    await paqueteFacturasTick(new Date(2031, 0, 31, 22));
    expect(fs.existsSync(descriptor)).toBe(false);
    await paqueteFacturasTick(new Date(2031, 1, 1, 5));
    expect(JSON.parse(fs.readFileSync(descriptor, 'utf8'))).toMatchObject({ formato: 1, facturas: 0, gastos: 1 });
    const zip = path.join(carpetaPaquetesFacturas(), 'facturas-2030.zip');
    const { size } = fs.statSync(zip);
    const fh = await fs.promises.open(zip);
    try {
      const indice = await leerIndiceZip(fh, size, 100);
      const nombres = indice.map((e) => e.nombre);
      expect(nombres).toContain('libro-gastos-2030.csv');
      const justificante = indice.find((e) => e.nombre.startsWith('gastos/2030-12-20_netcup-gmbh'))!;
      expect((await leerEntradaZip(fh, size, justificante, 1024 * 1024)).equals(PDF)).toBe(true);
    } finally {
      await fh.close();
    }
  });

  it('con un justificante dañado no sale un paquete incompleto', async () => {
    const g = await crearGasto(datos({ fecha: '2032-05-05' }), { nombre: 'x.pdf', contenido: PDF }, 'finanzas', new Date(2032, 5, 1).getTime());
    fs.rmSync(path.join(config.dataDir, 'gastos', `${g.id}.enc`));
    await expect(generarPaqueteFacturas(2032)).rejects.toMatchObject({ code: 'file_damaged' });
    expect(fs.existsSync(path.join(carpetaPaquetesFacturas(), 'facturas-2032.json'))).toBe(false);
  });
});

describe('hoja de Finanzas', () => {
  const CABECERA = 'fecha,proveedor,pais,numero_factura,concepto,categoria,base,tipo_iva,cuota_iva,clase,deducible_pct,cliente,periodicidad,justificante,apuntado_por,apuntado_el';

  it('importa todas las filas o ninguna, y dice cuál falla', async () => {
    const buena = `${HOY},"Dominios, S.L.",ES,CSV-1,Dominio .es,dominio,6.95,21,1.46,interior,100,${codigo},anual,f.pdf,finanzas,${HOY}`;
    const mala = await call('POST', `${RUTA}/importar`, { csv: `${CABECERA}\n${buena}\n${buena.replace('CSV-1', 'CSV-2').replace('6.95', '6,95x')}` });
    expect(mala.status).toBe(400);
    expect((await call('GET', `${RUTA}?q=CSV-1`)).json.totales.filas).toBe(0);
    expect((await call('POST', `${RUTA}/importar`, { csv: `\uFEFF${CABECERA}\r\n${buena}\r\n` })).json).toEqual({ importados: 1 });
    const [g] = (await call('GET', `${RUTA}?q=CSV-1`)).json.gastos;
    expect(getGasto(g.id)).toMatchObject({ proveedor: 'Dominios, S.L.', base_cents: 695, cuota_iva_cents: 146, workspace_id: wsId });
    expect((await call('POST', `${RUTA}/importar`, { csv: `${CABECERA}\n${buena}` })).json.error).toMatch(/^Gasto 1: .*ya está registrada/);
    expect((await call('POST', `${RUTA}/importar`, { csv: 'fecha,base\n2027-01-01,3' })).json.error).toContain('Faltan columnas');
  });

  it('la hoja puede llevar las columnas de retención, y el CSV exportado las devuelve igual', async () => {
    const cabecera = `${CABECERA},retencion_pct,retencion,retencion_clase`;
    const fila = `${HOY},Asesor,ES,RET-1,Asesoría,otros,100.00,21,21.00,interior,100,,mensual,,finanzas,${HOY}`;
    const csv = `${cabecera}\n${fila},15,15.00,profesional\n${fila.replace('RET-1', 'RET-2')},,,`;
    expect((await call('POST', `${RUTA}/importar`, { csv })).json).toEqual({ importados: 2 });
    const [exportada, ...filas] = (await call('GET', `${RUTA}.csv?q=RET-`)).raw.toString('utf8').split('\n');
    expect(exportada.startsWith(cabecera)).toBe(true);
    expect(filas.find((f) => f.includes('RET-1'))).toContain(',15,15.00,profesional,,106.00,');
    expect(filas.find((f) => f.includes('RET-2'))).toContain(',0,0.00,,,121.00,');
  });

  it('el CSV exportado lleva las mismas columnas y sin fórmulas', async () => {
    await apuntar({ concepto: '=HYPERLINK("http://x")', numeroFactura: 'CSV-9' });
    const texto = (await call('GET', `${RUTA}.csv?q=CSV-9`)).raw.toString('utf8');
    expect(texto.split('\n')[0].startsWith(CABECERA)).toBe(true);
    expect(texto).toContain(`"'=HYPERLINK(""http://x"")"`);
  });
});

it('la lista filtra por fechas, categoría, cliente y lo que espera su PDF', async () => {
  const g = await apuntar({ proveedor: 'Asesoría Núñez', pais: 'ES', nif: '12345678z', categoria: 'asesoria', clase: 'interior', baseCents: 5000, cuotaIvaCents: 1050 });
  const uno = async (q: string): Promise<Json> => (await call('GET', `${RUTA}?${q}`)).json;
  expect((await uno('q=nunez&sinPdf=1')).gastos.map((x: Json) => x.id)).toEqual([g.id]);
  expect((await uno('categoria=asesoria')).totales).toMatchObject({ filas: 1, baseCents: 5000, cuotaIvaCents: 1050, totalCents: 6050, sinPdf: 1 });
  expect((await uno(`categoria=asesoria&hasta=2020-01-01`)).totales.filas).toBe(0);
  expect((await uno(`workspaceId=${wsId}`)).gastos.every((x: Json) => x.workspaceId === wsId)).toBe(true);
  expect(g.nif).toBe('12345678Z');
});

describe('orden de la lista', () => {
  it('ordena por proveedor, importe o fecha antes de paginar', async () => {
    const marca = 'orden-prueba';
    for (const [proveedor, baseCents] of [['Zeta', 100], ['Ágata', 300], ['beta', 200]] as const) await apuntar({ proveedor, baseCents, concepto: marca });
    const lista = async (q: string) => (await call('GET', `${RUTA}?q=${marca}&${q}`)).json;
    const quien = (l: Json) => l.gastos.map((g: Json) => g.proveedor);
    // Sin tildes ni mayúsculas, y cada columna empieza por el sentido que más se pide.
    expect(quien(await lista('orden=proveedor'))).toEqual(['Ágata', 'beta', 'Zeta']);
    expect(quien(await lista('orden=total'))).toEqual(['Ágata', 'beta', 'Zeta']);
    expect(quien(await lista('orden=base&sentido=asc'))).toEqual(['Zeta', 'beta', 'Ágata']);
    expect(quien(await lista('orden=base&sentido=asc&porPagina=1&pagina=2'))).toEqual(['beta']);
    // La categoría, por el nombre que se ve y no por su clave.
    for (const [proveedor, categoria] of [['uno', 'autonomos'], ['dos', 'captacion'], ['tres', 'dominio']] as const) await apuntar({ proveedor, categoria, concepto: 'orden-categoria' });
    expect((await call('GET', `${RUTA}?q=orden-categoria&orden=categoria`)).json.gastos.map((g: Json) => g.categoria)).toEqual(['captacion', 'autonomos', 'dominio']);
    // Los totales son los del filtro entero, se ordene como se ordene.
    const r = await lista('orden=proveedor&porPagina=1');
    expect(r.totales.baseCents).toBe(600);
    expect([r.orden, r.sentido]).toEqual(['proveedor', 'asc']);
    expect((await lista('')).orden).toBe('fecha');
    expect((await call('GET', `${RUTA}?orden=nif`)).status).toBe(400);
  });
});
