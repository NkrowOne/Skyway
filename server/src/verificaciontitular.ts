/**
 * El correo del titular de cada dominio, confirmado.
 *
 * El registrador puede pedir al titular que confirme su dirección con un mensaje
 * suyo, que Nubimio no envía ni ve. Si no lo hace, suspende el dominio y dejan de
 * funcionar la web y el correo. Aquí se avisa al cliente de que ese mensaje existe
 * y de cómo reconocerlo, y se comprueba cada día si falta:
 * - Dondominio da el estado. Solo se escribe si consta sin confirmar.
 * - Cloudflare no lo da por su API (consultada el 25-12-2026). Pide la confirmación
 *   en los registros y los traslados y, sin ella, a los 15 días cambia los
 *   servidores DNS del dominio: se avisa al registrarlo y se vigila ese cambio.
 *
 * Se guardan el estado y la fecha de la comprobación: con eso basta la que hace el
 * registrador (Legal, 25-12-2026; Directiva (UE) 2022/2555, art. 28.6).
 *
 * Ninguno documenta desde qué dirección escribe para estos dominios, así que no se
 * da ninguna: el cliente reconoce el mensaje por lo que pide.
 */
import { auditSystem } from './audit';
import { notifyAdmin, saludoCorreo, sendBrandMail } from './brandmail';
import { getWorkspace, negocioAll, negocioRun, resolveAlertsByDedupe } from './db';
import { direccionDeAviso } from './direccionaviso';
import { servidoresActuales, usaServidores } from './dnspropio';
import { RegistradorError, reenviarVerificacionTitular, servidoresDeSuZona, verificacionTitular } from './registrador';

const HORA = 60 * 60_000;
const DAY = 24 * HORA;
/** Plazo de ICANN antes de suspender el dominio (developers.cloudflare.com/registrar/troubleshooting y dondominio.com/en/help/259). */
const PLAZO_DIAS = 15;
const RECORDATORIO_CLOUDFLARE_MS = 7 * DAY;
const MAX_AVISOS = 3;
const ENTRE_AVISOS_MS = 4 * DAY;
const ENTRE_AVISOS_ADMIN_MS = 7 * DAY;

/**
 * `sin_dato`: no se sabe, y no se escribe por ello. `dudoso`: el DNS no es el suyo
 * en una lectura; con dos seguidas, `suspendido`.
 */
type Estado = 'confirmado' | 'no_aplica' | 'pendiente' | 'fallida' | 'sin_dato' | 'dudoso' | 'suspendido';

interface Fila {
  id: string;
  dominio: string;
  workspace_id: string | null;
  registrador: string;
  titular_correo: string | null;
  created_at: number;
  verif_estado: Estado | null;
  verif_at: number | null;
  verif_avisos: number;
  verif_aviso_at: number | null;
  verif_admin_at: number | null;
}

const destino = (f: Fila) => (f.workspace_id ? { type: 'workspace', id: f.workspace_id } : undefined);
const claveAviso = (f: Fila): string => `verificacion-dominio:${f.dominio}:titular`;
const nombreDe = (f: Fila): string => (f.registrador === 'cloudflare' ? 'Cloudflare' : 'Dondominio');

interface AvisoCliente {
  asunto: string;
  titulo: string;
  entradilla: string;
  parrafos: string[];
  correoTitular?: string | null;
}

const COMO_RECONOCERLO = (dominio: string): string =>
  `El mensaje auténtico nombra ${dominio} y solo pide confirmar tu dirección de correo. **Si te pide una contraseña, los datos de tu tarjeta o un pago, no es auténtico:** no pulses nada y contesta a este correo.`;

function pedirConfirmacion(f: Fila, o: { recordatorio: boolean; reenviado: boolean; correo: string | null }): AvisoCliente {
  const quien = nombreDe(f);
  const cf = f.registrador === 'cloudflare';
  const pide = `${quien}, la empresa donde está registrado ${f.dominio}, te pide que confirmes tu dirección de correo como titular. Lo hace en un mensaje suyo, que puede llegar en inglés.`;
  return {
    asunto: o.recordatorio ? `Recordatorio: confirma el correo de ${f.dominio}` : `Confirma el correo de ${f.dominio}`,
    titulo: 'Confirma el correo de tu dominio',
    entradilla: `Busca el mensaje de ${quien} y pulsa su enlace.`,
    parrafos: [
      // De Cloudflare no se sabe si ya lo ha hecho; de Dondominio, sí.
      o.recordatorio && cf ? `${pide} Si ya lo has confirmado, no tienes que hacer nada más.` : pide,
      `**Busca ese mensaje y pulsa su enlace de confirmación.** ${o.reenviado ? `Hemos pedido a ${quien} que te lo envíe de nuevo. ` : ''}Mira también en la carpeta de correo no deseado.`,
      COMO_RECONOCERLO(f.dominio),
      o.recordatorio
        ? 'Si no lo confirmas, el dominio puede quedar suspendido y tu web y tu correo dejarán de funcionar.'
        : `Confírmalo en un plazo de ${PLAZO_DIAS} días: si no, el dominio puede quedar suspendido y tu web y tu correo dejarán de funcionar.`,
    ],
    correoTitular: o.correo,
  };
}

function avisoSuspendido(f: Fila): AvisoCliente {
  return {
    asunto: `${f.dominio} puede estar suspendido`,
    titulo: 'Tu dominio puede estar suspendido',
    entradilla: 'Confirma tu correo para que vuelva a funcionar.',
    parrafos: [
      `${f.dominio} ha dejado de usar sus servidores DNS. Suele ocurrir cuando ${nombreDe(f)}, la empresa donde está registrado, no ha recibido la confirmación del correo del titular. Mientras tanto, tu web y tu correo pueden no funcionar.`,
      `**Busca el mensaje de ${nombreDe(f)} y pulsa su enlace de confirmación.** Puede estar en inglés o en la carpeta de correo no deseado. Al confirmarlo, el dominio se recupera automáticamente.`,
      COMO_RECONOCERLO(f.dominio),
      'Si no encuentras el mensaje o ya lo habías confirmado, contesta a este correo. Ya lo estamos revisando.',
    ],
  };
}

/** `false` si no ha salido: no hay a quién escribir o ha fallado el envío. */
async function escribirAlCliente(f: Fila, a: AvisoCliente): Promise<boolean> {
  // De una cuenta suprimida solo se guarda el correo para la caducidad: lo gestiona una persona.
  const ws = f.workspace_id && !f.titular_correo ? getWorkspace(f.workspace_id) : undefined;
  if (!ws) return false;
  const { correo } = await direccionDeAviso(ws);
  if (!correo) return false;
  const r = await sendBrandMail({
    to: correo,
    subject: a.asunto,
    label: 'Dominio',
    preheader: a.entradilla,
    heading: a.titulo,
    paragraphs: [saludoCorreo(ws.contact_name?.trim() || ws.name), ...a.parrafos],
    details: [{ label: 'Dominio', value: f.dominio }, ...(a.correoTitular ? [{ label: 'Correo que debes confirmar', value: a.correoTitular }] : [])],
    kind: 'domain_verification',
    workspaceId: ws.id,
  });
  if (!r.ok) return false;
  auditSystem('domain_verification_notice_sent', f.dominio, destino(f));
  return true;
}

async function avisarAdministracion(f: Fila, ahora: number, titulo: string, parrafos: string[]): Promise<void> {
  if (f.verif_admin_at !== null && ahora - f.verif_admin_at < ENTRE_AVISOS_ADMIN_MS) return;
  negocioRun('UPDATE registros_dominio SET verif_admin_at = ? WHERE id = ?', ahora, f.id);
  await notifyAdmin({
    subject: `${titulo}: ${f.dominio}`,
    label: 'Dominio',
    heading: titulo,
    alertTitle: `${titulo}: ${f.dominio}`,
    paragraphs: parrafos,
    details: [
      { label: 'Dominio', value: f.dominio },
      { label: 'Registrador', value: nombreDe(f) },
    ],
    workspaceId: f.workspace_id,
    dedupeKey: claveAviso(f),
  });
}

/** Un aviso más al cliente, apuntado solo si ha salido: si no, se repite en la comprobación siguiente. */
async function avisarCliente(f: Fila, ahora: number, a: AvisoCliente): Promise<boolean> {
  if (!(await escribirAlCliente(f, a))) return false;
  negocioRun('UPDATE registros_dominio SET verif_avisos = verif_avisos + 1, verif_aviso_at = ? WHERE id = ?', ahora, f.id);
  return true;
}

async function atenderDondominio(f: Fila, ahora: number): Promise<Estado> {
  const { estado, correo } = await verificacionTitular(f.dominio);
  if (estado === null) return 'sin_dato';
  if (estado === 'verified') return 'confirmado';
  if (estado === 'notapplicable') return 'no_aplica';
  const fallida = estado === 'failed';
  const toca = f.verif_avisos < MAX_AVISOS && (f.verif_aviso_at === null || ahora - f.verif_aviso_at >= ENTRE_AVISOS_MS);
  let sinAvisar = false;
  if (toca) {
    // El primer mensaje lo acaba de enviar Dondominio: solo se repite si caducó o si es un recordatorio.
    const reenviado = (fallida || f.verif_avisos > 0) && (await reenviarVerificacionTitular(f.dominio).then(() => true, () => false));
    sinAvisar = !(await avisarCliente(f, ahora, pedirConfirmacion(f, { recordatorio: f.verif_avisos > 0, reenviado, correo })));
  }
  const agotados = !toca && f.verif_avisos >= MAX_AVISOS && ahora - (f.verif_aviso_at ?? 0) >= ENTRE_AVISOS_MS;
  if (fallida || sinAvisar || agotados) {
    await avisarAdministracion(f, ahora, 'Correo del titular sin confirmar', [
      fallida ? 'Dondominio da por caducada la confirmación del correo del titular y puede suspender el dominio.' : 'El titular no ha confirmado su correo y Dondominio puede suspender el dominio.',
      sinAvisar ? 'No se ha podido avisar al cliente por correo: revisa su dirección y llámale.' : 'El cliente ya está avisado por correo. Llámale para que busque el mensaje de Dondominio y comprueba que su dirección es correcta.',
    ]);
  }
  return fallida ? 'fallida' : 'pendiente';
}

/** ¿Ha dejado el dominio de usar los servidores de su zona? `null` si no se puede saber. */
async function sinSusServidores(dominio: string): Promise<boolean | null> {
  const suyos = await servidoresDeSuZona(dominio);
  if (suyos.length === 0) return null;
  const actuales = await servidoresActuales(dominio);
  // Sin respuesta puede ser el dominio o el DNS de este servidor: decide otro dominio que siempre contesta.
  if (actuales.length === 0 && (await servidoresActuales('cloudflare.com')).length === 0) return null;
  return !usaServidores(actuales, suyos);
}

async function atenderCloudflare(f: Fila, ahora: number): Promise<Estado> {
  const edad = ahora - f.created_at;
  // Un dominio recién registrado tarda en propagarse: hasta el segundo día no se mira su DNS.
  const fuera = edad < 2 * DAY ? false : await sinSusServidores(f.dominio);
  if (fuera === null) return f.verif_estado ?? 'sin_dato';
  if (fuera) {
    if (f.verif_estado !== 'dudoso' && f.verif_estado !== 'suspendido') return 'dudoso';
    let avisado = true;
    if (f.verif_estado === 'dudoso') {
      auditSystem('domain_verification_suspended', f.dominio, destino(f));
      avisado = await escribirAlCliente(f, avisoSuspendido(f));
    }
    await avisarAdministracion(f, ahora, 'Dominio sin sus servidores DNS', [
      'El dominio no usa los servidores DNS de su zona. Cloudflare los cambia cuando el titular no confirma su correo en 15 días.',
      'Comprueba su estado en Cloudflare, en «Registrar», y llama al cliente para que confirme su correo.',
      ...(avisado ? [] : ['No se ha podido avisar al cliente por correo.']),
    ]);
    return 'suspendido';
  }
  const enPlazo = edad < PLAZO_DIAS * DAY;
  const toca = f.verif_avisos === 0 || (f.verif_avisos === 1 && ahora - (f.verif_aviso_at ?? 0) >= RECORDATORIO_CLOUDFLARE_MS);
  if (enPlazo && toca) {
    const salio = await avisarCliente(f, ahora, pedirConfirmacion(f, { recordatorio: f.verif_avisos > 0, reenviado: false, correo: null }));
    if (!salio) {
      await avisarAdministracion(f, ahora, 'Aviso al titular sin enviar', ['Cloudflare pide al titular que confirme su correo y no se ha podido avisar al cliente. Revisa su dirección y llámale.']);
    }
  }
  return 'sin_dato';
}

/** El primer día se mira cada hora, porque la petición puede tardar en constar; una duda, también. */
const espera = (f: Fila, ahora: number): number => (f.verif_estado === 'dudoso' || (f.registrador === 'dondominio' && ahora - f.created_at < DAY && f.verif_avisos === 0) ? HORA : DAY);

let enMarcha = false;

/** Tarea del programador: uno a uno, cada dominio aislado. Nunca lanza ni se solapa. */
export async function verificacionTitularTick(ahora: number): Promise<void> {
  if (enMarcha) return;
  enMarcha = true;
  try {
    const filas = negocioAll<Fila>(
      `SELECT id, dominio, workspace_id, registrador, titular_correo, created_at, verif_estado, verif_at, verif_avisos, verif_aviso_at, verif_admin_at
         FROM registros_dominio
        WHERE estado = 'hecho' AND trasladado_at IS NULL AND fuera_desde IS NULL AND (expira_at IS NULL OR expira_at > ?)
        ORDER BY verif_at, created_at`,
      ahora,
    );
    for (const f of filas) {
      if (f.verif_at !== null && ahora - f.verif_at < espera(f, ahora)) continue;
      try {
        const estado = f.registrador === 'cloudflare' ? await atenderCloudflare(f, ahora) : await atenderDondominio(f, ahora);
        const resuelto = estado === 'confirmado' || estado === 'no_aplica' || (f.verif_estado === 'suspendido' && estado === 'sin_dato');
        if (resuelto) resolveAlertsByDedupe(claveAviso(f));
        if (estado === 'confirmado' && (f.verif_estado === 'pendiente' || f.verif_estado === 'fallida')) auditSystem('domain_verification_done', f.dominio, destino(f));
        negocioRun('UPDATE registros_dominio SET verif_estado = ?, verif_at = ? WHERE id = ?', estado, ahora, f.id);
        // Si más adelante cambia el correo del titular, la petición nueva empieza sus avisos desde cero.
        if (resuelto) negocioRun('UPDATE registros_dominio SET verif_admin_at = NULL WHERE id = ?', f.id);
        if (resuelto && f.registrador !== 'cloudflare') negocioRun('UPDATE registros_dominio SET verif_avisos = 0, verif_aviso_at = NULL WHERE id = ?', f.id);
      } catch (err) {
        // Se conserva lo último que se supo. Tras un corte se repite en una hora; el acceso al registrador ya lo vigilan el saldo y las conexiones.
        const enUnaHora = err instanceof RegistradorError && err.code === 'red';
        negocioRun('UPDATE registros_dominio SET verif_at = ? WHERE id = ?', enUnaHora ? ahora - espera(f, ahora) + HORA : ahora, f.id);
      }
    }
  } catch {
    // La base puede estar cerrándose: se repite en el ciclo siguiente.
  } finally {
    enMarcha = false;
  }
}
