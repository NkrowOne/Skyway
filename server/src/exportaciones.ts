/**
 * Exportación de los datos de una cuenta (RGPD art. 15 y 20; encargo RGPD 1
 * de Nubimio; cláusula 13 del contrato de encargo).
 *
 * Un ZIP con lo que la cuenta tiene en Skyway, contado como lo ve el cliente
 * en el Área de clientes, más los ficheros de sus webs subidas y una copia
 * nueva de sus bases de datos. Nunca va lo interno: costes, notas internas,
 * avisos de operación, el registro de auditoría, contraseñas, tokens, claves
 * ni valores de variables. El contenido de los buzones no pasa por Skyway:
 * se entrega aparte (`correo/LEEME.txt`; la entrega desde el panel de Mailway es la fase 2).
 *
 * El ZIP se prepara en segundo plano en `DATA_DIR/exportaciones` (fuera de
 * las copias externas, ver `scripts/copias/copias.sh`), con permisos 0600, y
 * se borra a los 7 días. La fila queda como prueba de la entrega: fecha,
 * tamaño y huella. Solo se descarga con la sesión del administrador o la del
 * propietario en el Área de clientes: no hay enlace público.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { Transform } from 'stream';
import { auditSystem } from './audit';
import { backupSupported, createBackup, deleteBackup, resolveBackupFile } from './backups';
import { brandName, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { config } from './config';
import { ContenidoError, contenidosDeCuenta, leerContenido } from './contenidos';
import { exigirCuentaViva } from './cuentasuprimida';
import { estadoOfertas } from './ofertas';
import { mailReady } from './correo';
import { DocumentoError, documentosDeCliente, ficherosDe, leerFichero, nombreFichero } from './documentos';
import {
  getWorkspace,
  listInvoices,
  listServicesForProjects,
  listWorkspaceProjects,
  listWorkspaceUsers,
  negocioAll,
  negocioGet,
  negocioRun,
} from './db';
import { encargosParaExportar } from './encargosweb';
import { QuoteRow, getQuote, portalQuoteSummaries, quotePdf } from './quotes';
import { invoiceFilename, invoicePdf } from './routes/billing';
import { vistaCliente } from './recomendaciones';
import { portalAccount, portalInvoiceView, serviciosDeProyectos, visibleInvoice } from './routes/portal';
import { redireccionesCsv, redireccionesGuardadas } from './redireccionesweb';
import { MAX_BYTES_ARCHIVO, leerArchivo, listarSitio } from './sitios';
import { itemParaPortal, workspaceTimeline, TIMELINE_MAX_LIMIT } from './timeline';
import { GitConfig, ImageConfig, ProjectRow, ServiceRow, WorkspaceRow } from './types';
import { esWebDeRepositorio, esWebSubida } from './webestatica';
import { ParteDeCuenta, mensajesDeParte, partesDeCuenta } from './whatsapptramos';
import { usuarioDe } from './whatsappidentidad';
import { leerForma, textosDeForma, type Forma } from './whatsappforma';
import { ArchivoParaZip, escribirZip } from './zip';
import { id as newId, safeParse } from './util';
import { WhatsappError } from './whatsapp';
import { archivosDeCuenta } from './whatsapparchivos';

const DAY_MS = 86_400_000;
/** Días que el ZIP está disponible (Legal, 21-12-2026: valen porque se puede volver a pedir). */
export const DIAS_EXPORTACION = 7;
/** Una petición del cliente cada 24 h (las del administrador no tienen tope). */
export const ESPERA_PORTAL_MS = DAY_MS;
/** Tope del ZIP: sin ZIP64, y para que una exportación no llene el disco. */
export const MAX_BYTES_EXPORTACION = 2 * 1024 ** 3;
/** Una copia de base de datos mayor que esto no se mete en el ZIP (se dice en LEEME). */
export const MAX_BYTES_COPIA_BASE = 500 * 1024 ** 2;
/** Margen de disco libre que se deja además de lo que ocupará el ZIP. */
const MARGEN_DISCO = 512 * 1024 ** 2;

export type EstadoExportacion = 'preparando' | 'lista' | 'error' | 'caducada';

export interface ExportacionRow {
  id: string;
  workspace_id: string;
  estado: EstadoExportacion;
  motivo: string | null;
  bytes: number | null;
  sha256: string | null;
  pedida_por: string;
  via: 'admin' | 'portal';
  created_at: number;
  lista_at: number | null;
  expires_at: number | null;
  descargada_at: number | null;
}

/** Lo que se enseña de una exportación (al administrador y al cliente). */
export interface VistaExportacion {
  id: string;
  estado: EstadoExportacion;
  motivo: string | null;
  bytes: number | null;
  sha256: string | null;
  pedidaEn: number;
  listaEn: number | null;
  caduca: number | null;
  descargadaEn: number | null;
}

export class ErrorExportacion extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export function carpetaExportaciones(): string {
  return path.join(config.dataDir, 'exportaciones');
}

const ID_RE = /^exp_[A-Za-z0-9_-]{6,60}$/;

/** Ruta del ZIP; null si el id no tiene la forma esperada. */
export function rutaExportacion(id: string): string | null {
  return ID_RE.test(id) ? path.join(carpetaExportaciones(), `${id}.zip`) : null;
}

export function vistaExportacion(e: ExportacionRow): VistaExportacion {
  return {
    id: e.id,
    estado: e.estado,
    motivo: e.motivo,
    bytes: e.bytes,
    sha256: e.sha256,
    pedidaEn: e.created_at,
    listaEn: e.lista_at,
    caduca: e.expires_at,
    descargadaEn: e.descargada_at,
  };
}

export function listarExportaciones(workspaceId: string): ExportacionRow[] {
  return negocioAll<ExportacionRow>(
    'SELECT * FROM exportaciones WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 20',
    workspaceId,
  );
}

export function getExportacion(workspaceId: string, id: string): ExportacionRow | undefined {
  return negocioGet<ExportacionRow>('SELECT * FROM exportaciones WHERE id = ? AND workspace_id = ?', id, workspaceId);
}

/** Cuentas con una exportación en marcha en este proceso (el cerrojo). */
const enCurso = new Set<string>();

/**
 * Pide una exportación. Devuelve la fila en `preparando`; el ZIP se hace en
 * segundo plano. Una en curso por cuenta; el cliente, una cada 24 h.
 */
export async function pedirExportacion(
  workspaceId: string,
  quien: string,
  via: 'admin' | 'portal',
  ahora = Date.now(),
): Promise<ExportacionRow> {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new ErrorExportacion('La cuenta no existe.', 404, 'workspace_not_found');
  if (enCurso.has(workspaceId)) {
    throw new ErrorExportacion('Ya se está preparando una exportación de esta cuenta.', 409, 'export_in_progress');
  }
  if (via === 'portal') {
    const ultima = negocioGet<{ created_at: number }>(
      "SELECT created_at FROM exportaciones WHERE workspace_id = ? AND via = 'portal' AND estado != 'error' ORDER BY created_at DESC LIMIT 1",
      workspaceId,
    );
    if (ultima && ahora - ultima.created_at < ESPERA_PORTAL_MS) {
      throw new ErrorExportacion('Ya has solicitado tus datos hoy. Puedes volver a solicitarlos pasadas 24 horas.', 429, 'export_too_soon');
    }
  }
  const estimado = await estimarBytes(ws);
  await comprobarEspacio(estimado);

  exigirCuentaViva(workspaceId); // aquí, sin esperas hasta marcarla en curso: la supresión pudo empezar entre medias
  const id = newId('exp');
  negocioRun(
    "INSERT INTO exportaciones (id, workspace_id, estado, pedida_por, via, created_at) VALUES (?, ?, 'preparando', ?, ?, ?)",
    id,
    workspaceId,
    quien.slice(0, 200),
    via,
    ahora,
  );
  enCurso.add(workspaceId);
  const fila = getExportacion(workspaceId, id)!;
  promesaActual = prepararExportacion(fila)
    .catch(() => undefined)
    .finally(() => enCurso.delete(workspaceId));
  return fila;
}

/** La última preparación lanzada (para las pruebas: esperar a que acabe). */
let promesaActual: Promise<void> = Promise.resolve();
export function esperarExportaciones(): Promise<void> {
  return promesaActual;
}

export function exportacionEnCurso(workspaceId: string): boolean {
  return enCurso.has(workspaceId);
}

/**
 * Al suprimir los datos de la cuenta (`supresion.ts`): sus ZIP se borran ya,
 * también el que se quedó a medias, sin esperar a que caduquen. La fila queda,
 * sin quién lo pidió, como prueba de la entrega. False si se está preparando uno.
 */
export async function suprimirExportaciones(workspaceId: string): Promise<boolean> {
  if (enCurso.has(workspaceId)) return false;
  for (const { id } of negocioAll<{ id: string }>('SELECT id FROM exportaciones WHERE workspace_id = ?', workspaceId)) {
    const ruta = rutaExportacion(id);
    if (!ruta) continue;
    await fs.promises.rm(ruta, { force: true });
    await fs.promises.rm(`${ruta}.parcial`, { force: true });
  }
  negocioRun("UPDATE exportaciones SET estado = CASE estado WHEN 'error' THEN 'error' ELSE 'caducada' END, pedida_por = '' WHERE workspace_id = ?", workspaceId);
  return true;
}

/** Suma de lo que más pesa: webs subidas y copias de bases (la última, como estimación). */
async function estimarBytes(ws: WorkspaceRow): Promise<number> {
  let total = 0;
  for (const s of serviciosDeLaCuenta(ws.id)) {
    if (esWebSubida(s)) {
      try {
        total += (await listarSitio(s.id)).bytes;
      } catch {
        /* sin contenido aún */
      }
    }
  }
  return total;
}

async function comprobarEspacio(estimado: number): Promise<void> {
  if (estimado > MAX_BYTES_EXPORTACION) {
    throw new ErrorExportacion('Los datos de la cuenta superan el tamaño máximo de una exportación (2 GB).', 413, 'export_too_large');
  }
  const dir = carpetaExportaciones();
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.promises.statfs(dir);
  const libre = Number(st.bavail) * Number(st.bsize);
  if (libre < estimado * 2 + MARGEN_DISCO) {
    throw new ErrorExportacion('No hay espacio libre suficiente en el servidor para preparar la exportación.', 507, 'export_no_space');
  }
}

function serviciosDeLaCuenta(workspaceId: string) {
  const proyectos = listWorkspaceProjects(workspaceId);
  const porProyecto = listServicesForProjects(proyectos.map((p) => p.id));
  return proyectos.flatMap((p) => (porProyecto.get(p.id) ?? []).map((s) => Object.assign(s, { proyecto: p })));
}

function json(nombre: string, valor: unknown): ArchivoParaZip {
  return { nombre, contenido: Buffer.from(`${JSON.stringify(valor, null, 2)}\n`, 'utf8') };
}

function texto(nombre: string, lineas: string[]): ArchivoParaZip {
  return { nombre, contenido: Buffer.from(`${lineas.join('\n')}\n`, 'utf8') };
}

/** Un nombre de carpeta seguro dentro del ZIP. */
function carpeta(nombre: string, id: string): string {
  const limpio = nombre
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return limpio || id;
}

function fechaEs(ms: number): string {
  return new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(new Date(ms));
}

/**
 * Un fichero de una web subida que es una credencial o el historial de git: no
 * va en el ZIP aunque el cliente lo subiera (condición de Ciberseguridad).
 */
export function esFicheroSensible(ruta: string): boolean {
  const tramos = ruta.toLowerCase().split('/');
  const nombre = tramos[tramos.length - 1];
  return (
    tramos.includes('.git') ||
    nombre.startsWith('.env') || // también .envrc y .env-prod
    /\.(pem|key|p12|pfx)$/.test(nombre) ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(nombre)
  );
}

/** Lo que se pone en lugar de un PIN o de un código de verificación escrito en el chat. */
export const CODIGO_OMITIDO = '[código omitido]';

/**
 * Un mensaje de WhatsApp sin credenciales: los que son solo un código de
 * verificación (6 cifras, con o sin espacios) o un PIN no se entregan.
 */
export function mensajeSinCodigos(texto: string): string {
  return /^\s*(?:\d\s*){6}$/.test(texto) || /^\s*pin\b[\s:]*[\d\s]{4,}$/i.test(texto) ? CODIGO_OMITIDO : texto;
}

/** Los botones, la lista o las tarjetas que acompañaban al mensaje, si los tenía. */
function partesDeMensaje(guardada: string | null): { forma?: Forma } {
  const forma = leerForma(guardada);
  return forma ? { forma: textosDeForma(forma, mensajeSinCodigos) } : {};
}

/**
 * Una copia nueva de una base, leída a memoria. El fichero temporal se borra
 * siempre, también si es demasiado grande o falla la lectura, y antes de
 * escribir nada en el ZIP. Sin copia, `null` y el motivo en `notas`.
 */
async function copiaDeBase(proyecto: ProjectRow, s: ServiceRow, notas: string[]): Promise<{ file: string; contenido: Buffer } | null> {
  try {
    const copia = await createBackup(proyecto, s);
    try {
      if (copia.size > MAX_BYTES_COPIA_BASE) {
        notas.push(`La base de datos «${s.name}» ocupa más de 500 MB: puedes solicitarla por separado.`);
        return null;
      }
      const ruta = resolveBackupFile(s.id, copia.file);
      if (!ruta) throw new Error('copia no encontrada');
      return { file: copia.file, contenido: await fs.promises.readFile(ruta) };
    } finally {
      deleteBackup(s.id, copia.file);
    }
  } catch {
    notas.push(`No se ha podido copiar la base de datos «${s.name}» (¿está parada?). Se entrega por separado.`);
    return null;
  }
}

/**
 * Las piezas del ZIP, una a una: los JSON primero (pequeños) y después lo que
 * pesa (ficheros de la web y copias de bases), para no tenerlo todo en memoria.
 */
async function* piezas(ws: WorkspaceRow, ex: ExportacionRow, notas: string[]): AsyncGenerator<ArchivoParaZip> {
  // Cuenta y equipo: lo mismo que ve el cliente en «Mi cuenta» y «Equipo».
  const equipo = listWorkspaceUsers(ws.id)
    .filter((u) => u.role === 'owner' || u.role === 'member')
    .map((u) => ({ email: u.email, rol: u.role === 'owner' ? 'propietario' : 'miembro', alta: u.created_at }));
  const codigo = (ws as WorkspaceRow & { client_code?: string | null }).client_code ?? null;
  const ofertas = estadoOfertas(ws);
  yield json('cuenta.json', { ...portalAccount(ws), codigoCliente: codigo, ofertas: { estado: ofertas.state, fecha: ofertas.at }, equipo });

  // Presupuestos que el cliente ve (sin borradores ni notas internas), con su PDF.
  const presupuestos = portalQuoteSummaries(ws.id, 1000);
  yield json('presupuestos.json', presupuestos);
  for (const p of presupuestos) {
    const q: QuoteRow | null = getQuote(p.id);
    if (!q || q.workspace_id !== ws.id) continue;
    yield { nombre: `presupuestos/${carpeta(q.number, q.id)}.pdf`, contenido: await quotePdf(q) };
  }

  // Facturas expedidas (emitidas, cobradas o anuladas) con su PDF.
  const facturas = listInvoices(ws.id).filter((i) => visibleInvoice(i, ws.id));
  yield json(
    'facturas.json',
    facturas.map((i) => portalInvoiceView(i)),
  );
  for (const inv of facturas) yield { nombre: `facturas/${invoiceFilename(inv)}`, contenido: await invoicePdf(inv) };

  // Contrato de encargo y condiciones de dominios aceptados, y conformidad con cada web a medida.
  yield json(
    'aceptaciones.json',
    negocioAll(
      `SELECT documento, version, url, at AS fecha, ip, ua AS navegador, via, nombre, json_extract(presupuesto, '$.numero') AS presupuesto FROM aceptaciones_legales WHERE workspace_id = ? ORDER BY at`,
      ws.id,
    ),
  );

  // Webs a medida: todas, también las canceladas, y cuándo dio su conformidad.
  yield json('encargos.json', encargosParaExportar(ws.id));

  // Altas de web y correo: lo que indicó y confirmó el cliente. Ni el enlace, ni
  // los de configuración de los buzones, ni los motivos internos de una parada.
  yield json('altas.json', altasDeLaCuenta(ws.id));

  // Traslados de dominios a Nubimio que ha pedido y los que ha empezado a preparar.
  yield json(
    'traslados.json',
    negocioAll(
      `SELECT dominio, estado, cuota_cents AS cuotaCents, created_at AS fecha FROM traslados_entrada WHERE workspace_id = ?
       UNION ALL SELECT dominio, 'preparado', NULL, created_at FROM traslados_preparados WHERE workspace_id = ? ORDER BY fecha`,
      ws.id, ws.id,
    ),
  );

  // Recomendaciones: su código y sus descuentos, sin nada del negocio recomendado.
  yield json('recomendaciones.json', vistaCliente(ws.id));
  // Fotografías y textos que subió para su web, mientras se guardan.
  for (const c of contenidosDeCuenta(ws.id)) {
    try {
      yield { nombre: `contenidos/${c.id}-${c.nombre}`, contenido: await leerContenido(c) };
    } catch (err) {
      if (!(err instanceof ContenidoError)) throw err;
      notas.push(`No se ha podido incluir «${c.nombre}», de los archivos de tu web. Se entrega por separado.`);
    }
  }

  // Contratos y documentos que ve el cliente, con sus PDF.
  const documentos = documentosDeCliente(ws.id);
  yield json(
    'documentos.json',
    documentos.map((d) => ({ referencia: d.referencia, titulo: d.titulo, version: d.version, estado: d.estado, enviado: d.enviado_at, firmado: d.firmado_at })),
  );
  for (const d of documentos) {
    for (const f of ficherosDe(d.id)) {
      try {
        yield { nombre: `documentos/${nombreFichero(d, f.clase)}`, contenido: await leerFichero(d.id, f.clase) };
      } catch (err) {
        // Un fichero ilegible no deja al cliente sin el resto de sus datos.
        if (!(err instanceof DocumentoError)) throw err;
        notas.push(`No se ha podido incluir un fichero de «${d.titulo}» (${d.referencia}). Se entrega por separado.`);
      }
    }
  }

  // Solicitudes: lo que escribió el cliente, sin las notas internas.
  yield json(
    'solicitudes.json',
    negocioAll(
      'SELECT id, kind AS tipo, status AS estado, name AS nombre, company AS empresa, email, phone AS telefono, subject AS asunto, message AS mensaje, created_at AS fecha FROM requests WHERE workspace_id = ? ORDER BY created_at',
      ws.id,
    ),
  );

  // Actividad: la misma lista blanca que el Área de clientes.
  const actividad: ReturnType<typeof itemParaPortal>[] = [];
  let before: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const page = workspaceTimeline(ws.id, { audience: 'client', limit: TIMELINE_MAX_LIMIT, before });
    actividad.push(...page.items.map(itemParaPortal));
    if (!page.nextBefore) break;
    before = page.nextBefore;
  }
  yield json('actividad.json', actividad);

  // WhatsApp: números vinculados y conversaciones de la cuenta.
  const numeros = negocioAll<{ wa_id: string; method: string; verified_at: number }>(
    'SELECT wa_id, method, verified_at FROM whatsapp_numbers WHERE workspace_id = ? ORDER BY created_at',
    ws.id,
  );
  const recibidos = archivosDeCuenta(ws.id);
  const archivos = new Map(recibidos.map((a) => [a.mensajeId, a.nombre]));
  // También lo que habló desde un número que ha dejado de tener, y nada de lo que se habló con ese número antes o después.
  const conversaciones = partesDeCuenta(ws.id).map((p) => ({
    numero: p.waId,
    nombrePerfil: p.nombrePerfil,
    inicio: p.inicio,
    ...(p.hasta ? { hasta: p.hasta } : {}),
    mensajes: mensajesDeParte(p).map(({ id, forma, ...m }) => ({ ...m, texto: mensajeSinCodigos(m.texto), ...partesDeMensaje(forma), ...(archivos.has(id) ? { archivo: `whatsapp/${archivos.get(id)}` } : {}) })),
    ...deLaBandeja(p, ws.id),
  }));
  yield json('whatsapp.json', {
    numeros: numeros.map((n) => ({ numero: n.wa_id, verificadoPor: n.method, verificado: n.verified_at, usuario: usuarioDe(n.wa_id) })),
    conversaciones,
  });
  for (const a of recibidos) {
    try {
      yield { nombre: `whatsapp/${a.nombre}`, contenido: await a.leer() };
    } catch (err) {
      if (!(err instanceof WhatsappError)) throw err;
      notas.push(`No se ha podido incluir «${a.nombre}», de WhatsApp. Se entrega por separado.`);
    }
  }

  // Servicios: nombre, clase, estado y dominios. Nunca su configuración.
  yield json('servicios.json', serviciosDeProyectos(listWorkspaceProjects(ws.id)));

  // Ficheros de las webs y copia nueva de las bases de datos.
  for (const s of serviciosDeLaCuenta(ws.id)) {
    const base = `${carpeta(s.proyecto.name, s.proyecto.id)}/${carpeta(s.name, s.id)}`;
    if (esWebSubida(s)) {
      let files: { path: string; mtime: number }[] = [];
      try {
        files = (await listarSitio(s.id)).files;
      } catch {
        files = [];
      }
      const entregables = files.filter((f) => !esFicheroSensible(f.path));
      if (entregables.length < files.length) {
        notas.push(`En la web «${s.name}» no se incluyen ${files.length - entregables.length} ficheros de claves o configuración privada (.env, claves o .git).`);
      }
      for (const f of entregables) {
        let contenido: Buffer;
        try {
          contenido = await leerArchivo(s.id, f.path, MAX_BYTES_ARCHIVO);
        } catch {
          continue; // borrado mientras se exportaba
        }
        yield { nombre: `web/${base}/${f.path}`, contenido, mtimeMs: f.mtime };
      }
      // Las direcciones de su web anterior: su nuevo proveedor las necesita para no perderlas.
      const redirecciones = redireccionesGuardadas((s.config as ImageConfig).staticSite?.redirecciones);
      if (redirecciones.length > 0) yield { nombre: `web/${base}.redirecciones.csv`, contenido: Buffer.from(redireccionesCsv(redirecciones), 'utf8') };
    } else if (s.type === 'git') {
      const cfg = s.config as GitConfig;
      yield texto(`web/${base}/REPOSITORIO.txt`, [
        esWebDeRepositorio(s)
          ? 'Esta web se publica desde un repositorio. Su código está allí:'
          : 'Este servicio se publica desde un repositorio. Su código está allí:',
        '',
        `Repositorio: ${cfg.repoUrl}`,
        `Rama: ${cfg.branch}`,
      ]);
    } else if (s.type === 'database' && backupSupported(s)) {
      // Legal: los datos de ese momento, no la última copia que hubiera.
      const copia = await copiaDeBase(s.proyecto, s, notas);
      if (copia) yield { nombre: `bases/${base}/${copia.file}`, contenido: copia.contenido };
    }
  }

  // Correo: el contenido no pasa por Skyway (lo entrega Mailway en su panel).
  yield texto('correo/LEEME.txt', [
    'Este archivo no incluye el contenido de los buzones.',
    '',
    'Por seguridad, el correo nunca sale del servidor de correo hacia el resto de la plataforma.',
    'Puedes solicitar el contenido de tus buzones por separado, en formato estándar.',
  ]);

  yield texto('LEEME.txt', leeme(ws, ex, notas));
}

function altasDeLaCuenta(workspaceId: string) {
  return negocioAll<{
    tipo: string;
    estado: string;
    negocio: string;
    municipio: string | null;
    dominio: string | null;
    buzones: string | null;
    extra: string | null;
    creados: string;
    aviso_legal: string | null;
    created_at: number;
    hecha_at: number | null;
  }>(
    'SELECT tipo, estado, negocio, municipio, dominio, buzones, buzones_extra AS extra, buzones_creados AS creados, aviso_legal, created_at, hecha_at FROM altas_web WHERE workspace_id = ? ORDER BY created_at',
    workspaceId,
  ).map((a) => ({
    tipo: a.tipo,
    estado: a.estado,
    negocio: a.negocio,
    municipio: a.municipio,
    dominio: a.dominio,
    direccionesIndicadas: safeParse(a.buzones, null),
    direccionesSinBuzon: safeParse(a.extra, null),
    buzonesCreados: safeParse<{ email: string }[]>(a.creados, []).map((b) => b.email),
    avisoLegal: safeParse(a.aviso_legal, null),
    fecha: a.created_at,
    terminada: a.hecha_at,
  }));
}

function leeme(ws: WorkspaceRow, ex: ExportacionRow, notas: string[]): string[] {
  const marca = brandName();
  const privacidad = portalPublicUrl() ? `${new URL(portalPublicUrl()).origin}/privacidad` : '';
  return [
    `Datos de la cuenta «${ws.name}» en ${marca}`,
    `Preparados el ${fechaEs(Date.now())}.`,
    '',
    'Contenido',
    '- cuenta.json: datos de la cuenta, de facturación y del equipo.',
    '- presupuestos.json y presupuestos/: los presupuestos enviados, con su PDF.',
    '- facturas.json y facturas/: las facturas expedidas, con su PDF.',
    '- aceptaciones.json: el contrato de encargo y las condiciones de dominios aceptados (fecha, IP y navegador).',
    '- encargos.json: las webs y aplicaciones a medida, con su estado y la fecha de la conformidad.',
    '- altas.json: las altas de web y correo, con las direcciones y los datos del aviso legal que se indicaron.',
    '- traslados.json: los traslados de dominios que se han solicitado o empezado a preparar.',
    '- contenidos/: las fotografías y los textos subidos para la web que todavía se guardan.',
    '- documentos.json y documentos/: los contratos y documentos de la cuenta, con su PDF.',
    '- recomendaciones.json: el código para recomendar y los descuentos obtenidos.',
    '- solicitudes.json: las solicitudes enviadas.',
    '- actividad.json: la actividad de la cuenta, como en el Área de clientes.',
    '- whatsapp.json y whatsapp/: los números vinculados, las conversaciones por WhatsApp y las imágenes y los audios enviados que todavía se guardan.',
    '- servicios.json: proyectos, servicios y dominios.',
    '- web/: los ficheros de cada web,o el repositorio de origen.',
    '- bases/: una copia de cada base de datos, hecha al preparar este archivo.',
    '- correo/LEEME.txt: cómo se entregan los buzones.',
    '',
    'Datos excluidos y motivo',
    '- Contraseñas, claves, códigos y valores de variables: son credenciales y no se entregan.',
    '- Notas internas, costes y registros de seguridad: son de uso interno.',
    '',
    'Finalidad, destinatarios y plazo de conservación de tus datos',
    privacidad
      ? `Está explicado en la política de privacidad: ${privacidad}`
      : 'Está explicado en la política de privacidad de la web.',
    '',
    `Solicitado por: ${ex.via === 'portal' ? 'el titular de la cuenta, desde el Área de clientes' : 'la administración, a petición del titular'}.`,
    ...(notas.length ? ['', 'Avisos', ...notas.map((n) => `- ${n}`)] : []),
  ];
}

/** Prepara el ZIP de una exportación ya anotada en `preparando`. */
async function prepararExportacion(ex: ExportacionRow): Promise<void> {
  const ws = getWorkspace(ex.workspace_id);
  const ruta = rutaExportacion(ex.id)!;
  const temporal = `${ruta}.parcial`;
  try {
    if (!ws) throw new ErrorExportacion('La cuenta ya no existe.', 404, 'workspace_not_found');
    await fs.promises.mkdir(carpetaExportaciones(), { recursive: true, mode: 0o700 });
    const salida = fs.createWriteStream(temporal, { mode: 0o600 });
    const hash = createHash('sha256');
    let bytes = 0;
    const cerrada = new Promise<void>((resolve, reject) => {
      salida.on('finish', resolve);
      salida.on('error', reject);
    });
    const contador = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        if (bytes > MAX_BYTES_EXPORTACION) {
          cb(new ErrorExportacion('Los datos de la cuenta superan el tamaño máximo de una exportación (2 GB).', 413, 'export_too_large'));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    contador.pipe(salida);
    const notas: string[] = [];
    const it = piezas(ws, ex, notas);
    await escribirZip(contador, async () => {
      const r = await it.next();
      return r.done ? null : r.value;
    });
    contador.end();
    await cerrada;
    await fs.promises.rename(temporal, ruta);
    const ahora = Date.now();
    negocioRun(
      "UPDATE exportaciones SET estado = 'lista', bytes = ?, sha256 = ?, lista_at = ?, expires_at = ? WHERE id = ?",
      bytes,
      hash.digest('hex'),
      ahora,
      ahora + DIAS_EXPORTACION * DAY_MS,
      ex.id,
    );
    auditSystem('exportacion_lista', `${fmtMb(bytes)}`, { type: 'workspace', id: ex.workspace_id });
    await avisarLista(ws, getExportacion(ex.workspace_id, ex.id)!);
  } catch (err) {
    await fs.promises.rm(temporal, { force: true }).catch(() => undefined);
    const motivo =
      err instanceof ErrorExportacion ? err.message : 'No se ha podido preparar la exportación. Vuelve a intentarlo más tarde.';
    negocioRun("UPDATE exportaciones SET estado = 'error', motivo = ? WHERE id = ?", motivo, ex.id);
    auditSystem('exportacion_fallida', err instanceof Error ? err.message.slice(0, 300) : 'error desconocido', {
      type: 'workspace',
      id: ex.workspace_id,
    });
  }
}

function fmtMb(bytes: number): string {
  return `${(bytes / 1024 ** 2).toLocaleString('es-ES', { maximumFractionDigits: 1 })} MB`;
}

/**
 * Aviso al titular (de tú, como todo correo a un cliente) con la fecha en que caduca. El
 * enlace lleva al Área de clientes: la descarga exige su sesión.
 */
async function avisarLista(ws: WorkspaceRow, ex: ExportacionRow): Promise<void> {
  if (!mailReady()) return;
  const destinos = listWorkspaceUsers(ws.id)
    .filter((u) => u.role === 'owner')
    .map((u) => u.email);
  const base = portalPublicUrl();
  for (const to of destinos) {
    await sendBrandMail({
      to,
      kind: 'access_export',
      workspaceId: ws.id,
      subject: 'Tus datos están listos para descargar',
      heading: 'Tus datos están listos para descargar',
      label: 'Datos',
      preheader: 'La copia de tus datos está disponible en el Área de clientes.',
      paragraphs: [
        saludoCorreo(ws.contact_name || ws.name),
        'Hemos preparado una copia de los datos de tu cuenta: datos de facturación, presupuestos, facturas, contratos aceptados, solicitudes, actividad, conversaciones de WhatsApp y los ficheros de tus webs.',
        'La descarga está en el Área de clientes y exige iniciar sesión con tu cuenta.',
      ],
      details: [
        { label: 'Tamaño', value: fmtMb(ex.bytes ?? 0) },
        { label: 'Disponible hasta', value: fechaEs(ex.expires_at ?? Date.now()) },
      ],
      action: base ? { label: 'Descargar mis datos', url: `${base}/clientes/datos` } : undefined,
      footnote: 'Después de esa fecha el archivo se borra. Puedes volver a solicitarlo desde el Área de clientes.',
      idempotencyKey: `exportacion:${ex.id}:${to}`,
    });
  }
}

/** Marca la descarga (la primera) y la deja en la auditoría de quien llama. */
export function marcarDescargada(ex: ExportacionRow, ahora = Date.now()): void {
  negocioRun('UPDATE exportaciones SET descargada_at = COALESCE(descargada_at, ?) WHERE id = ?', ahora, ex.id);
}

/**
 * Tick: borra los ZIP caducados (la fila queda como prueba) y da por fallidas
 * las que se quedaron a medias por un reinicio.
 */
export async function exportacionesTick(ahora = Date.now()): Promise<void> {
  const caducadas = negocioAll<{ id: string; workspace_id: string }>(
    "SELECT id, workspace_id FROM exportaciones WHERE estado = 'lista' AND expires_at <= ?",
    ahora,
  );
  for (const e of caducadas) {
    const ruta = rutaExportacion(e.id);
    if (ruta) await fs.promises.rm(ruta, { force: true }).catch(() => undefined);
    negocioRun("UPDATE exportaciones SET estado = 'caducada' WHERE id = ?", e.id);
  }
  const colgadas = negocioAll<{ id: string; workspace_id: string }>(
    "SELECT id, workspace_id FROM exportaciones WHERE estado = 'preparando'",
  ).filter((e) => !enCurso.has(e.workspace_id));
  for (const e of colgadas) {
    const ruta = rutaExportacion(e.id);
    if (ruta) await fs.promises.rm(`${ruta}.parcial`, { force: true }).catch(() => undefined);
    negocioRun(
      "UPDATE exportaciones SET estado = 'error', motivo = 'La preparación se interrumpió. Vuelve a solicitarla.' WHERE id = ?",
      e.id,
    );
  }
}

/** Lo que el equipo ha anotado en esa parte de una conversación de WhatsApp: también son datos de esa persona. */
function deLaBandeja(p: ParteDeCuenta, workspaceId: string) {
  // Se vacían cuando el número deja la cuenta: solo las hay de la que lo tiene hoy.
  const b = p.hasta === null ? negocioGet<{ etiquetas: string; tema: string | null; resumen: string | null }>('SELECT etiquetas, tema, resumen FROM whatsapp_bandeja WHERE conversation_id = ?', p.conversacionId) : undefined;
  return {
    etiquetas: safeParse<string[]>(b?.etiquetas, []),
    tema: b?.tema ?? null,
    resumen: b?.resumen ?? null,
    notas: negocioAll<{ texto: string; fecha: number }>(
      'SELECT texto, created_at AS fecha FROM whatsapp_notas WHERE conversation_id = ? AND workspace_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at',
      p.conversacionId,
      workspaceId,
      p.desde,
      p.hasta ?? Number.MAX_SAFE_INTEGER,
    ),
  };
}
