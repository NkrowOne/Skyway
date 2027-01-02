/**
 * Documentos que el cliente acepta al contratar (ver `legal.ts`), desde el
 * panel de Skyway:
 *
 * - Leer y guardar la versión y la URL vigentes. Guardar exige la sesión del
 *   navegador: cambia lo que aceptan los clientes a partir de ese momento.
 * - Avisar por correo a los clientes de una versión nueva del contrato de
 *   encargo (lista de subencargados, cláusula 8) o de las condiciones de uso
 *   (cláusula 5), con 30 días. Con la sesión del navegador y una vez por versión.
 * - Ver lo que ha aceptado una cuenta, con la prueba de cada aceptación.
 */
import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { avisarSinSesion, conToken, diferencias, exigeSesion, sesionOToken } from '../sinsesion';
import { requireAdmin, requireSession } from '../auth';
import { brandName, canSendMail, fechaCorreo, saludoCorreo, sendBrandMail } from '../brandmail';
import { getWorkspace, listWorkspaceUsers } from '../db';
import {
  DocumentoLegalId,
  ID_DOCUMENTOS,
  LegalError,
  aceptacionesDe,
  cuentasConAceptacion,
  documentoLegal,
  estadoLegalDe,
  getDocumentosLegales,
  guardarDocumentoLegal,
  legalConfigurado,
  marcarAvisoEnviado,
} from '../legal';
import { activarLegalWeb, estadoLegalWeb, sincronizarLegalWeb, textoLegal } from '../legalweb';
import { getSupresion } from '../supresion';
import { safeParse } from '../util';

const DIA_MS = 86_400_000;
/** Cláusula 8 del contrato de encargo y cláusula 5 de las condiciones de uso: se avisa con 30 días. */
export const DIAS_PREAVISO = 30;
/** Qué puede hacer el cliente que no está de acuerdo: lo dice cada documento. */
const SALIDA_DEL_CAMBIO: Partial<Record<DocumentoLegalId, string>> = {
  uso: 'Si no estás de acuerdo, puedes darte de baja antes de esa fecha, sin coste ni penalización, desde tu Área de clientes o respondiendo a este correo. Los importes ya pagados no cambian. Si sigues con el servicio, se entiende que aceptas el cambio.',
};
const SALIDA_POR_DEFECTO = 'Si no estás de acuerdo, puedes oponerte respondiendo a este correo antes de esa fecha y, si no se encuentra una alternativa, dar de baja el servicio sin coste.';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function enviarError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof LegalError) return reply.code(err.status).send({ error: err.message, code: err.code });
  throw err;
}

export function correoDeCuenta(workspaceId: string): string | null {
  const owner = listWorkspaceUsers(workspaceId).find((u) => u.role === 'owner');
  const email = owner?.email || getWorkspace(workspaceId)?.billing_email || '';
  return EMAIL_RE.test(email) ? email : null;
}

/** «2027-02-01» → «1 de febrero de 2027». Al mediodía UTC: el día no cambia con la zona horaria. */
function fechaAviso(iso: string): string {
  return fechaCorreo(`${iso}T12:00:00Z`);
}

export async function legalRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/legal/documentos', async () => ({
      documentos: getDocumentosLegales(),
      configurado: legalConfigurado(),
      web: estadoLegalWeb(),
    }));

    admin.put('/api/legal/web', { preHandler: sesionOToken }, async (req, reply) => {
      const body = z.object({ activo: z.boolean() }).strict().safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0].message, code: 'validation' });
      if (conToken(req) && !body.data.activo) return exigeSesion(reply, 'Dejar de leer la versión de la web');
      const antes = estadoLegalWeb().activo;
      activarLegalWeb(body.data.activo);
      avisarSinSesion(req, 'Versión de los documentos legales', diferencias({ 'leer de la web': antes }, { 'leer de la web': body.data.activo }));
      audit(req, 'legal_web_ajuste', { type: 'legal', id: 'web', detail: body.data.activo ? 'la versión se lee de la web' : 'la versión se indica manualmente' });
      if (body.data.activo) await sincronizarLegalWeb();
      return { documentos: getDocumentosLegales(), configurado: legalConfigurado(), web: estadoLegalWeb() };
    });

    // El texto que aceptó un cliente. Siempre como texto: viene de una página web.
    admin.get('/api/legal/textos/:huella', async (req, reply) => {
      const huella = z.string().regex(/^[0-9a-f]{64}$/).safeParse((req.params as { huella: string }).huella);
      const t = huella.success ? textoLegal(huella.data) : undefined;
      if (!t) return reply.code(404).send({ error: 'El texto no existe.', code: 'not_found' });
      return reply.header('Content-Type', 'text/plain; charset=utf-8').header('X-Content-Type-Options', 'nosniff').send(t.texto);
    });

    admin.put('/api/legal/documentos/:id', { preHandler: requireSession }, async (req, reply) => {
      const id = z.enum(ID_DOCUMENTOS).safeParse((req.params as { id: string }).id);
      if (!id.success) return reply.code(404).send({ error: 'El documento no existe.', code: 'not_found' });
      const body = z
        .object({ version: z.string().trim().min(1, 'Indica la versión.').max(40), url: z.string().trim().min(1, 'Indica la dirección del documento.').max(500) })
        .safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0].message, code: 'validation' });
      try {
        const r = guardarDocumentoLegal(id.data, body.data);
        audit(req, 'legal_documento_guardado', { type: 'legal', id: id.data, detail: `${r.documento.titulo} · versión ${r.documento.version}` });
        return { documento: r.documento, versionNueva: r.versionNueva, configurado: legalConfigurado() };
      } catch (err) {
        return enviarError(reply, err);
      }
    });

    admin.post('/api/legal/documentos/:id/avisar', { preHandler: requireSession }, async (req, reply) => {
      const id = z.enum(ID_DOCUMENTOS).safeParse((req.params as { id: string }).id);
      if (!id.success) return reply.code(404).send({ error: 'El documento no existe.', code: 'not_found' });
      const body = z
        .object({
          cambios: z.string().trim().min(10, 'Describe el cambio en al menos 10 caracteres.').max(2000),
          desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha debe tener el formato AAAA-MM-DD.'),
        })
        .safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0].message, code: 'validation' });
      const doc = documentoLegal(id.data as DocumentoLegalId);
      if (!doc.version || !doc.url) return reply.code(409).send({ error: 'Guarda antes la versión y la dirección del documento.', code: 'legal_not_configured' });
      if (doc.avisada?.version === doc.version) {
        return reply.code(409).send({ error: `Ya se avisó de la versión ${doc.version}.`, code: 'already_notified' });
      }
      const desde = new Date(`${body.data.desde}T00:00:00`).getTime();
      if (!Number.isFinite(desde) || desde < Date.now() + (DIAS_PREAVISO - 1) * DIA_MS) {
        return reply.code(400).send({ error: `El cambio debe aplicarse dentro de ${DIAS_PREAVISO} días o más.`, code: 'validation' });
      }
      if (!canSendMail()) return reply.code(409).send({ error: 'El correo saliente no está configurado.', code: 'mail_not_configured' });

      const marca = brandName();
      let enviados = 0;
      const fallidos: { id: string; nombre: string }[] = [];
      for (const wsId of cuentasConAceptacion(doc.id)) {
        const to = correoDeCuenta(wsId);
        if (!to) {
          fallidos.push({ id: wsId, nombre: getWorkspace(wsId)?.name ?? wsId });
          continue;
        }
        const r = await sendBrandMail({
          to,
          kind: 'legal_change',
          workspaceId: wsId,
          idempotencyKey: `legal:${doc.id}:${doc.version}:${wsId}`,
          subject: `Cambio en «${doc.titulo}» · ${marca}`,
          heading: `Cambio en «${doc.titulo}»`,
          label: 'Condiciones',
          preheader: `A partir del ${fechaAviso(body.data.desde)} se aplicará una versión nueva de «${doc.titulo}».`,
          // Texto del aviso de cambio (Legal): solo cambia la forma (negrita y resumen), no lo que dice.
          paragraphs: [
            saludoCorreo(getWorkspace(wsId)?.contact_name || getWorkspace(wsId)?.name),
            `Te informamos de que, **a partir del ${fechaAviso(body.data.desde)}**, se aplicará la versión ${doc.version} de «${doc.titulo}».`,
            body.data.cambios,
            SALIDA_DEL_CAMBIO[doc.id] ?? SALIDA_POR_DEFECTO,
          ],
          details: [
            { label: 'Documento', value: doc.titulo },
            { label: 'Versión nueva', value: doc.version },
            { label: 'Se aplica desde', value: fechaAviso(body.data.desde) },
          ],
          action: { label: 'Consultar el documento', url: doc.url },
        });
        if (r.ok) enviados++;
        else fallidos.push({ id: wsId, nombre: getWorkspace(wsId)?.name ?? wsId });
      }
      // Con algún envío hecho no se repite (el correo por SMTP se duplicaría): los
      // que han fallado salen en la respuesta para avisarles a mano.
      if (enviados > 0 || fallidos.length === 0) marcarAvisoEnviado(doc.id, doc.version);
      audit(req, 'legal_cambio_avisado', { type: 'legal', id: doc.id, detail: `versión ${doc.version} · ${enviados} enviados · ${fallidos.length} sin enviar` });
      return { enviados, fallidos };
    });

    admin.get('/api/workspaces/:id/legal', async (req, reply) => {
      const { id } = req.params as { id: string };
      const aceptaciones = aceptacionesDe(id);
      // Los datos de una cuenta suprimida están bloqueados: solo se consultan por una
      // reclamación y con la sesión del navegador, nunca con una clave ni un token. Con
      // facturas la cuenta sigue existiendo sin datos personales: manda su supresión.
      const activa = getWorkspace(id) && !getSupresion(id);
      if (!activa && (req.authMethod !== 'cookie' || !aceptaciones.length)) {
        return reply.code(404).send({ error: 'La cuenta no existe.', code: 'not_found' });
      }
      return {
        documentos: estadoLegalDe(id),
        aceptaciones: aceptaciones.map((a) => ({
          documento: a.documento,
          version: a.version,
          url: a.url,
          huella: a.huella,
          at: a.at,
          ip: a.ip,
          ua: a.ua,
          via: a.via,
          nombre: a.nombre,
          quoteId: a.quote_id,
          presupuesto: a.presupuesto ? safeParse<unknown>(a.presupuesto, null) : null,
        })),
      };
    });
  });
}
