/**
 * Buzón de respuestas conectado por Skyway: busca el buzón en Mailway, crea
 * allí una contraseña de aplicación con el token de gestión y la guarda
 * cifrada. Nadie la ve: ni la respuesta de la ruta ni la actividad la llevan.
 * Así los ajustes se pueden rellenar con un token `sky_` de administrador sin
 * que la contraseña pase por una persona ni por un chat.
 */
import { supportEmail } from './brandmail';
import { getSmtpSettings } from './company';
import { getMailwaySender } from './correo';
import { createAppPassword, getInfo, getSummary, listClients, mailwayConfigured, revokeAppPassword, type MailwayMailbox } from './mailway';
import { contrasenaMailwayDeRespuestas, guardarRespuestasDeMailway, vistaAjustesRespuestas, type VistaAjustesRespuestas } from './respuestascorreo';

export class ConexionRespuestasError extends Error {
  constructor(
    message: string,
    readonly code: 'mailway_not_configured' | 'mailbox_not_found' | 'mailbox_not_ours' | 'mailbox_suspended',
    readonly status: number,
  ) {
    super(message);
  }
}

/** Nombre con el que se ve la contraseña en Mailway («Contraseñas de aplicación» del buzón). */
export const NOMBRE_CONTRASENA = 'Skyway: lectura de respuestas';

/**
 * Dominios de la propia empresa: los de su correo de contacto y de los
 * remitentes con los que escribe. Salen de los ajustes, nunca del código.
 */
function dominiosPropios(): string[] {
  const direcciones = [supportEmail(), getSmtpSettings()?.from, getMailwaySender().senderEmail];
  // El remitente puede llevar nombre: «Facturación <facturas@…>».
  return [...new Set(direcciones.map((d) => /@([a-z0-9.-]+)>?\s*$/i.exec(d ?? '')?.[1].toLowerCase() ?? '').filter((d) => d.includes('.')))];
}

/**
 * El token de Mailway alcanza a los buzones de todos los clientes: Skyway solo
 * puede leer los de la empresa (su dominio o un subdominio), nunca los de un
 * cliente. Vale para todo lo que conecta un buzón.
 */
export function esBuzonPropio(direccion: string): boolean {
  const dominio = direccion.trim().toLowerCase().split('@').pop() ?? '';
  return dominiosPropios().some((p) => dominio === p || dominio.endsWith(`.${p}`));
}

async function buscarBuzon(direccion: string): Promise<{ buzon: MailwayMailbox; clientId: string } | null> {
  const buscada = direccion.trim().toLowerCase();
  for (const cliente of await listClients()) {
    const resumen = await getSummary(cliente.id);
    const buzon = resumen.mailboxes.find((m) => m.email.toLowerCase() === buscada);
    if (buzon) return { buzon, clientId: cliente.id };
  }
  return null;
}

/** Lo que hace falta para leer un buzón: de dónde salió la contraseña y la contraseña misma. */
export interface BuzonConectado {
  sessionUrl: string;
  usuario: string;
  buzon: string;
  clave: string;
  mailboxId: string;
  appPasswordId: string;
  /** Cliente de Mailway al que pertenece. */
  clientId: string;
}

/**
 * Crea la contraseña de aplicación del buzón, la entrega a `guardar` y revoca
 * la anterior. Lo comparten el buzón de los dominios y los de captación
 * (`captacionrespuestas.ts`); cada uno guarda la suya cifrada en su ajuste.
 */
export async function conectarBuzonDeMailway(
  direccion: string,
  nombre: string,
  anterior: { mailboxId: string; appPasswordId: string } | null,
  guardar: (b: BuzonConectado) => void,
): Promise<{ anteriorRevocada: boolean }> {
  if (!mailwayConfigured()) {
    throw new ConexionRespuestasError('Mailway no está conectado: conéctalo en Ajustes → Correo (Mailway).', 'mailway_not_configured', 409);
  }
  if (!esBuzonPropio(direccion)) {
    throw new ConexionRespuestasError(
      'Solo se pueden conectar buzones de los dominios de la empresa: el del correo de contacto o el del remitente de los correos.',
      'mailbox_not_ours',
      403,
    );
  }
  const encontrado = await buscarBuzon(direccion);
  if (!encontrado) throw new ConexionRespuestasError('Ese buzón no existe en Mailway.', 'mailbox_not_found', 404);
  const { buzon, clientId } = encontrado;
  if (buzon.status !== 'active') throw new ConexionRespuestasError('Ese buzón está suspendido en Mailway.', 'mailbox_suspended', 409);
  const info = await getInfo({ fresh: true });
  const { appPassword, password } = await createAppPassword(buzon.id, nombre);
  guardar({
    sessionUrl: `https://${info.mailHostname}/.well-known/jmap`,
    usuario: buzon.login || buzon.email,
    buzon: buzon.email,
    clave: password,
    mailboxId: buzon.id,
    appPasswordId: appPassword.id,
    clientId,
  });
  // La nueva ya está guardada: la anterior se revoca después, y un fallo aquí
  // solo deja una contraseña de más en Mailway (se ve y se revoca allí).
  if (!anterior || anterior.appPasswordId === appPassword.id) return { anteriorRevocada: false };
  try {
    await revokeAppPassword(anterior.mailboxId, anterior.appPasswordId);
    return { anteriorRevocada: true };
  } catch {
    return { anteriorRevocada: false };
  }
}

export interface ResultadoConexion {
  respuestas: VistaAjustesRespuestas;
  /** Se revocó la contraseña que Skyway había creado antes. */
  anteriorRevocada: boolean;
}

export async function conectarRespuestasConMailway(direccion: string): Promise<ResultadoConexion> {
  const { anteriorRevocada } = await conectarBuzonDeMailway(direccion, NOMBRE_CONTRASENA, contrasenaMailwayDeRespuestas(), guardarRespuestasDeMailway);
  return { respuestas: vistaAjustesRespuestas(), anteriorRevocada };
}
