/**
 * «No puedo entrar en mi correo» (Eduardo, Legal y Ciberseguridad, 26-12-2026): cambia el correo con
 * el que un propietario entra en el Área cuando ha perdido el buzón.
 *
 * Un SMS nunca basta (la SIM se puede duplicar). Se encadenan:
 * 1. Su correo de acceso y las 4 últimas cifras del móvil que ya tenía verificado → SMS.
 * 2. El código del SMS y el NIF/CIF de la ficha.
 * 3. El correo nuevo, con un código que demuestra que es suyo.
 * 4. El «sí» de una persona con su sesión y 48 horas con avisos, para que el dueño pueda pararlo.
 *
 * La respuesta es la misma exista o no la cuenta y coincida o no el móvil. Solo existe con los códigos
 * de seguridad activados. La constancia se conserva 12 meses (Legal).
 */
import crypto from 'crypto';
import { hashApiToken, jwtSecret } from './auth';
import { brandName, notifyAdmin, portalPublicUrl, saludoCorreo, sendBrandMail, supportEmail } from './brandmail';
import { avisarSmsCaido, codigoNuevo, correoTapado, exigeCodigo } from './codigoseguridad';
import { cerrarSesionesDeCorreo } from './cuentanubimio';
import { getUser, getUserByEmail, getWorkspace, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, revocarCredencialesDeUsuario, transaction, updateUserPassword } from './db';
import { normalizarNif } from './nif';
import { UserRow, WorkspaceRow } from './types';
import { hashPasswordAsync, id } from './util';
import { MAX_INTENTOS, MINUTOS_CODIGO, SmsError, enviarSmsCodigo, movilVerificado, smsDisponible } from './verificacionmovil';

const MINUTO = 60_000;
const HORA = 60 * MINUTO;
const DIA = 24 * HORA;
export const HORAS_ESPERA = 48;
/** Un móvil recién verificado no recupera nada: pudo verificarlo quien ya tenía el buzón. */
const HORAS_MOVIL_FIRME = 48;
/** Para acabar los tres pasos. */
const MINUTOS_SOLICITUD = 45;
/** Cada una son 4 cifras a probar entre 10.000: con 5 al día, acertar por azar no es posible en la práctica. */
export const TOPE_SOLICITUDES_DIA = 5;
const TOPE_CORREOS = 4;
const DIAS_CONSTANCIA = 365;

/**
 * no_coincide: cifras o cuenta que no valen (cuenta para el tope). sms → correo → pendiente (la ve una
 * persona) → hecha, rechazada o cancelada (el propietario ha dicho que no es él).
 */
type Estado = 'no_coincide' | 'sms' | 'correo' | 'pendiente' | 'hecha' | 'rechazada' | 'cancelada';

interface Fila {
  id: string;
  secreto_hash: string;
  cancelar_hash: string | null;
  user_id: string;
  workspace_id: string;
  estado: Estado;
  numero: string;
  correo_anterior: string;
  correo_nuevo: string | null;
  codigo_hash: string | null;
  codigo_at: number;
  intentos: number;
  correos: number;
  created_at: number;
  pendiente_at: number | null;
  decidida_por: string | null;
  aprobada_at: number | null;
  cerrada_at: number | null;
}

export const recuperacionDisponible = (): boolean => exigeCodigo() && smsDisponible();

const huella = (solicitud: string, paso: 'sms' | 'correo', at: number, codigo: string): string =>
  crypto.createHmac('sha256', jwtSecret()).update(`recuperar-acceso:v1:${solicitud}:${paso}:${at}:${codigo}`).digest('hex');

const secretoNuevo = (): string => crypto.randomBytes(32).toString('base64url');

const noCoincide = (): SmsError => new SmsError(400, 'datos_incorrectos', 'El código o el NIF/CIF no son correctos, o el código ha caducado.');
const caducada = (): SmsError => new SmsError(409, 'solicitud_caducada', 'Ha pasado demasiado tiempo. Empieza de nuevo.');

// ---------------------------------------------------------------------------
// 1. Correo y cuatro cifras
// ---------------------------------------------------------------------------

/** Devuelve siempre un secreto con el mismo aspecto: solo el SMS dice si había algo detrás. */
export function empezarRecuperacion(correo: string, cifras: string, ahora = Date.now()): { solicitud: string } {
  const solicitud = secretoNuevo();
  if (!recuperacionDisponible()) throw new SmsError(503, 'recuperacion_no_disponible', 'No se puede recuperar el acceso desde aquí en este momento. Escríbenos y te ayudamos.');
  const user = getUserByEmail(correo.trim().toLowerCase());
  const ws = user?.role === 'owner' && user.workspace_id ? getWorkspace(user.workspace_id) : undefined;
  if (!user || !ws) return { solicitud };
  const hoy = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM recuperaciones_acceso WHERE user_id = ? AND created_at > ?', user.id, ahora - DIA)!.n;
  const abierta = negocioGet('SELECT 1 FROM recuperaciones_acceso WHERE user_id = ? AND estado = ?', user.id, 'pendiente');
  if (hoy >= TOPE_SOLICITUDES_DIA || abierta) return { solicitud };

  const m = movilVerificado(ws.id);
  // Sin NIF/CIF en la ficha no se podría comprobar en el paso siguiente.
  const vale = !!m && m.user_id === user.id && m.verificado_at <= ahora - HORAS_MOVIL_FIRME * HORA && m.numero.endsWith(cifras) && !!ws.billing_tax_id?.trim();
  const codigo = codigoNuevo();
  transaction(() => {
    // Una solicitud nueva deja sin valor la que estuviera a medias.
    negocioRun("UPDATE recuperaciones_acceso SET estado = 'no_coincide', codigo_hash = NULL WHERE user_id = ? AND estado IN ('sms', 'correo')", user.id);
    negocioRun(
      'INSERT INTO recuperaciones_acceso (id, secreto_hash, user_id, workspace_id, estado, numero, correo_anterior, codigo_hash, codigo_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id('rec'), hashApiToken(solicitud), user.id, ws.id, vale ? 'sms' : 'no_coincide', m?.numero ?? '', user.email, vale ? huella(solicitud, 'sms', ahora, codigo) : null, ahora, ahora,
    );
  });
  // Sin esperar: lo que tarda LabsMobile diría que la cuenta existe.
  if (vale) {
    void enviarSmsCodigo(ws.id, m.numero, `${codigo} es tu codigo de Nubimio para cambiar tu correo de acceso. Caduca en ${MINUTOS_CODIGO} minutos. No lo compartas con nadie.`).catch((err: unknown) => {
      if (err instanceof SmsError && err.status >= 500) avisarSmsCaido(err.message);
    });
  }
  return { solicitud };
}

// ---------------------------------------------------------------------------
// 2. Código del SMS y NIF/CIF
// ---------------------------------------------------------------------------

const porSecreto = (solicitud: string, estado: Estado, ahora: number): Fila | undefined =>
  negocioGet<Fila>('SELECT * FROM recuperaciones_acceso WHERE secreto_hash = ? AND estado = ? AND created_at > ?', hashApiToken(solicitud), estado, ahora - MINUTOS_SOLICITUD * MINUTO);

/** Gasta un intento antes de comparar: dos peticiones a la vez no prueban dos códigos con uno. */
const gastarIntento = (f: Fila, ahora: number): boolean =>
  negocioRun('UPDATE recuperaciones_acceso SET intentos = intentos + 1 WHERE id = ? AND estado = ? AND intentos < ? AND codigo_at > ?', f.id, f.estado, MAX_INTENTOS, ahora - MINUTOS_CODIGO * MINUTO) === 1;

const codigoBueno = (f: Fila, solicitud: string, paso: 'sms' | 'correo', codigo: string): boolean =>
  !!f.codigo_hash && crypto.timingSafeEqual(Buffer.from(huella(solicitud, paso, f.codigo_at, codigo)), Buffer.from(f.codigo_hash));

export function confirmarIdentidad(solicitud: string, codigo: string, nif: string, ahora = Date.now()): void {
  const f = porSecreto(solicitud, 'sms', ahora);
  if (!f || !gastarIntento(f, ahora)) throw noCoincide();
  const bueno = codigoBueno(f, solicitud, 'sms', codigo);
  const mismoNif = normalizarNif(getWorkspace(f.workspace_id)?.billing_tax_id ?? '') === normalizarNif(nif);
  // No se dice cuál de los dos falla.
  if (!bueno || !mismoNif) throw noCoincide();
  if (negocioRun("UPDATE recuperaciones_acceso SET estado = 'correo', codigo_hash = NULL, codigo_at = 0, intentos = 0 WHERE id = ? AND estado = 'sms'", f.id) !== 1) throw noCoincide();
}

// ---------------------------------------------------------------------------
// 3. El correo nuevo
// ---------------------------------------------------------------------------

/** Se puede repetir para corregir el correo o recibir otro código. */
export async function enviarAlCorreoNuevo(solicitud: string, correo: string, ahora = Date.now()): Promise<{ destino: string }> {
  const f = porSecreto(solicitud, 'correo', ahora);
  if (!f) throw caducada();
  const nuevo = correo.trim().toLowerCase();
  if (nuevo === f.correo_anterior.toLowerCase()) throw new SmsError(400, 'mismo_correo', 'Escribe un correo distinto del que ya no utilizas.');
  // Solo llega aquí quien ha demostrado quién es: decírselo no descubre cuentas a cualquiera.
  if (getUserByEmail(nuevo)) throw new SmsError(409, 'correo_en_uso', 'Ese correo ya se utiliza en otra cuenta. Escribe otro.');
  if (ahora - f.codigo_at < MINUTO && f.correo_nuevo === nuevo) throw new SmsError(429, 'codigo_espera', 'Acabamos de enviarte un código. Espera un minuto antes de solicitar otro.');
  const codigo = codigoNuevo();
  const anotado = negocioRun(
    "UPDATE recuperaciones_acceso SET correo_nuevo = ?, codigo_hash = ?, codigo_at = ?, intentos = 0, correos = correos + 1 WHERE id = ? AND estado = 'correo' AND correos < ?",
    nuevo, huella(solicitud, 'correo', ahora, codigo), ahora, f.id, TOPE_CORREOS,
  );
  if (anotado !== 1) throw new SmsError(429, 'codigo_tope', 'Has solicitado demasiados códigos. Escríbenos y te ayudamos.');
  const r = await sendBrandMail({
    to: nuevo,
    kind: 'access_codigo',
    sinFirma: true,
    workspaceId: f.workspace_id,
    subject: 'Confirma tu correo nuevo',
    heading: 'Confirma tu correo nuevo',
    label: 'Seguridad',
    preheader: `Es válido durante ${MINUTOS_CODIGO} minutos y solo se puede utilizar una vez.`,
    paragraphs: ['Escribe este código en la página en la que has solicitado el cambio:'],
    details: [{ label: 'Código', value: codigo }],
    footnote: 'Si no lo has solicitado tú, no lo compartas y avísanos respondiendo a este correo.',
  });
  if (!r.ok) throw new SmsError(502, 'codigo_no_enviado', 'No se ha podido enviar el código. Revisa el correo e inténtalo de nuevo.');
  return { destino: correoTapado(nuevo) };
}

/** Último paso: queda pendiente de una persona y se avisa por todas las vías, por si no fuera él. */
export function terminarSolicitud(solicitud: string, codigo: string, ahora = Date.now()): { correo: string; workspaceId: string } {
  const f = porSecreto(solicitud, 'correo', ahora);
  if (!f?.correo_nuevo) throw caducada();
  if (!gastarIntento(f, ahora)) throw new SmsError(409, 'codigo_caducado', 'El código ha caducado. Solicita uno nuevo.');
  if (!codigoBueno(f, solicitud, 'correo', codigo)) throw new SmsError(400, 'codigo_incorrecto', 'El código no es correcto.');
  const cancelar = secretoNuevo();
  const cambiada = negocioRun(
    "UPDATE recuperaciones_acceso SET estado = 'pendiente', codigo_hash = NULL, cancelar_hash = ?, pendiente_at = ? WHERE id = ? AND estado = 'correo'",
    hashApiToken(cancelar), ahora, f.id,
  );
  if (cambiada !== 1) throw caducada();
  avisarSolicitud({ ...f, correo_nuevo: f.correo_nuevo }, cancelar);
  return { correo: f.correo_nuevo, workspaceId: f.workspace_id };
}

function avisarSolicitud(f: Fila & { correo_nuevo: string }, cancelar: string): void {
  const ws = getWorkspace(f.workspace_id);
  const area = portalPublicUrl();
  const contacto = supportEmail();
  void sendBrandMail({
    to: f.correo_anterior,
    kind: 'access_seguridad',
    workspaceId: f.workspace_id,
    label: 'Seguridad',
    preheader: 'Si no has sido tú, puedes cancelarlo ahora.',
    subject: `Han solicitado cambiar tu correo de acceso · ${brandName()}`,
    heading: 'Han solicitado cambiar tu correo de acceso',
    paragraphs: [
      saludoCorreo(ws?.name),
      `Alguien ha solicitado acceder a tu cuenta con otro correo. Lo revisaremos y el cambio se hará en ${HORAS_ESPERA} horas como mínimo.`,
      '**Si no has sido tú, cancélalo.** Tu cuenta seguirá como está.',
    ],
    details: [{ label: 'Correo nuevo', value: correoTapado(f.correo_nuevo) }],
    ...(area ? { action: { label: 'Cancelar el cambio', url: `${area}/clientes/recuperar/cancelar?t=${encodeURIComponent(cancelar)}` } } : {}),
  }).catch(() => undefined);
  void enviarSmsCodigo(
    f.workspace_id,
    f.numero,
    `Nubimio: han solicitado cambiar el correo de acceso de tu cuenta. Si no has sido tu, avisanos${contacto ? ` en ${contacto}` : ''} antes de ${HORAS_ESPERA} horas.`,
  ).catch(() => undefined);
  void sendBrandMail({
    to: f.correo_nuevo,
    kind: 'access_seguridad',
    workspaceId: f.workspace_id,
    label: 'Seguridad',
    preheader: `Te avisaremos en este correo cuando esté hecho.`,
    subject: `Hemos recibido tu solicitud · ${brandName()}`,
    heading: 'Hemos recibido tu solicitud',
    paragraphs: [
      saludoCorreo(ws?.name),
      `Vamos a revisar el cambio de tu correo de acceso. Por seguridad, tarda ${HORAS_ESPERA} horas como mínimo.`,
      'Te avisaremos en este correo cuando puedas acceder. No es necesaria ninguna acción más por tu parte.',
    ],
  }).catch(() => undefined);
  void notifyAdmin({
    subject: `Cambio de correo de acceso por revisar: ${ws?.name ?? ''}`,
    heading: 'Un cliente no puede entrar en su correo',
    paragraphs: [
      'Ha confirmado su móvil, su NIF/CIF y su correo nuevo. Revísalo en la ficha del cliente.',
      `Si lo apruebas, el cambio se hará cuando pasen ${HORAS_ESPERA} horas desde la solicitud.`,
    ],
    details: [
      { label: 'Cliente', value: ws?.name ?? '' },
      { label: 'Correo actual', value: f.correo_anterior },
      { label: 'Correo nuevo', value: f.correo_nuevo },
    ],
    workspaceId: f.workspace_id,
    type: 'portal_recuperacion',
    dedupeKey: `recuperacion:${f.id}`,
  }).catch(() => undefined);
}

/** Desde el aviso al correo anterior. Devuelve la cuenta, o `null` si el enlace ya no sirve. */
export function cancelarRecuperacion(token: string, ahora = Date.now()): string | null {
  const f = negocioGet<Fila>("SELECT * FROM recuperaciones_acceso WHERE cancelar_hash = ? AND estado = 'pendiente'", hashApiToken(token));
  if (!f || !cerrar(f, 'cancelada', ahora)) return null;
  const ws = getWorkspace(f.workspace_id);
  void notifyAdmin({
    subject: `Cambio de correo de acceso cancelado: ${ws?.name ?? ''}`,
    heading: 'El cliente ha cancelado el cambio de correo',
    paragraphs: ['Ha dicho que no lo ha solicitado. Es posible que alguien tenga su móvil: llámalo y, si es así, quita el móvil verificado en su ficha.'],
    details: [{ label: 'Cliente', value: ws?.name ?? '' }],
    workspaceId: f.workspace_id,
    type: 'portal_recuperacion',
    dedupeKey: `recuperacion-cancelada:${f.id}`,
  }).catch(() => undefined);
  return f.workspace_id;
}

function cerrar(f: Fila, estado: 'rechazada' | 'cancelada', ahora: number, por: string | null = null): boolean {
  const bien = negocioRun(
    "UPDATE recuperaciones_acceso SET estado = ?, cerrada_at = ?, decidida_por = COALESCE(?, decidida_por) WHERE id = ? AND estado = 'pendiente'",
    estado, ahora, por, f.id,
  );
  if (bien === 1) resolveAlertsByDedupe(`recuperacion:${f.id}`);
  return bien === 1;
}

// ---------------------------------------------------------------------------
// 4. La persona que lo revisa y el cambio
// ---------------------------------------------------------------------------

export interface RecuperacionPendiente {
  id: string;
  correoAnterior: string;
  correoNuevo: string;
  movil: string;
  solicitada: number;
  /** Desde cuándo se puede hacer el cambio. */
  desde: number;
  aprobada: boolean;
}

export const recuperacionPendiente = (ws: string): RecuperacionPendiente | null => {
  const f = negocioGet<Fila>("SELECT * FROM recuperaciones_acceso WHERE workspace_id = ? AND estado = 'pendiente' ORDER BY pendiente_at LIMIT 1", ws);
  return f
    ? { id: f.id, correoAnterior: f.correo_anterior, correoNuevo: f.correo_nuevo!, movil: `+${f.numero}`, solicitada: f.pendiente_at!, desde: f.pendiente_at! + HORAS_ESPERA * HORA, aprobada: !!f.aprobada_at }
    : null;
};

const pendiente = (ws: string, solicitudId: string): Fila => {
  const f = negocioGet<Fila>("SELECT * FROM recuperaciones_acceso WHERE id = ? AND workspace_id = ? AND estado = 'pendiente'", solicitudId, ws);
  if (!f) throw new SmsError(404, 'solicitud_no_pendiente', 'Esta solicitud ya no está pendiente.');
  return f;
};

/** Aprueba el cambio. Se hace ahora si ya han pasado las 48 horas; si no, al cumplirse. */
export async function aprobarRecuperacion(ws: string, solicitudId: string, por: UserRow, ahora = Date.now()): Promise<{ hecha: boolean }> {
  const f = pendiente(ws, solicitudId);
  negocioRun("UPDATE recuperaciones_acceso SET decidida_por = ?, aprobada_at = ? WHERE id = ? AND estado = 'pendiente' AND aprobada_at IS NULL", por.email, ahora, f.id);
  resolveAlertsByDedupe(`recuperacion:${f.id}`);
  await aplicarRecuperaciones(ahora);
  return { hecha: negocioGet<{ estado: Estado }>('SELECT estado FROM recuperaciones_acceso WHERE id = ?', f.id)?.estado === 'hecha' };
}

export function rechazarRecuperacion(ws: string, solicitudId: string, por: UserRow, ahora = Date.now()): void {
  const f = pendiente(ws, solicitudId);
  if (!cerrar(f, 'rechazada', ahora, por.email)) return;
  avisarRechazo(f);
}

function avisarRechazo(f: Fila): void {
  void sendBrandMail({
    to: f.correo_nuevo!,
    kind: 'access_seguridad',
    workspaceId: f.workspace_id,
    label: 'Seguridad',
    preheader: 'Tu correo de acceso no ha cambiado.',
    subject: `No hemos cambiado el correo de acceso · ${brandName()}`,
    heading: 'No hemos cambiado el correo de acceso',
    paragraphs: ['No hemos podido confirmar que la solicitud sea del titular de la cuenta, así que todo sigue como estaba.', 'Si eres tú, **responde a este correo** y te ayudamos.'],
  }).catch(() => undefined);
}

/** Hace los cambios aprobados cuyas 48 horas han pasado. Lo llama también la tarea periódica. */
export async function aplicarRecuperaciones(ahora = Date.now()): Promise<void> {
  const listas = negocioAll<Fila>("SELECT * FROM recuperaciones_acceso WHERE estado = 'pendiente' AND aprobada_at IS NOT NULL AND pendiente_at <= ?", ahora - HORAS_ESPERA * HORA);
  for (const f of listas) {
    const user = getUser(f.user_id);
    const ws = getWorkspace(f.workspace_id);
    // Lo que se comprobó tiene que seguir siendo verdad: el mismo acceso, el mismo móvil y un correo libre.
    const vigente = user?.email === f.correo_anterior && user.role === 'owner' && user.workspace_id === f.workspace_id && movilVerificado(f.workspace_id)?.numero === f.numero && !getUserByEmail(f.correo_nuevo!);
    if (!vigente || !ws) {
      if (cerrar(f, 'rechazada', ahora)) avisarRechazo(f);
      continue;
    }
    // Quien tuviera el buzón pudo crear una contraseña: deja de valer.
    const clave = await hashPasswordAsync(secretoNuevo());
    const hecho = transaction(() => {
      if (negocioRun("UPDATE recuperaciones_acceso SET estado = 'hecha', cerrada_at = ? WHERE id = ? AND estado = 'pendiente'", ahora, f.id) !== 1) return false;
      // Sube el epoch, que cierra las sesiones, y anula los enlaces de acceso ya enviados.
      updateUserPassword(user.id, clave);
      revocarCredencialesDeUsuario(user.id);
      negocioRun('DELETE FROM pases_seguridad WHERE user_id = ?', user.id);
      // Los enlaces de firma los borra el disparador `documento_enlaces_persona`.
      negocioRun('UPDATE users SET email = ? WHERE id = ?', f.correo_nuevo, user.id);
      // Ya no lee ese buzón: tampoco vería sus facturas.
      negocioRun('UPDATE workspaces SET billing_email = ? WHERE id = ? AND lower(billing_email) = lower(?)', f.correo_nuevo, ws.id, f.correo_anterior);
      return true;
    });
    if (!hecho) continue;
    void cerrarSesionesDeCorreo(f.correo_anterior);
    avisarHecho(f, ws);
  }
}

function avisarHecho(f: Fila, ws: WorkspaceRow): void {
  const area = portalPublicUrl();
  const comun = { kind: 'access_seguridad', workspaceId: ws.id, label: 'Seguridad' };
  void sendBrandMail({
    ...comun,
    to: f.correo_nuevo!,
    preheader: 'Ya puedes acceder al Área de clientes.',
    subject: `Ya puedes acceder con tu correo nuevo · ${brandName()}`,
    heading: 'Ya puedes acceder con tu correo nuevo',
    paragraphs: [
      saludoCorreo(ws.name),
      'Hemos cambiado tu correo de acceso. Desde ahora recibirás aquí los avisos de tu cuenta.',
      'Por seguridad, hemos cerrado todas las sesiones y hemos anulado tu contraseña, tus llaves de acceso y tus códigos de recuperación.',
    ],
    details: [{ label: 'Correo de acceso', value: f.correo_nuevo! }],
    ...(area ? { action: { label: 'Acceder', url: `${area}/clientes` } } : {}),
  }).catch(() => undefined);
  void sendBrandMail({
    ...comun,
    to: f.correo_anterior,
    preheader: 'Este correo ya no abre tu cuenta.',
    subject: `Tu correo de acceso ha cambiado · ${brandName()}`,
    heading: 'Tu correo de acceso ha cambiado',
    paragraphs: [saludoCorreo(ws.name), 'Este correo ya no abre tu cuenta.', 'Si no lo has solicitado tú, **responde a este correo cuanto antes**.'],
    details: [{ label: 'Correo nuevo', value: correoTapado(f.correo_nuevo!) }],
  }).catch(() => undefined);
}

/** La constancia, 12 meses (Legal). Lo que no llegó a nada, lo que cuenta para los topes. */
export function borrarRecuperacionesViejas(ahora = Date.now()): void {
  negocioRun("DELETE FROM recuperaciones_acceso WHERE estado IN ('no_coincide', 'sms', 'correo') AND created_at < ?", ahora - 2 * DIA);
  negocioRun("DELETE FROM recuperaciones_acceso WHERE estado IN ('hecha', 'rechazada', 'cancelada') AND cerrada_at < ?", ahora - DIAS_CONSTANCIA * DIA);
}
