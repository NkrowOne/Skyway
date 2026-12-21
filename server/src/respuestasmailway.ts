/**
 * Buzón de respuestas conectado por Skyway: busca el buzón en Mailway, crea
 * allí una contraseña de aplicación con el token de gestión y la guarda
 * cifrada. Nadie la ve: ni la respuesta de la ruta ni la actividad la llevan.
 * Así los ajustes se pueden rellenar con un token `sky_` de administrador sin
 * que la contraseña pase por una persona ni por un chat.
 */
import { createAppPassword, getInfo, getSummary, listClients, mailwayConfigured, revokeAppPassword, type MailwayMailbox } from './mailway';
import { contrasenaMailwayDeRespuestas, guardarRespuestasDeMailway, type VistaAjustesRespuestas } from './respuestascorreo';

export class ConexionRespuestasError extends Error {
  constructor(
    message: string,
    readonly code: 'mailway_not_configured' | 'mailbox_not_found' | 'mailbox_suspended',
    readonly status: number,
  ) {
    super(message);
  }
}

/** Nombre con el que se ve la contraseña en Mailway («Contraseñas de aplicación» del buzón). */
export const NOMBRE_CONTRASENA = 'Skyway: lectura de respuestas';

async function buscarBuzon(direccion: string): Promise<MailwayMailbox | null> {
  const buscada = direccion.trim().toLowerCase();
  for (const cliente of await listClients()) {
    const resumen = await getSummary(cliente.id);
    const buzon = resumen.mailboxes.find((m) => m.email.toLowerCase() === buscada);
    if (buzon) return buzon;
  }
  return null;
}

export interface ResultadoConexion {
  respuestas: VistaAjustesRespuestas;
  /** Se revocó la contraseña que Skyway había creado antes. */
  anteriorRevocada: boolean;
}

export async function conectarRespuestasConMailway(direccion: string): Promise<ResultadoConexion> {
  if (!mailwayConfigured()) {
    throw new ConexionRespuestasError('Mailway no está conectado: conéctalo en Ajustes → Correo.', 'mailway_not_configured', 409);
  }
  const buzon = await buscarBuzon(direccion);
  if (!buzon) throw new ConexionRespuestasError('Ese buzón no existe en Mailway.', 'mailbox_not_found', 404);
  if (buzon.status !== 'active') throw new ConexionRespuestasError('Ese buzón está suspendido en Mailway.', 'mailbox_suspended', 409);
  const info = await getInfo({ fresh: true });
  const anterior = contrasenaMailwayDeRespuestas();
  const { appPassword, password } = await createAppPassword(buzon.id, NOMBRE_CONTRASENA);
  const respuestas = guardarRespuestasDeMailway({
    sessionUrl: `https://${info.mailHostname}/.well-known/jmap`,
    usuario: buzon.login || buzon.email,
    buzon: buzon.email,
    clave: password,
    mailboxId: buzon.id,
    appPasswordId: appPassword.id,
  });
  // La nueva ya está guardada: la anterior se revoca después, y un fallo aquí
  // solo deja una contraseña de más en Mailway (se ve y se revoca allí).
  let anteriorRevocada = false;
  if (anterior && anterior.appPasswordId !== appPassword.id) {
    try {
      await revokeAppPassword(anterior.mailboxId, anterior.appPasswordId);
      anteriorRevocada = true;
    } catch {
      /* se queda en Mailway */
    }
  }
  return { respuestas, anteriorRevocada };
}
