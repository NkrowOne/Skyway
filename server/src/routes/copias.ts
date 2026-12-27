import fs from 'fs';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAdmin, requireAuth, requireSession } from '../auth';
import { rateLimit } from '../ratelimit';
import { PASSWORD_MAX } from '../passwordlinks';
import { verifyPasswordAsync } from '../util';
import { audit } from '../audit';
import {
  RE_EJECUCION,
  RE_BUZON,
  RE_DOCUMENTO,
  RE_PROYECTO,
  RE_WEB,
  abrirZipKit,
  avisarSegundaContrasena,
  cifrarParaHost,
  CifradoCopias,
  eliminarKit,
  escribirPeticion,
  hayFicheroKit,
  kitEnPreparacion,
  leerClavePublicaCopias,
  leerKitCopias,
  PeticionCopias,
  SituacionCopias,
  situacionCopias,
} from '../copiasexternas';
import { comprobarAccesoOperador, guardarRepositoriosAdicionales, repositoriosAdicionales, repositoriosSchema } from '../copiasrepositorios';
import { getProject, getService, getUser, listProjects } from '../db';

const MENSAJE_PROYECTO = 'El identificador del proyecto no es válido.';
const MENSAJE_BUZON = 'Indica la dirección completa del buzón, en minúsculas.';
const MENSAJE_WEB = 'Indica el identificador del servicio de la web (svc_…).';
const MENSAJE_DOCUMENTO = 'Indica la referencia del documento (DOC…).';
const MENSAJE_EJECUCION = 'La ejecución debe tener el formato AAAAMMDD-HHMMSS.';

/**
 * Cuerpo de una petición al host. Estricto: un campo que no aplica a la acción
 * (un alcance en una copia, un proyecto en un kit completo) se rechaza en vez
 * de ignorarse, para que nadie crea haber pedido algo que el host no hará.
 */
const peticionSchema = z.discriminatedUnion(
  'accion',
  [
    z.strictObject({ accion: z.literal('copia') }, { error: (issue) => issue.code === 'unrecognized_keys' ? 'Una copia no admite más datos que la acción.' : undefined }),
    z.strictObject({ accion: z.literal('comprobar') }, { error: (issue) => issue.code === 'unrecognized_keys' ? 'Una comprobación no admite más datos que la acción.' : undefined }),
    z.strictObject({
        accion: z.literal('ensayo'),
        proyecto: z
          .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : MENSAJE_PROYECTO) : undefined })
          .regex(RE_PROYECTO, MENSAJE_PROYECTO)
          .optional(),
        buzon: z
          .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : MENSAJE_BUZON) : undefined })
          .regex(RE_BUZON, MENSAJE_BUZON)
          .optional(),
        web: z
          .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : MENSAJE_WEB) : undefined })
          .regex(RE_WEB, MENSAJE_WEB)
          .optional(),
        documento: z
          .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : MENSAJE_DOCUMENTO) : undefined })
          .regex(RE_DOCUMENTO, MENSAJE_DOCUMENTO)
          .optional(),
        ejecucion: z
          .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : MENSAJE_EJECUCION) : undefined })
          .regex(RE_EJECUCION, MENSAJE_EJECUCION)
          .optional(),
      }, { error: (issue) => issue.code === 'unrecognized_keys' ? 'El ensayo solo admite el proyecto, el buzón, la web, el documento y la ejecución.' : undefined }),
    z.strictObject({
        accion: z.literal('kit'),
        alcance: z.enum(['todo', 'skyway', 'correo', 'proyecto'], {
          error: () => ({ message: 'Indica el alcance del kit: «todo», «skyway», «correo» o «proyecto».' }),
        }),
        proyecto: z
          .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : MENSAJE_PROYECTO) : undefined })
          .regex(RE_PROYECTO, MENSAJE_PROYECTO)
          .optional(),
        ejecucion: z
          .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : MENSAJE_EJECUCION) : undefined })
          .regex(RE_EJECUCION, MENSAJE_EJECUCION)
          .optional(),
      }, { error: (issue) => issue.code === 'unrecognized_keys' ? 'El kit solo admite el alcance, el proyecto y la ejecución.' : undefined }),
  ],
  { error: () => ({ message: 'Indica la acción: «copia», «comprobar», «ensayo» o «kit».' }) },
);

// ---------- configuración del destino y ajustes ----------

const RE_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const RE_ENDPOINT = /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;
const RE_REGION = /^[a-z0-9-]{1,40}$/;
const RE_RUTA = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const RE_HORA = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
/** Claves de acceso de un almacenamiento: caracteres imprimibles sin espacios (acaban en un fichero de configuración del host). */
const RE_CLAVE = /^[\x21-\x7e]+$/;
/** Caracteres de control: un salto de línea en un valor rompería la configuración que escribe el host. */
const RE_CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_TOKEN_DRIVE = 4096;

const bucketSchema = z
  .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica el bucket.' : 'El bucket no es válido.') : undefined })
  .regex(RE_BUCKET, 'El bucket debe tener entre 3 y 63 caracteres: minúsculas, números, puntos y guiones.');

const rutaSchema = (que: string) =>
  z
    .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : `${que} no es válida.`) : undefined })
    .max(200, `${que} admite como mucho 200 caracteres.`)
    .regex(RE_RUTA, `${que} solo admite letras, números, puntos, guiones y barras entre nombres.`)
    .refine((s) => !s.includes('..'), `${que} no puede contener «..».`);

/** Secreto de acceso: nunca se incluye su valor en un mensaje de error. */
const claveSchema = (que: string) =>
  z
    .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? `Indica ${que}.` : `${que} no es válida.`) : undefined })
    .min(1, `Indica ${que}.`)
    .max(300, `${que} admite como mucho 300 caracteres.`)
    .regex(RE_CLAVE, `${que} solo admite caracteres imprimibles, sin espacios.`);

const horaSchema = z
  .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : 'La hora debe tener el formato HH:MM.') : undefined })
  .regex(RE_HORA, 'La hora debe tener el formato HH:MM (de 00:00 a 23:59).');

const entero = (que: string, min: number, max: number) =>
  z
    .number({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? `Indica ${que}.` : `${que} debe ser un número.`) : undefined })
    .int(`${que} debe ser un número entero.`)
    .min(min, `${que} debe estar entre ${min} y ${max}.`)
    .max(max, `${que} debe estar entre ${min} y ${max}.`);

// Topes: ninguna copia pasa de unos 6 meses. Con la rotación del archivo de
// Drive (30 días), el plazo máximo de conservación queda en los 7 meses que
// fija Legal (RGPD art. 5.1.e; docs/COPIAS.md §8).
const retencionSchema = z.strictObject({
    diarias: entero('Las copias diarias', 1, 180),
    semanales: entero('Las copias semanales', 0, 26),
    mensuales: entero('Las copias mensuales', 0, 6),
  }, { error: (issue) => issue.code === 'unrecognized_keys' ? 'La retención solo admite «diarias», «semanales» y «mensuales».' : undefined });

const avisoUrlSchema = z
  .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : 'La URL del vigilante externo no es válida.') : undefined })
  .max(300, 'La URL del vigilante externo admite como mucho 300 caracteres.')
  .refine((s) => {
    if (!s.startsWith('https://') || /\s/.test(s) || RE_CONTROL.test(s)) return false;
    try {
      return new URL(s).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'La URL del vigilante externo debe empezar por https://.');

const contrasenaSchema = z
  .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : 'La contraseña de las copias no es válida.') : undefined })
  .min(16, 'La contraseña de las copias debe tener al menos 16 caracteres.')
  .max(128, 'La contraseña de las copias admite como mucho 128 caracteres.')
  .refine((s) => !RE_CONTROL.test(s), 'La contraseña de las copias no puede contener caracteres de control.');

/** El JSON que imprime `rclone authorize`: un objeto con el token de acceso o el de renovación. */
const tokenDriveSchema = z
  .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Pega el token de Google Drive.' : 'El token de Google Drive no es válido.') : undefined })
  .min(1, 'Pega el token de Google Drive.')
  .refine((s) => Buffer.byteLength(s, 'utf8') <= MAX_TOKEN_DRIVE, 'El token de Google Drive admite como mucho 4 KB.')
  .refine((s) => {
    try {
      const t: unknown = JSON.parse(s);
      if (!t || typeof t !== 'object' || Array.isArray(t)) return false;
      const { access_token: acceso, refresh_token: renovacion } = t as Record<string, unknown>;
      return (typeof acceso === 'string' && acceso.length > 0) || (typeof renovacion === 'string' && renovacion.length > 0);
    } catch {
      return false;
    }
  }, 'El token de Google Drive debe ser el JSON que muestra «rclone authorize», con «access_token» o «refresh_token».');

const comunes = {
  hora: horaSchema.optional(),
  retencion: retencionSchema.optional(),
  avisoUrl: avisoUrlSchema.optional(),
  contrasena: contrasenaSchema.optional(),
};

const MENSAJE_CAMPOS = 'La configuración contiene campos que no corresponden a este destino.';

const configuracionSchema = z.discriminatedUnion(
  'proveedor',
  [
    z.strictObject({
        proveedor: z.literal('backblaze'),
        bucket: bucketSchema.optional(),
        prefijo: rutaSchema('La carpeta del bucket').optional(),
        claveId: claveSchema('el identificador de la clave (keyID)'),
        claveSecreta: claveSchema('la clave (applicationKey)'),
        ...comunes,
      }, { error: (issue) => issue.code === 'unrecognized_keys' ? MENSAJE_CAMPOS : undefined }),
    z.strictObject({
        proveedor: z.literal('otro'),
        endpoint: z
          .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica el endpoint del almacenamiento.' : 'El endpoint no es válido.') : undefined })
          .regex(RE_ENDPOINT, 'El endpoint debe ser una dirección http:// o https:// sin ruta, por ejemplo https://s3.eu-central-1.example.com.'),
        region: z
          .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : 'La región no es válida.') : undefined })
          .regex(RE_REGION, 'La región solo admite minúsculas, números y guiones (hasta 40 caracteres).')
          .optional(),
        bucket: bucketSchema,
        prefijo: rutaSchema('La carpeta del bucket').optional(),
        claveId: claveSchema('el identificador de la clave de acceso'),
        claveSecreta: claveSchema('la clave secreta'),
        ...comunes,
      }, { error: (issue) => issue.code === 'unrecognized_keys' ? MENSAJE_CAMPOS : undefined }),
    z.strictObject({
        proveedor: z.literal('drive'),
        carpeta: rutaSchema('La carpeta de Google Drive').optional(),
        driveToken: tokenDriveSchema,
        driveClienteId: claveSchema('el ID de cliente de Google').optional(),
        driveClienteSecreto: claveSchema('el secreto de cliente de Google').optional(),
        ...comunes,
      }, { error: (issue) => issue.code === 'unrecognized_keys' ? MENSAJE_CAMPOS : undefined }),
  ],
  { error: () => ({ message: 'Indica el destino: «backblaze», «otro» o «drive».' }) },
);

const ajustesSchema = z.strictObject({
    hora: horaSchema.optional(),
    retencion: retencionSchema.optional(),
    avisoUrl: avisoUrlSchema.optional(),
    quitarAviso: z.literal(true, { error: () => ({ message: '«quitarAviso» solo admite el valor true.' }) }).optional(),
    borradoCorreo: z.boolean({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : '«borradoCorreo» solo admite true o false.') : undefined }).optional(),
  }, { error: (issue) => issue.code === 'unrecognized_keys' ? 'Los ajustes solo admiten la hora, la retención, el vigilante externo y el borrado del correo eliminado.' : undefined })
  .refine((d) => !(d.avisoUrl !== undefined && d.quitarAviso), 'Indica una URL del vigilante externo o retíralo, no las dos cosas.')
  .refine(
    (d) => d.hora !== undefined || d.retencion !== undefined || d.avisoUrl !== undefined || d.quitarAviso || d.borradoCorreo !== undefined,
    'Indica al menos un ajuste que cambiar.',
  );

const actualSchema = z
  .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica la contraseña de tu cuenta.' : 'La contraseña de tu cuenta no es válida.') : undefined })
  .min(1, 'Indica la contraseña de tu cuenta.')
  .max(PASSWORD_MAX, 'La contraseña de tu cuenta no es válida.');

/** La que añade o sustituye: con su etiqueta, para saber cuál es sin guardar la contraseña. */
const segundaNueva = {
  contrasena: z
    .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica la segunda contraseña.' : 'La segunda contraseña no es válida.') : undefined })
    // Quien consiga el fichero de la clave puede probar contraseñas sin límite (Ciberseguridad).
    .min(20, 'La segunda contraseña debe tener al menos 20 caracteres.')
    .max(128, 'La segunda contraseña admite como mucho 128 caracteres.')
    .refine((s) => !RE_CONTROL.test(s), 'La segunda contraseña no puede contener caracteres de control.')
    // restic quita los espacios de los extremos: no sería la que se ha guardado.
    .refine((s) => s === s.trim(), 'La segunda contraseña no puede empezar ni terminar con un espacio.'),
  etiqueta: z
    .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica una etiqueta.' : 'La etiqueta no es válida.') : undefined })
    .trim()
    .min(1, 'Indica una etiqueta.')
    .max(60, 'La etiqueta admite como mucho 60 caracteres.')
    .refine((s) => !RE_CONTROL.test(s), 'La etiqueta no puede contener caracteres de control.'),
  actual: actualSchema,
};
const MENSAJE_SEGUNDA = 'La petición contiene campos que no corresponden a esta operación.';
const segundaSchema = z.discriminatedUnion(
  'operacion',
  [
    z.strictObject({ operacion: z.literal('anadir'), ...segundaNueva }, { error: (issue) => issue.code === 'unrecognized_keys' ? MENSAJE_SEGUNDA : undefined }),
    z.strictObject({ operacion: z.literal('cambiar'), ...segundaNueva }, { error: (issue) => issue.code === 'unrecognized_keys' ? MENSAJE_SEGUNDA : undefined }),
    z.strictObject({ operacion: z.literal('quitar'), actual: actualSchema }, { error: (issue) => issue.code === 'unrecognized_keys' ? MENSAJE_SEGUNDA : undefined }),
  ],
  { error: () => ({ message: 'Indica la operación: «anadir», «cambiar» o «quitar».' }) },
);

/** Como los códigos de recuperación: pide la contraseña de la cuenta, y nadie la adivina a base de intentos. */
const limiteSegunda = rateLimit({ max: 10, windowMs: 15 * 60_000, code: 'rate_limited' });

/** Mensajes de validación: los de zod nunca incluyen aquí el valor recibido de un secreto. */
function mensajeValidacion(error: z.ZodError): string {
  return [...new Set(error.issues.map((i) => i.message))].join(' ');
}

const MENSAJE_SIN_RECEPTOR =
  'El servidor todavía no puede recibir la configuración de las copias. Se prepara automáticamente con la próxima ' +
  'actualización de Skyway, o una sola vez con «sudo skyway copias preparar» en el servidor.';

/** Motivo por el que el host no admite otra petición ahora mismo. */
function mensajeOcupada(situacion: SituacionCopias): string {
  const accion = situacion.estado?.enCurso?.accion;
  return situacion.peticionesPendientes > 0
    ? 'Ya hay una petición pendiente. Espera a que el servidor la atienda.'
    : situacion.enCurso
      ? `Hay ${(accion && ACCION_EN_CURSO[accion]) || 'una operación'} en curso. Espera a que termine.`
      : 'Se está preparando un kit. Espera a que termine.';
}

const ACCION_EN_CURSO: Record<string, string> = {
  copia: 'una copia',
  comprobar: 'una comprobación',
  ensayo: 'un ensayo de restauración',
  kit: 'la preparación de un kit',
  restaurar: 'una restauración',
  mantenimiento: 'un mantenimiento',
  configurar: 'una configuración del destino',
  ajustes: 'un cambio de ajustes',
};

/**
 * Deja al host una copia, una comprobación, un ensayo o un kit, lo pida un
 * administrador o la clave de los agentes (`routes/agentes.ts`), que solo pide las
 * tres primeras. `solicitadoPor` queda en el fichero que lee el host.
 */
export function pedirCopias(
  req: FastifyRequest,
  reply: FastifyReply,
  peticion: Extract<PeticionCopias, { accion: 'copia' | 'comprobar' | 'ensayo' | 'kit' }>,
  solicitadoPor: string,
) {
  // De aquí a escribir la petición no hay ningún `await`: dos peticiones
  // simultáneas no pueden pasar las dos la comprobación de «ocupadas».
  const situacion = situacionCopias();
  if (!situacion.instalada) {
    return reply.code(409).send({
      error: 'Las copias externas no están configuradas. Configura el destino en Ajustes → Copias externas.',
      code: 'copias_no_instaladas',
    });
  }
  if (situacion.estado?.programacion?.activa === false) {
    // Sin activar, el host no atiende las peticiones: se quedarían pendientes sin más.
    return reply.code(409).send({
      error:
        'Las copias externas están desactivadas y el servidor no atiende las peticiones del panel. ' +
        'Ejecuta «sudo skyway copias activar» en el servidor.',
      code: 'copias_desactivadas',
    });
  }
  if (situacion.ocupada) {
    return reply.code(409).send({ error: mensajeOcupada(situacion), code: 'copias_ocupadas' });
  }

  let escrita: ReturnType<typeof escribirPeticion>;
  try {
    escrita = escribirPeticion(peticion, solicitadoPor);
  } catch (err) {
    req.log.error({ err }, 'No se ha podido escribir la petición de copias externas');
    return reply.code(500).send({
      error: 'No se ha podido registrar la petición en la carpeta de copias del servidor.',
      code: 'peticion_no_registrada',
    });
  }
  const detalle = [
    `${escrita.id}: ${peticion.accion}`,
    peticion.accion === 'kit' ? peticion.alcance : null,
    peticion.accion === 'kit' && peticion.proyecto ? peticion.proyecto : null,
    peticion.accion === 'kit' && peticion.ejecucion ? `ejecución ${peticion.ejecucion}` : null,
    ...(peticion.accion === 'ensayo' ? [peticion.proyecto, peticion.buzon, peticion.web, peticion.documento, peticion.ejecucion] : []),
  ]
    .filter(Boolean)
    .join(' · ');
  audit(req, 'copias_externas_peticion', { type: 'system', id: 'copias-externas', detail: detalle });
  reply.code(202);
  return { ok: true, peticion: { id: escrita.id, ...escrita.contenido } };
}

/**
 * Ajustes → Copias externas. El panel lee lo que escribe el host en
 * `<DATA_DIR>/copias/` y le deja peticiones; nunca ejecuta nada en el
 * servidor (ver `copiasexternas.ts`). Todo es del administrador; descargar el
 * kit exige además sesión de navegador, como la copia del panel: lleva cifrados
 * los datos de todo el servidor.
 */
export async function copiasExternasRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (secured) => {
    secured.addHook('preHandler', requireAuth);

    secured.get('/api/system/copias-externas', { preHandler: requireAdmin }, async () => {
      const situacion = situacionCopias();
      // Un kit por proyecto solo se puede pedir de un proyecto que siga en el panel.
      const enPanel = new Set(listProjects().map((p) => p.id));
      return {
        ...situacion,
        ejecuciones:
          situacion.ejecuciones?.map((e) => ({
            ...e,
            proyectos: e.proyectos.map((p) => ({ ...p, enPanel: enPanel.has(p.id) })),
          })) ?? null,
        repositorios: repositoriosAdicionales(),
      };
    });

    /**
     * Deja una petición al host (copia, comprobación, ensayo o kit). Una a la vez: con
     * otra pendiente o una operación en marcha se rechaza, en vez de acumular
     * trabajo que el host haría después en cadena.
     */
    secured.post('/api/system/copias-externas/peticiones', { preHandler: requireAdmin }, async (req, reply) => {
      const parsed = peticionSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const error = parsed.error.issues.map((i) => i.message).join(' ');
        return reply.code(400).send({ error, code: 'peticion_no_valida' });
      }
      const body = parsed.data;
      let peticion: Parameters<typeof pedirCopias>[2];
      if (body.accion === 'kit') {
        if (body.alcance === 'proyecto' && !body.proyecto) {
          return reply.code(400).send({ error: 'Indica el proyecto del kit.', code: 'peticion_no_valida' });
        }
        if (body.alcance !== 'proyecto' && body.proyecto) {
          return reply
            .code(400)
            .send({ error: 'El proyecto solo se indica con el alcance «proyecto».', code: 'peticion_no_valida' });
        }
        if (body.proyecto && !getProject(body.proyecto)) {
          return reply.code(404).send({ error: 'El proyecto no existe en el panel.', code: 'proyecto_no_encontrado' });
        }
        peticion = { accion: 'kit', alcance: body.alcance, proyecto: body.proyecto, ejecucion: body.ejecucion };
      } else if (body.accion === 'ensayo') {
        if (!body.proyecto && !body.buzon && !body.web && !body.documento) {
          return reply
            .code(400)
            .send({ error: 'Indica el proyecto, el buzón, la web o el documento del ensayo.', code: 'peticion_no_valida' });
        }
        if (body.proyecto && !getProject(body.proyecto)) {
          return reply.code(404).send({ error: 'El proyecto no existe en el panel.', code: 'proyecto_no_encontrado' });
        }
        if (body.web && getService(body.web)?.type !== 'git') {
          return reply.code(404).send({ error: 'No hay ninguna web de repositorio con ese identificador en el panel.', code: 'web_no_encontrada' });
        }
        peticion = { accion: 'ensayo', proyecto: body.proyecto, buzon: body.buzon, web: body.web, documento: body.documento, ejecucion: body.ejecucion };
      } else {
        peticion = { accion: body.accion };
      }

      return pedirCopias(req, reply, peticion, currentUser(req)?.email ?? 'desconocido');
    });

    /**
     * Configura el destino de las copias (Google Drive, Backblaze B2 u otro
     * almacenamiento S3) y la contraseña. Las claves se introducen solo aquí:
     * se cifran al momento con la clave pública del host y no se guardan en
     * claro en ningún sitio (ni en disco, ni en la base, ni en el registro, ni
     * en la auditoría) ni se devuelven. Exige sesión de navegador: quien cambia
     * a dónde van las copias de todo el servidor no puede ser un token.
     */
    secured.post(
      '/api/system/copias-externas/configuracion',
      { preHandler: [requireAdmin, requireSession] },
      async (req, reply) => {
        const parsed = configuracionSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return reply.code(400).send({ error: mensajeValidacion(parsed.error), code: 'peticion_no_valida' });
        }
        const body = parsed.data;
        // Cliente propio obligatorio: el compartido de rclone deja de funcionar
        // y, con drive.file, las copias solo las ve el cliente que las creó.
        if (body.proveedor === 'drive' && (body.driveClienteId === undefined || body.driveClienteSecreto === undefined)) {
          return reply.code(400).send({
            error: 'Indica el ID y el secreto del cliente de Google propio (docs/COPIAS.md §1.6).',
            code: 'peticion_no_valida',
          });
        }

        // De aquí a escribir la petición no hay ningún `await` (ver /peticiones).
        const situacion = situacionCopias();
        const guardada = situacion.estado?.contrasenaGuardada === true;
        if (guardada && body.contrasena !== undefined) {
          return reply.code(400).send({
            error:
              'Las copias ya tienen una contraseña y se mantiene la existente: cambiarla dejaría ilegibles las copias ' +
              'que ya están guardadas. Envía la configuración sin contraseña.',
            code: 'contrasena_guardada',
          });
        }
        if (!guardada && body.contrasena === undefined) {
          return reply.code(400).send({
            error: 'Indica la contraseña de las copias (entre 16 y 128 caracteres).',
            code: 'contrasena_obligatoria',
          });
        }
        const clave = leerClavePublicaCopias();
        if (!clave) return reply.code(409).send({ error: MENSAJE_SIN_RECEPTOR, code: 'copias_no_preparadas' });
        if (situacion.ocupada) {
          return reply.code(409).send({ error: mensajeOcupada(situacion), code: 'copias_ocupadas' });
        }

        const secretos: CifradoCopias = {};
        const anadir = (nombre: keyof CifradoCopias, valor: string | undefined) => {
          if (valor !== undefined) secretos[nombre] = cifrarParaHost(clave, valor);
        };
        let peticion: Extract<PeticionCopias, { accion: 'configurar' }>;
        if (body.proveedor === 'drive') {
          anadir('driveToken', body.driveToken);
          anadir('driveClienteId', body.driveClienteId);
          anadir('driveClienteSecreto', body.driveClienteSecreto);
          peticion = { accion: 'configurar', proveedor: 'drive', prefijo: body.carpeta, cifrado: secretos };
        } else {
          anadir('claveId', body.claveId);
          anadir('claveSecreta', body.claveSecreta);
          peticion =
            body.proveedor === 'otro'
              ? {
                  accion: 'configurar',
                  proveedor: 'otro',
                  endpoint: body.endpoint,
                  region: body.region,
                  bucket: body.bucket,
                  prefijo: body.prefijo,
                  cifrado: secretos,
                }
              : { accion: 'configurar', proveedor: 'backblaze', bucket: body.bucket, prefijo: body.prefijo, cifrado: secretos };
        }
        anadir('contrasena', body.contrasena);
        anadir('avisoUrl', body.avisoUrl);
        peticion.hora = body.hora;
        peticion.retencion = body.retencion;

        const user = currentUser(req);
        let escrita: ReturnType<typeof escribirPeticion>;
        try {
          escrita = escribirPeticion(peticion, user?.email ?? 'desconocido');
        } catch (err) {
          // Sin el error completo en el registro: no lleva secretos, pero tampoco hace falta.
          req.log.error({ err: (err as Error).message }, 'No se ha podido escribir la configuración de copias externas');
          return reply.code(500).send({
            error: 'No se ha podido registrar la configuración en la carpeta de copias del servidor.',
            code: 'peticion_no_registrada',
          });
        }
        const destino = peticion.proveedor === 'drive' ? 'Google Drive' : peticion.proveedor === 'otro' ? 'S3 compatible' : 'Backblaze B2';
        const detalle = [
          `${escrita.id}: configurar`,
          destino,
          peticion.bucket ? `bucket ${peticion.bucket}` : null,
          peticion.prefijo ? `${peticion.proveedor === 'drive' ? 'carpeta' : 'prefijo'} ${peticion.prefijo}` : null,
        ]
          .filter(Boolean)
          .join(' · ');
        audit(req, 'copias_externas_configuracion', { type: 'system', id: 'copias-externas', detail: detalle });
        reply.code(202);
        return { ok: true, peticion: { id: escrita.id, accion: 'configurar', proveedor: peticion.proveedor } };
      },
    );

    /**
     * Cambia los ajustes de unas copias ya configuradas: hora, retención y
     * vigilante externo. La URL del vigilante es secreta (quien la tenga puede
     * marcar las copias como correctas) y viaja cifrada como las claves.
     */
    secured.post('/api/system/copias-externas/ajustes', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
      const parsed = ajustesSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: mensajeValidacion(parsed.error), code: 'peticion_no_valida' });
      }
      const body = parsed.data;

      const situacion = situacionCopias();
      if (!situacion.instalada) {
        return reply.code(409).send({
          error: 'Las copias externas no están configuradas. Configura primero el destino.',
          code: 'copias_no_instaladas',
        });
      }
      const clave = leerClavePublicaCopias();
      if (!clave) return reply.code(409).send({ error: MENSAJE_SIN_RECEPTOR, code: 'copias_no_preparadas' });
      if (situacion.ocupada) {
        return reply.code(409).send({ error: mensajeOcupada(situacion), code: 'copias_ocupadas' });
      }

      const peticion: Extract<PeticionCopias, { accion: 'ajustes' }> = {
        accion: 'ajustes',
        hora: body.hora,
        retencion: body.retencion,
        quitarAviso: body.quitarAviso,
        borradoCorreo: body.borradoCorreo,
        cifrado: body.avisoUrl !== undefined ? { avisoUrl: cifrarParaHost(clave, body.avisoUrl) } : {},
      };
      const user = currentUser(req);
      let escrita: ReturnType<typeof escribirPeticion>;
      try {
        escrita = escribirPeticion(peticion, user?.email ?? 'desconocido');
      } catch (err) {
        req.log.error({ err: (err as Error).message }, 'No se ha podido escribir los ajustes de copias externas');
        return reply.code(500).send({
          error: 'No se ha podido registrar el cambio en la carpeta de copias del servidor.',
          code: 'peticion_no_registrada',
        });
      }
      const detalle = [
        `${escrita.id}: ajustes`,
        body.hora ? `hora ${body.hora}` : null,
        body.retencion ? `retención ${body.retencion.diarias}/${body.retencion.semanales}/${body.retencion.mensuales}` : null,
        body.avisoUrl !== undefined ? 'vigilante externo configurado' : null,
        body.quitarAviso ? 'vigilante externo retirado' : null,
        body.borradoCorreo === undefined ? null : `borrado completo del correo eliminado ${body.borradoCorreo ? 'activado' : 'desactivado'}`,
      ]
        .filter(Boolean)
        .join(' · ');
      audit(req, 'copias_externas_ajustes', { type: 'system', id: 'copias-externas', detail: detalle });
      reply.code(202);
      return { ok: true, peticion: { id: escrita.id, accion: 'ajustes' } };
    });

    /**
     * Añade, cambia o quita la segunda contraseña de las copias. Solo con la
     * sesión del navegador y la contraseña de la cuenta (condiciones de
     * Ciberseguridad): quien la añade puede leer todas las copias. Viaja cifrada
     * para el host, que no la guarda; cada petición se audita y se avisa.
     */
    secured.post(
      '/api/system/copias-externas/segunda-contrasena',
      { preHandler: [requireAdmin, requireSession, limiteSegunda] },
      async (req, reply) => {
        const parsed = segundaSchema.safeParse(req.body ?? {});
        if (!parsed.success) return reply.code(400).send({ error: mensajeValidacion(parsed.error), code: 'peticion_no_valida' });
        const body = parsed.data;
        const user = currentUser(req)!;
        if (!(await verifyPasswordAsync(body.actual, user.password_hash))) {
          audit(req, 'copias_externas_segunda_rechazada', { type: 'system', id: 'copias-externas', detail: 'contraseña de la cuenta incorrecta' });
          // Nunca 401: el panel lo toma por una sesión caducada y la cierra.
          return reply.code(400).send({ error: 'La contraseña de tu cuenta no es correcta.', code: 'invalid_password' });
        }
        // La cuenta pudo cambiar mientras se verificaba la contraseña.
        const vigente = getUser(user.id);
        if (!vigente || vigente.session_epoch !== user.session_epoch) return reply.code(401).send({ error: 'No autenticado' });

        // De aquí a escribir la petición no hay ningún `await` (ver /peticiones).
        const situacion = situacionCopias();
        if (!situacion.instalada) {
          return reply.code(409).send({
            error: 'Las copias externas no están configuradas. Configura primero el destino.',
            code: 'copias_no_instaladas',
          });
        }
        const segunda = situacion.estado?.segundaContrasena;
        if (!segunda) {
          return reply.code(409).send({
            error: 'El servidor todavía no admite una segunda contraseña. Actualiza Skyway y vuelve a intentarlo.',
            code: 'copias_no_preparadas',
          });
        }
        if (body.operacion === 'anadir' ? (segunda.otras ?? 0) > 0 : segunda.otras === 0) {
          return reply.code(409).send({
            error:
              body.operacion === 'anadir'
                ? 'Las copias ya tienen una segunda contraseña. Cámbiala o elimínala.'
                : 'Las copias no tienen una segunda contraseña.',
            code: 'segunda_contrasena',
          });
        }
        const clave = leerClavePublicaCopias();
        if (!clave) return reply.code(409).send({ error: MENSAJE_SIN_RECEPTOR, code: 'copias_no_preparadas' });
        if (situacion.ocupada) {
          return reply.code(409).send({ error: mensajeOcupada(situacion), code: 'copias_ocupadas' });
        }

        const etiqueta = body.operacion === 'quitar' ? null : body.etiqueta;
        const peticion: PeticionCopias =
          body.operacion === 'quitar'
            ? { accion: 'segunda-contrasena', operacion: 'quitar' }
            : {
                accion: 'segunda-contrasena',
                operacion: body.operacion,
                etiqueta: body.etiqueta,
                cifrado: { contrasena: cifrarParaHost(clave, body.contrasena) },
              };
        let escrita: ReturnType<typeof escribirPeticion>;
        try {
          escrita = escribirPeticion(peticion, user.email);
        } catch (err) {
          req.log.error({ err: (err as Error).message }, 'No se ha podido escribir la petición de la segunda contraseña de las copias');
          return reply.code(500).send({
            error: 'No se ha podido registrar el cambio en la carpeta de copias del servidor.',
            code: 'peticion_no_registrada',
          });
        }
        audit(req, 'copias_externas_segunda_contrasena', {
          type: 'system',
          id: 'copias-externas',
          detail: [`${escrita.id}: ${body.operacion === 'anadir' ? 'añadir' : body.operacion}`, etiqueta && `etiqueta «${etiqueta}»`]
            .filter(Boolean)
            .join(' · '),
        });
        avisarSegundaContrasena(body.operacion, user.email, etiqueta);
        reply.code(202);
        return { ok: true, peticion: { id: escrita.id, accion: 'segunda-contrasena', operacion: body.operacion } };
      },
    );

    /**
     * Repositorios que la copia diaria guarda además de los que se despliegan.
     * Exige sesión de navegador (condición de Ciberseguridad): decide qué código
     * de la empresa sale del servidor.
     */
    secured.put('/api/system/copias-externas/repositorios', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
      const parsed = z.object({ repositorios: repositoriosSchema }).strict().safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: mensajeValidacion(parsed.error), code: 'repositorios_no_validos' });
      const { repositorios } = parsed.data;
      const anteriores = repositoriosAdicionales();
      const tenia = new Set(anteriores.map((r) => r.toLowerCase()));
      // Solo los nuevos: con GitHub caído, uno que ya estaba no impide quitar otro.
      for (const r of repositorios.filter((x) => !tenia.has(x.toLowerCase()))) {
        const motivo = await comprobarAccesoOperador(r);
        if (motivo) return reply.code(400).send({ error: `${r}: ${motivo}`, code: 'repositorio_sin_acceso' });
      }
      guardarRepositoriosAdicionales(repositorios);
      const quedan = new Set(repositorios.map((r) => r.toLowerCase()));
      const detalle = [
        ...repositorios.filter((r) => !tenia.has(r.toLowerCase())).map((r) => `añadido ${r}`),
        ...anteriores.filter((r) => !quedan.has(r.toLowerCase())).map((r) => `quitado ${r}`),
      ].join(' · ');
      if (detalle) audit(req, 'copias_externas_repositorios', { type: 'system', id: 'copias-externas', detail: detalle });
      return { ok: true, repositorios };
    });

    /**
     * Descarga el kit. Exige sesión de navegador, como la copia del panel: el
     * kit lleva cifrados los datos de todo el servidor (bases de datos,
     * volúmenes, configuración), y un token de API —el de una automatización o
     * uno robado— no debe poder llevárselo.
     */
    secured.get('/api/system/copias-externas/kit', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
      const kit = leerKitCopias().valor;
      const zip = kit?.estado === 'listo' ? abrirZipKit(kit) : null;
      if (!zip) return reply.code(404).send({ error: 'No hay ningún kit preparado para descargar.', code: 'kit_no_disponible' });
      audit(req, 'copias_externas_kit_descargado', { type: 'system', id: 'copias-externas', detail: zip.fichero });
      reply.header('Content-Disposition', `attachment; filename="${zip.fichero}"`);
      reply.header('Content-Length', String(zip.tamano));
      reply.type('application/zip');
      return reply.send(fs.createReadStream('', { fd: zip.fd }));
    });

    /** Elimina el kit (zip y `kit.json`) sin esperar a que caduque. */
    secured.delete('/api/system/copias-externas/kit', { preHandler: requireAdmin }, async (req, reply) => {
      const lectura = leerKitCopias();
      if (!lectura.valor && !hayFicheroKit()) {
        return reply.code(404).send({ error: 'No hay ningún kit que eliminar.', code: 'kit_no_disponible' });
      }
      if (kitEnPreparacion(lectura)) {
        return reply
          .code(409)
          .send({ error: 'El kit se está preparando. Espera a que termine para eliminarlo.', code: 'kit_en_preparacion' });
      }
      let eliminado: ReturnType<typeof eliminarKit>;
      try {
        eliminado = eliminarKit(lectura.valor);
      } catch (err) {
        req.log.error({ err }, 'No se ha podido eliminar el kit de copias externas');
        return reply.code(500).send({ error: 'No se ha podido eliminar el kit.', code: 'kit_no_eliminado' });
      }
      audit(req, 'copias_externas_kit_eliminado', {
        type: 'system',
        id: 'copias-externas',
        detail: eliminado.fichero ?? 'kit.json',
      });
      return { ok: true };
    });
  });
}
