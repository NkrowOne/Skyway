/**
 * Firma automática de contratos: el titular autoriza una vez que su firma se
 * añada a los contratos de plantilla, y desde entonces el cliente que acepta un
 * presupuesto en línea recibe su contrato completo sin que intervenga nadie.
 *
 * - Autorizar: solo el titular que guardó la imagen de su firma, con la sesión
 *   del navegador en Skyway y su contraseña otra vez (`routes/documentos.ts`).
 *   Retirarla, cualquier administrador. Sin autorización no hace nada.
 * - La autorización va ligada a la imagen y a los datos de quien firma: si
 *   cambian, deja de valer. Cubre las versiones siguientes de la plantilla, salvo
 *   que `autorizarDesde` pida otra. Las cláusulas tienen que ser las publicadas.
 * - Ninguna ruta ni token pide una firma: el proceso parte de las aceptaciones
 *   posteriores a la autorización (`aceptaciones_legales`), también si se
 *   interrumpió a medias. No deja nada pendiente de firma.
 * - Lo que no es un caso corriente pasa a una persona, una sola vez y con aviso.
 *   La aceptación del cliente vale igual en los dos casos.
 */
import crypto from 'crypto';
import { sha256 } from './archivocifrado';
import { notifyAdmin } from './brandmail';
import { getUser, getWorkspace, negocioAll, negocioGet, negocioRun, yaAvisado } from './db';
import { Actor, DocumentoError, Firmante, casosDe, esSociedad, firmaTitular, guardarContratoAceptado, parteNubimio } from './documentos';
import { AceptacionLegalRow, documentoLegal } from './legal';
import { compararVersiones, huellaVigente } from './legalweb';
import { normalizarNif } from './nif';
import { Plantilla, plantillaDe, textoParaLeer, tipoDocumento } from './plantillasdocumentos';
import { acceptanceOf, acceptedContent, getQuote } from './quotes';
import { skywayPublicUrl } from './sso';
import { safeParse } from './util';

/** Texto de Legal del 22-12-2026. Se guarda tal cual con cada autorización: cambiarlo exige autorizar de nuevo. */
export const TEXTO_AUTORIZACION = `Autorizo que mi firma, con su imagen manuscrita, se añada automáticamente en nombre de Nubimio a los contratos generados con estas plantillas: contrato de protección de datos, anexo del asistente con inteligencia artificial y anexo para clínicas.

La autorización incluye las versiones posteriores que apruebe Legal. Pedirá mi confirmación cualquier versión que aumente la responsabilidad de Nubimio, cambie precios o añada un servicio nuevo.

No incluye documentos con cambios respecto a la plantilla ni contratos con proveedores.

Quedo obligado por los contratos firmados de esta forma. Puedo retirar la autorización en cualquier momento. La retirada no afecta a los contratos que el cliente ya haya firmado.`;
/** Lo que cubre el texto. Hoy solo se firma así el contrato de protección de datos: los anexos los envía una persona. */
const PLANTILLAS_AUTORIZADAS = ['encargo', 'anexo_asistente', 'anexo_medida'] as const;

export const TOPE_DIARIO = 10;
const DIA_MS = 86_400_000;
/** La copia del contrato tiene que llegar al cliente en 24 horas (LSSI art. 28). */
const AVISO_SIN_GENERAR_MS = 6 * 3_600_000;
/** La casilla de la web declara que quien acepta puede representar a la empresa (Legal, 22-12-2026). */
const DECLARA_REPRESENTACION = /declaro que puedo representarla/i;
/** Despachos, asesorías y salud: secreto profesional o datos especiales. Ante la duda, lo mira una persona. */
const ACTIVIDAD_SENSIBLE =
  /abogad|legal|jur[ií]dic|procurador|notar[ií]|gestor[ií]a|asesor|graduad[oa] social|cl[ií]nic|\bdent|odont|m[eé]dic|doctor|salud|sanitari|psic|psiqui|fisio|podolog|podólog|farmacia|[oó]ptic|logoped|nutri|osteop|veterinar|residencia|terap/i;
/** Un asistente con IA o un trabajo a medida llevan otro documento, y la ficha aún no lo dice al aceptar (Legal, 22-12-2026). */
const NECESITA_ANEXO = /asistente|chatbot|inteligencia artificial|(?<![\p{L}\p{N}])ia(?![\p{L}\p{N}])|a medida/iu;

export interface Autorizacion {
  id: string;
  user_id: string;
  persona: string;
  texto: string;
  huella_texto: string;
  plantillas: string;
  firma_sha256: string;
  firmante: string;
  ip: string;
  ua: string;
  at: number;
  retirada_at: number | null;
  retirada_por: string | null;
}

const plantilla = (tipo: string): Plantilla => plantillaDe(tipo)!;
export const huellaPlantilla = (p: Plantilla): string => sha256(JSON.stringify([p.tipo, p.entrada, p.cuerpo, p.campos.map((c) => c.id)]));
const resumenPlantillas = () => PLANTILLAS_AUTORIZADAS.map((tipo) => ({ tipo, titulo: tipoDocumento(tipo)!.titulo, version: plantilla(tipo).version, huella: huellaPlantilla(plantilla(tipo)) }));

const sinRetirar = (): Autorizacion | undefined => negocioGet<Autorizacion>('SELECT * FROM firma_autorizaciones WHERE retirada_at IS NULL ORDER BY at DESC LIMIT 1');

/** Por qué una autorización sin retirar ya no vale, o null si vale. */
function motivoInvalida(a: Autorizacion): string | null {
  const firma = firmaTitular();
  if (!firma) return 'No hay ninguna firma guardada.';
  if (firma.sha256 !== a.firma_sha256 || firma.user_id !== a.user_id) return 'La firma guardada ha cambiado desde la autorización.';
  if (getUser(a.user_id)?.role !== 'admin') return 'Quien dio la autorización ya no es administrador.';
  if (a.huella_texto !== sha256(TEXTO_AUTORIZACION)) return 'El texto de la autorización ha cambiado.';
  let firmante: Firmante;
  try {
    ({ firmante } = parteNubimio());
  } catch (err) {
    return err instanceof Error ? err.message : 'Faltan los datos fiscales de Nubimio.';
  }
  if (JSON.stringify(firmante) !== a.firmante) return 'Los datos fiscales de Nubimio han cambiado desde la autorización.';
  const { autorizarDesde } = plantilla('encargo');
  const autorizada = safeParse<{ tipo: string; version: string }[]>(a.plantillas, []).find((p) => p.tipo === 'encargo');
  if (!autorizada) return 'La autorización no incluye el contrato de protección de datos.';
  if (autorizarDesde && (compararVersiones(autorizada.version, autorizarDesde) ?? -1) < 0) return `La versión ${autorizarDesde} del contrato necesita otra autorización.`;
  return null;
}

/** La autorización con la que se puede firmar ahora mismo. */
function vigente(): Autorizacion | undefined {
  const a = sinRetirar();
  return a && motivoInvalida(a) === null ? a : undefined;
}

export function estadoFirmaAutomatica(userId: string) {
  const a = sinRetirar();
  const firma = firmaTitular();
  return {
    texto: TEXTO_AUTORIZACION,
    huella: sha256(TEXTO_AUTORIZACION),
    plantillas: resumenPlantillas().map((p) => ({ ...p, texto: textoParaLeer(plantilla(p.tipo)) })),
    /** Solo autoriza el titular de la firma guardada. */
    puedeAutorizar: firma?.user_id === userId,
    autorizacion: a ? { id: a.id, persona: a.persona, at: a.at, problema: motivoInvalida(a) } : null,
  };
}

/** La contraseña ya está comprobada. `huella` es la del texto que enseñó la página. */
export function autorizarFirma(huella: string, actor: Actor): void {
  const firma = firmaTitular();
  if (!firma) throw new DocumentoError(409, 'signature_missing', 'No hay ninguna firma guardada.');
  if (!actor.userId || firma.user_id !== actor.userId) throw new DocumentoError(403, 'not_signature_owner', 'Solo puede autorizarlo el titular de la firma guardada.');
  if (huella !== sha256(TEXTO_AUTORIZACION)) throw new DocumentoError(409, 'text_changed', 'El texto ha cambiado. Vuelve a cargar la página y revísalo.');
  if (vigente()) throw new DocumentoError(409, 'already_authorized', 'La firma automática ya está autorizada.');
  const { firmante } = parteNubimio();
  // Una que ya no vale se cierra al dar la nueva: siempre hay una como mucho.
  retirarFirma(actor);
  negocioRun(
    'INSERT INTO firma_autorizaciones (id, user_id, persona, texto, huella_texto, plantillas, firma_sha256, firmante, ip, ua, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    `aut_${crypto.randomBytes(6).toString('hex')}`, actor.userId, actor.nombre, TEXTO_AUTORIZACION, huella, JSON.stringify(resumenPlantillas()), firma.sha256, JSON.stringify(firmante), actor.ip, actor.ua, Date.now(),
  );
}

export const retirarFirma = (actor: Actor): boolean => negocioRun('UPDATE firma_autorizaciones SET retirada_at = ?, retirada_por = ? WHERE retirada_at IS NULL', Date.now(), actor.nombre) > 0;

// ---------------------------------------------------------------------------
// Contratos aceptados al contratar
// ---------------------------------------------------------------------------

const igual = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const llano = (t: string | null | undefined): string => (t ?? '').replace(/[\s,.;]+/g, ' ').trim().toLowerCase();
  return llano(a) !== '' && llano(a) === llano(b);
};

interface Caso {
  presupuesto: string;
  nif: string;
  correo: string;
}

/** Los datos del contrato, o por qué tiene que prepararlo una persona. */
function revisar(a: AceptacionLegalRow): Caso | string {
  const ws = getWorkspace(a.workspace_id);
  const q = a.quote_id ? getQuote(a.quote_id) : null;
  const acc = q && acceptanceOf(q);
  if (!ws || !q || !acc) return 'No se encuentra la cuenta o su presupuesto.';
  const c = acceptedContent(q);
  if (casosDe(ws.id).length > 0) return 'La ficha de la cuenta indica un caso que necesita otros documentos.';
  if (ACTIVIDAD_SENSIBLE.test([ws.name, acc.companyName, c.customerName, c.title].join(' '))) return 'Puede ser una actividad jurídica o sanitaria.';
  if (NECESITA_ANEXO.test([c.title, c.intro, ...c.lines.flatMap((l) => [l.label, l.description ?? ''])].join(' '))) return 'El presupuesto puede incluir un asistente con IA o un trabajo a medida, que necesitan otro documento.';
  if (!esSociedad(acc.taxId) && acc.companyName.trim() && !igual(acc.companyName, acc.name)) return 'El NIF es de una persona y la razón social no es su nombre.';
  if (esSociedad(acc.taxId) && !DECLARA_REPRESENTACION.test(a.casilla)) return 'La casilla aceptada no declara la representación de la empresa.';
  if (normalizarNif(ws.billing_tax_id ?? '') !== normalizarNif(acc.taxId)) return 'El NIF de la aceptación no es el de la ficha.';
  if (!igual(ws.billing_address, acc.address)) return 'El domicilio de la aceptación no es el de la ficha.';
  if (!igual(ws.billing_email, c.email)) return 'El correo del presupuesto no es el de la ficha.';
  const { version } = documentoLegal('encargo');
  if (a.version !== version || !a.huella || a.huella !== huellaVigente('encargo', version)) return 'El texto publicado ya no es el que aceptó el cliente.';
  if (negocioGet("SELECT 1 FROM documentos WHERE workspace_id = ? AND tipo = 'encargo' AND estado IN ('pendiente', 'por_revisar', 'firmado') LIMIT 1", ws.id)) return 'La cuenta ya tiene un contrato firmado o pendiente de firma.';
  return { presupuesto: q.number, nif: acc.taxId, correo: c.email };
}

const firmadosHoy = (ahora: number): number => negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM documento_firmas WHERE metodo = 'autorizacion' AND at > ?", ahora - DIA_MS)!.n;

/** Aceptaciones con presupuesto, posteriores a la autorización, sin su contrato y que no lleva una persona. */
const porGenerar = (desde: number): AceptacionLegalRow[] =>
  negocioAll<AceptacionLegalRow>(
    `SELECT a.* FROM aceptaciones_legales a
      WHERE a.documento = 'encargo' AND a.quote_id IS NOT NULL AND a.casilla <> '' AND a.at >= ?
        AND NOT EXISTS (SELECT 1 FROM documento_firmas f WHERE f.prueba_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM contratos_a_mano m WHERE m.aceptacion_id = a.id)
      ORDER BY a.at LIMIT 20`,
    desde,
  );

function aPersona(a: AceptacionLegalRow, motivo: string): Promise<void> {
  negocioRun('INSERT INTO contratos_a_mano (aceptacion_id, motivo, at) VALUES (?, ?, ?) ON CONFLICT (aceptacion_id) DO NOTHING', a.id, motivo, Date.now());
  return avisar(a, 'Contrato por preparar', [motivo, 'La aceptación del cliente es válida. Revisa si la cuenta necesita un contrato firmado y prepáralo en Documentos.'], `contrato:${a.id}:persona`);
}

async function avisar(a: AceptacionLegalRow, titulo: string, parrafos: string[], clave: string): Promise<void> {
  if (yaAvisado(clave)) return;
  await notifyAdmin({
    subject: `${titulo}: ${getWorkspace(a.workspace_id)?.name ?? a.workspace_id}`,
    heading: titulo,
    paragraphs: parrafos,
    workspaceId: a.workspace_id,
    type: 'portal_document_review',
    dedupeKey: clave,
  });
}

/** La primera firma con una versión posterior a la autorizada: el titular se entera y puede retirarla (Ciberseguridad, 22-12-2026). */
async function avisarVersionHeredada(a: AceptacionLegalRow, autorizacion: Autorizacion): Promise<void> {
  const p = plantilla('encargo');
  const huella = huellaPlantilla(p);
  if (safeParse<{ huella: string }[]>(autorizacion.plantillas, []).some((x) => x.huella === huella)) return;
  const clave = `firma-automatica:version:${huella}`;
  if (yaAvisado(clave)) return;
  const base = skywayPublicUrl();
  await notifyAdmin({
    subject: `Firma automática: versión ${a.version} del contrato`,
    soloSkyway: true,
    heading: 'Tu firma se añade a una versión nueva del contrato',
    paragraphs: [`Legal ha publicado la versión ${a.version} del contrato de protección de datos, y tu autorización la incluye. Si no estás de acuerdo, puedes retirarla.`],
    action: base ? { label: 'Ver la autorización', url: `${base}/client-area#firma-automatica` } : undefined,
    type: 'legal_version',
    dedupeKey: clave,
  });
}

let enMarcha: Promise<void> | null = null;
/** Se ha aceptado otro presupuesto mientras tanto: se da otra pasada al acabar. */
let repetir = false;

/**
 * Genera los contratos aceptados que faltan. Se llama tras cada aceptación y desde el planificador. Nunca lanza ni se
 * solapa: quien llega con una pasada en marcha espera a que acabe, con la suya incluida.
 */
export function contratosAutomaticosTick(ahora = Date.now()): Promise<void> {
  repetir = true;
  enMarcha ??= (async () => {
    try {
      while (repetir) {
        repetir = false;
        await generarPendientes(ahora);
      }
    } catch {
      /* se repite en la siguiente pasada */
    } finally {
      enMarcha = null;
    }
  })();
  return enMarcha;
}

async function generarPendientes(ahora: number): Promise<void> {
  const autorizacion = sinRetirar();
  if (!autorizacion) return;
  const dia = new Date(ahora).toISOString().slice(0, 10);
  for (const a of porGenerar(autorizacion.at)) {
    const problema = motivoInvalida(autorizacion);
    if (problema) return await avisar(a, 'Firma automática detenida', [problema, 'Autorízala de nuevo en Skyway, en Área de clientes.'], `firma-automatica:${dia}`);
    if (firmadosHoy(ahora) >= TOPE_DIARIO) return await avisar(a, 'Firma automática en espera', [`Se han firmado ${TOPE_DIARIO} contratos en 24 horas, el máximo. Comprueba que son correctos: los siguientes se generan cuando baje la cifra.`], `firma-automatica:tope:${dia}`);
    const caso = revisar(a);
    if (typeof caso === 'string') {
      await aPersona(a, caso);
      continue;
    }
    try {
      await guardarContratoAceptado({
        ...caso,
        workspace: getWorkspace(a.workspace_id)!,
        aceptacion: a,
        autorizacion,
        huellaPlantilla: huellaPlantilla(plantilla('encargo')),
        comprobar: () => {
          if (vigente()?.id !== autorizacion.id) throw new DocumentoError(409, 'not_authorized', 'La autorización ya no está vigente.');
          if (firmadosHoy(Date.now()) >= TOPE_DIARIO) throw new DocumentoError(409, 'daily_limit', 'Se ha llegado al máximo de firmas automáticas.');
          const otra = revisar(a);
          if (typeof otra === 'string') throw new DocumentoError(409, 'needs_person', otra);
        },
      });
      await avisarVersionHeredada(a, autorizacion);
    } catch (err) {
      // La plantilla y la web no dicen lo mismo: repetirlo no lo arregla.
      if (err instanceof DocumentoError && ['template_outdated', 'version_outdated'].includes(err.code)) {
        await aPersona(a, err.message);
        continue;
      }
      // Casi siempre, la web sin contestar: se repite en la siguiente pasada.
      if (ahora - a.at > AVISO_SIN_GENERAR_MS) {
        await avisar(a, 'Sin generar: contrato aceptado', ['El cliente tiene que recibir su contrato en las 24 horas siguientes a la aceptación y no se ha podido generar.', err instanceof Error ? err.message : ''].filter(Boolean), `contrato:${a.id}:sin-generar`);
      }
    }
  }
}
