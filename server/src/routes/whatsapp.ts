/**
 * WhatsApp de Nubimio: la API del bot (clave `skw_`, lista cerrada en
 * `whatsappauth.ts`), los ajustes, la bandeja y los números de cada cuenta.
 *
 * - `/api/whatsapp/bot/*`: solo con la clave del bot. Ningún cuerpo lleva un
 *   id de cuenta: la cuenta sale del `waId` verificado (`whatsapp.ts`).
 * - `/api/whatsapp/ajustes`, `/pin` y `/clave`: administración; cambiar algo
 *   exige la sesión del navegador (hay secretos y se emite una credencial).
 * - `/api/whatsapp/meta`: comprobar la conexión con Meta y prepararla.
 * - `/api/whatsapp/conversaciones*`: la bandeja, con la sesión de una persona.
 *   El panel de Nubimio (`RUTAS_GESTION`) solo recibe el recuento.
 * - `/api/workspaces/:id/whatsapp*`: código y números de una cuenta.
 */
import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { audit } from '../audit';
import { avisarSinSesion, conToken, diferencias, exigeSesion, sesionOToken } from '../sinsesion';
import { currentUser, requireAdmin, requireSession } from '../auth';
import { bumpConfigRev, getService, getWorkspace, negocioGet, negocioRun, WhatsappKeyRow, transaction, writeManagedEnv } from '../db';
import { triggerDeploy } from '../deploy/deployer';
import { envStateOf, writeDecision } from '../managedenv';
import { skywayPublicUrl } from '../sso';
import { hashPassword, id as newId } from '../util';
import {
  TIPOS_ACCION,
  WhatsappError,
  cambiarAvisos,
  avisosDelNumero,
  finalizarDesdeWhatsapp,
  comprobarPin,
  confirmarAccion,
  confirmarCodigo,
  conversacionCitada,
  derivar,
  volverAlAsistente,
  esNumeroAdmin,
  escucharPagosWhatsapp,
  fichaComun,
  getConversacion,
  ESPERA_PERSONA,
  listarConversaciones,
  marcarSalida,
  salidasSinConfirmar,
  mensajesDe,
  numerosDeCuenta,
  pinVigente,
  proponerAccion,
  quitarNumero,
  registrarEntrada,
  registrarSalidaDelBot,
  responderACliente,
  tomarSalida,
  cuentaDeNumero,
  usarIa,
  verificarNumero,
  vistaConversacion,
  vistaNumero,
} from '../whatsapp';
import { anotarArchivo, descargarArchivos } from '../whatsapparchivos';
import { estadoDeWebs, gestionDeCuenta } from '../whatsappgestiones';
import { documentoDeCuenta, historialDe, serviciosOfrecidos, visitasDeCuenta } from '../whatsappservicios';
import { admiteBuzones } from '../whatsappprivacidad';
import { portalPublicUrl, supportEmail } from '../brandmail';
import { MensajeFirmado, Prueba, PruebaError, comprobarPrueba, pruebaSchema } from '../whatsappprueba';
import { BOTON_AVISOS, comprobarMeta, prepararMeta, registrarNumero, retirarNumero } from '../whatsappmeta';
import { CONSULTAS, CONSULTAS_SIN_PIN, consultaAdmin, idConsulta } from '../whatsappadmin';
import { enLlano } from '../textocorreo';
import { WHATSAPP_DIAS, actorWhatsapp, generateWhatsappKey, hashWhatsapp } from '../whatsappauth';
import {
  WhatsappAjustes,
  asegurarVerifyToken,
  guardarAjustesWhatsapp,
  guardarSecretoWhatsapp,
  hayAppSecretWhatsapp,
  hayTokenWhatsapp,
  leerAjustesWhatsapp,
  normalizarTelefono,
  secretosWhatsapp,
  telefonoLegible,
} from '../whatsappavisos';
import { cambiarEstado, recuentoBandeja } from '../whatsappbandeja';
import { resumirParaAviso } from '../whatsappresumen';
import { esWaId, personaDe } from '../whatsappidentidad';
import { recibirRemitente } from '../whatsapptraspaso';
import { corteDeCuenta } from '../cortado';
import { finParaCliente } from '../fincontrato';
import { sinOfertasDesde } from '../ofertas';
import { esqForma } from '../whatsappforma';

const DIA_MS = 86_400_000;

/** Quien escribe: su teléfono (E.164 sin «+») o su identificador de usuario, ya como la persona que se conoce. */
const waId = z.string().trim().refine(esWaId, 'El número no es válido.').transform(personaDe);
const wamid = z.string().trim().min(1).max(200);
/** Una forma que no se entiende no deja el mensaje sin registrar: consta solo su texto. */
const formaDelBot = esqForma.optional().catch(undefined);

function error(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: message, code });
}

/** Solo la clave del bot (ya pasó la lista cerrada en `app.ts`). */
async function soloBot(req: FastifyRequest, reply: FastifyReply) {
  if (!req.whatsapp) return error(reply, 401, 'whatsapp_key_invalid', 'La clave del WhatsApp no es válida o ha caducado.');
}

/** Auditoría de la API del bot: quién (la clave) y nunca un secreto. */
function anotar(req: FastifyRequest, accion: string, target: { type: string; id: string; detail?: string }) {
  audit(req, accion, target, req.whatsapp ? actorWhatsapp(req.whatsapp) : undefined);
}

function parse<S extends z.ZodTypeAny>(schema: S, valor: unknown): z.infer<S> {
  const r = schema.safeParse(valor ?? {});
  if (!r.success) throw new WhatsappError(400, 'validation', r.error.issues[0]?.message ?? 'Los datos no son válidos.');
  return r.data;
}

// ---------- variables del servicio del bot ----------

export interface ResultadoVariables {
  servicio: boolean;
  escritas: string[];
  manuales: string[];
  desplegado: boolean;
}

/**
 * Escribe en el servicio del bot las variables del contrato con las reglas de
 * `managedenv.ts` (nunca pisa una puesta a mano) y lo vuelve a desplegar si
 * alguna ha cambiado. `nuevaClave` solo llega al emitir la clave `skw_`: su
 * secreto va al servicio y aquí solo queda el hash.
 */
export function aplicarVariablesBot(nuevaClave?: string): ResultadoVariables {
  const a = leerAjustesWhatsapp();
  const service = a.serviceId ? getService(a.serviceId) : undefined;
  if (!service) return { servicio: false, escritas: [], manuales: [], desplegado: false };
  const { token, appSecret } = secretosWhatsapp();
  const valores: Record<string, string> = {
    WHATSAPP_VERIFY_TOKEN: asegurarVerifyToken(),
    WHATSAPP_GRAPH_VERSION: a.graphVersion,
  };
  if (token) valores.WHATSAPP_TOKEN = token;
  if (appSecret) valores.WHATSAPP_APP_SECRET = appSecret;
  if (a.phoneNumberId) valores.WHATSAPP_PHONE_NUMBER_ID = a.phoneNumberId;
  // Para publicar en Meta el formulario de cambios.
  if (a.wabaId) valores.WHATSAPP_WABA_ID = a.wabaId;
  const url = skywayPublicUrl();
  if (url) valores.SKYWAY_URL = url;
  if (nuevaClave) valores.SKYWAY_WHATSAPP_KEY = nuevaClave;
  const state = envStateOf(service);
  const entradas: Record<string, { value: string; origin: string }> = {};
  const manuales: string[] = [];
  for (const [k, v] of Object.entries(valores)) {
    if (state.env[k] === v) continue;
    if (writeDecision(state, k, v) === 'write') entradas[k] = { value: v, origin: `whatsapp.${k}` };
    else manuales.push(k);
  }
  const escritas = Object.keys(entradas).sort();
  if (escritas.length === 0) return { servicio: true, escritas, manuales, desplegado: false };
  writeManagedEnv(service.id, entradas);
  bumpConfigRev([service.id]);
  let desplegado = false;
  try {
    triggerDeploy(service.id, 'whatsapp');
    desplegado = true;
  } catch {
    /* las variables ya están guardadas: llegan con el próximo despliegue */
  }
  return { servicio: true, escritas, manuales, desplegado };
}

// ---------- vistas del panel ----------

function vistaClave(k: WhatsappKeyRow) {
  return { id: k.id, prefix: k.prefix, createdAt: k.created_at, expiresAt: k.expires_at, lastUsedAt: k.last_used_at };
}

function claveViva(): WhatsappKeyRow | undefined {
  return negocioGet<WhatsappKeyRow>('SELECT * FROM whatsapp_keys WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1', Date.now());
}

/** URL del webhook que se pega en Meta: la pública del servicio del bot + `/webhook`. */
function urlWebhook(serviceId: string): string | null {
  const s = serviceId ? getService(serviceId) : undefined;
  const dominio = (s?.config as { domains?: string[] } | undefined)?.domains?.[0];
  return dominio ? `https://${dominio}/webhook` : null;
}

function vistaAjustes() {
  const a = leerAjustesWhatsapp();
  const s = a.serviceId ? getService(a.serviceId) : undefined;
  const clave = claveViva();
  return {
    activo: a.activo,
    numeroPublico: a.numeroPublico,
    numeroPublicoLegible: a.numeroPublico ? telefonoLegible(a.numeroPublico) : '',
    phoneNumberId: a.phoneNumberId,
    wabaId: a.wabaId,
    graphVersion: a.graphVersion,
    serviceId: s ? s.id : '',
    servicio: s ? { id: s.id, name: s.name, projectId: s.project_id } : null,
    adminNumber: a.adminNumber,
    dondominioUmbralCents: a.dondominioUmbralCents,
    silencio: a.silencio,
    topeIaDiario: a.topeIaDiario,
    topeIaPorNumero: a.topeIaPorNumero,
    topeAccionesDiario: a.topeAccionesDiario,
    correoCambios: a.correoCambios,
    verifyToken: a.verifyToken,
    webhookUrl: urlWebhook(a.serviceId),
    hasToken: hayTokenWhatsapp(),
    hasAppSecret: hayAppSecretWhatsapp(),
    hasPin: !!a.adminPinHash,
    clave: clave ? vistaClave(clave) : null,
  };
}

const telefonoOVacio = z
  .string()
  .trim()
  .max(30)
  .refine((v) => v === '' || normalizarTelefono(v) !== null, 'El teléfono no es válido.');
const hora = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'La hora debe tener el formato HH:MM.');

const TOPES_WHATSAPP = ['topeIaDiario', 'topeIaPorNumero', 'topeAccionesDiario'] as const;

const ajustesSchema = z
  .object({
    activo: z.boolean(),
    numeroPublico: telefonoOVacio,
    phoneNumberId: z.string().trim().max(40).regex(/^\d*$/, 'El identificador del número solo lleva cifras.'),
    wabaId: z.string().trim().max(40).regex(/^\d*$/, 'El identificador de la cuenta solo lleva cifras.'),
    graphVersion: z.string().trim().regex(/^v\d{1,3}\.\d{1,2}$/, 'La versión de la API tiene la forma v23.0.'),
    serviceId: z.string().trim().max(80),
    adminNumber: telefonoOVacio,
    dondominioUmbralCents: z.number().int().min(0).max(10_000_000),
    silencio: z.object({ desde: hora, hasta: hora }),
    topeIaDiario: z.number().int().min(0).max(100_000),
    topeIaPorNumero: z.number().int().min(0).max(10_000),
    topeAccionesDiario: z.number().int().min(0).max(100_000),
    correoCambios: z.union([z.literal(''), z.string().trim().toLowerCase().email('El correo para los cambios no es válido.').max(200)]),
    /** Cadena vacía = borrar; ausente = no cambiar. */
    token: z.string().trim().max(2000).optional(),
    appSecret: z.string().trim().max(500).optional(),
  })
  .partial();

export async function whatsappRoutes(app: FastifyInstance): Promise<void> {
  escucharPagosWhatsapp();

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof WhatsappError || err instanceof PruebaError) return error(reply, err.status, err.code, err.message);
    if (err instanceof ZodError) return error(reply, 400, 'validation', err.issues[0]?.message ?? 'Los datos no son válidos.');
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    return reply.code(status).send({ error: status >= 500 ? 'Error interno' : err.message, ...(err.code ? { code: err.code } : {}) });
  });

  // ---- API del bot (clave skw_) ----
  // Toda ruta que actúa en nombre de un número exige la prueba firmada de Meta
  // (`whatsappprueba.ts`): la clave sola no basta para hablar como nadie.
  app.register(async (bot) => {
    bot.addHook('preHandler', soloBot);

    /** La prueba del mensaje `wamid` de `waId`; con `ambito`, se consume (una vez). */
    const probar = (b: { waId: string; wamid: string; prueba?: Prueba }, ambito?: string, cumple?: (m: MensajeFirmado) => boolean) =>
      comprobarPrueba(b.prueba, { waId: b.waId, wamid: b.wamid, ambito, cumple });
    const conPrueba = { waId, wamid, prueba: pruebaSchema.optional() };
    const esBoton = (id: string) => (m: MensajeFirmado) => (m.tipo === 'boton' || m.tipo === 'lista') && m.botonId === id;
    const esTexto = (m: MensajeFirmado) => m.tipo === 'texto';
    const esBaja = (m: MensajeFirmado) => esTexto(m) && /^\s*baja[\s!.]*$/i.test(m.texto);
    // La entrada y la antigua llamada explícita comparten una única prueba:
    // una baja ya aplicada se confirma, sin revertir un consentimiento posterior.
    const aplicarBaja = (b: { waId: string; wamid: string; prueba?: Prueba }): boolean => {
      try { probar(b, 'avisos', esBaja); }
      catch (err) { if (err instanceof PruebaError && err.code === 'prueba_usada') return false; throw err; }
      cambiarAvisos(b.waId, false);
      return true;
    };
    const sinEspacios = (t: string) => t.replace(/[\s-]/g, '').toUpperCase();

    bot.get('/api/whatsapp/bot/config', async () => {
      const a = leerAjustesWhatsapp();
      return {
        activo: a.activo,
        adminNumber: a.adminNumber,
        silencio: a.silencio,
        topeIaDiario: a.topeIaDiario,
        topeIaPorNumero: a.topeIaPorNumero,
        topeAccionesDiario: a.topeAccionesDiario,
        // La web y el correo de ayuda, para los botones con enlace: el bot nunca los lleva escritos.
        webUrl: portalPublicUrl() || null,
        correoAyuda: supportEmail() || null,
      };
    });

    bot.post('/api/whatsapp/bot/entrada', async (req) => {
      const b = parse(
        z
          .object({
            ...conPrueba,
            nombrePerfil: z.string().trim().max(120).optional(),
            tipo: z.enum(['texto', 'boton', 'lista', 'otro']),
            texto: z.string().max(4096).optional(),
            botonId: z.string().max(256).optional(),
            citaWamid: wamid.optional(),
          })
          .strict(),
        req.body,
      );
      // Sin consumir: la entrada ya es idempotente por `wamid` (Meta reenvía los avisos).
      const firmado = probar(b);
      const { prueba: _prueba, ...entrada } = b;
      const r = transaction(() => {
        // Antes que la entrada: si ahora se conoce su teléfono, su conversación es la de ese teléfono.
        recibirRemitente(firmado.remitente);
        // El pie de una fotografía es un mensaje como los demás: «no me interesa» debajo de una imagen también es una baja.
        const pie = firmado.archivo?.pie.slice(0, 4096);
        const recibida = registrarEntrada({ ...entrada, texto: entrada.texto || pie, textoFirmado: firmado.texto || pie || '' });
        if (firmado.archivo && !recibida.duplicado) anotarArchivo(b.waId, b.wamid, firmado.archivo);
        // No depende del estado de la conversación, ni del texto remitido por
        // el bot: solo de lo escrito y firmado por el propio número.
        if (esBaja(firmado) && aplicarBaja(b)) anotar(req, 'whatsapp_avisos_off', { type: 'whatsapp_numero', id: b.waId.slice(-4) });
        return recibida;
      });
      // Sin esperarla: Meta tiene que recibir su respuesta aunque la descarga tarde o falle.
      if (firmado.archivo) void descargarArchivos();
      // En la auditoría, solo el tipo: nunca el texto (puede ser el PIN de la administración).
      if (!r.duplicado) anotar(req, 'whatsapp_entrada', { type: 'whatsapp_conversacion', id: r.conversacion.id, detail: b.tipo });
      return r;
    });

    bot.post('/api/whatsapp/bot/salida-registro', async (req) => {
      const b = parse(z.object({ waId, wamid: wamid.optional(), autor: z.literal('bot'), tipo: z.string().trim().min(1).max(40), texto: z.string().max(4096), forma: formaDelBot }).strict(), req.body);
      registrarSalidaDelBot(b);
      anotar(req, 'whatsapp_salida_registro', { type: 'whatsapp_numero', id: b.waId.slice(-4), detail: b.tipo });
      return { ok: true };
    });

    bot.post('/api/whatsapp/bot/verificar', async (req) => {
      const b = parse(z.object({ ...conPrueba, codigoCliente: z.string().trim().min(1).max(20) }).strict(), req.body);
      // El código tiene que estar en el mensaje firmado: nadie verifica un número con un código que no escribió.
      probar(b, 'verificar', (m) => esTexto(m) && sinEspacios(m.texto).includes(sinEspacios(b.codigoCliente)));
      const resultado = await verificarNumero(b.waId, b.codigoCliente);
      // Sin el código en la auditoría: solo el resultado (que ya es igual exista o no).
      anotar(req, 'whatsapp_verificar', { type: 'whatsapp_numero', id: b.waId.slice(-4), detail: resultado });
      return { resultado };
    });

    bot.post('/api/whatsapp/bot/confirmar-codigo', async (req) => {
      const b = parse(z.object({ ...conPrueba, codigo: z.string().trim().min(1).max(12) }).strict(), req.body);
      probar(b, 'confirmar-codigo', (m) => esTexto(m) && m.texto.replace(/\D/g, '') === b.codigo.replace(/\D/g, ''));
      const resultado = confirmarCodigo(b.waId, b.codigo);
      anotar(req, 'whatsapp_confirmar_codigo', { type: 'whatsapp_numero', id: b.waId.slice(-4), detail: resultado });
      return { resultado };
    });

    bot.post('/api/whatsapp/bot/ficha', async (req) => {
      const b = parse(z.object(conPrueba).strict(), req.body);
      // Lectura: sin consumir (un mismo mensaje puede leer la ficha varias veces).
      probar(b);
      const ws = cuentaDeNumero(b.waId);
      if (!ws) throw new WhatsappError(404, 'no_verificado', 'El número no está vinculado a ninguna cuenta.');
      const ficha = await fichaComun(ws.id);
      if (!ficha) throw new WhatsappError(404, 'no_verificado', 'El número no está vinculado a ninguna cuenta.');
      // Los buzones son datos de los empleados del cliente: por aquí, solo con el contrato que lo recoge.
      // Para que el bot mencione extras, como Nubi en el Área: nada con la cuenta suspendida o cortada, la baja
      // pedida, un pago vencido o si se ha opuesto a la publicidad (RGPD, art. 21.3).
      const admiteExtras = ws.status === 'active' && !corteDeCuenta(ws.id) && !finParaCliente(ws.id) && !ficha.facturas.some((f) => f.vencida) && sinOfertasDesde(ws) === null;
      const delNumero = { ...ficha, admiteExtras, avisosWhatsapp: avisosDelNumero(b.waId), gestion: gestionDeCuenta(ws) };
      return admiteBuzones(ws.id) ? delNumero : { ...delNumero, correo: null, correoEnArea: true };
    });

    /** La cuenta del número verificado; sin ella, `no_verificado`. */
    const cuentaDe = (numero: string) => {
      const ws = cuentaDeNumero(numero);
      if (!ws) throw new WhatsappError(404, 'no_verificado', 'El número no está vinculado a ninguna cuenta.');
      return ws;
    };

    bot.post('/api/whatsapp/bot/historial', async (req) => {
      const b = parse(z.object(conPrueba).strict(), req.body);
      probar(b);
      return { mensajes: historialDe(b.waId, b.wamid).map(({ autor, texto }) => ({ autor, texto })) };
    });

    // También para quien no es cliente: sin cuenta, los servicios para empezar, con los precios públicos.
    bot.post('/api/whatsapp/bot/servicios', async (req) => {
      const b = parse(z.object(conPrueba).strict(), req.body);
      probar(b);
      return { servicios: serviciosOfrecidos(cuentaDeNumero(b.waId) ?? null) };
    });

    bot.post('/api/whatsapp/bot/visitas', async (req) => {
      const b = parse(z.object(conPrueba).strict(), req.body);
      probar(b);
      return visitasDeCuenta(cuentaDe(b.waId));
    });

    bot.post('/api/whatsapp/bot/estado-web', async (req) => {
      const b = parse(z.object(conPrueba).strict(), req.body);
      // Una comprobación por mensaje del cliente.
      probar(b, 'estado-web');
      return estadoDeWebs(cuentaDe(b.waId));
    });

    bot.post('/api/whatsapp/bot/documento', async (req) => {
      const b = parse(z.object({ ...conPrueba, tipo: z.enum(['factura', 'presupuesto']), como: z.enum(['correo', 'enlace']), id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'El identificador no es válido.') }).strict(), req.body);
      // Un documento por mensaje del cliente.
      probar(b, 'documento');
      const doc = await documentoDeCuenta(cuentaDe(b.waId), b.tipo, b.id, b.como);
      if (!doc) throw new WhatsappError(404, 'no_encontrado', 'No se ha encontrado.');
      anotar(req, 'whatsapp_documento', { type: b.tipo === 'factura' ? 'invoice' : 'quote', id: b.id, detail: b.como });
      return doc;
    });

    bot.post('/api/whatsapp/bot/ia', async (req) => {
      const b = parse(z.object(conPrueba).strict(), req.body);
      // Una respuesta con IA por mensaje de texto del cliente.
      const m = probar(b, 'ia', esTexto);
      const r = usarIa(b.waId, { wamid: b.wamid, texto: m.texto });
      if (!r.permitido) anotar(req, r.motivo === 'persona' ? 'whatsapp_ia_persona' : 'whatsapp_tope_ia', { type: 'whatsapp_numero', id: b.waId.slice(-4), detail: r.motivo });
      return r;
    });

    bot.post('/api/whatsapp/bot/acciones', async (req) => {
      const b = parse(z.object({ ...conPrueba, tipo: z.enum(TIPOS_ACCION), params: z.record(z.string(), z.unknown()).default({}) }).strict(), req.body);
      // Proponer no ejecuta nada, pero el resumen lleva datos de la cuenta: solo para quien escribió.
      probar(b);
      const r = await proponerAccion(b.waId, b.tipo, b.params);
      anotar(req, 'whatsapp_accion_propuesta', { type: 'whatsapp_accion', id: r.id.slice(0, 8), detail: b.tipo });
      return r;
    });

    bot.post('/api/whatsapp/bot/acciones/:id/confirmar', async (req) => {
      const { id } = req.params as { id: string };
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw new WhatsappError(404, 'no_encontrado', 'No se ha encontrado.');
      const b = parse(z.object(conPrueba).strict(), req.body);
      // Solo el botón «Confirmar» de esta acción, pulsado por ese número.
      probar(b, 'confirmar', esBoton(`acc:${id}`));
      const { accion, resultado } = await confirmarAccion(id, b.waId);
      audit(req, `whatsapp_accion_${accion.tipo}`, { type: 'workspace', id: accion.workspace_id, detail: resultado.resultado }, req.whatsapp ? actorWhatsapp(req.whatsapp) : undefined);
      return resultado;
    });

    bot.post('/api/whatsapp/bot/derivar', async (req) => {
      const b = parse(z.object({ ...conPrueba, motivo: z.string().trim().min(1).max(500) }).strict(), req.body);
      probar(b, 'derivar');
      const aviso = derivar(b.waId, b.motivo, Date.now(), true);
      // El bot no espera: el aviso ya está en la cola y sale con el resumen o sin él.
      if (aviso) void resumirParaAviso(aviso).catch(() => undefined);
      anotar(req, 'whatsapp_derivar', { type: 'whatsapp_numero', id: b.waId.slice(-4) });
      return { ok: true };
    });

    bot.post('/api/whatsapp/bot/volver', async (req) => {
      const b = parse(z.object({ ...conPrueba }).strict(), req.body);
      // Solo lo que escribió o pulsó el propio número: el bot no saca a nadie de una conversación atendida.
      probar(b, 'volver', (m) => (esTexto(m) && /^\s*men[uú]\s*$/i.test(m.texto)) || esBoton('volver')(m));
      volverAlAsistente(b.waId);
      anotar(req, 'whatsapp_volver', { type: 'whatsapp_numero', id: b.waId.slice(-4) });
      return { ok: true };
    });

    bot.post('/api/whatsapp/bot/avisos', async (req) => {
      const b = parse(z.object({ ...conPrueba, activar: z.boolean() }).strict(), req.body);
      // Activar: el botón «Recibir avisos». Desactivar: el texto «BAJA».
      transaction(() => {
        if (b.activar) {
          const firmado = probar(b, 'avisos', esBoton('avisos:si'));
          cambiarAvisos(b.waId, true, Date.now(), firmado.timestamp);
          anotar(req, 'whatsapp_avisos_on', { type: 'whatsapp_numero', id: b.waId.slice(-4) });
        } else if (aplicarBaja(b)) {
          anotar(req, 'whatsapp_avisos_off', { type: 'whatsapp_numero', id: b.waId.slice(-4) });
        }
      });
      return { ok: true };
    });

    bot.get('/api/whatsapp/bot/salida', async (req) => {
      const q = parse(z.object({ limite: z.coerce.number().int().min(1).max(50).default(20), confirmacion: z.literal('2').optional() }).strict(), req.query);
      return { mensajes: tomarSalida(q.limite, Date.now(), q.confirmacion === '2') };
    });

    bot.post('/api/whatsapp/bot/salida/:id', async (req) => {
      const { id } = req.params as { id: string };
      const b = parse(z.object({ estado: z.enum(['enviado', 'fallido', 'incierto']), envioId: z.string().uuid().optional(), wamid: wamid.optional(), error: z.string().max(500).optional() }).strict(), req.body);
      if (!marcarSalida(id, b)) throw new WhatsappError(404, 'no_encontrado', 'No se ha encontrado.');
      anotar(req, 'whatsapp_salida', { type: 'whatsapp_salida', id, detail: b.estado });
      return { ok: true };
    });

    // ---- Eduardo ----
    const soloAdmin = (numero: string) => {
      // Igual que una ruta que no existe: nadie más sabe que esto está aquí.
      if (!esNumeroAdmin(numero)) throw new WhatsappError(404, 'no_encontrado', 'No se ha encontrado.');
    };
    /** El mensaje solo se gasta con el PIN vigente: si falta, se repite con él después de escribirlo. */
    const probarConPin = (b: Parameters<typeof probar>[0], ambito: string, cumple: (m: MensajeFirmado) => boolean) => {
      probar(b, undefined, cumple);
      if (!pinVigente()) throw new WhatsappError(403, 'pin_requerido', 'Escribe tu PIN para continuar.');
      probar(b, ambito, cumple);
    };

    bot.post('/api/whatsapp/bot/admin/pin', async (req) => {
      const b = parse(z.object({ ...conPrueba, pin: z.string().trim().min(1).max(20) }).strict(), req.body);
      soloAdmin(b.waId);
      // El PIN tiene que ser el del mensaje firmado. Se compara aquí y nunca se guarda ni se registra.
      probar(b, 'pin', (m) => esTexto(m) && m.texto.replace(/\D/g, '') === b.pin.replace(/\D/g, ''));
      const resultado = comprobarPin(b.pin);
      anotar(req, 'whatsapp_admin_pin', { type: 'whatsapp_admin', id: 'pin', detail: resultado });
      return { resultado };
    });

    bot.post('/api/whatsapp/bot/admin/consulta', async (req) => {
      const b = parse(z.object({ ...conPrueba, que: z.enum(CONSULTAS), codigo: z.string().trim().max(80).optional() }).strict(), req.body);
      soloAdmin(b.waId);
      const pedida = (m: MensajeFirmado) => {
        if (!esTexto(m)) return esBoton(idConsulta(b.que, b.codigo))(m) || (b.que === 'resumen' && esBoton(BOTON_AVISOS)(m));
        // Una conversación solo se abre desde su lista; de un cliente, lo que se busca es lo escrito.
        if (b.que === 'conversacion') return false;
        return !b.codigo || enLlano(m.texto).replace(/[\s-]/g, '').includes(enLlano(b.codigo).replace(/[\s-]/g, ''));
      };
      if (CONSULTAS_SIN_PIN.includes(b.que)) probar(b, 'consulta', pedida);
      else probarConPin(b, 'consulta', pedida);
      return consultaAdmin(b.que, b.codigo);
    });

    bot.post('/api/whatsapp/bot/admin/responder', async (req) => {
      const b = parse(
        z.object({ ...conPrueba, conversacionId: z.string().trim().max(80).optional(), citaWamid: wamid.optional(), texto: z.string().trim().min(1).max(3500) }).strict(),
        req.body,
      );
      soloAdmin(b.waId);
      // Lo que llega al cliente es lo que Eduardo escribió de verdad, citando lo que dice que cita.
      probarConPin(b, 'responder', (m) => esTexto(m) && m.texto.trim() === b.texto && (!b.citaWamid || m.citaWamid === b.citaWamid));
      const destino = b.conversacionId ?? (b.citaWamid ? conversacionCitada(b.citaWamid) : null);
      // Nunca la conversación del propio Eduardo: citar uno de sus mensajes no es responder a un cliente.
      const dest = destino ? getConversacion(destino) : null;
      if (!dest || esNumeroAdmin(dest.wa_id)) throw new WhatsappError(404, 'no_encontrado', 'No se ha encontrado la conversación.');
      // Con su mensaje: el bot le pone un ✅ cuando la respuesta sale, y no hace falta que conteste «enviada».
      const conv = responderACliente(dest.id, b.texto, Date.now(), b.wamid);
      anotar(req, 'whatsapp_admin_responder', { type: 'whatsapp_conversacion', id: conv.id });
      return { ok: true, acuse: true };
    });

    bot.post('/api/whatsapp/bot/admin/cerrar', async (req) => {
      const b = parse(z.object({ ...conPrueba, conversacionId: z.string().trim().min(1).max(80) }).strict(), req.body);
      soloAdmin(b.waId);
      // El botón «Finalizar chat» de esa conversación.
      probarConPin(b, 'cerrar', esBoton(`cerrar:${b.conversacionId}`));
      const { conv, despedida, motivo } = finalizarDesdeWhatsapp(b.conversacionId);
      anotar(req, 'whatsapp_admin_cerrar', { type: 'whatsapp_conversacion', id: conv.id, detail: despedida ? 'con despedida' : `sin despedida: ${motivo}` });
      return { ok: true, despedida, ...(motivo ? { motivo } : {}) };
    });
  });

  // ---- Administración (panel de Skyway; la bandeja también desde el de Nubimio) ----
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/whatsapp/ajustes', async () => vistaAjustes());

    admin.put('/api/whatsapp/ajustes', { preHandler: sesionOToken }, async (req, reply) => {
      const b = parse(ajustesSchema, req.body);
      const actual = leerAjustesWhatsapp();
      // Con un token: el silencio, la versión de la API y los topes a la baja. El
      // resto decide quién recibe los mensajes o cuánto se gasta.
      if (conToken(req)) {
        const abiertos = new Set(['silencio', 'graphVersion', ...TOPES_WHATSAPP]);
        if (Object.keys(b).some((k) => !abiertos.has(k))) return exigeSesion(reply, 'Este ajuste');
        if (TOPES_WHATSAPP.some((k) => b[k] !== undefined && b[k]! > actual[k])) return exigeSesion(reply, 'Subir un tope');
      }
      if (b.serviceId && !getService(b.serviceId)) throw new WhatsappError(404, 'servicio_no_encontrado', 'El servicio no existe.');
      const siguiente: WhatsappAjustes = {
        ...actual,
        ...(b.activo !== undefined ? { activo: b.activo } : {}),
        ...(b.numeroPublico !== undefined ? { numeroPublico: normalizarTelefono(b.numeroPublico) ?? '' } : {}),
        ...(b.phoneNumberId !== undefined ? { phoneNumberId: b.phoneNumberId } : {}),
        ...(b.wabaId !== undefined ? { wabaId: b.wabaId } : {}),
        ...(b.graphVersion !== undefined ? { graphVersion: b.graphVersion } : {}),
        ...(b.serviceId !== undefined ? { serviceId: b.serviceId } : {}),
        ...(b.adminNumber !== undefined ? { adminNumber: normalizarTelefono(b.adminNumber) ?? '' } : {}),
        ...(b.dondominioUmbralCents !== undefined ? { dondominioUmbralCents: b.dondominioUmbralCents } : {}),
        ...(b.silencio !== undefined ? { silencio: b.silencio } : {}),
        ...(b.topeIaDiario !== undefined ? { topeIaDiario: b.topeIaDiario } : {}),
        ...(b.topeIaPorNumero !== undefined ? { topeIaPorNumero: b.topeIaPorNumero } : {}),
        ...(b.topeAccionesDiario !== undefined ? { topeAccionesDiario: b.topeAccionesDiario } : {}),
        ...(b.correoCambios !== undefined ? { correoCambios: b.correoCambios } : {}),
      };
      guardarAjustesWhatsapp(siguiente);
      const visibles = (a: WhatsappAjustes) => ({
        'horas de silencio': `${a.silencio.desde} a ${a.silencio.hasta}`,
        'versión de la API': a.graphVersion,
        'respuestas con IA al día': a.topeIaDiario,
        'respuestas con IA al día por número': a.topeIaPorNumero,
        'acciones al día': a.topeAccionesDiario,
      });
      avisarSinSesion(req, 'Ajustes de WhatsApp cambiados', diferencias(visibles(actual), visibles(siguiente)));
      if (b.token !== undefined) guardarSecretoWhatsapp('token', b.token);
      if (b.appSecret !== undefined) guardarSecretoWhatsapp('appSecret', b.appSecret);
      asegurarVerifyToken();
      // Sin secretos en la auditoría: solo qué campos han cambiado.
      audit(req, 'whatsapp_ajustes', { type: 'whatsapp', id: 'ajustes', detail: Object.keys(b).join(', ') });
      const variables = aplicarVariablesBot();
      return { ajustes: vistaAjustes(), variables };
    });

    // Solo lee en Meta y no devuelve ningún secreto.
    admin.get('/api/whatsapp/meta', async () => ({ puntos: await comprobarMeta(urlWebhook(leerAjustesWhatsapp().serviceId)) }));

    admin.post('/api/whatsapp/meta/preparar', { preHandler: requireSession }, async (req) => {
      const r = await prepararMeta(urlWebhook(leerAjustesWhatsapp().serviceId));
      audit(req, 'whatsapp_meta_preparado', { type: 'whatsapp', id: 'meta', detail: r.hechos.join(', ') || 'sin cambios' });
      return r;
    });

    // El PIN de la verificación en dos pasos va a Meta: ni se guarda ni se anota.
    admin.post('/api/whatsapp/meta/registrar', { preHandler: requireSession }, async (req) => {
      const b = parse(z.object({ pin: z.string().regex(/^\d{6}$/, 'El PIN debe tener 6 cifras.') }).strict(), req.body);
      const r = await registrarNumero(b.pin, urlWebhook(leerAjustesWhatsapp().serviceId));
      audit(req, 'whatsapp_meta_registro', { type: 'whatsapp', id: 'meta', detail: r.registrado ? 'registrado' : 'sin registrar' });
      return r;
    });

    // La vuelta atrás: el número deja de atender y puede volver a la aplicación del móvil.
    admin.post('/api/whatsapp/meta/retirar', { preHandler: requireSession }, async (req) => {
      const r = await retirarNumero(urlWebhook(leerAjustesWhatsapp().serviceId));
      audit(req, 'whatsapp_meta_retirada', { type: 'whatsapp', id: 'meta', detail: r.retirado ? 'retirado' : 'sin retirar' });
      return r;
    });

    admin.put('/api/whatsapp/pin', { preHandler: requireSession }, async (req) => {
      const b = parse(z.object({ pin: z.string().regex(/^\d{6,12}$/, 'El PIN debe tener entre 6 y 12 cifras.') }), req.body);
      guardarAjustesWhatsapp({ ...leerAjustesWhatsapp(), adminPinHash: hashPassword(b.pin) });
      // El PIN nuevo pide escribirlo otra vez en WhatsApp.
      negocioRun("DELETE FROM whatsapp_bloqueos WHERE tipo IN ('pin_vigente', 'pin') AND clave = 'admin'");
      audit(req, 'whatsapp_pin', { type: 'whatsapp', id: 'pin' });
      return { ok: true };
    });

    admin.post('/api/whatsapp/clave', { preHandler: requireSession }, async (req) => {
      const a = leerAjustesWhatsapp();
      if (!a.serviceId || !getService(a.serviceId)) {
        throw new WhatsappError(409, 'sin_servicio', 'Elige antes el servicio del bot: la clave se guarda directamente en sus variables.');
      }
      const secreto = generateWhatsappKey();
      const ahora = Date.now();
      // Una sola clave viva: la anterior deja de valer al emitir otra.
      negocioRun('UPDATE whatsapp_keys SET revoked_at = ? WHERE revoked_at IS NULL', ahora);
      const id = newId('wkey');
      negocioRun(
        `INSERT INTO whatsapp_keys (id, name, key_hash, prefix, created_at, created_by, expires_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        id,
        'Bot de WhatsApp',
        hashWhatsapp(secreto),
        secreto.slice(0, 12),
        ahora,
        currentUser(req)?.id ?? null,
        ahora + WHATSAPP_DIAS * DIA_MS,
      );
      const variables = aplicarVariablesBot(secreto);
      audit(req, 'whatsapp_key_created', { type: 'whatsapp_key', id, detail: variables.manuales.includes('SKYWAY_WHATSAPP_KEY') ? 'sin escribir: variable configurada manualmente' : 'escrita en el servicio' });
      // El secreto nunca sale de Skyway: va a las variables del servicio del bot.
      return { clave: vistaAjustes().clave, variables };
    });

    admin.delete('/api/whatsapp/clave', { preHandler: requireSession }, async (req) => {
      const n = negocioRun('UPDATE whatsapp_keys SET revoked_at = ? WHERE revoked_at IS NULL', Date.now());
      audit(req, 'whatsapp_key_revoked', { type: 'whatsapp_key', id: 'todas', detail: String(n) });
      return { ok: true, revocadas: n };
    });

    // Bandeja. Solo con la sesión de una persona: ningún
    // agente lee ni contesta mensajes de clientes (Ciberseguridad, 26-12-2026).
    const dePersona = {
      preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
        if (conToken(req)) return exigeSesion(reply, 'La bandeja de WhatsApp');
      },
    };
    admin.get('/api/whatsapp/conversaciones', dePersona, async (req) => {
      const q = parse(z.object({ estado: z.enum(['bot', 'persona', 'cerrada']).optional(), limite: z.coerce.number().int().min(1).max(200).optional() }), req.query);
      const pendientes = negocioGet<{ n: number }>(`SELECT COUNT(*) AS n FROM whatsapp_conversations WHERE ${ESPERA_PERSONA}`)!.n;
      const cifras = { pendientes, recuento: recuentoBandeja(), salidasSinConfirmar: salidasSinConfirmar() };
      // El panel de Nubimio solo enseña cifras: a su clave no le llega ningún nombre ni teléfono.
      if (req.gestion) return cifras;
      return { conversaciones: listarConversaciones(q), ...cifras };
    });

    admin.get('/api/whatsapp/conversaciones/:id', dePersona, async (req) => {
      const { id } = req.params as { id: string };
      const conv = getConversacion(id);
      if (!conv) throw new WhatsappError(404, 'no_encontrado', 'La conversación no existe.');
      return { conversacion: vistaConversacion(conv), mensajes: mensajesDe(conv.id) };
    });

    admin.post('/api/whatsapp/conversaciones/:id/responder', dePersona, async (req) => {
      const { id } = req.params as { id: string };
      const b = parse(z.object({ texto: z.string().trim().min(1, 'Escribe la respuesta.').max(3500) }), req.body);
      const conv = responderACliente(id, b.texto);
      audit(req, 'whatsapp_responder', { type: 'whatsapp_conversacion', id: conv.id });
      return { conversacion: vistaConversacion(conv) };
    });

    admin.post('/api/whatsapp/conversaciones/:id/cerrar', dePersona, async (req) => {
      const { id } = req.params as { id: string };
      cambiarEstado(id, 'resuelta');
      const conv = getConversacion(id)!;
      audit(req, 'whatsapp_cerrar', { type: 'whatsapp_conversacion', id: conv.id });
      return { conversacion: vistaConversacion(conv) };
    });

    // Cuenta: código y números vinculados, y su ficha común.
    admin.get('/api/workspaces/:id/whatsapp', async (req) => {
      const { id } = req.params as { id: string };
      const ws = getWorkspace(id);
      if (!ws) throw new WhatsappError(404, 'not_found', 'La cuenta no existe.');
      return { codigo: ws.client_code ?? '', numeros: numerosDeCuenta(ws.id).map(vistaNumero) };
    });

    admin.delete('/api/workspaces/:id/whatsapp/numeros/:numeroId', async (req) => {
      const { id, numeroId } = req.params as { id: string; numeroId: string };
      const n = quitarNumero(id, numeroId);
      if (!n) throw new WhatsappError(404, 'not_found', 'El número no está vinculado a esta cuenta.');
      audit(req, 'whatsapp_numero_quitado', { type: 'workspace', id, detail: vistaNumero(n).numero });
      return { ok: true };
    });

    admin.get('/api/workspaces/:id/ficha', async (req) => {
      const { id } = req.params as { id: string };
      const ficha = await fichaComun(id);
      if (!ficha) throw new WhatsappError(404, 'not_found', 'La cuenta no existe.');
      return ficha;
    });
  });
}
