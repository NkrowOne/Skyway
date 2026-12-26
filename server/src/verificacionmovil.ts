/**
 * Verificación del móvil de contacto de un cliente con un código por SMS (LabsMobile).
 *
 * El código lo crea y lo comprueba LabsMobile; aquí solo quedan los envíos (para frenar el
 * gasto y los intentos) y qué número se verificó. Cambiar el móvil deja la cuenta sin
 * verificar, porque se compara con el número verificado.
 *
 * Un móvil verificado recibe los códigos de `codigoseguridad.ts` (lo delicado del Área y la firma).
 * Por sí solo no abre ni recupera nada: un SMS se puede desviar duplicando la SIM.
 *
 * Apagado de fábrica: cada SMS se paga.
 */
import { notifyAdmin } from './brandmail';
import { getSetting, negocioGet, negocioRun, setSetting, yaAvisado } from './db';
import { leerSecreto } from './ajustessecretos';
import { safeParse } from './util';

const AJUSTE = 'sms.ajustes';
const URL_OTP = 'https://api.labsmobile.com/otp/';
const URL_ENVIO = 'https://api.labsmobile.com/json/send';
/** Entorno de LabsMobile: separa estos códigos de cualquier otro uso de la cuenta. */
const ENTORNO = 'skyway';
const MENSAJE = 'Tu codigo de verificacion de Nubimio es %CODE%. Caduca en 10 minutos.';

const HORA = 3_600_000;
const DIA = 24 * HORA;
/** Minutos que vale un código. */
export const MINUTOS_CODIGO = 10;
export const MAX_INTENTOS = 5;
export const ESPERA_REENVIO_MS = 60_000;
export const TOPE_CUENTA_HORA = 3;
export const TOPE_CUENTA_DIA = 6;
/** Tope de toda la plataforma: lo que como mucho se puede gastar en un día si algo va mal. */
export const TOPE_GLOBAL_DIA = 50;
/** Los códigos de seguridad llevan cupo propio: que se agote el de verificar móviles no deja a nadie sin ellos (Ciberseguridad). */
export const TOPE_CODIGOS_HORA = 5;
export const TOPE_CODIGOS_DIA = 12;
export const TOPE_CODIGOS_GLOBAL_DIA = 200;
/** Parte del tope global a partir de la que se avisa a la administración. */
const AVISO_TOPE = 0.8;

export interface AjustesSms {
  activo: boolean;
  usuario: string;
  /** Número que aparece como remitente. Obligatorio para activar: el de LabsMobile es un nombre y los operadores bloquean los no inscritos en la CNMC. */
  remitente: string;
  /** Pide un código en lo delicado del Área de clientes y firma por SMS (`codigoseguridad.ts`). */
  exigirCodigo: boolean;
}

export function leerAjustesSms(): AjustesSms {
  const raw = safeParse<Partial<AjustesSms>>(getSetting(AJUSTE), {});
  return {
    activo: raw.activo === true,
    usuario: typeof raw.usuario === 'string' ? raw.usuario : '',
    remitente: typeof raw.remitente === 'string' ? raw.remitente : '',
    exigirCodigo: raw.exigirCodigo === true,
  };
}

export function guardarAjustesSms(a: AjustesSms): void {
  setSetting(AJUSTE, JSON.stringify(a));
}

export function smsConfigurado(): boolean {
  return !!leerAjustesSms().usuario && !!leerSecreto('sms.labsmobileToken');
}

/** Los envíos de más de 30 días ya no cuentan para nada: no se guardan números de más. */
export function borrarEnviosViejos(ahora = Date.now()): void {
  negocioRun('DELETE FROM sms_envios WHERE enviado_at < ?', ahora - 30 * DIA);
}

/** Solo se ofrece a los clientes si está activo y con las claves puestas. */
export function smsDisponible(): boolean {
  return leerAjustesSms().activo && smsConfigurado();
}

/**
 * Móvil español en el formato de LabsMobile (34 y nueve cifras que empiezan por 6 o 7), o
 * `null`. Solo España: un número de otro país puede costar mucho más por mensaje.
 */
export function movilEspanol(texto: string | null | undefined): string | null {
  let n = (texto ?? '').replace(/[\s().-]/g, '');
  if (n.startsWith('+')) n = n.slice(1);
  else if (n.startsWith('00')) n = n.slice(2);
  if (/^[67]\d{8}$/.test(n)) return `34${n}`;
  return /^34[67]\d{8}$/.test(n) ? n : null;
}

export class SmsError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Una orden a la API de códigos. LabsMobile responde «1» (hecho) o «0». */
async function labsmobile(orden: 'sendCode' | 'validateCode', parametros: Record<string, string>): Promise<boolean> {
  const { usuario } = leerAjustesSms();
  const token = leerSecreto('sms.labsmobileToken');
  if (!usuario || !token) throw new SmsError(503, 'sms_no_configurado', 'La verificación por SMS no está configurada.');
  const url = new URL(orden, URL_OTP);
  for (const [k, v] of Object.entries(parametros)) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { authorization: `Basic ${Buffer.from(`${usuario}:${token}`).toString('base64')}` },
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
  } catch {
    throw new SmsError(502, 'sms_sin_respuesta', 'El servicio de SMS no responde. Inténtalo de nuevo en unos minutos.');
  }
  if (res.status === 401) throw new SmsError(502, 'sms_credenciales', 'LabsMobile no acepta el usuario o el token.');
  if (!res.ok) throw new SmsError(502, 'sms_error', 'El servicio de SMS ha rechazado la petición.');
  return (await res.text()).trim().replace(/^"|"$/g, '') === '1';
}

function enviarCodigo(numero: string, prueba: boolean): Promise<boolean> {
  const { remitente } = leerAjustesSms();
  return labsmobile('sendCode', {
    phone_number: numero,
    env: ENTORNO,
    message: MENSAJE,
    ...(remitente ? { sender: remitente } : {}),
    // Con `test`, LabsMobile lo anota en su historial pero no lo envía ni lo cobra.
    ...(prueba ? { test: '1' } : {}),
  });
}

/** Prueba de las claves desde Ajustes: nunca envía ni cobra. */
export async function probarSms(numero: string): Promise<void> {
  if (!(await enviarCodigo(numero, true))) throw new SmsError(502, 'sms_no_enviado', 'LabsMobile no ha aceptado el envío. Revisa el número y el remitente.');
}

export interface EstadoMovil {
  disponible: boolean;
  /** El móvil de contacto de la cuenta se puede verificar (es un móvil español). */
  valido: boolean;
  verificado: boolean;
  /** Hay un código enviado que todavía se puede escribir. */
  pendiente: boolean;
}

interface Envio {
  id: number;
  numero: string;
  enviado_at: number;
  intentos: number;
  cerrado: number;
}

type Uso = 'movil' | 'codigo';

const ultimoEnvio = (ws: string): Envio | undefined =>
  negocioGet<Envio>("SELECT * FROM sms_envios WHERE workspace_id = ? AND uso = 'movil' ORDER BY id DESC LIMIT 1", ws);

const vivo = (e: Envio | undefined, numero: string, ahora: number): e is Envio =>
  !!e && !e.cerrado && e.numero === numero && e.intentos < MAX_INTENTOS && ahora - e.enviado_at < MINUTOS_CODIGO * 60_000;

export function estadoMovil(ws: string, telefono: string | null | undefined, ahora = Date.now()): EstadoMovil {
  const numero = movilEspanol(telefono);
  const verificado = !!numero && negocioGet<{ numero: string }>('SELECT numero FROM sms_moviles WHERE workspace_id = ?', ws)?.numero === numero;
  return {
    disponible: smsDisponible(),
    valido: !!numero,
    verificado,
    pendiente: !!numero && !verificado && vivo(ultimoEnvio(ws), numero, ahora),
  };
}

export interface MovilVerificado {
  numero: string;
  user_id: string | null;
  verificado_at: number;
}

/** El móvil verificado de la cuenta, aunque el de contacto ya sea otro: cambiarlo exige un código a este. */
export const movilVerificado = (ws: string): MovilVerificado | undefined =>
  negocioGet<MovilVerificado>('SELECT numero, user_id, verificado_at FROM sms_moviles WHERE workspace_id = ?', ws);

export function quitarMovilVerificado(ws: string): boolean {
  return negocioRun('DELETE FROM sms_moviles WHERE workspace_id = ?', ws) > 0;
}

function enviados(uso: Uso, desde: number, por?: { cuenta: string } | { numero: string }): number {
  const filtro = !por ? '' : 'cuenta' in por ? ' AND workspace_id = ?' : ' AND numero = ?';
  const valor = !por ? [] : ['cuenta' in por ? por.cuenta : por.numero];
  return negocioGet<{ n: number }>(`SELECT COUNT(*) AS n FROM sms_envios WHERE uso = ? AND enviado_at > ?${filtro}`, uso, desde, ...valor)!.n;
}

/** Los topes de un envío. También por número: varias cuentas con el mismo móvil no suman envíos. */
function exigirTopes(uso: Uso, ws: string, numero: string, ahora: number): void {
  const [hora, dia, global] = uso === 'movil' ? [TOPE_CUENTA_HORA, TOPE_CUENTA_DIA, TOPE_GLOBAL_DIA] : [TOPE_CODIGOS_HORA, TOPE_CODIGOS_DIA, TOPE_CODIGOS_GLOBAL_DIA];
  for (const por of [{ cuenta: ws }, { numero }]) {
    if (enviados(uso, ahora - HORA, por) >= hora || enviados(uso, ahora - DIA, por) >= dia) {
      throw new SmsError(429, 'sms_tope', 'Has solicitado demasiados códigos. Inténtalo de nuevo más tarde.');
    }
  }
  const hoy = enviados(uso, ahora - DIA);
  const clave = `sms:tope:${uso}:${new Date(ahora).toISOString().slice(0, 10)}`;
  if (hoy >= Math.floor(global * AVISO_TOPE) && !yaAvisado(clave)) {
    void notifyAdmin({
      subject: `SMS: ${hoy} de ${global} códigos en 24 horas`,
      heading: 'Los SMS se acercan a su tope diario',
      paragraphs: [
        `Se han enviado ${hoy} SMS en las últimas 24 horas y el tope es de ${global}. Al alcanzarlo, no se envía ninguno más hasta que bajen.`,
        'Revisa en Actividad si los solicitan tus clientes o si alguien está abusando.',
      ],
      type: 'sms_tope_global',
      dedupeKey: clave,
    }).catch(() => undefined);
  }
  if (hoy >= global) throw new SmsError(429, 'sms_tope', 'En este momento no se pueden enviar más códigos. Inténtalo más tarde.');
}

const anotarEnvio = (uso: Uso, ws: string, numero: string, ahora: number): void => {
  negocioRun('INSERT INTO sms_envios (workspace_id, numero, enviado_at, intentos, cerrado, uso) VALUES (?, ?, ?, 0, ?, ?)', ws, numero, ahora, uso === 'movil' ? 0 : 1, uso);
};

/**
 * Un SMS con un código que ha creado Skyway (`codigoseguridad.ts` y la firma): así queda ligado a lo
 * que autoriza y el texto lo dice. Solo caracteres del SMS básico: una tilde lo parte en dos y cuesta el doble.
 */
export async function enviarSmsCodigo(ws: string, numero: string, texto: string, ahora = Date.now()): Promise<void> {
  if (!smsDisponible()) throw new SmsError(503, 'sms_no_disponible', 'El envío por SMS no está disponible.');
  exigirTopes('codigo', ws, numero, ahora);
  anotarEnvio('codigo', ws, numero, ahora);
  const { usuario, remitente } = leerAjustesSms();
  let res: Response;
  try {
    res = await fetch(URL_ENVIO, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${usuario}:${leerSecreto('sms.labsmobileToken')}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ message: texto, ...(remitente ? { tpoa: remitente } : {}), recipient: [{ msisdn: numero }] }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
  } catch {
    throw new SmsError(502, 'sms_sin_respuesta', 'El servicio de SMS no responde. Inténtalo de nuevo en unos minutos.');
  }
  const r = res.ok ? ((await res.json().catch(() => null)) as { code?: unknown } | null) : null;
  if (String(r?.code) !== '0') throw new SmsError(502, 'sms_no_enviado', 'No se ha podido enviar el SMS.');
}

export async function pedirCodigo(ws: string, telefono: string | null | undefined, ahora = Date.now(), userId?: string): Promise<void> {
  if (!smsDisponible()) throw new SmsError(503, 'sms_no_disponible', 'La verificación por SMS no está disponible.');
  const numero = movilEspanol(telefono);
  if (!numero) throw new SmsError(400, 'movil_no_valido', 'Guarda primero un móvil español (empieza por 6 o 7).');
  if (estadoMovil(ws, telefono, ahora).verificado) throw new SmsError(409, 'movil_ya_verificado', 'Este móvil ya está verificado.');
  const actual = movilVerificado(ws);
  if (actual?.user_id && userId && actual.user_id !== userId) {
    throw new SmsError(409, 'movil_de_otra_persona', 'Otra persona de tu cuenta ya ha verificado su móvil. Solo ella puede cambiarlo.');
  }
  const ultimo = ultimoEnvio(ws);
  if (ultimo && !ultimo.cerrado && ahora - ultimo.enviado_at < ESPERA_REENVIO_MS) throw new SmsError(429, 'sms_espera', 'Acabamos de enviar un código. Espera un minuto antes de solicitar otro.');
  exigirTopes('movil', ws, numero, ahora);
  // Se anota antes de llamar: dos peticiones a la vez no se saltan los topes.
  anotarEnvio('movil', ws, numero, ahora);
  // Sin SMS no hay código que escribir ni espera; el envío sigue contando para los topes.
  const descartar = () => negocioRun("UPDATE sms_envios SET cerrado = 1 WHERE workspace_id = ? AND enviado_at = ? AND uso = 'movil'", ws, ahora);
  let enviado: boolean;
  try {
    enviado = await enviarCodigo(numero, false);
  } catch (err) {
    // Sin respuesta no se sabe si ha salido: el código se sigue admitiendo.
    if (!(err instanceof SmsError && err.code === 'sms_sin_respuesta')) descartar();
    throw err;
  }
  if (!enviado) {
    descartar();
    throw new SmsError(502, 'sms_no_enviado', 'No se ha podido enviar el SMS. Comprueba el número.');
  }
}

export async function comprobarCodigo(ws: string, telefono: string | null | undefined, codigo: string, ahora = Date.now(), userId?: string): Promise<void> {
  const numero = movilEspanol(telefono);
  const envio = ultimoEnvio(ws);
  if (!numero || !vivo(envio, numero, ahora)) throw new SmsError(409, 'codigo_caducado', 'El código ha caducado. Solicita uno nuevo.');
  // El intento cuenta antes de preguntar: probar en paralelo no da más oportunidades.
  negocioRun('UPDATE sms_envios SET intentos = intentos + 1 WHERE id = ?', envio.id);
  const bien = await labsmobile('validateCode', { phone_number: numero, env: ENTORNO, code: codigo, timeframe: String(MINUTOS_CODIGO) });
  if (!bien) throw new SmsError(400, 'codigo_incorrecto', 'El código no es correcto.');
  negocioRun('UPDATE sms_envios SET cerrado = 1 WHERE id = ?', envio.id);
  negocioRun(
    `INSERT INTO sms_moviles (workspace_id, numero, verificado_at, user_id) VALUES (?, ?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET numero = excluded.numero, verificado_at = excluded.verificado_at, user_id = excluded.user_id`,
    ws, numero, ahora, userId ?? null,
  );
}
