/**
 * Documentos que el cliente acepta al contratar (RGPD art. 28.9): el contrato
 * de encargo del tratamiento, con la lista de subencargados como anexo, y las
 * condiciones de dominios (contrato de revendedor, cláusulas 4.1, 4.7 y 4.8).
 *
 * - La versión y la URL vigentes de cada documento son un ajuste
 *   (`legal_documentos`). La URL la pone un administrador; la versión se lee de
 *   la web de Nubimio, que publica el texto (`legalweb.ts`).
 * - Cada aceptación queda en `aceptaciones_legales` con la versión, la URL, la
 *   fecha, la IP, el navegador y por dónde llegó. No se borra ni se edita: es
 *   la prueba de la aceptación.
 * - Un contrato firmado (`documentos.ts`) vale igual que la casilla: es el mismo
 *   texto con otra prueba.
 * - Falla cerrado: sin versión configurada no se acepta ningún presupuesto, y
 *   sin una aceptación de cada documento no se activa el correo, la web ni el
 *   dominio de la cuenta (`provision.ts`).
 * - Una versión nueva no bloquea lo que ya funciona: el contrato prevé avisar
 *   con 30 días y que el cliente pueda oponerse (cláusula 8). El Área de
 *   clientes la enseña para aceptarla y el panel envía el aviso por correo.
 */
import crypto from 'crypto';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { getSetting, negocioAll, negocioGet, negocioRun, setSetting } from './db';
import type { BillingProfile } from './types';
import { safeParse } from './util';

export type DocumentoLegalId = 'uso' | 'encargo' | 'dominios';

/**
 * «uso» (las condiciones de uso de todos los servicios, Legal 25-12-2026) es
 * opcional: se pide al aceptar un presupuesto desde que la web lo publica, y
 * las cuentas anteriores no lo deben. Por eso no cuenta como contrato.
 */
export const DOCUMENTOS_LEGALES: readonly { id: DocumentoLegalId; titulo: string; opcional?: boolean }[] = [
  { id: 'uso', titulo: 'Condiciones de uso', opcional: true },
  { id: 'encargo', titulo: 'Contrato de protección de datos' },
  { id: 'dominios', titulo: 'Condiciones de dominios' },
];

/** Los que una cuenta necesita para que se active el correo, la web o el dominio. */
export const ID_CONTRATO: readonly DocumentoLegalId[] = ['encargo', 'dominios'];

export const esOpcional = (id: DocumentoLegalId): boolean => DOCUMENTOS_LEGALES.some((d) => d.id === id && d.opcional === true);

/** La conformidad del cliente con su web a medida (`conformidadweb.ts`): no es de la contratación, y comparte tabla y plazo. */
export const DOCUMENTO_CONFORMIDAD = 'conformidad_web';

export const ID_DOCUMENTOS = DOCUMENTOS_LEGALES.map((d) => d.id) as [DocumentoLegalId, ...DocumentoLegalId[]];

export type ViaAceptacion = 'client_link' | 'client_portal';

export interface DocumentoLegal {
  id: DocumentoLegalId;
  titulo: string;
  /** Vacío mientras no se configure en el panel. */
  version: string;
  url: string;
  /** Cuándo se guardó esta versión. */
  desde: number | null;
  /** Última versión de la que se avisó por correo a los clientes, y cuándo. */
  avisada: { version: string; at: number } | null;
}

export interface AceptacionLegalRow {
  id: string;
  workspace_id: string;
  /** Un documento de la contratación o la conformidad con una web a medida. */
  documento: DocumentoLegalId | typeof DOCUMENTO_CONFORMIDAD;
  version: string;
  url: string;
  at: number;
  ip: string;
  ua: string;
  via: ViaAceptacion;
  nombre: string;
  user_id: string | null;
  quote_id: string | null;
  /** SHA-256 del texto aceptado (`textos_legales`). Vacía en las anteriores a guardarlo. */
  huella: string;
  /** El texto de la casilla tal como lo vio el cliente. Vacío si la web no lo envía. */
  casilla: string;
  /** JSON del presupuesto aceptado, solo en la conformidad con una web (`conformidadweb.ts`). */
  presupuesto: string | null;
}

export class LegalError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const AJUSTE = 'legal_documentos';
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.\-]{0,39}$/;

interface Guardado {
  version?: string;
  url?: string;
  desde?: number;
  avisada?: { version: string; at: number };
}

function leerAjuste(): Partial<Record<DocumentoLegalId, Guardado>> {
  const raw = safeParse<unknown>(getSetting(AJUSTE), {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Partial<Record<DocumentoLegalId, Guardado>>) : {};
}

export function getDocumentosLegales(): DocumentoLegal[] {
  const ajuste = leerAjuste();
  return DOCUMENTOS_LEGALES.map((d) => {
    const g = ajuste[d.id] ?? {};
    const version = typeof g.version === 'string' ? g.version : '';
    const url = typeof g.url === 'string' ? g.url : '';
    return {
      id: d.id,
      titulo: d.titulo,
      version,
      url,
      desde: typeof g.desde === 'number' ? g.desde : null,
      avisada: g.avisada && typeof g.avisada.version === 'string' && typeof g.avisada.at === 'number' ? g.avisada : null,
    };
  });
}

export function documentoLegal(id: DocumentoLegalId): DocumentoLegal {
  return getDocumentosLegales().find((d) => d.id === id)!;
}

/** Los que se piden ahora: los obligatorios y los opcionales que ya tienen versión y dirección. */
export function documentosExigibles(): DocumentoLegal[] {
  return getDocumentosLegales().filter((d) => !esOpcional(d.id) || (d.version !== '' && d.url !== ''));
}

/** Todos los documentos que se piden tienen versión y URL. */
export function legalConfigurado(): boolean {
  return documentosExigibles().every((d) => d.version !== '' && d.url !== '');
}

/**
 * La URL del texto: siempre https (en local, también http://localhost), sin
 * usuario ni contraseña. Es lo que el cliente abre antes de marcar la casilla.
 */
export function urlDocumentoValida(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

/** Guarda la versión y la URL vigentes de un documento. Devuelve si la versión ha cambiado. */
export function guardarDocumentoLegal(id: DocumentoLegalId, datos: { version: string; url: string }): { documento: DocumentoLegal; versionNueva: boolean } {
  const version = datos.version.trim();
  const url = datos.url.trim();
  if (!VERSION_RE.test(version)) throw new LegalError(400, 'validation', 'La versión solo admite letras, números, puntos y guiones (hasta 40).');
  if (url.length > 500 || !urlDocumentoValida(url)) throw new LegalError(400, 'validation', 'La dirección del documento debe empezar por https://.');
  const ajuste = leerAjuste();
  const antes = ajuste[id] ?? {};
  const versionNueva = antes.version !== version;
  ajuste[id] = { ...antes, version, url, desde: versionNueva || typeof antes.desde !== 'number' ? Date.now() : antes.desde };
  setSetting(AJUSTE, JSON.stringify(ajuste));
  return { documento: documentoLegal(id), versionNueva };
}

export function marcarAvisoEnviado(id: DocumentoLegalId, version: string): void {
  const ajuste = leerAjuste();
  ajuste[id] = { ...(ajuste[id] ?? {}), avisada: { version, at: Date.now() } };
  setSetting(AJUSTE, JSON.stringify(ajuste));
}

/**
 * Comprueba que lo que el cliente ha visto es lo vigente. Sin configurar, 409
 * `legal_not_configured`; con una versión distinta, 409 `legal_changed` (se
 * publicó otra mientras el cliente tenía la página abierta). Al contratar se
 * aceptan todos (`ids`); en el Área de clientes, solo los que falten.
 */
export function comprobarVersionesVistas(vistas: unknown, ids: readonly DocumentoLegalId[] = documentosExigibles().map((d) => d.id)): Partial<Record<DocumentoLegalId, DocumentoLegal>> {
  if (!legalConfigurado()) {
    throw new LegalError(409, 'legal_not_configured', 'Todavía no se puede contratar: faltan por publicar las condiciones. Inténtalo más tarde o ponte en contacto con nosotros.');
  }
  const v = vistas && typeof vistas === 'object' ? (vistas as Record<string, unknown>) : {};
  const out: Partial<Record<DocumentoLegalId, DocumentoLegal>> = {};
  for (const d of documentosExigibles().filter((x) => ids.includes(x.id))) {
    if (v[d.id] !== d.version) {
      throw new LegalError(409, 'legal_changed', `Se ha publicado una versión nueva de «${d.titulo}». Vuelve a cargar la página y revísala antes de aceptar.`);
    }
    out[d.id] = d;
  }
  return out;
}

/**
 * Apunta la aceptación de cada documento vigente. Va dentro de la transacción
 * de quien la llama (aceptar un presupuesto) o sola (Área de clientes).
 * Idempotente por cuenta, documento y versión: aceptar dos veces la misma no
 * duplica la prueba.
 */
export function registrarAceptacionesLegales(
  workspaceId: string,
  documentos: Partial<Record<DocumentoLegalId, DocumentoLegal>>,
  actor: { via: ViaAceptacion; ip: string; ua: string; nombre: string; userId: string | null; quoteId: string | null; casilla?: string },
  at = Date.now(),
): Partial<Record<DocumentoLegalId, string>> {
  const versiones: Partial<Record<DocumentoLegalId, string>> = {};
  for (const d of Object.values(documentos)) {
    versiones[d.id] = d.version;
    negocioRun(
      `INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, ip, ua, via, nombre, user_id, quote_id, casilla, huella)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
         COALESCE((SELECT huella FROM textos_legales WHERE documento = ? AND version = ? ORDER BY at DESC, rowid DESC LIMIT 1), ''))
       ON CONFLICT (workspace_id, documento, version) DO NOTHING`,
      `acl_${crypto.randomBytes(10).toString('hex')}`,
      workspaceId,
      d.id,
      d.version,
      d.url,
      at,
      actor.ip.slice(0, 100),
      actor.ua.slice(0, 400),
      actor.via,
      actor.nombre.slice(0, 120),
      actor.userId,
      actor.quoteId,
      actor.casilla ?? '',
      d.id,
      d.version,
    );
  }
  return versiones;
}

/** El contrato de la cuenta está enviado a firmar o su firma espera revisión: aceptar en línea el general sería aceptar otro texto (Legal, 22-12-2026). */
export function contratoPorFirmar(workspaceId: string): boolean {
  return !!negocioGet("SELECT 1 FROM documentos WHERE workspace_id = ? AND tipo = 'encargo' AND estado IN ('pendiente', 'por_revisar') LIMIT 1", workspaceId);
}

export function aceptacionesDe(workspaceId: string): AceptacionLegalRow[] {
  return negocioAll<AceptacionLegalRow>('SELECT * FROM aceptaciones_legales WHERE workspace_id = ? ORDER BY at DESC LIMIT 200', workspaceId);
}

/** Lo aceptado por casilla y lo firmado, con las mismas columnas. */
const ACEPTADO = `(
  SELECT workspace_id, documento, version, at FROM aceptaciones_legales
  UNION ALL
  SELECT workspace_id, tipo, version, firmado_at FROM documentos WHERE estado = 'firmado' AND workspace_id IS NOT NULL)`;

/**
 * Versión aceptada de cada documento para la confirmación por correo de la
 * contratación (LSSI art. 28): la registrada con ese presupuesto y, si se
 * aceptó antes (en el Área de clientes o con otro presupuesto), la última de
 * la cuenta. Un documento que la cuenta no ha aceptado no aparece.
 */
export function versionesAceptadas(
  workspaceId: string,
  quoteId: string | null,
): { documento: DocumentoLegalId; titulo: string; version: string; url: string; at: number; huella: string }[] {
  const filas = negocioAll<Pick<AceptacionLegalRow, 'documento' | 'version' | 'url' | 'at' | 'quote_id' | 'huella'>>(
    `SELECT documento, version, url, at, quote_id, huella FROM aceptaciones_legales
      WHERE workspace_id = ? ORDER BY (quote_id IS NOT NULL AND quote_id = ?) DESC, at DESC LIMIT 50`,
    workspaceId,
    quoteId ?? '',
  );
  const out: { documento: DocumentoLegalId; titulo: string; version: string; url: string; at: number; huella: string }[] = [];
  for (const d of DOCUMENTOS_LEGALES) {
    const f = filas.find((r) => r.documento === d.id);
    if (f) out.push({ documento: d.id, titulo: d.titulo, version: f.version, url: f.url, at: f.at, huella: f.huella });
  }
  return out;
}

/**
 * La cuenta ha aceptado o firmado alguna versión de cada documento que se le
 * pide: por defecto, todos. Una versión posterior sin aceptar no lo impide.
 */
export function cuentaConContrato(workspaceId: string, documentos: readonly DocumentoLegalId[] = ID_CONTRATO): boolean {
  return documentos.every((d) => !!negocioGet(`SELECT 1 FROM ${ACEPTADO} WHERE workspace_id = ? AND documento = ? LIMIT 1`, workspaceId, d));
}

/**
 * Es la cuenta de un cliente: ha aceptado algún documento por casilla o tiene
 * alguno firmado, también si después se anuló o si se archivó ya firmado en
 * papel. No vale `cuentaConContrato`, que los exige todos.
 */
export function esCuentaDeCliente(workspaceId: string): boolean {
  return !!negocioGet(
    `SELECT 1 FROM aceptaciones_legales WHERE workspace_id = ?
     UNION ALL
     SELECT 1 FROM documentos WHERE workspace_id = ? AND (firmado_at IS NOT NULL OR estado IN ('firmado', 'archivado')) LIMIT 1`,
    workspaceId,
    workspaceId,
  );
}

/** La cuenta ha aceptado o firmado el contrato de encargo en esa versión o en una posterior («1.2» < «1.10»). */
export function contratoDesde(workspaceId: string, minima: string): boolean {
  const partes = (v: string): number[] | null => (/^\d+(\.\d+)*$/.test(v) ? v.split('.').map(Number) : null);
  const min = partes(minima)!;
  return negocioAll<{ version: string }>(`SELECT version FROM ${ACEPTADO} WHERE workspace_id = ? AND documento = 'encargo'`, workspaceId).some(({ version }) => {
    const v = partes(version);
    if (!v) return false;
    const i = Array.from({ length: Math.max(v.length, min.length) }, (_, n) => (v[n] ?? 0) - (min[n] ?? 0)).find((d) => d !== 0);
    return (i ?? 0) >= 0;
  });
}

/** La cuenta tiene un servicio en marcha: una suscripción sin cancelar o un proyecto alojado. */
const CON_SERVICIO = `(EXISTS (SELECT 1 FROM workspace_subscriptions s WHERE s.workspace_id = f.workspace_id AND s.status <> 'cancelled')
  OR EXISTS (SELECT 1 FROM projects p WHERE p.workspace_id = f.workspace_id))`;
/**
 * Desde el fin anotado ha contratado otra cosa: un presupuesto aceptado o una
 * cuota. Aceptar un documento suelto no es volver: quien entra a descargar sus
 * datos y acepta una versión nueva perdería su plazo, y sus datos no se
 * suprimirían nunca (A-43).
 */
const HA_VUELTO = `(EXISTS (SELECT 1 FROM quotes q WHERE q.workspace_id = f.workspace_id AND q.accepted_at > f.fin_at)
  OR EXISTS (SELECT 1 FROM workspace_subscriptions s WHERE s.workspace_id = f.workspace_id AND s.created_at > f.fin_at AND s.status <> 'cancelled'))`;

/**
 * El contrato de la cuenta ha terminado: sus aceptaciones quedan como prueba y
 * se borran a los 5 años (`plazos.ts`). Si ya estaba anotado, se queda la
 * primera fecha, salvo que el cliente haya vuelto después: entonces la anterior
 * deja de contar y vale la nueva.
 */
export function registrarFinContrato(workspaceId: string, at = Date.now()): void {
  reanudarContratos(workspaceId);
  negocioRun('INSERT INTO contratos_fin (workspace_id, fin_at) VALUES (?, ?) ON CONFLICT (workspace_id) DO NOTHING', workspaceId, at);
}

/** El fin del contrato en vigor, o null si no ha terminado o el cliente ha vuelto. */
export function finDeContrato(workspaceId: string): number | null {
  return (
    negocioGet<{ fin_at: number }>(`SELECT f.fin_at FROM contratos_fin f WHERE f.workspace_id = ? AND NOT ${HA_VUELTO}`, workspaceId)?.fin_at ?? null
  );
}

/** Días que tiene el cliente para descargar sus datos tras el fin del contrato (cláusula 13). */
export const DIAS_DESCARGA = 30;

/**
 * El plazo de descarga de un fin con fecha, antes de que llegue. El contrato
 * termina al acabar ese día y el aviso sale cuando empieza el siguiente: los 30
 * días cuentan desde entonces. Así el cliente ve la misma fecha antes y después.
 */
export const descargaPrevista = (finAt: number): number => finAt + 1 + DIAS_DESCARGA * 86_400_000;

/**
 * Hasta cuándo puede descargar sus datos el cliente: 30 días desde el fin del
 * contrato o desde el aviso, lo último, para que sean 30 días de verdad.
 */
export function finDeDescarga(workspaceId: string): number | null {
  if (finDeContrato(workspaceId) === null) return null;
  const c = negocioGet<{ fin_at: number; aviso_at: number | null }>('SELECT fin_at, aviso_at FROM contratos_fin WHERE workspace_id = ?', workspaceId);
  return c ? Math.max(c.fin_at, c.aviso_at ?? 0) + DIAS_DESCARGA * 86_400_000 : null;
}

/**
 * Un cliente que se va y vuelve (Legal, 22-12-2026): los 5 años cuentan desde
 * el fin del último servicio, así que el fin anterior deja de contar y sus
 * documentos se conservan con los nuevos. Con algún servicio en marcha tampoco
 * vence ninguno: `corte` es la fecha desde la que los plazos borrarían. El fin
 * anterior queda en la actividad, y el siguiente se anota cuando llegue.
 * Las cuentas ya eliminadas no se tocan.
 */
export function reanudarContratos(workspaceId: string | null = null, corte = 0): number {
  const filas = negocioAll<{ workspace_id: string; fin_at: number }>(
    `SELECT f.workspace_id, f.fin_at FROM contratos_fin f
      WHERE (? IS NULL OR f.workspace_id = ?)
        AND f.workspace_id IN (SELECT id FROM workspaces)
        AND (${HA_VUELTO} OR (f.fin_at < ? AND ${CON_SERVICIO}))`,
    workspaceId,
    workspaceId,
    corte,
  );
  for (const f of filas) {
    negocioRun('DELETE FROM contratos_fin WHERE workspace_id = ?', f.workspace_id);
    auditSystem('contrato_reanudado', `el fin del ${new Date(f.fin_at).toISOString().slice(0, 10)} deja de contar`, {
      type: 'workspace',
      id: f.workspace_id,
    });
  }
  return filas.length;
}

/**
 * El contrato de encargo y las condiciones de dominios llevan los datos del
 * emisor (la web los lee de `/api/portal/emisor`): cambiarlos cambia un texto ya
 * aceptado sin que cambie su versión. Se avisa para que Legal decida si hay que
 * publicar una nueva.
 */
export function avisarCambioDeEmisor(antes: BillingProfile, ahora: BillingProfile): void {
  const cambia = (['companyName', 'taxId', 'address'] as const).some((k) => antes[k].trim() !== '' && antes[k].trim() !== ahora[k].trim());
  if (!cambia || !legalConfigurado()) return;
  fireAlert({
    severity: 'warning',
    type: 'legal_emisor',
    title: 'Han cambiado los datos del titular en los documentos legales',
    message: 'El contrato de encargo y las condiciones de dominios muestran el nombre, el NIF/CIF y la dirección del perfil de facturación, que acaban de cambiar.',
    explanation: 'Revisa si es necesario publicar una versión nueva de los dos documentos (Área de clientes → Documentos que acepta el cliente) y avisar a los clientes que ya los aceptaron.',
    dedupeKey: 'legal:emisor',
  });
}

export interface EstadoLegalCuenta {
  documento: DocumentoLegalId;
  titulo: string;
  version: string;
  url: string;
  /** La última versión que aceptó la cuenta, si aceptó alguna. */
  aceptada: { version: string; at: number } | null;
  /** Hay una versión vigente que la cuenta no ha aceptado. Con el contrato terminado no se pide ninguna. */
  pendiente: boolean;
  /** Las condiciones de dominios solo se piden si Nubimio registra o renueva un dominio de la cuenta (Legal, 22-12-2026). */
  aplica: boolean;
}

/** Un dominio registrado por Nubimio, su cuota sin cancelar o un alta que espera estas condiciones (`CONTRATO_DE`). */
function conDominioGestionado(workspaceId: string): boolean {
  return !!negocioGet(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM registros_dominio WHERE workspace_id = ? AND estado <> 'fallido')
        OR EXISTS (SELECT 1 FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
                    WHERE s.workspace_id = ? AND s.status <> 'cancelled' AND json_extract(p.provision, '$.kind') = 'domain')
        OR EXISTS (SELECT 1 FROM provision_jobs WHERE workspace_id = ? AND kind IN ('web', 'tienda', 'domain') AND status IN ('pending', 'failed'))`,
    workspaceId,
    workspaceId,
    workspaceId,
  );
}

export function estadoLegalDe(workspaceId: string): EstadoLegalCuenta[] {
  const terminado = finDeContrato(workspaceId) !== null;
  return getDocumentosLegales().flatMap((d) => {
    const ultima = negocioGet<{ version: string; at: number }>(
      `SELECT version, at FROM ${ACEPTADO} WHERE workspace_id = ? AND documento = ? ORDER BY at DESC LIMIT 1`,
      workspaceId,
      d.id,
    );
    // Las condiciones de uso se aceptan con un presupuesto (Legal, 25-12-2026): a
    // las cuentas anteriores no se les piden ni se les enseñan.
    if (esOpcional(d.id) && !ultima) return [];
    const actual = d.version
      ? negocioGet(`SELECT 1 FROM ${ACEPTADO} WHERE workspace_id = ? AND documento = ? AND version = ?`, workspaceId, d.id, d.version)
      : undefined;
    return {
      documento: d.id,
      titulo: d.titulo,
      version: d.version,
      url: d.url,
      aceptada: ultima ? { version: ultima.version, at: ultima.at } : null,
      pendiente: !esOpcional(d.id) && !terminado && d.version !== '' && !actual,
      aplica: !esOpcional(d.id) && (d.id !== 'dominios' || conDominioGestionado(workspaceId)),
    };
  });
}

/** Cuentas que aceptaron alguna versión de un documento: a quién avisar de un cambio. */
export function cuentasConAceptacion(documento: DocumentoLegalId): string[] {
  return negocioAll<{ workspace_id: string }>(`SELECT DISTINCT workspace_id FROM ${ACEPTADO} WHERE documento = ?`, documento).map((r) => r.workspace_id);
}

/** Vista pública de los documentos para quien va a aceptar (presupuesto o Área de clientes). */
export function documentosParaAceptar(ids?: readonly DocumentoLegalId[]): { id: DocumentoLegalId; titulo: string; version: string; url: string }[] {
  if (!legalConfigurado()) return [];
  return documentosExigibles()
    .filter((d) => !ids || ids.includes(d.id))
    .map(({ id, titulo, version, url }) => ({ id, titulo, version, url }));
}
