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
import { leerServidores, usaServidores } from './dnspropio';
import { RegistradorError, caducidadEnRegistrador, reenviarVerificacionTitular, servidoresDeSuZona, verificacionTitular } from './registrador';
import type { WorkspaceRow } from './types';

const HORA = 60 * 60_000;
const DAY = 24 * HORA;
/** Plazo de ICANN antes de suspender el dominio (developers.cloudflare.com/registrar/troubleshooting y dondominio.com/en/help/259). */
const PLAZO_DIAS = 15;
const RECORDATORIO_CLOUDFLARE_MS = 7 * DAY;
const MAX_AVISOS = 3;
const ENTRE_AVISOS_MS = 4 * DAY;
/** Cada uno es un correo del registrador al titular: tienen su propio tope, salga o no el aviso de Nubimio. */
const MAX_REENVIOS = 3;
const ENTRE_REENVIOS_MS = 4 * DAY;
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
  verif_reenvios: number;
  verif_reenvio_at: number | null;
}

const destino = (f: Fila) => (f.workspace_id ? { type: 'workspace', id: f.workspace_id } : undefined);
const claveAviso = (f: Fila): string => `verificacion-dominio:${f.dominio}:titular`;
const nombreDe = (f: Fila): string => (f.registrador === 'cloudflare' ? 'Cloudflare' : 'Dondominio');

type Tipo = 'primero' | 'recordatorio' | 'suspendido';

/** Lo que hay que decirle al cliente sobre un dominio. Los iguales de una cuenta van en un solo correo. */
interface Aviso {
  tipo: Tipo;
  /** El registrador ha aceptado repetir su mensaje. */
  reenviado: boolean;
  /** La petición es de hoy y quedan los 15 días enteros. Si no, no se sabe cuántos quedan y no se dice un número. */
  plazoEntero: boolean;
  /** La dirección que debe confirmar, si se sabe. */
  correo: string | null;
}

/** Qué ha resultado de mirar un dominio: su estado, el aviso que toca y lo que pueda necesitar la administración. */
interface Revision {
  estado: Estado;
  aviso?: Aviso;
  /** Título y párrafos, sabiendo ya si el cliente ha quedado avisado. */
  administracion?: (avisado: boolean) => [string, string[]] | null;
}

interface TextoAviso {
  asunto: string;
  titulo: string;
  entradilla: string;
  parrafos: string[];
}

const enLista = (d: string[]): string => (d.length < 2 ? (d[0] ?? '') : `${d.slice(0, -1).join(', ')} y ${d[d.length - 1]}`);

const comoReconocerlo = (dominios: string[]): string =>
  `El mensaje auténtico ${dominios.length > 1 ? 'menciona uno de tus dominios' : `menciona ${dominios[0]}`} y solo pide confirmar tu dirección de correo. **Si te pide una contraseña, los datos de tu tarjeta o un pago, no es auténtico:** no pulses ningún enlace y responde a este correo.`;

const SIN_ENCONTRARLO = 'Revisa también la carpeta de correo no deseado. Si no lo encuentras, responde a este correo.';

function pedirConfirmacion(cloudflare: boolean, quien: string, dominios: string[], a: Aviso): TextoAviso {
  const varios = dominios.length > 1;
  const cuales = varios ? 'tus dominios' : dominios[0];
  const recordatorio = a.tipo === 'recordatorio';
  const consecuencia = varios ? 'los dominios pueden quedar suspendidos' : 'el dominio puede quedar suspendido';
  return {
    asunto: recordatorio ? `Recordatorio: confirma el correo de ${cuales}` : `Confirma el correo de ${cuales}`,
    titulo: varios ? 'Confirma el correo de tus dominios' : 'Confirma el correo de tu dominio',
    entradilla: `Busca el mensaje de ${quien} y pulsa su enlace.`,
    parrafos: [
      `**Busca el mensaje de ${quien} y pulsa su enlace de confirmación.** ${a.reenviado ? `Hemos solicitado a ${quien} que te envíe de nuevo el mensaje. ` : ''}${SIN_ENCONTRARLO}`,
      recordatorio
        ? `Si no lo confirmas, ${consecuencia} y tu web y tu correo dejarán de funcionar.`
        : `${a.plazoEntero ? `Confírmalo en un plazo de ${PLAZO_DIAS} días` : 'Confírmalo cuanto antes'}: si no, ${consecuencia} y tu web y tu correo dejarán de funcionar.`,
      `${quien} es la empresa en la que ${varios ? `están registrados ${enLista(dominios)}` : `está registrado ${dominios[0]}`}. Solicita al titular que confirme su dirección de correo. El mensaje puede llegar en inglés.`,
      // Cloudflare no dice si ya está hecho ni si hacía falta.
      ...(cloudflare ? ['Si ya has confirmado esa dirección, ahora o con otro dominio, no tienes que hacer nada más.'] : []),
      comoReconocerlo(dominios),
    ],
  };
}

function avisoSuspendido(quien: string, dominios: string[]): TextoAviso {
  const varios = dominios.length > 1;
  return {
    asunto: varios ? 'Tus dominios pueden estar suspendidos' : `${dominios[0]} puede estar suspendido`,
    titulo: varios ? 'Tus dominios pueden estar suspendidos' : 'Tu dominio puede estar suspendido',
    entradilla: 'Confirma tu correo para que tu web vuelva a funcionar.',
    parrafos: [
      `**Busca el mensaje de ${quien} y pulsa su enlace de confirmación.** Puede estar en inglés o en la carpeta de correo no deseado. Al confirmarlo, ${varios ? 'los dominios se recuperan' : 'el dominio se recupera'} automáticamente.`,
      `${enLista(dominios)} ${varios ? 'han dejado de usar sus' : 'ha dejado de usar sus'} servidores DNS. Suele ocurrir cuando ${quien}, la empresa donde ${varios ? 'están registrados' : 'está registrado'}, no ha recibido la confirmación del correo del titular. Mientras tanto, tu web y tu correo pueden no funcionar.`,
      comoReconocerlo(dominios),
      'Si no encuentras el mensaje o ya habías confirmado la dirección, responde a este correo. Ya estamos revisando la incidencia.',
    ],
  };
}

/** A quién se escribe por un dominio, o `null` si no hay a quién. */
async function destinatario(f: Fila): Promise<{ ws: WorkspaceRow; correo: string } | null> {
  // De una cuenta suprimida solo se guarda el correo para la caducidad: lo gestiona una persona.
  const ws = f.workspace_id && !f.titular_correo ? getWorkspace(f.workspace_id) : undefined;
  const correo = ws && (await direccionDeAviso(ws)).correo;
  return ws && correo ? { ws, correo } : null;
}

/** `false` si no ha salido: no hay a quién escribir o ha fallado el envío. */
async function escribirAlCliente(filas: Fila[], a: Aviso): Promise<boolean> {
  const [f] = filas;
  const quien = await destinatario(f);
  if (!quien) return false;
  const { ws, correo } = quien;
  const dominios = filas.map((x) => x.dominio);
  const t = a.tipo === 'suspendido' ? avisoSuspendido(nombreDe(f), dominios) : pedirConfirmacion(f.registrador === 'cloudflare', nombreDe(f), dominios, a);
  const r = await sendBrandMail({
    to: correo,
    subject: t.asunto,
    label: 'Dominio',
    preheader: t.entradilla,
    heading: t.titulo,
    paragraphs: [saludoCorreo(ws.contact_name?.trim() || ws.name), ...t.parrafos],
    details: [
      { label: dominios.length > 1 ? 'Dominios' : 'Dominio', value: dominios.join(', ') },
      ...(a.correo ? [{ label: 'Correo que debes confirmar', value: a.correo }] : []),
    ],
    kind: 'domain_verification',
    workspaceId: ws.id,
  });
  return r.ok;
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

/** Pide al registrador que repita su mensaje, con tope. Se anota antes de pedirlo: si algo falla después, ya cuenta. */
async function pedirReenvio(f: Fila, ahora: number): Promise<boolean> {
  if (f.verif_reenvios >= MAX_REENVIOS || (f.verif_reenvio_at !== null && ahora - f.verif_reenvio_at < ENTRE_REENVIOS_MS)) return false;
  // Sin nadie a quien explicárselo, un mensaje más del registrador no ayuda.
  if (!(await destinatario(f))) return false;
  negocioRun('UPDATE registros_dominio SET verif_reenvios = verif_reenvios + 1, verif_reenvio_at = ? WHERE id = ?', ahora, f.id);
  return reenviarVerificacionTitular(f.dominio).then(() => true, () => false);
}

async function mirarDondominio(f: Fila, ahora: number): Promise<Revision> {
  const { estado, correo } = await verificacionTitular(f.dominio);
  if (estado === null) return { estado: 'sin_dato' };
  if (estado === 'verified') return { estado: 'confirmado' };
  if (estado === 'notapplicable') return { estado: 'no_aplica' };
  const fallida = estado === 'failed';
  const toca = f.verif_avisos < MAX_AVISOS && (f.verif_aviso_at === null || ahora - f.verif_aviso_at >= ENTRE_AVISOS_MS);
  // El primer mensaje lo acaba de enviar Dondominio: solo se repite si caducó o si es un recordatorio.
  const reenviado = toca && (fallida || f.verif_avisos > 0) && (await pedirReenvio(f, ahora));
  const agotados = !toca && f.verif_avisos >= MAX_AVISOS && ahora - (f.verif_aviso_at ?? 0) >= ENTRE_AVISOS_MS;
  return {
    estado: fallida ? 'fallida' : 'pendiente',
    aviso: toca ? { tipo: f.verif_avisos > 0 ? 'recordatorio' : 'primero', reenviado, plazoEntero: !fallida && ahora - f.created_at < DAY, correo } : undefined,
    administracion: (avisado) =>
      !fallida && avisado && !agotados
        ? null
        : [
            'Correo del titular sin confirmar',
            [
              fallida ? 'Dondominio da por caducada la confirmación del correo del titular y puede suspender el dominio.' : 'El titular no ha confirmado su correo y Dondominio puede suspender el dominio.',
              avisado ? 'El cliente ya está avisado por correo. Llámale para que busque el mensaje de Dondominio y comprueba que su dirección es correcta.' : 'No se ha podido avisar al cliente por correo: revisa su dirección y llámale.',
            ],
          ],
  };
}

/** ¿Ha dejado el dominio de usar los servidores de su zona? `null` si no se puede saber. */
async function sinSusServidores(dominio: string): Promise<boolean | null> {
  const suyos = await servidoresDeSuZona(dominio);
  if (suyos.length === 0) return null;
  const actuales = await leerServidores(dominio);
  if (actuales === null) return null;
  // «No existe» puede ser del dominio o del DNS de este servidor: decide otro dominio que siempre contesta.
  if (actuales.length === 0 && !(await leerServidores('cloudflare.com'))?.length) return null;
  return !usaServidores(actuales, suyos);
}

/** ¿Sigue el dominio en la cuenta del registrador? Si no, el cliente se lo ha llevado: otros servidores DNS son lo normal. */
async function sigueEnLaCuenta(dominio: string): Promise<boolean> {
  try {
    await caducidadEnRegistrador(dominio);
    return true;
  } catch (e) {
    if (e instanceof RegistradorError && e.code === 'no_en_cuenta') return false;
    throw e;
  }
}

async function mirarCloudflare(f: Fila, ahora: number): Promise<Revision> {
  const edad = ahora - f.created_at;
  // Un dominio recién registrado tarda en propagarse: hasta el segundo día no se mira su DNS.
  const fuera = edad < 2 * DAY ? false : await sinSusServidores(f.dominio);
  if (fuera === null) return { estado: f.verif_estado ?? 'sin_dato' };
  if (fuera) {
    if (f.verif_estado !== 'dudoso' && f.verif_estado !== 'suspendido') return { estado: 'dudoso' };
    if (!(await sigueEnLaCuenta(f.dominio))) return { estado: 'sin_dato' };
    return {
      estado: 'suspendido',
      aviso: f.verif_estado === 'dudoso' ? { tipo: 'suspendido', reenviado: false, plazoEntero: false, correo: null } : undefined,
      administracion: (avisado) => [
        'Dominio sin sus servidores DNS',
        [
          'El dominio no usa los servidores DNS de su zona. Cloudflare los cambia cuando el titular no confirma su correo en 15 días.',
          'Comprueba su estado en Cloudflare, en «Registrar», y llama al cliente para que confirme su correo.',
          ...(avisado ? [] : ['No se ha podido avisar al cliente por correo.']),
        ],
      ],
    };
  }
  const toca = f.verif_avisos === 0 || (f.verif_avisos === 1 && ahora - (f.verif_aviso_at ?? 0) >= RECORDATORIO_CLOUDFLARE_MS);
  if (edad >= PLAZO_DIAS * DAY || !toca) return { estado: 'sin_dato' };
  return {
    estado: 'sin_dato',
    aviso: { tipo: f.verif_avisos > 0 ? 'recordatorio' : 'primero', reenviado: false, plazoEntero: edad < DAY, correo: null },
    administracion: (avisado) => (avisado ? null : ['Aviso al titular sin enviar', ['Cloudflare pide al titular que confirme su correo y no se ha podido avisar al cliente. Revisa su dirección y llámale.']]),
  };
}

/** Guarda lo que se ha visto. Un aviso cuenta solo si ha salido: si no, se repite en la comprobación siguiente. */
async function guardar(f: Fila, r: Revision, avisado: boolean, ahora: number): Promise<void> {
  // Sin haber podido avisar de la suspensión sigue en duda, y el aviso se repite en la lectura siguiente.
  const estado = r.estado === 'suspendido' && !avisado ? 'dudoso' : r.estado;
  if (r.aviso && avisado) {
    auditSystem('domain_verification_notice_sent', f.dominio, destino(f));
    if (r.aviso.tipo !== 'suspendido') negocioRun('UPDATE registros_dominio SET verif_avisos = verif_avisos + 1, verif_aviso_at = ? WHERE id = ?', ahora, f.id);
  }
  if (estado === 'suspendido' && f.verif_estado !== 'suspendido') auditSystem('domain_verification_suspended', f.dominio, destino(f));
  if (r.estado === 'confirmado' && (f.verif_estado === 'pendiente' || f.verif_estado === 'fallida')) auditSystem('domain_verification_done', f.dominio, destino(f));
  negocioRun('UPDATE registros_dominio SET verif_estado = ?, verif_at = ? WHERE id = ?', estado, ahora, f.id);
  const confirmado = r.estado === 'confirmado' || r.estado === 'no_aplica';
  if (confirmado || ((f.verif_estado === 'suspendido' || f.verif_estado === 'dudoso') && estado === 'sin_dato')) {
    resolveAlertsByDedupe(claveAviso(f));
    negocioRun('UPDATE registros_dominio SET verif_admin_at = NULL WHERE id = ?', f.id);
  }
  // Si más adelante cambia el correo del titular, la petición nueva empieza sus avisos desde cero (la fecha del último reenvío se conserva: nunca dos seguidos).
  if (confirmado) negocioRun('UPDATE registros_dominio SET verif_avisos = 0, verif_reenvios = 0, verif_aviso_at = NULL WHERE id = ?', f.id);
  const interno = r.administracion?.(avisado);
  if (interno) await avisarAdministracion(f, ahora, ...interno);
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
      `SELECT id, dominio, workspace_id, registrador, titular_correo, created_at, verif_estado, verif_at, verif_avisos, verif_aviso_at, verif_admin_at, verif_reenvios, verif_reenvio_at
         FROM registros_dominio
        WHERE estado = 'hecho' AND trasladado_at IS NULL AND fuera_desde IS NULL AND (expira_at IS NULL OR expira_at > ?)
        ORDER BY verif_at, created_at`,
      ahora,
    );
    /** Los que comparten cuenta, registrador y aviso, juntos: el cliente recibe un solo correo con la lista. */
    const grupos = new Map<string, { f: Fila; r: Revision }[]>();
    for (const f of filas) {
      if (f.verif_at !== null && ahora - f.verif_at < espera(f, ahora)) continue;
      try {
        const r = f.registrador === 'cloudflare' ? await mirarCloudflare(f, ahora) : await mirarDondominio(f, ahora);
        const clave = r.aviso ? JSON.stringify([f.workspace_id ?? f.id, f.registrador, r.aviso]) : f.id;
        grupos.set(clave, [...(grupos.get(clave) ?? []), { f, r }]);
      } catch (err) {
        // Se conserva lo último que se supo. Tras un corte se repite en una hora; el acceso al registrador ya lo vigilan el saldo y las conexiones.
        const enUnaHora = err instanceof RegistradorError && err.code === 'red';
        negocioRun('UPDATE registros_dominio SET verif_at = ? WHERE id = ?', enUnaHora ? ahora - espera(f, ahora) + HORA : ahora, f.id);
      }
    }
    for (const grupo of grupos.values()) {
      const { aviso } = grupo[0].r;
      const avisado = !aviso || (await escribirAlCliente(grupo.map((x) => x.f), aviso).catch(() => false));
      for (const { f, r } of grupo) await guardar(f, r, avisado, ahora);
    }
  } catch {
    // La base puede estar cerrándose: se repite en el ciclo siguiente.
  } finally {
    enMarcha = false;
  }
}
