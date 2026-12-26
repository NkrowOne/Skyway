/**
 * Documentos y contratos (`documentos.ts`):
 *
 * - `/api/documentos/*`: el archivo de la administración, desde el panel de
 *   Nubimio. Lo que cambia algo exige una persona con su sesión (la de Skyway o
 *   la del panel de Nubimio): un token de API no firma ni envía contratos. Solo
 *   guarda documentación interna, que no es de ningún cliente ni sale de aquí.
 * - `/api/portal/accounts/:ws/documentos/*`: los del propio cliente. Se registran
 *   dentro del plugin del portal, que ya ha comprobado que es el propietario de
 *   la cuenta, y cada una vuelve a comprobar que el documento es suyo.
 *
 * Los PDF viajan en base64 dentro del JSON y se descargan siempre como adjunto.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { currentUser, requireAdmin, requireSession } from '../auth';
import { getWorkspace } from '../db';
import {
  ORDENES_DOCUMENTOS,
  Actor,
  CALIDADES,
  CLASES_FICHERO,
  DocumentoError,
  DocumentoRow,
  ESTADOS_DOCUMENTO,
  MAX_PDF_BYTES,
  anularDocumento,
  archivarDocumento,
  avisarCliente,
  borrarBorrador,
  borrarFirmaTitular,
  buscarDocumentos,
  cambiarDatosInternos,
  casosDe,
  declaracionCliente,
  declaracionSubida,
  documentoDeCliente,
  documentosDeCliente,
  documentosNecesarios,
  EnlaceFirma,
  destinoCodigo,
  enlaceDeFirma,
  enviarAFirmar,
  MAX_DETALLE,
  MAX_MOTIVO,
  eventosDe,
  ficherosDe,
  firmaTitular,
  firmarEnLinea,
  firmasDe,
  generarDocumento,
  getDocumento,
  guardarCasos,
  guardarEnvio,
  guardarFirmaTitular,
  guardarNotas,
  leerFichero,
  llevaFirmaDigital,
  marcarConservar,
  marcarFinDeUso,
  nombreFichero,
  nombreHecho,
  pedirCodigo,
  plantillaAlDia,
  rechazarDocumento,
  registrarDescarga,
  registroIntegro,
  revisarFirmado,
  subirDocumento,
  subirFirmado,
} from '../documentos';
import { sha256 } from '../archivocifrado';
import { destinatarioDe } from '../clientaccounts';
import { evidenciaDelPanel } from '../evidencia';
import { autorizarFirma, estadoFirmaAutomatica, retirarFirma } from '../firmaautomatica';
import { CASOS, ID_CASOS, PLANTILLAS, TIPOS_DOCUMENTO, tipoDocumento } from '../plantillasdocumentos';
import { portalAudit, portalClient } from '../portalauth';
import { runProvisionJobs } from '../provision';
import { rateLimit } from '../ratelimit';
import { SENTIDOS } from '../ordenlista';
import { PASSWORD_MAX } from '../passwordlinks';
import { verifyPasswordAsync } from '../util';

/** Un PDF en base64 ocupa un tercio más, y el resto del formulario cabe de sobra en 64 KB. */
const MAX_BASE64 = Math.ceil((MAX_PDF_BYTES * 4) / 3) + 4;
const BODY_DOS_PDF = MAX_BASE64 * 2 + 64 * 1024;
const BODY_PDF = MAX_BASE64 + 64 * 1024;

const MAX_FIRMA_BASE64 = Math.ceil((1024 * 1024 * 4) / 3) + 4;

const pdfSchema = z
  .string()
  .max(MAX_BASE64, `El PDF no puede pasar de ${MAX_PDF_BYTES / 1024 / 1024} MB.`)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Elige un fichero PDF.')
  .transform((v) => Buffer.from(v, 'base64'));
const diaSchema = z.string().date('Indica una fecha válida.');
/** El correo que ha visto quien envía, tal como lo da la ficha del documento. */
const correoSchema = z.string().trim().max(200).optional();
const firmanteSchema = {
  nombre: z.string().trim().min(3, 'Indica el nombre y los apellidos de quien firma.').max(120),
  nif: z.string().trim().min(5, 'Indica el NIF de quien firma.').max(40),
  calidad: z.enum(CALIDADES),
};

/** La contraseña se prueba aquí: el mismo freno que los códigos de recuperación. */
const limiteAutorizar = rateLimit({ max: 10, windowMs: 15 * 60_000, code: 'rate_limited' });

function valida<T extends z.ZodTypeAny>(schema: T, dato: unknown): z.output<T> {
  const r = schema.safeParse(dato ?? {});
  if (!r.success) throw new DocumentoError(400, 'validation', r.error.issues[0]?.message ?? 'Revisa los datos del formulario.');
  return r.data;
}

/** Los errores de `documentos.ts`, como `{ error, code }`. Lo demás sigue al manejador general. */
function conErrores(app: FastifyInstance): void {
  const general = app.errorHandler;
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof DocumentoError) return reply.code(err.status).send({ error: err.message, code: err.code });
    return general.call(app, err, req, reply);
  });
}

function enviarPdf(reply: FastifyReply, nombre: string, pdf: Buffer): FastifyReply {
  return reply
    .header('Content-Disposition', `attachment; filename="${nombre.replace(/[^A-Za-z0-9._-]/g, '-')}"`)
    .header('Cache-Control', 'no-store')
    .type('application/pdf')
    .send(pdf);
}

const vistaDocumento = (d: DocumentoRow) => ({
  id: d.id,
  referencia: d.referencia,
  tipo: d.tipo,
  tipoTitulo: tipoDocumento(d.tipo)?.titulo ?? d.tipo,
  titulo: d.titulo,
  version: d.version,
  estado: d.estado,
  creado: d.created_at,
  enviado: d.enviado_at,
  firmado: d.firmado_at,
});
const vistaFicheros = (d: DocumentoRow) => ficherosDe(d.id).map((f) => ({ clase: f.clase, sha256: f.sha256, bytes: f.bytes, creado: f.created_at }));

// ---------------------------------------------------------------------------
// Administración
// ---------------------------------------------------------------------------

const sinPersona = (req: FastifyRequest): boolean => !!currentUser(req) && req.authMethod === 'token';
const soloPersona = () => new DocumentoError(403, 'session_required', 'Los documentos se gestionan con la sesión iniciada, no con un token de API.');

/** Solo una persona con su sesión: la del navegador en Skyway o la del panel de Nubimio. */
async function requirePersona(req: FastifyRequest): Promise<void> {
  if (sinPersona(req)) throw soloPersona();
}

/** Un token de API solo puede con la documentación interna. */
function exigirPersonaSalvoInterno(req: FastifyRequest, tipo: string, workspaceId: string | null): void {
  if (sinPersona(req) && (workspaceId || !tipoDocumento(tipo)?.interno)) throw soloPersona();
}

function actorAdmin(req: FastifyRequest): Actor {
  const u = currentUser(req)!;
  // El historial distingue lo que prepara un token de lo que hace una persona.
  return { nombre: sinPersona(req) ? `${u.email} (token de API)` : u.email, userId: u.id, ...evidenciaDelPanel(req) };
}

const idDe = (req: FastifyRequest): string => (req.params as { id: string }).id;
/** A quién se avisa y si ya tiene acceso: quien firma lo ve antes de enviar. */
const destinatario = (d: DocumentoRow) => {
  const ws = d.workspace_id ? getWorkspace(d.workspace_id) : undefined;
  return ws ? destinatarioDe(ws) : null;
};
const fichaAdmin = (d: DocumentoRow) => ({
  ...vistaDocumento(d),
  workspaceId: d.workspace_id && getWorkspace(d.workspace_id) ? d.workspace_id : null,
  cliente: (d.workspace_id && getWorkspace(d.workspace_id)?.name) || d.cliente,
  origen: d.origen,
  visible: d.visible === 1,
  conservar: d.conservar === 1,
  finUso: d.fin_uso_at,
  tercero: d.tercero,
  fechaDocumento: d.fecha_documento,
  vence: d.vence,
  interno: tipoDocumento(d.tipo)?.interno ?? false,
  destinatario: destinatario(d),
  notas: d.notas,
  envio: { motivo: d.envio_motivo, mensaje: d.envio_mensaje },
  creadoPor: d.creado_por,
  copiaPendiente: d.copia_pendiente === 1,
  seFirma: tipoDocumento(d.tipo)?.seFirma ?? false,
  aconsejaCertificado: tipoDocumento(d.tipo)?.aconsejaCertificado ?? false,
  ficheros: vistaFicheros(d),
  firmas: firmasDe(d.id).map((f) => ({
    parte: f.parte,
    metodo: f.metodo,
    nombre: f.nombre,
    nif: f.nif,
    calidad: f.cargo,
    correo: f.correo,
    movil: f.movil ? `+${f.movil}` : '',
    ip: f.ip,
    ua: f.ua,
    declaracion: f.declaracion,
    sha256: f.sha256,
    codigoEnviado: f.codigo_enviado_at,
    codigoValidado: f.codigo_validado_at,
    at: f.at,
  })),
  eventos: eventosDe(d.id).map((e) => ({ tipo: e.tipo, titulo: nombreHecho(e.tipo), actor: e.actor, detalle: e.detalle, ip: e.ip, at: e.at })),
  registroIntegro: registroIntegro(d.id),
});

/** El motivo de los subencargados distintos y el mensaje para el cliente: se guardan en el borrador y se envían con él. */
const envioSchema = z.object({ motivo: z.string().trim().max(MAX_MOTIVO).default(''), mensaje: z.string().trim().max(MAX_DETALLE).default('') });

const listaSchema = z.object({
  q: z.string().max(200).optional(),
  tipo: z.string().max(40).optional(),
  estado: z.enum(ESTADOS_DOCUMENTO).optional(),
  workspaceId: z.string().max(80).optional(),
  internos: z.enum(['0', '1']).optional(),
  vencen: z.enum(['1']).optional(),
  desde: z.coerce.number().int().nonnegative().optional(),
  hasta: z.coerce.number().int().nonnegative().optional(),
  orden: z.enum(ORDENES_DOCUMENTOS).optional(),
  sentido: z.enum(SENTIDOS).optional(),
  pagina: z.coerce.number().int().min(1).optional(),
  porPagina: z.coerce.number().int().min(1).max(100).optional(),
});

export async function documentosRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);
    conErrores(admin);

    const apunta = (req: FastifyRequest, accion: string, d: DocumentoRow, detalle = ''): void =>
      audit(req, accion, {
        // La cuenta como destino, para que salga en su historial.
        type: d.workspace_id ? 'workspace' : 'documento',
        id: d.workspace_id ?? d.id,
        detail: [d.referencia, d.titulo, detalle].filter(Boolean).join(' · '),
      });

    admin.get('/api/documentos', async (req) => {
      const f = valida(listaSchema, req.query);
      return buscarDocumentos({ ...f, internos: f.internos === undefined ? undefined : f.internos === '1', vencen: f.vencen === '1' });
    });

    admin.get('/api/documentos/tipos', async () => ({
      tipos: TIPOS_DOCUMENTO.map((t) => {
        const p = PLANTILLAS.find((x) => x.tipo === t.id);
        return { ...t, plantilla: p ? { version: p.version, alDia: plantillaAlDia(p), campos: p.campos, aviso: p.aviso ?? '' } : null };
      }),
      casos: CASOS.map((c) => ({ id: c.id, titulo: c.titulo })),
      calidades: CALIDADES,
      maxBytes: MAX_PDF_BYTES,
    }));

    // La firma manuscrita del titular: se guarda y se elimina, pero ninguna ruta devuelve la imagen.
    admin.get('/api/documentos/firma-titular', async () => ({ firma: firmaTitular() ?? null }));

    // Firma automática (`firmaautomatica.ts`): qué se autoriza y si lo está. Darla y retirarla, más abajo.
    admin.get('/api/documentos/firma-automatica', async (req) => estadoFirmaAutomatica(currentUser(req)!.id));

    admin.get('/api/documentos/:id', async (req) => ({ documento: fichaAdmin(getDocumento(idDe(req))) }));

    admin.get('/api/documentos/:id/ficheros/:clase', async (req, reply) => {
      const clase = valida(z.enum(CLASES_FICHERO), (req.params as { clase: string }).clase);
      const d = getDocumento(idDe(req));
      const pdf = await leerFichero(d.id, clase);
      registrarDescarga(d.id, clase, actorAdmin(req));
      apunta(req, 'documento_descargado', d, clase);
      return enviarPdf(reply, nombreFichero(d, clase), pdf);
    });

    admin.get('/api/workspaces/:id/documentos', async (req) => {
      const id = idDe(req);
      if (!getWorkspace(id)) throw new DocumentoError(404, 'not_found', 'La cuenta no existe.');
      return { casos: casosDe(id), necesarios: documentosNecesarios(id) };
    });

    // Un token de API puede guardar, archivar y eliminar documentación interna, nunca un PDF de un cliente.
    admin.post('/api/documentos/subir', { bodyLimit: BODY_DOS_PDF }, async (req, reply) => {
      const b = valida(
        z.object({
          workspaceId: z.string().max(80).nullish(),
          tipo: z.string().max(40),
          titulo: z.string().max(160).default(''),
          version: z.string().max(40).default(''),
          tercero: z.string().max(120).default(''),
          fecha: diaSchema.nullish(),
          vence: diaSchema.nullish(),
          notas: z.string().max(2000).default(''),
          pdf: pdfSchema,
          // Un contrato aceptado en línea cuya copia se completa con la firma: el original no se toca.
          pdfFirmado: pdfSchema.nullish(),
        }),
        req.body,
      );
      exigirPersonaSalvoInterno(req, b.tipo, b.workspaceId || null);
      const d = await subirDocumento({ ...b, workspaceId: b.workspaceId || null }, actorAdmin(req));
      apunta(req, 'documento_creado', d, 'subido');
      return reply.code(201).send({ documento: fichaAdmin(d) });
    });

    admin.post('/api/documentos/:id/archivar', async (req) => {
      const b = valida(z.object({ visible: z.boolean().default(false) }), req.body);
      const previo = getDocumento(idDe(req));
      exigirPersonaSalvoInterno(req, previo.tipo, previo.workspace_id);
      const d = archivarDocumento(previo.id, b.visible, actorAdmin(req));
      apunta(req, 'documento_archivado', d);
      return { documento: fichaAdmin(d) };
    });

    // Un token prepara el borrador de una plantilla y lo retira: el cliente no lo ve hasta que una persona lo firma.
    admin.put('/api/workspaces/:id/casos', async (req) => {
      const id = idDe(req);
      if (!getWorkspace(id)) throw new DocumentoError(404, 'not_found', 'La cuenta no existe.');
      const { casos } = valida(z.object({ casos: z.array(z.enum(ID_CASOS)).max(ID_CASOS.length) }).strict(), req.body);
      guardarCasos(id, casos);
      audit(req, 'cuenta_casos', { type: 'workspace', id, detail: casos.join(', ') || 'ninguno' });
      return { casos: casosDe(id), necesarios: documentosNecesarios(id) };
    });

    admin.post('/api/documentos/generar', async (req, reply) => {
      const b = valida(
        z.object({
          workspaceId: z.string().min(1, 'Elige el cliente del documento.').max(80),
          tipo: z.string().max(40),
          ...firmanteSchema,
          campos: z.record(z.string().max(40), z.string().max(4000)).default({}),
          notas: z.string().max(2000).default(''),
          envio: envioSchema.optional(),
        }),
        req.body,
      );
      const d = await generarDocumento(
        { workspaceId: b.workspaceId, tipo: b.tipo, firmante: { nombre: b.nombre, nif: b.nif, calidad: b.calidad }, campos: b.campos, notas: b.notas, envio: b.envio },
        actorAdmin(req),
      );
      const distintos = eventosDe(d.id).some((e) => e.tipo === 'subencargados_distintos');
      apunta(req, 'documento_creado', d, distintos ? 'subencargados distintos de los publicados' : '');
      return reply.code(201).send({ documento: fichaAdmin(d) });
    });

    admin.delete('/api/documentos/:id', async (req) => {
      const previo = getDocumento(idDe(req));
      if (previo.origen !== 'plantilla') exigirPersonaSalvoInterno(req, previo.tipo, previo.workspace_id);
      apunta(req, 'documento_borrado', borrarBorrador(previo.id));
      return { ok: true };
    });

    // Autorizar la firma automática obliga a Nubimio en contratos futuros: solo en
    // Skyway, con la sesión del navegador y la contraseña otra vez. Ni un token ni
    // la sesión del panel de Nubimio.
    admin.register(async (local) => {
      local.addHook('preHandler', requireSession);

      local.post('/api/documentos/firma-automatica', { preHandler: limiteAutorizar }, async (req, reply) => {
        const b = valida(z.object({ clave: z.string().min(1, 'Introduce tu contraseña.').max(PASSWORD_MAX), huella: z.string().regex(/^[0-9a-f]{64}$/, 'Vuelve a cargar la página.') }).strict(), req.body);
        const u = currentUser(req)!;
        if (!(await verifyPasswordAsync(b.clave, u.password_hash))) {
          audit(req, 'firma_automatica_rechazada', { type: 'documento', id: 'firma-automatica', detail: 'contraseña incorrecta' });
          throw new DocumentoError(400, 'invalid_password', 'La contraseña no es correcta.');
        }
        autorizarFirma(b.huella, actorAdmin(req));
        audit(req, 'firma_automatica_autorizada', { type: 'documento', id: 'firma-automatica', detail: `huella del texto ${b.huella}` });
        return reply.code(201).send(estadoFirmaAutomatica(u.id));
      });

      local.delete('/api/documentos/firma-automatica', async (req) => {
        if (retirarFirma(actorAdmin(req))) audit(req, 'firma_automatica_retirada', { type: 'documento', id: 'firma-automatica' });
        return estadoFirmaAutomatica(currentUser(req)!.id);
      });
    });

    admin.register(async (persona) => {
      persona.addHook('preHandler', requirePersona);

      persona.post('/api/documentos/firma-titular', { bodyLimit: MAX_FIRMA_BASE64 + 4096 }, async (req, reply) => {
        const b = valida(
          z.object({
            lugar: z.string().trim().max(80).default(''),
            png: z.string().max(MAX_FIRMA_BASE64, 'La imagen no puede superar 1 MB.').regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Elige una imagen PNG.').transform((v) => Buffer.from(v, 'base64')),
          }).strict(),
          req.body,
        );
        const firma = await guardarFirmaTitular(b.png, b.lugar, actorAdmin(req));
        audit(req, 'firma_titular_guardada', { type: 'documento', id: 'firma-titular', detail: `huella ${firma.sha256}` });
        return reply.code(201).send({ firma });
      });

      persona.delete('/api/documentos/firma-titular', async (req) => {
        if (borrarFirmaTitular()) audit(req, 'firma_titular_eliminada', { type: 'documento', id: 'firma-titular' });
        return { ok: true };
      });

      persona.patch('/api/documentos/:id', async (req) => {
        const b = valida(z.object({ notas: z.string().max(2000).optional(), envio: envioSchema.optional(), conservar: z.boolean().optional(), finUso: z.literal(true).optional(), interno: z.object({ tercero: z.string().trim().max(120), version: z.string().trim().max(40), fecha: diaSchema.nullable(), vence: diaSchema.nullable() }).strict().optional() }).strict(), req.body);
        let d = getDocumento(idDe(req));
        if (b.notas !== undefined) d = guardarNotas(d.id, b.notas);
        if (b.envio) d = guardarEnvio(d.id, b.envio);
        if (b.conservar !== undefined && b.conservar !== (d.conservar === 1)) d = marcarConservar(d.id, b.conservar, actorAdmin(req));
        if (b.finUso) d = marcarFinDeUso(d.id, actorAdmin(req));
        if (b.interno) d = cambiarDatosInternos(d.id, b.interno, actorAdmin(req));
        apunta(req, 'documento_modificado', d, Object.keys(b).join(', '));
        return { documento: fichaAdmin(d) };
      });

      // Firma por Nubimio. `firmo` es la casilla de quien lo envía: sin ella no se firma nada.
      persona.post('/api/documentos/:id/enviar', async (req) => {
        const b = valida(z.object({ firmo: z.literal(true, { errorMap: () => ({ message: 'Marca la casilla para firmar por Nubimio.' }) }), avisar: z.boolean().default(false), correo: correoSchema, ...envioSchema.shape }), req.body);
        const r = await enviarAFirmar(idDe(req), { avisar: b.avisar, correo: b.correo, motivo: b.motivo, mensaje: b.mensaje }, actorAdmin(req));
        apunta(req, 'documento_enviado', r.documento, r.avisado ? 'con aviso por correo' : 'sin aviso por correo');
        return { documento: fichaAdmin(r.documento), avisado: r.avisado, motivo: r.motivo };
      });

      persona.post('/api/documentos/:id/avisar', async (req) => {
        const { correo } = valida(z.object({ correo: correoSchema }), req.body);
        const d = getDocumento(idDe(req));
        const r = await avisarCliente(d.id, actorAdmin(req), correo);
        if (r.avisado) apunta(req, 'documento_avisado', d);
        return r;
      });

      persona.post('/api/documentos/:id/anular', async (req) => {
        const b = valida(z.object({ motivo: z.string().trim().min(3, 'Indica el motivo.').max(500) }), req.body);
        const d = anularDocumento(idDe(req), b.motivo, actorAdmin(req));
        apunta(req, 'documento_anulado', d, b.motivo);
        return { documento: fichaAdmin(d) };
      });

      // El cliente ya lo firmó en papel o con certificado y nos lo ha hecho llegar.
      persona.post('/api/documentos/:id/firmado', { bodyLimit: BODY_PDF }, async (req) => {
        const b = valida(
          z.object({
            ...firmanteSchema,
            metodo: z.enum(['certificado', 'papel']),
            comprobado: z.literal(true, { errorMap: () => ({ message: 'Confirma que has comprobado la firma.' }) }),
            pdf: pdfSchema,
          }),
          req.body,
        );
        const d = await subirFirmado(idDe(req), b, { revisado: true }, actorAdmin(req));
        apunta(req, 'documento_firmado_archivado', d, b.metodo);
        if (d.workspace_id) void runProvisionJobs({ workspaceId: d.workspace_id, force: true }).catch(() => undefined);
        return { documento: fichaAdmin(d) };
      });

      persona.post('/api/documentos/:id/revisar', async (req) => {
        const b = valida(z.object({ valido: z.boolean(), motivo: z.string().trim().max(500).default('') }), req.body);
        if (!b.valido && b.motivo.length < 3) throw new DocumentoError(400, 'validation', 'Indica por qué no es válido.');
        const d = await revisarFirmado(idDe(req), b, actorAdmin(req));
        apunta(req, 'documento_revisado', d, b.valido ? 'válido' : `no válido: ${b.motivo}`);
        if (b.valido && d.workspace_id) void runProvisionJobs({ workspaceId: d.workspace_id, force: true }).catch(() => undefined);
        return { documento: fichaAdmin(d) };
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Área de clientes
// ---------------------------------------------------------------------------

/** Lo que ve el cliente: sin notas, sin quién lo gestiona y sin borradores. */
const fichaCliente = (d: DocumentoRow) => ({
  ...vistaDocumento(d),
  aconsejaCertificado: tipoDocumento(d.tipo)?.aconsejaCertificado ?? false,
  declaracion: declaracionCliente(d.cliente),
  declaracionesSubida: { papel: declaracionSubida(d.cliente, 'papel'), certificado: declaracionSubida(d.cliente, 'certificado') },
  ficheros: vistaFicheros(d),
  firmas: firmasDe(d.id).map((f) => ({ parte: f.parte, metodo: f.metodo, nombre: f.nombre, calidad: f.cargo, at: f.at })),
});

const porCuenta = (max: number, windowMs: number) =>
  rateLimit({ max, windowMs, key: (req) => `doc:${(req.params as { ws?: string }).ws ?? ''}`, code: 'rate_limited', message: 'Has hecho demasiados intentos. Espera unos minutos.' });

const firmaEnLineaSchema = z.object({
  ...firmanteSchema,
  codigo: z.string().transform((v) => v.replace(/\s+/g, '')).pipe(z.string().regex(/^\d{6}$/, 'El código tiene 6 cifras.')),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'Vuelve a cargar la página.'),
  acepto: z.literal(true, { errorMap: () => ({ message: 'Marca la casilla para firmar.' }) }),
});

/**
 * El enlace del aviso «Documento para firmar» (`/api/portal/documentos/by-token/:token`): leer y
 * firmar ESE documento sin sesión. No abre nada más de la cuenta, y el documento sale siempre de
 * la fila del enlace, nunca de un identificador que mande quien pide. Abrirlo (GET) no firma, no
 * gasta el enlace ni envía el código: los antivirus del correo abren los enlaces.
 * Va fuera de `requirePortalOwner`; la clave `skp_` de la web se exige igual.
 */
export async function portalEnlaceFirmaRoutes(portal: FastifyInstance): Promise<void> {
  await portal.register(async (app) => {
    conErrores(app);
    const BASE = '/api/portal/documentos/by-token/:token';
    const token = (req: FastifyRequest): string => (req.params as { token: string }).token;
    const ip = (req: FastifyRequest): string => portalClient(req).ip || req.ip;
    const porIp = (max: number) =>
      rateLimit({ max, windowMs: 3_600_000, key: (req) => `enlace-ip:${ip(req)}`, code: 'rate_limited', message: 'Has hecho demasiados intentos. Espera unos minutos.' });
    const porEnlace = (max: number) =>
      rateLimit({ max, windowMs: 3_600_000, key: (req) => `enlace:${sha256(Buffer.from(token(req)))}`, code: 'rate_limited', message: 'Has hecho demasiados intentos. Espera unos minutos.' });
    const actor = (req: FastifyRequest, e: EnlaceFirma): Actor => ({ nombre: e.firmante.email, userId: e.firmante.id, ...portalClient(req) });
    const apunta = (req: FastifyRequest, accion: string, e: EnlaceFirma, detalle = ''): void =>
      portalAudit(
        req,
        accion,
        { type: 'workspace', id: e.workspace.id, detail: [e.documento.referencia, e.documento.titulo, `enlace del aviso enviado a ${e.firmante.email}`, detalle].filter(Boolean).join(' · ') },
        e.firmante,
      );

    app.get(BASE, { preHandler: porIp(120) }, async (req) => {
      const e = enlaceDeFirma(token(req));
      apunta(req, 'portal_document_link', e);
      return { documento: fichaCliente(e.documento), calidades: CALIDADES, ...destinoCodigo(e.documento, e.firmante) };
    });

    app.get(`${BASE}/original`, { preHandler: porIp(60) }, async (req, reply) => {
      const e = enlaceDeFirma(token(req));
      const pdf = await leerFichero(e.documento.id, 'original');
      registrarDescarga(e.documento.id, 'original', actor(req, e), true);
      apunta(req, 'portal_document_downloaded', e, 'original');
      return enviarPdf(reply, nombreFichero(e.documento, 'original'), pdf);
    });

    app.post(`${BASE}/codigo`, { preHandler: [porIp(20), porEnlace(10)] }, async (req) => {
      const e = enlaceDeFirma(token(req));
      const r = await pedirCodigo(e.documento.id, e.firmante, actor(req, e), true);
      apunta(req, 'portal_document_code', e);
      return r;
    });

    app.post(`${BASE}/firmar`, { preHandler: [porIp(40), porEnlace(30)] }, async (req) => {
      const b = valida(firmaEnLineaSchema, req.body);
      const e = enlaceDeFirma(token(req));
      const d = await firmarEnLinea(e.documento.id, e.firmante, b, actor(req, e), e.enviadoAt);
      apunta(req, 'portal_document_signed', e);
      void runProvisionJobs({ workspaceId: e.workspace.id, force: true }).catch(() => undefined);
      return { documento: fichaCliente(d) };
    });
  });
}

/** Se llama dentro del plugin del portal, tras `requirePortalOwner`. */
export async function portalDocumentosRoutes(cuenta: FastifyInstance): Promise<void> {
  await cuenta.register(async (app) => {
    conErrores(app);
    const BASE = '/api/portal/accounts/:ws/documentos';
    const suyo = (req: FastifyRequest): DocumentoRow => documentoDeCliente((req.params as { doc: string }).doc, req.portalWorkspace!.id);
    const actor = (req: FastifyRequest): Actor => ({ nombre: req.portalUser!.email, userId: req.portalUser!.id, ...portalClient(req) });
    const apunta = (req: FastifyRequest, accion: string, d: DocumentoRow, detalle = ''): void =>
      portalAudit(req, accion, { type: 'workspace', id: req.portalWorkspace!.id, detail: [d.referencia, d.titulo, detalle].filter(Boolean).join(' · ') });

    app.get(BASE, async (req) => ({ documentos: documentosDeCliente(req.portalWorkspace!.id).map(vistaDocumento) }));

    app.get(`${BASE}/:doc`, async (req) => {
      const d = suyo(req);
      return { documento: fichaCliente(d), calidades: CALIDADES, maxBytes: MAX_PDF_BYTES, movil: destinoCodigo(d, req.portalUser!).movil };
    });

    app.get(`${BASE}/:doc/ficheros/:clase`, async (req, reply) => {
      const clase = valida(z.enum(CLASES_FICHERO), (req.params as { clase: string }).clase);
      const d = suyo(req);
      const pdf = await leerFichero(d.id, clase);
      registrarDescarga(d.id, clase, actor(req));
      apunta(req, 'portal_document_downloaded', d, clase);
      return enviarPdf(reply, nombreFichero(d, clase), pdf);
    });

    app.post(`${BASE}/:doc/codigo`, { preHandler: porCuenta(10, 3_600_000) }, async (req) => {
      const d = suyo(req);
      const r = await pedirCodigo(d.id, req.portalUser!, actor(req));
      apunta(req, 'portal_document_code', d);
      return r;
    });

    app.post(`${BASE}/:doc/firmar`, { preHandler: porCuenta(30, 3_600_000) }, async (req) => {
      const b = valida(firmaEnLineaSchema, req.body);
      const d = await firmarEnLinea(suyo(req).id, req.portalUser!, b, actor(req));
      apunta(req, 'portal_document_signed', d);
      // Lo que esperaba al contrato se pone en marcha ya, sin esperar a la tarea periódica.
      void runProvisionJobs({ workspaceId: req.portalWorkspace!.id, force: true }).catch(() => undefined);
      return { documento: fichaCliente(d) };
    });

    app.post(`${BASE}/:doc/rechazar`, async (req) => {
      const b = valida(z.object({ motivo: z.string().trim().max(500).default('') }), req.body);
      const d = rechazarDocumento(suyo(req).id, b.motivo, actor(req));
      apunta(req, 'portal_document_rejected', d);
      return { documento: fichaCliente(d) };
    });

    // Firmado fuera. El cliente dice si con certificado o en papel, porque declara una cosa u otra;
    // un PDF sin firma digital no pasa como certificado. Sin decirlo (una web anterior), sale del PDF.
    app.post(`${BASE}/:doc/firmado`, { bodyLimit: BODY_PDF, preHandler: porCuenta(10, 3_600_000) }, async (req) => {
      const b = valida(
        z.object({
          ...firmanteSchema,
          metodo: z.enum(['certificado', 'papel'], { errorMap: () => ({ message: 'Indica cómo lo has firmado.' }) }).optional(),
          acepto: z.literal(true, { errorMap: () => ({ message: 'Acepta la declaración para enviarlo.' }) }),
          pdf: pdfSchema,
        }),
        req.body,
      );
      const u = req.portalUser!;
      const d = await subirFirmado(
        suyo(req).id,
        { ...b, metodo: b.metodo ?? (llevaFirmaDigital(b.pdf) ? 'certificado' : 'papel'), correo: u.email, userId: u.id },
        { revisado: false },
        actor(req),
      );
      apunta(req, 'portal_document_uploaded', d);
      return { documento: fichaCliente(d) };
    });
  });
}
