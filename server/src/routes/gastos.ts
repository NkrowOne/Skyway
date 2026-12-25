/**
 * Gastos y facturas recibidas (`gastos.ts`): `/api/accounting/gastos*`, solo para
 * la administración. Las abre también la clave del panel de Nubimio
 * (`RUTAS_GESTION`): ninguna paga nada ni cambia a dónde va el dinero.
 *
 * Los PDF viajan en base64 dentro del JSON y se descargan siempre como adjunto.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MAX_PDF_BYTES } from '../archivocifrado';
import { audit } from '../audit';
import { currentUser, requireAdmin } from '../auth';
import { getWorkspace, getWorkspaceByClientCode } from '../db';
import { SENTIDOS } from '../ordenlista';
import {
  CATEGORIAS_GASTO,
  CLASES_GASTO,
  CLASES_RETENCION,
  DatosGasto,
  GastoError,
  GastoVista,
  ID_CATEGORIAS,
  ID_CLASES,
  ID_RETENCIONES,
  ORDENES_GASTOS,
  PERIODICIDADES,
  adjuntarPdf,
  anularGasto,
  buscarGastos,
  crearGasto,
  fechaValida,
  ficheroGasto,
  gastosCsv,
  gastosDelLibro,
  getGasto,
  importarGastos,
  leerPdfGasto,
  totalAPagar,
} from '../gastos';

/** Un PDF en base64 ocupa un tercio más, y el resto del formulario cabe de sobra en 64 KB. */
const MAX_BASE64 = Math.ceil((MAX_PDF_BYTES * 4) / 3) + 4;
const BODY_PDF = MAX_BASE64 + 64 * 1024;
/** Mil gastos ocupan unos 200 KB. */
const MAX_CSV = 900 * 1024;

const pdfSchema = z.object({
  nombre: z.string().max(260).default(''),
  contenido: z
    .string()
    .max(MAX_BASE64, `El PDF no puede pasar de ${MAX_PDF_BYTES / 1024 / 1024} MB.`)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Elige un fichero PDF.')
    .transform((v) => Buffer.from(v, 'base64')),
});

/** Cien millones de euros: por encima es un error al teclear. */
const MAX_CENTS = 10_000_000_000;
const centimos = (que: string) => z.number({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? `Indica ${que}.` : `Indica ${que}.`) : undefined }).int(`Indica ${que} en céntimos.`).min(-MAX_CENTS).max(MAX_CENTS);
const diaSchema = z.string().refine(fechaValida, 'La fecha no es válida.');

const gastoSchema = z
  .object({
    fecha: diaSchema,
    proveedor: z.string().trim().min(1, 'Indica el proveedor.').max(160),
    nif: z.string().trim().max(40).default(''),
    pais: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Indica el país con dos letras (ES, DE, IE…).'),
    numeroFactura: z.string().trim().max(80).default(''),
    concepto: z.string().trim().min(1, 'Indica el concepto.').max(300),
    categoria: z.enum(ID_CATEGORIAS, { error: () => ({ message: 'Elige una categoría de la lista.' }) }),
    baseCents: centimos('la base'),
    tipoIva: z.number().min(0, 'El tipo de IVA no es válido.').max(30, 'El tipo de IVA no es válido.'),
    cuotaIvaCents: centimos('la cuota de IVA'),
    clase: z.enum(ID_CLASES, { error: () => ({ message: 'Elige la clase del gasto.' }) }),
    deduciblePct: z.number().min(0, 'El porcentaje deducible va de 0 a 100.').max(100, 'El porcentaje deducible va de 0 a 100.'),
    // Sin lista de tipos: los de retención cambian.
    retencionPct: z.number().min(0, 'El porcentaje de retención va de 0 a 100.').max(100, 'El porcentaje de retención va de 0 a 100.').default(0),
    retencionCents: centimos('la retención').default(0),
    retencionClase: z.enum(ID_RETENCIONES, { error: () => ({ message: 'Elige la clase de retención.' }) }).nullish().transform((v) => v ?? null),
    workspaceId: z.string().max(80).nullish().transform((v) => v || null),
    periodicidad: z.enum(PERIODICIDADES, { error: () => ({ message: 'Elige cada cuánto se paga.' }) }).default('unico'),
  })
  .strict();

const filtroSchema = z.object({
  desde: diaSchema.optional(),
  hasta: diaSchema.optional(),
  categoria: z.enum(ID_CATEGORIAS).optional(),
  workspaceId: z.string().max(80).optional(),
  sinPdf: z.enum(['1']).optional().transform((v) => v === '1'),
  q: z.string().max(200).optional(),
});

const listaSchema = filtroSchema.extend({
  orden: z.enum(ORDENES_GASTOS).optional(),
  sentido: z.enum(SENTIDOS).optional(),
  pagina: z.coerce.number().int().min(1).optional(),
  porPagina: z.coerce.number().int().min(1).max(100).optional(),
});

function valida<T extends z.ZodTypeAny>(schema: T, dato: unknown): z.output<T> {
  const r = schema.safeParse(dato ?? {});
  if (!r.success) throw new GastoError(400, 'validation', r.error.issues[0]?.message ?? 'Revisa los datos del gasto.');
  return r.data;
}

/** «1234.56» a céntimos, sin pasar por decimales. Null si no es un importe. */
function aCentimos(texto: string): number | null {
  const m = /^(-?)(\d{1,8})(?:\.(\d{1,2}))?$/.exec(texto);
  if (!m) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] && cents ? -cents : cents;
}

/** Una fila de la hoja de Finanzas. Los importes, en euros y con punto decimal. */
function filaDeHoja(f: Record<string, string>): DatosGasto {
  const importe = (columna: string): number => {
    const cents = aCentimos(f[columna]);
    if (cents === null) throw new GastoError(400, 'validation', `«${columna}» no es un importe en euros con punto decimal.`);
    return cents;
  };
  const porcentaje = (columna: string): number => {
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(f[columna])) throw new GastoError(400, 'validation', `«${columna}» no es un porcentaje.`);
    return Number(f[columna]);
  };
  const ws = f.cliente ? getWorkspaceByClientCode(f.cliente.toUpperCase()) : undefined;
  if (f.cliente && !ws) throw new GastoError(400, 'validation', `No hay ningún cliente con el código ${f.cliente}.`);
  return valida(gastoSchema, {
    fecha: f.fecha,
    proveedor: f.proveedor,
    nif: f.nif ?? '',
    pais: f.pais,
    numeroFactura: f.numero_factura,
    concepto: f.concepto,
    categoria: f.categoria,
    baseCents: importe('base'),
    tipoIva: porcentaje('tipo_iva'),
    cuotaIvaCents: importe('cuota_iva'),
    clase: f.clase,
    deduciblePct: porcentaje('deducible_pct'),
    retencionPct: f.retencion_pct ? porcentaje('retencion_pct') : 0,
    retencionCents: f.retencion ? importe('retencion') : 0,
    retencionClase: f.retencion_clase || null,
    workspaceId: ws?.id ?? null,
    periodicidad: f.periodicidad || 'unico',
  });
}

const ficha = (g: GastoVista) => ({
  id: g.id,
  fecha: g.fecha,
  proveedor: g.proveedor,
  nif: g.nif,
  pais: g.pais,
  numeroFactura: g.numero_factura,
  concepto: g.concepto,
  categoria: g.categoria,
  baseCents: g.base_cents,
  tipoIva: g.tipo_iva,
  cuotaIvaCents: g.cuota_iva_cents,
  retencionPct: g.retencion_pct,
  retencionCents: g.retencion_cents,
  retencionClase: g.retencion_clase,
  totalCents: totalAPagar(g),
  clase: g.clase,
  deduciblePct: g.deducible_pct,
  workspaceId: g.workspace_id && getWorkspace(g.workspace_id) ? g.workspace_id : null,
  cliente: g.cliente,
  periodicidad: g.periodicidad,
  anulaId: g.anula_id,
  anuladoPor: g.anulado_por,
  motivo: g.motivo,
  pdf: g.pdf_sha256 ? { nombre: g.pdf_nombre, bytes: g.pdf_bytes, sha256: g.pdf_sha256 } : null,
  apuntadoPor: g.apuntado_por,
  apuntadoAt: g.apuntado_at,
});

const idDe = (req: FastifyRequest): string => (req.params as { id: string }).id;
const quien = (req: FastifyRequest): string => currentUser(req)!.email;

function adjunto(reply: FastifyReply, nombre: string, tipo: string): FastifyReply {
  return reply
    .header('Content-Disposition', `attachment; filename="${nombre.replace(/[^A-Za-z0-9._-]/g, '-')}"`)
    .header('Cache-Control', 'no-store')
    .type(tipo);
}

export async function gastosRoutes(app: FastifyInstance): Promise<void> {
  // Antes de leer el cuerpo: quien no es administrador no llega a enviar 10 MB.
  app.addHook('onRequest', requireAdmin);
  const general = app.errorHandler;
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof GastoError) return reply.code(err.status).send({ error: err.message, code: err.code });
    return general.call(app, err, req, reply);
  });

  const apunta = (req: FastifyRequest, accion: string, g: GastoVista, detalle = ''): void =>
    audit(req, accion, { type: 'gasto', id: g.id, detail: [g.proveedor, g.numero_factura, `${(g.base_cents / 100).toFixed(2)} €`, detalle].filter(Boolean).join(' · ') });

  app.get('/api/accounting/gastos', async (req) => {
    const f = valida(listaSchema, req.query);
    const r = buscarGastos(f);
    return { ...r, gastos: r.gastos.map(ficha), categorias: CATEGORIAS_GASTO, clases: CLASES_GASTO, retenciones: CLASES_RETENCION, maxBytes: MAX_PDF_BYTES };
  });

  app.post('/api/accounting/gastos', { bodyLimit: BODY_PDF }, async (req, reply) => {
    const { pdf, ...datos } = valida(gastoSchema.extend({ pdf: pdfSchema.nullish() }), req.body);
    const g = await crearGasto(datos, pdf ?? null, quien(req));
    apunta(req, 'gasto_apuntado', g, g.pdf_sha256 ? 'con justificante' : 'sin justificante');
    return reply.code(201).send({ gasto: ficha(g) });
  });

  // Libro de gastos en CSV, con los mismos filtros que la lista.
  app.get('/api/accounting/gastos.csv', async (req, reply) => {
    const filas = gastosDelLibro(valida(filtroSchema, req.query));
    audit(req, 'gastos_exportados', { type: 'system', id: 'gastos', detail: `${filas.length} gastos` });
    return adjunto(reply, 'gastos-skyway.csv', 'text/csv; charset=utf-8').send(gastosCsv(filas));
  });

  // La hoja de Finanzas entera: entran todas las filas o ninguna.
  app.post('/api/accounting/gastos/importar', async (req, reply) => {
    const { csv } = valida(z.object({ csv: z.string().min(1, 'Elige el fichero CSV.').max(MAX_CSV, 'El fichero es demasiado grande.') }).strict(), req.body);
    const nuevos = importarGastos(csv, filaDeHoja, quien(req));
    audit(req, 'gastos_importados', { type: 'system', id: 'gastos', detail: `${nuevos.length} gastos` });
    return reply.code(201).send({ importados: nuevos.length });
  });

  app.get('/api/accounting/gastos/:id', async (req) => ({ gasto: ficha(getGasto(idDe(req))) }));

  app.post('/api/accounting/gastos/:id/anular', async (req, reply) => {
    const { motivo } = valida(z.object({ motivo: z.string().trim().min(3, 'Indica el motivo.').max(300) }).strict(), req.body);
    const anulacion = anularGasto(idDe(req), motivo, quien(req));
    apunta(req, 'gasto_anulado', anulacion, motivo);
    return reply.code(201).send({ gasto: ficha(getGasto(idDe(req))), anulacion: ficha(anulacion) });
  });

  app.get('/api/accounting/gastos/:id/pdf', async (req, reply) => {
    const g = getGasto(idDe(req));
    const pdf = await leerPdfGasto(g);
    apunta(req, 'gasto_justificante_descargado', g);
    return adjunto(reply, ficheroGasto(g), 'application/pdf').send(pdf);
  });

  app.post('/api/accounting/gastos/:id/pdf', { bodyLimit: BODY_PDF }, async (req) => {
    const g = await adjuntarPdf(idDe(req), valida(pdfSchema, req.body));
    apunta(req, 'gasto_justificante', g);
    return { gasto: ficha(g) };
  });
}
