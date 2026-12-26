/**
 * Código de seguridad en lo delicado del Área de clientes (Eduardo y Ciberseguridad, 26-12-2026).
 *
 * Al Área se entra con un enlace de correo: quien tenga el buzón del cliente, tiene su cuenta. El
 * código va por el canal más seguro que haya:
 * - Con el móvil verificado, un SMS. El correo no se ofrece como alternativa, tampoco al llegar a
 *   un tope: sería quitar el candado. Solo si el SMS está apagado o LabsMobile falla.
 * - Sin él, un correo. Protege una sesión abierta en otro equipo, no de quien tenga el buzón.
 *
 * Un código acertado da un pase de 30 minutos, que la web guarda en la sesión de esa persona. Lo
 * que permite quedarse con la cuenta (contacto, tarjeta) gasta un pase recién obtenido cada vez.
 *
 * Toda escritura del Área lo exige salvo `SIN_CODIGO`: una ruta nueva nace protegida.
 * Apagado de fábrica (`AjustesSms.exigirCodigo`).
 */
import crypto from 'crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { hashApiToken, jwtSecret } from './auth';
import { brandName, canSendMail, notifyAdmin, saludoCorreo, sendBrandMail } from './brandmail';
import { listWorkspaceUsers, negocioGet, negocioRun, yaAvisado } from './db';
import { UserRow, WorkspaceRow } from './types';
import { MAX_INTENTOS, MINUTOS_CODIGO, MovilVerificado, SmsError, enviarSmsCodigo, leerAjustesSms, movilEspanol, movilVerificado, smsDisponible } from './verificacionmovil';

const MINUTO = 60_000;
const DIA = 24 * 60 * MINUTO;
export const MINUTOS_PASE = 30;
/** Un pase más antiguo no sirve para lo que pide un código cada vez. */
export const MINUTOS_PASE_RECIENTE = 10;
const ESPERA_MS = MINUTO;
/** Códigos erróneos al mismo móvil o correo en 24 horas, sumando todos los envíos. */
export const TOPE_FALLOS_DIA = 15;
const TOPE_CORREOS_HORA = 6;

/** `contrasena`: al restablecer la del panel. `tienda`: al restablecer la de su tienda (`accesotienda.ts`). */
export type Ambito = 'area' | 'panel' | 'contrasena' | 'tienda';

/** Para qué es el código: en el SMS, sin acentos (GSM-7), y en el correo. */
const PARA_QUE: Record<Ambito, [sms: string, correo: string]> = {
  area: ['confirmar que eres tu', 'confirmar que eres tú'],
  panel: ['acceder al panel', 'acceder al panel'],
  contrasena: ['cambiar tu contrasena del panel', 'cambiar tu contraseña del panel'],
  tienda: ['cambiar la contrasena de tu tienda', 'cambiar la contraseña de tu tienda'],
};
/** `acceso`: acaba de entrar con el enlace de su correo. `reserva`: al correo porque ha fallado el SMS. */
export type Canal = 'sms' | 'correo' | 'reserva' | 'acceso';

export const exigeCodigo = (): boolean => leerAjustesSms().exigirCodigo;

/**
 * El móvil que recibe los códigos de esa persona; `null` si le llegan por correo. Solo el que verificó
 * ella (Legal). Con `firmeDesde`, solo si se verificó antes de esa fecha.
 */
export function movilParaCodigos(ws: string, userId: string, firmeDesde = Infinity): MovilVerificado | null {
  if (!exigeCodigo() || !smsDisponible()) return null;
  const m = movilVerificado(ws);
  return m && m.user_id === userId && m.verificado_at <= firmeDesde ? m : null;
}

/** Sin sus cuatro últimas cifras: son lo que se pregunta a quien no puede entrar en su correo. */
export const movilTapado = (numero: string): string => `${numero.slice(2, 5)} ••• •••`;

export function correoTapado(correo: string): string {
  const [usuario, dominio] = correo.split('@');
  return `${usuario.slice(0, 2)}${'•'.repeat(Math.max(2, Math.min(6, usuario.length - 2)))}@${dominio ?? ''}`;
}

export interface CodigoEnviado {
  canal: Canal;
  /** Dónde ha llegado, a medias. */
  destino: string;
  caduca: number;
}

interface CodigoRow {
  id: number;
  canal: Canal;
  destino: string;
  hash: string;
  enviado_at: number;
}

const huella = (userId: string, ambito: Ambito, enviadoAt: number, codigo: string): string =>
  crypto.createHmac('sha256', jwtSecret()).update(`codigo-seguridad:v1:${userId}:${ambito}:${enviadoAt}:${codigo}`).digest('hex');

export const codigoNuevo = (): string => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

const fallos = (destino: string, ahora: number): number =>
  negocioGet<{ n: number }>('SELECT COALESCE(SUM(intentos - acertado), 0) AS n FROM codigos_seguridad WHERE destino = ? AND enviado_at > ?', destino, ahora - DIA)!.n;

function exigirSinBloqueo(destino: string, ahora: number): void {
  if (fallos(destino, ahora) >= TOPE_FALLOS_DIA) {
    throw new SmsError(429, 'codigo_bloqueado', 'Se han introducido demasiados códigos incorrectos. Inténtalo mañana o escríbenos.');
  }
}

/** Aviso a los propietarios de un cambio en cómo se protege la cuenta: si no han sido ellos, lo sabrán. */
export function avisarSeguridad(ws: WorkspaceRow, asunto: string, texto: string): void {
  for (const o of listWorkspaceUsers(ws.id).filter((u) => u.role === 'owner')) {
    void sendBrandMail({
      to: o.email,
      kind: 'access_seguridad',
      workspaceId: ws.id,
      label: 'Seguridad',
      preheader: 'Aviso de seguridad de tu cuenta.',
      subject: `${asunto} · ${brandName()}`,
      heading: asunto,
      paragraphs: [saludoCorreo(ws.name), texto, 'Si no has sido tú ni nadie de tu equipo, **responde a este correo cuanto antes**.'],
    }).catch(() => undefined);
  }
}

/** El SMS ha fallado y el código va al correo: se dice a la administración, una vez al día. */
export function avisarSmsCaido(motivo: string): void {
  const clave = `sms:caido:${new Date().toISOString().slice(0, 10)}`;
  if (yaAvisado(clave)) return;
  void notifyAdmin({
    subject: 'Los códigos por SMS no están saliendo',
    heading: 'Los códigos por SMS no están saliendo',
    paragraphs: [
      'LabsMobile no ha enviado un código de seguridad y se ha enviado al correo del cliente.',
      'Revisa el saldo y las claves en Área de clientes → General → Verificación del móvil.',
    ],
    details: [{ label: 'Motivo', value: motivo }],
    type: 'sms_no_sale',
    dedupeKey: clave,
  }).catch(() => undefined);
}

/**
 * Entrega un código por SMS si la persona tiene móvil para ello y, si no, por correo. Un tope del SMS
 * no pasa al correo: quien tuviera el buzón solo tendría que agotarlo.
 */
export async function entregarCodigo(
  ws: string,
  movil: MovilVerificado | null,
  sms: string,
  porCorreo: (reserva: boolean) => Promise<boolean>,
): Promise<'sms' | 'correo' | 'reserva'> {
  if (movil) {
    try {
      await enviarSmsCodigo(ws, movil.numero, sms);
      return 'sms';
    } catch (err) {
      if (!(err instanceof SmsError) || err.status < 500) throw err;
      avisarSmsCaido(err.message);
    }
  }
  if (!canSendMail()) throw new SmsError(503, 'codigo_no_disponible', 'No se puede enviar el código en este momento. Inténtalo más tarde.');
  if (!(await porCorreo(!!movil))) throw new SmsError(502, 'codigo_no_enviado', 'No se ha podido enviar el código. Inténtalo de nuevo en unos minutos.');
  return movil ? 'reserva' : 'correo';
}

/** Envía un código a la persona. Uno nuevo deja sin valor el anterior. */
export async function pedirCodigoSeguridad(user: UserRow, ws: WorkspaceRow, ambito: Ambito, ahora = Date.now()): Promise<CodigoEnviado> {
  const movil = movilParaCodigos(ws.id, user.id);
  const destino = movil?.numero ?? user.email;
  exigirSinBloqueo(destino, ahora);
  const ultimo = negocioGet<{ enviado_at: number }>('SELECT enviado_at FROM codigos_seguridad WHERE user_id = ? AND ambito = ? AND cerrado = 0 ORDER BY id DESC LIMIT 1', user.id, ambito);
  if (ultimo && ahora - ultimo.enviado_at < ESPERA_MS) throw new SmsError(429, 'codigo_espera', 'Acabamos de enviarte un código. Espera un minuto antes de solicitar otro.');
  const recientes = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM codigos_seguridad WHERE user_id = ? AND enviado_at > ?', user.id, ahora - 60 * MINUTO)!.n;
  if (recientes >= TOPE_CORREOS_HORA) throw new SmsError(429, 'codigo_tope', 'Has solicitado demasiados códigos. Inténtalo de nuevo más tarde.');

  const codigo = codigoNuevo();
  // Se anota antes de enviar: dos peticiones a la vez no se saltan la espera.
  negocioRun('UPDATE codigos_seguridad SET cerrado = 1 WHERE user_id = ? AND ambito = ?', user.id, ambito);
  negocioRun(
    'INSERT INTO codigos_seguridad (user_id, workspace_id, ambito, canal, destino, hash, enviado_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    user.id, ws.id, ambito, movil ? 'sms' : 'correo', destino, huella(user.id, ambito, ahora, codigo), ahora,
  );
  const { id } = negocioGet<{ id: number }>('SELECT MAX(id) AS id FROM codigos_seguridad WHERE user_id = ?', user.id)!;
  const [paraQueSms, paraQue] = PARA_QUE[ambito];
  try {
    const canal = await entregarCodigo(ws.id, movil, `${codigo} es tu codigo de Nubimio para ${paraQueSms}. Caduca en ${MINUTOS_CODIGO} minutos. No lo compartas con nadie.`, async (reserva) => {
      const correo = await sendBrandMail({
        to: user.email,
        kind: 'access_codigo',
        sinFirma: true,
        workspaceId: ws.id,
        // El código no va en el asunto: se vería en la pantalla bloqueada y queda en el registro de correo.
        subject: 'Tu código de seguridad',
        heading: 'Código de seguridad',
        label: 'Seguridad',
        preheader: `Es válido durante ${MINUTOS_CODIGO} minutos y solo se puede utilizar una vez.`,
        paragraphs: [
          ...(reserva ? ['No hemos podido enviarte un SMS, así que te lo enviamos por correo.'] : []),
          `Escribe este código para ${paraQue}:`,
        ],
        details: [{ label: 'Código', value: codigo }],
        footnote: `Es válido durante ${MINUTOS_CODIGO} minutos y solo se puede utilizar una vez. Si no lo has solicitado tú, no lo compartas y avísanos respondiendo a este correo.`,
      });
      return correo.ok;
    });
    if (canal === 'reserva') negocioRun("UPDATE codigos_seguridad SET canal = 'reserva', destino = ? WHERE id = ?", user.email, id);
    return { canal, destino: canal === 'sms' ? movilTapado(movil!.numero) : correoTapado(user.email), caduca: ahora + MINUTOS_CODIGO * MINUTO };
  } catch (err) {
    negocioRun('UPDATE codigos_seguridad SET cerrado = 1 WHERE id = ?', id);
    throw err;
  }
}

/** El código que se le acaba de enviar y aún puede escribir; `null` si toca enviar otro. */
export function codigoReciente(user: UserRow, ambito: Ambito, ahora = Date.now()): CodigoEnviado | null {
  const fila = negocioGet<CodigoRow>(
    'SELECT id, canal, destino, hash, enviado_at FROM codigos_seguridad WHERE user_id = ? AND ambito = ? AND cerrado = 0 AND intentos < ? AND enviado_at > ? ORDER BY id DESC LIMIT 1',
    user.id, ambito, MAX_INTENTOS, ahora - ESPERA_MS,
  );
  return fila ? { canal: fila.canal, destino: fila.canal === 'sms' ? movilTapado(fila.destino) : correoTapado(fila.destino), caduca: fila.enviado_at + MINUTOS_CODIGO * MINUTO } : null;
}

/**
 * El código que falta al restablecer una contraseña con el enlace del correo; `null` si basta el enlace.
 * Solo con el móvil verificado: otro código al mismo correo no demostraría nada más. Se envía con el
 * enlace ya abierto, así que nadie de fuera gasta un SMS ni sabe si una cuenta existe. Repetirlo antes
 * de un minuto no envía otro.
 */
export async function codigoParaContrasena(user: UserRow, ws: WorkspaceRow, ambito: 'contrasena' | 'tienda', ahora = Date.now()): Promise<CodigoEnviado | null> {
  if (!movilParaCodigos(ws.id, user.id)) return null;
  return codigoReciente(user, ambito, ahora) ?? pedirCodigoSeguridad(user, ws, ambito, ahora);
}

/** Comprueba el código y devuelve por dónde llegó. El intento se gasta antes de comparar. */
export function comprobarCodigoSeguridad(user: UserRow, ambito: Ambito, codigo: string, ahora = Date.now()): Canal {
  const fila = negocioGet<CodigoRow>(
    'SELECT id, canal, destino, hash, enviado_at FROM codigos_seguridad WHERE user_id = ? AND ambito = ? AND cerrado = 0 ORDER BY id DESC LIMIT 1',
    user.id, ambito,
  );
  if (fila) exigirSinBloqueo(fila.destino, ahora);
  const gastado =
    fila && negocioRun('UPDATE codigos_seguridad SET intentos = intentos + 1 WHERE id = ? AND cerrado = 0 AND intentos < ? AND enviado_at > ?', fila.id, MAX_INTENTOS, ahora - MINUTOS_CODIGO * MINUTO);
  if (!fila || gastado !== 1) throw new SmsError(409, 'codigo_caducado', 'El código ha caducado. Solicita uno nuevo.');
  const dado = Buffer.from(huella(user.id, ambito, fila.enviado_at, codigo));
  const bien = crypto.timingSafeEqual(dado, Buffer.from(fila.hash));
  // Un solo uso, también con dos peticiones a la vez.
  if (!bien || negocioRun('UPDATE codigos_seguridad SET cerrado = 1, acertado = 1 WHERE id = ? AND cerrado = 0', fila.id) !== 1) {
    throw new SmsError(400, 'codigo_incorrecto', 'El código no es correcto.');
  }
  return fila.canal;
}

// ---------------------------------------------------------------------------
// El pase
// ---------------------------------------------------------------------------

export interface Pase {
  pase: string;
  caduca: number;
}

export function crearPase(user: UserRow, ws: WorkspaceRow, canal: Canal, ahora = Date.now()): Pase {
  const pase = crypto.randomBytes(32).toString('base64url');
  negocioRun(
    'INSERT INTO pases_seguridad (hash, user_id, workspace_id, epoch, canal, creado_at) VALUES (?, ?, ?, ?, ?, ?)',
    hashApiToken(pase), user.id, ws.id, user.session_epoch, canal, ahora,
  );
  return { pase, caduca: ahora + MINUTOS_PASE * MINUTO };
}

/** Lo caducado no se guarda; los códigos, un día más, porque cuentan para los topes. */
export function borrarCodigosViejos(ahora = Date.now()): void {
  negocioRun('DELETE FROM pases_seguridad WHERE creado_at < ?', ahora - MINUTOS_PASE * MINUTO);
  negocioRun('DELETE FROM codigos_seguridad WHERE enviado_at < ?', ahora - 2 * DIA);
}

export const borrarPases = (ws: string): void => {
  negocioRun('DELETE FROM pases_seguridad WHERE workspace_id = ?', ws);
};

/** Con el móvil verificado, un pase del correo no basta, salvo que haya fallado el SMS. */
const canalValido = (canal: Canal, ws: string, userId: string): boolean => canal === 'sms' || canal === 'reserva' || !movilParaCodigos(ws, userId);

/** ¿Vale el pase? Con `cadaVez`, además lo gasta: hay que devolverlo si la petición no llega a hacer nada. */
export function usarPase(pase: string, user: UserRow, ws: WorkspaceRow, cadaVez: boolean, ahora = Date.now()): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(pase)) return false;
  const hash = hashApiToken(pase);
  const fila = negocioGet<{ canal: Canal }>(
    'SELECT canal FROM pases_seguridad WHERE hash = ? AND user_id = ? AND workspace_id = ? AND epoch = ? AND creado_at > ?',
    hash, user.id, ws.id, user.session_epoch, ahora - (cadaVez ? MINUTOS_PASE_RECIENTE : MINUTOS_PASE) * MINUTO,
  );
  if (!fila || !canalValido(fila.canal, ws.id, user.id)) return false;
  return !cadaVez || negocioRun('UPDATE pases_seguridad SET usado = 1 WHERE hash = ? AND usado = 0', hash) === 1;
}

const devolverPase = (pase: string): void => {
  negocioRun('UPDATE pases_seguridad SET usado = 0 WHERE hash = ?', hashApiToken(pase));
};

// ---------------------------------------------------------------------------
// Qué lo exige
// ---------------------------------------------------------------------------

const CUENTA = '/api/portal/accounts/:ws';

/**
 * Las únicas escrituras del Área que no piden código. Cada una, por algo de esta lista: es el propio
 * código, paga una factura, quita un acceso (cerrar una puerta nunca espera), lleva su propio código
 * o la revisa una persona, o no da acceso, no cuesta dinero y no se lleva datos.
 */
export const SIN_CODIGO: ReadonlySet<string> = new Set([
  `POST ${CUENTA}/seguridad/codigo`,
  `POST ${CUENTA}/seguridad/comprobar`,
  `POST ${CUENTA}/movil/comprobar`,
  // Pagar.
  `POST ${CUENTA}/invoices/:id/transfer-notice`,
  `POST ${CUENTA}/invoices/:id/stripe-link`,
  // Quitar un acceso.
  `DELETE ${CUENTA}/claves-alojamiento/:id`,
  `DELETE ${CUENTA}/ai/keys/:keyId`,
  `DELETE ${CUENTA}/whatsapp/numeros/:id`,
  // La firma lleva su propio código y lo firmado fuera lo revisa una persona.
  `POST ${CUENTA}/documentos/:doc/codigo`,
  `POST ${CUENTA}/documentos/:doc/firmar`,
  `POST ${CUENTA}/documentos/:doc/rechazar`,
  `POST ${CUENTA}/documentos/:doc/firmado`,
  // El código de traslado no se retiene (Legal) y solo se envía al titular del dominio.
  `POST ${CUENTA}/dominios/:id/codigo-traslado`,
  `POST ${CUENTA}/traslados/preparar`,
  `DELETE ${CUENTA}/traslados/preparar`,
  `POST ${CUENTA}/traslados`,
  `PUT ${CUENTA}/offers`,
  `POST ${CUENTA}/legal/accept`,
  `POST ${CUENTA}/servicios/:id/reiniciar`,
  `POST ${CUENTA}/encargos/:id/conformidad`,
  `DELETE ${CUENTA}/contenidos/:contenido`,
  `PUT ${CUENTA}/reviews/:id`,
  `DELETE ${CUENTA}/reviews/:id`,
]);

/** Lecturas que se llevan todos los datos de la cuenta. */
export const LECTURAS_CON_CODIGO: ReadonlySet<string> = new Set([`GET ${CUENTA}/exportaciones/:exp/descarga`]);

const CADA_VEZ: ReadonlySet<string> = new Set([`POST ${CUENTA}/tarjeta/enlace`, `DELETE ${CUENTA}/tarjeta`]);

type Exigencia = 'no' | 'si' | 'cada_vez';

function exigencia(req: FastifyRequest, ws: WorkspaceRow): Exigencia {
  const ruta = `${req.method} ${req.routeOptions.url ?? ''}`;
  if (req.method === 'GET' || req.method === 'HEAD') return LECTURAS_CON_CODIGO.has(ruta) ? 'si' : 'no';
  if (SIN_CODIGO.has(ruta)) return 'no';
  if (CADA_VEZ.has(ruta)) return 'cada_vez';
  if (ruta === `PATCH ${CUENTA}/profile`) return cambiaContacto(req.body, ws) ? 'cada_vez' : 'si';
  return 'si';
}

/** Sustituir el correo de facturación o el móvil es el primer paso para quedarse con la cuenta; rellenarlos la primera vez, no. */
function cambiaContacto(cuerpo: unknown, ws: WorkspaceRow): boolean {
  const b = (cuerpo ?? {}) as { billingEmail?: unknown; contactPhone?: unknown };
  const texto = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const telefono = (v: unknown): string => movilEspanol(texto(v)) ?? texto(v).replace(/\s/g, '');
  const correoDe = texto(ws.billing_email).toLowerCase();
  const telefonoDe = telefono((ws as { contact_phone?: string | null }).contact_phone);
  return (
    (b.billingEmail !== undefined && !!correoDe && texto(b.billingEmail).toLowerCase() !== correoDe) ||
    (b.contactPhone !== undefined && !!telefonoDe && telefono(b.contactPhone) !== telefonoDe)
  );
}

/**
 * Lo llama `requirePortalOwner` con la persona ya comprobada. `false`: ya ha respondido que falta el
 * código, y la web lleva a escribirlo.
 */
export function exigirPase(req: FastifyRequest, reply: FastifyReply, user: UserRow, ws: WorkspaceRow): boolean {
  if (!exigeCodigo()) return true;
  const e = exigencia(req, ws);
  if (e === 'no') return true;
  const cabecera = req.headers['x-portal-seguridad'];
  const pase = typeof cabecera === 'string' ? cabecera : '';
  if (!usarPase(pase, user, ws, e === 'cada_vez')) {
    void reply.code(403).send({ error: 'Para continuar, confirma que eres tú con un código.', code: 'codigo_necesario' });
    return false;
  }
  if (e === 'cada_vez') {
    // Un dato mal escrito no debe costar otro código.
    reply.raw.once('finish', () => {
      if (reply.raw.statusCode >= 400) devolverPase(pase);
    });
  }
  return true;
}
