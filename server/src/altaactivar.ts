/**
 * «Activa tu correo» (`/dominio/<token>`): el cliente crea la contraseña de los
 * buzones de su alta y, con ella, abre el correo web o configura sus dispositivos.
 *
 * La contraseña va de la petición a Mailway y a ningún otro sitio: aquí no se
 * guarda, no se registra y no se devuelve. Por este enlace se crea una sola vez;
 * cambiarla después exige la sesión del Área de clientes. Así, quien consiga el
 * enlace más tarde no puede dejar al titular sin su correo.
 */
import { portalPublicUrl } from './brandmail';
import { AltaError, AltaRow, buzonExistente, buzonesCreados, enviar, getAlta, registrarEventoAlta } from './altaweb';
import { buzonesEnEspera } from './altabuzones';
import { marcarBuzonEnUso } from './buzonenuso';
import { olvidarCorreoCuenta, vistaCorreoCuenta } from './cuentacorreo';
import { negocioAll, negocioRun } from './db';
import { finDeContrato } from './legal';
import { MailwayError, MailwayMailbox, createSetupLink, safeHttpUrl, setMailboxPassword } from './mailway';

/** Las que admite Mailway. */
export const CONTRASENA_MIN = 10;
export const CONTRASENA_MAX = 200;
/** El enlace se crea al pulsar el botón y se abre en ese momento, o se pasa al móvil el mismo día. */
const ENLACE_DISPOSITIVO_HORAS = 24;

/** Se anota como suceso, y no junto al buzón: el alta reescribe esa lista mientras crea los demás. */
const suceso = (buzonId: string): string => `contrasena:${buzonId}`;
/** Se anota antes de pedírsela a Mailway: si la aplica y se pierde su respuesta, el titular también recibe el aviso. */
const pedida = (buzonId: string): string => `contrasena_pedida:${buzonId}`;
const creadas = (a: AltaRow): Set<string> =>
  new Set(negocioAll<{ tipo: string }>("SELECT tipo FROM altas_web_eventos WHERE alta_id = ? AND tipo LIKE 'contrasena:%'", a.id).map((e) => e.tipo));

/** `pendiente`: falta que la cree. `creada`: la ha creado aquí. `suya`: es un buzón que ya utilizaba. */
export type EstadoContrasena = 'pendiente' | 'creada' | 'suya';

/** Los buzones del alta y su contraseña, o null si todavía no hay nada que activar (o ha dejado el correo en su proveedor). */
export function vistaActivarCorreo(a: AltaRow): { buzones: { email: string; estado: EstadoContrasena }[] } | null {
  if (a.estado === 'cancelada' || a.correo_fuera_at !== null) return null;
  const buzones = buzonesCreados(a);
  if (buzones.length === 0 || buzonesEnEspera(a).length > 0) return null;
  const hechas = creadas(a);
  return { buzones: buzones.map((b) => ({ email: b.email, estado: !b.nuevo ? 'suya' : hechas.has(suceso(b.id)) ? 'creada' : 'pendiente' })) };
}

export const faltaContrasena = (a: AltaRow): boolean => vistaActivarCorreo(a)?.buzones.some((b) => b.estado === 'pendiente') ?? false;

/** La dirección de su correo web. Sin respuesta de Mailway, null: la pantalla no pone el botón. */
export async function correoWebDe(a: AltaRow): Promise<string | null> {
  try {
    const v = await vistaCorreoCuenta(a.workspace_id, { canManage: false });
    return v.enabled ? safeHttpUrl(v.webmailUrl) : null;
  } catch {
    return null;
  }
}

/** Lo que se prueba primero: series de números, un carácter repetido y el nombre de la propia dirección. */
export function contrasenaDebil(contrasena: string, email: string): boolean {
  const texto = contrasena.toLowerCase();
  if (/^\d+$/.test(texto) || new Set(texto).size < 5) return true;
  const [nombre, dominio] = email.toLowerCase().split('@') as [string, string];
  const resto = [email, dominio, dominio.split('.')[0]!, nombre].reduce((t, parte) => t.replaceAll(parte, ''), texto);
  return resto.length < 6;
}

const noResponde = (): AltaError => new AltaError(503, 'correo_sin_respuesta', 'El correo no responde en este momento. Inténtalo de nuevo en unos minutos.');

async function buzonDelAlta(a: AltaRow, email: string): Promise<{ id: string; estado: EstadoContrasena; enMailway: MailwayMailbox }> {
  if (finDeContrato(a.workspace_id) !== null) throw new AltaError(409, 'alta_cerrada', 'El contrato ha terminado y esta alta está detenida.');
  const vista = vistaActivarCorreo(a);
  const b = buzonesCreados(a).find((x) => x.email === email.trim().toLowerCase());
  if (!vista || !b || !a.mail_domain_id) throw new AltaError(409, 'buzon_no_disponible', 'Este buzón no está disponible.');
  let enMailway: MailwayMailbox | null;
  try {
    enMailway = await buzonExistente(a, a.mail_domain_id, b.email);
  } catch {
    throw noResponde();
  }
  if (!enMailway || enMailway.id !== b.id) throw new AltaError(409, 'buzon_no_disponible', 'Este buzón no está disponible.');
  return { id: b.id, estado: vista.buzones.find((x) => x.email === b.email)!.estado, enMailway };
}

const enCurso = new Set<string>();

/** Crea la contraseña de un buzón del alta. Una sola vez, y nunca en uno que el cliente ya utiliza. */
export async function crearContrasena(a: AltaRow, email: string, contrasena: string): Promise<AltaRow> {
  const b = await buzonDelAlta(a, email);
  const yaCreada = (): AltaError => new AltaError(409, 'contrasena_creada', 'Este buzón ya tiene contraseña. Puedes cambiarla en el Área de clientes.');
  if (b.estado !== 'pendiente' || enCurso.has(b.id)) throw yaCreada();
  // Lo ha configurado por su cuenta: cambiarla dejaría sus dispositivos sin correo.
  if (b.enMailway.configuredAt) {
    marcarBuzonEnUso(b.id);
    throw yaCreada();
  }
  if (contrasenaDebil(contrasena, b.enMailway.email)) {
    throw new AltaError(400, 'contrasena_debil', 'La contraseña es fácil de adivinar. Evita tu dirección, el nombre de tu negocio y las series de números.');
  }
  enCurso.add(b.id);
  try {
    // Mientras se consultaba Mailway puede haber llegado otra petición.
    if (creadas(a).has(suceso(b.id))) throw yaCreada();
    registrarEventoAlta(a.id, pedida(b.id), `Creando la contraseña de ${b.enMailway.email}.`);
    await setMailboxPassword(b.id, contrasena);
    registrarEventoAlta(a.id, suceso(b.id), `El cliente ha creado la contraseña de ${b.enMailway.email}.`);
    marcarBuzonEnUso(b.id, true);
  } catch (err) {
    if (err instanceof AltaError) throw err;
    if (err instanceof MailwayError && err.status === 400) {
      // Mailway la ha rechazado: no hay nada que avisar.
      negocioRun('DELETE FROM altas_web_eventos WHERE alta_id = ? AND tipo = ?', a.id, pedida(b.id));
      throw new AltaError(400, 'contrasena_invalida', `Escribe entre ${CONTRASENA_MIN} y ${CONTRASENA_MAX} caracteres.`);
    }
    throw noResponde();
  } finally {
    enCurso.delete(b.id);
  }
  olvidarCorreoCuenta(a.workspace_id);
  return getAlta(a.id)!;
}

/** La página de Mailway con los pasos de cada dispositivo. No lleva la contraseña: la escribe el cliente. */
export async function enlaceDispositivos(a: AltaRow, email: string): Promise<string> {
  const b = await buzonDelAlta(a, email);
  if (b.estado === 'pendiente') throw new AltaError(409, 'falta_contrasena', 'Crea antes la contraseña del buzón.');
  // Los pasos de Mailway dejan cambiar el nombre visible y la foto: uno que ya utiliza, desde su Área.
  if (b.estado !== 'creada') throw new AltaError(409, 'buzon_en_uso', 'Este buzón ya lo utilizas. Puedes configurarlo desde el Área de clientes.');
  let url: string | null;
  try {
    url = safeHttpUrl((await createSetupLink(b.id, { ttlHours: ENLACE_DISPOSITIVO_HORAS })).url);
  } catch {
    throw noResponde();
  }
  if (!url) throw noResponde();
  return url;
}

/** Quien tiene varios buzones crea sus contraseñas seguidas: se espera un poco para enviarle un solo correo. */
const AVISO_ESPERA_MS = 5 * 60_000;
const AVISO_CADUCA_MS = 24 * 3_600_000;
/** Con su propia marca cada uno: el aviso de una solicitada no quita el de la que se crea después. */
const avisada = (buzonId: string, creada: boolean): string => `contrasena_${creada ? 'avisada' : 'pedida_avisada'}:${buzonId}`;

/**
 * El enlace del alta basta para crear la contraseña: el titular tiene que saber que se ha creado, por si no ha sido
 * él. Si el correo no sale, se repite en la pasada siguiente durante un día.
 */
export async function avisarContrasenas(now: number): Promise<void> {
  const porAvisar = negocioAll<{ id: string; ultima: number }>(
    `SELECT e.alta_id AS id, MAX(e.created_at) AS ultima FROM altas_web_eventos e
      WHERE (e.tipo LIKE 'contrasena:%' OR e.tipo LIKE 'contrasena_pedida:%') AND e.created_at > ?
        AND NOT EXISTS (
          SELECT 1 FROM altas_web_eventos v WHERE v.alta_id = e.alta_id
            AND v.tipo IN ('contrasena_avisada:' || substr(e.tipo, instr(e.tipo, ':') + 1), CASE WHEN e.tipo LIKE 'contrasena_pedida:%' THEN 'contrasena_pedida_avisada:' || substr(e.tipo, instr(e.tipo, ':') + 1) END))
      GROUP BY e.alta_id HAVING ultima <= ?`,
    now - AVISO_CADUCA_MS,
    now - AVISO_ESPERA_MS,
  );
  for (const { id, ultima } of porAvisar) {
    const a = getAlta(id);
    if (!a) continue;
    const hechos = new Set(negocioAll<{ tipo: string }>("SELECT tipo FROM altas_web_eventos WHERE alta_id = ? AND tipo LIKE 'contrasena%'", id).map((e) => e.tipo));
    const buzones = buzonesCreados(a).filter((b) => (hechos.has(suceso(b.id)) || (hechos.has(pedida(b.id)) && !hechos.has(avisada(b.id, false)))) && !hechos.has(avisada(b.id, true)));
    if (buzones.length === 0) continue;
    const una = buzones.length === 1;
    const direcciones = buzones.map((b) => b.email).join(', ');
    // Sin la respuesta de Mailway no se sabe si se ha cambiado: se dice solo lo que consta.
    const creada = buzones.every((b) => hechos.has(suceso(b.id)));
    const area = portalPublicUrl();
    const enviado = await enviar(
      a,
      {
        subject: `${una ? 'Contraseña' : 'Contraseñas'} ${creada ? 'creada' : 'solicitada'}${una ? `: ${direcciones}` : `s: correo de ${a.dominio}`}`,
        label: 'Correo',
        preheader: !creada ? 'Se ha solicitado una contraseña para tu correo.' : una ? 'Tu buzón ya tiene contraseña.' : 'Tus buzones ya tienen contraseña.',
        heading: !creada ? 'Se ha solicitado una contraseña para tu correo' : una ? 'Tu buzón ya tiene contraseña' : 'Tus buzones ya tienen contraseña',
        paragraphs: [
          `Se ha ${creada ? 'creado' : 'solicitado'} la contraseña de ${direcciones}.`,
          `**Si no la has ${creada ? 'creado' : 'solicitado'} tú ni nadie de tu equipo**, cámbiala en el Área de clientes y responde a este correo.`,
        ],
        action: area ? { label: 'Gestionar mi correo', url: `${area}/clientes/correo` } : undefined,
      },
      `contrasena-creada:${ultima}`,
    );
    if (enviado) for (const b of buzones) registrarEventoAlta(id, avisada(b.id, hechos.has(suceso(b.id))), `Avisado de que se ha ${hechos.has(suceso(b.id)) ? 'creado' : 'solicitado'} la contraseña de ${b.email}.`);
  }
}
