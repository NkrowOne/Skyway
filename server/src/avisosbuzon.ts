/**
 * Aviso al cliente cuando un buzón está casi lleno: un correo al 80 % y otro
 * al 95 % de su espacio, a la dirección de facturación de la cuenta. Solo con
 * `billing.emailOnMailboxFull` (apagado por defecto: es un correo a un tercero).
 *
 * Vive en Skyway y no en Mailway porque aquí está el contacto del cliente; de
 * Mailway solo se lee la ocupación. No cita precios ni ofrece un buzón más:
 * sería una comunicación comercial (Legal, 22-12-2026) y no resuelve el problema.
 *
 * Cada nivel sale una vez por buzón (`avisos_buzon`). Se vuelve a avisar solo si
 * el buzón baja antes del 70 %: con el límite justo en el 80 %, un buzón que
 * oscila alrededor recibiría un correo cada día. Los buzones de una cuenta que
 * suben de nivel a la vez van en el mismo correo.
 */
import { createHash } from 'node:crypto';
import { fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { getBillingAutomation } from './billingsettings';
import { BrandMail, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { CuentaCorreoBuzon, vistaCorreoCuenta } from './cuentacorreo';
import { mailReady } from './correo';
import { listWorkspaces, negocioAll, negocioRun, resolveAlertsByDedupe } from './db';
import { mailwayConfigured } from './mailway';
import { WorkspaceRow } from './types';

const MB = 1024 * 1024;
/** La ocupación cambia despacio: basta con mirarla cuatro veces al día. */
const CADA_MS = 6 * 3_600_000;
/** Por debajo de este porcentaje se olvida el aviso y el buzón puede recibir otro. */
const REARME_PCT = 70;

export type NivelBuzon = 80 | 95;

export interface BuzonCasiLleno {
  id: string;
  email: string;
  usedBytes: number;
  quotaMb: number;
  nivel: NivelBuzon;
}

// ---------------------------------------------------------------------------
// Texto
// ---------------------------------------------------------------------------

function tamano(bytes: number): string {
  const gb = bytes / (1024 * MB);
  const [valor, unidad] = gb >= 1 ? [gb, 'GB'] : [bytes / MB, 'MB'];
  // Hacia abajo: redondear «1,96» a «2 GB de 2 GB» diría que ya está lleno.
  return `${new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 }).format(Math.floor(valor * 10) / 10)}\u00a0${unidad}`;
}

const porcentaje = (b: Pick<BuzonCasiLleno, 'usedBytes' | 'quotaMb'>): number => Math.floor((b.usedBytes / (b.quotaMb * MB)) * 100);

/** Texto del aviso. Pura, para probarla sin correo. */
export function textoBuzonCasiLleno(
  buzones: BuzonCasiLleno[],
): Pick<BrandMail, 'subject' | 'label' | 'preheader' | 'heading' | 'paragraphs' | 'details'> {
  const varios = buzones.length > 1;
  // «Sin espacio» solo si lo están todos: el resumen ya da el porcentaje de cada uno.
  const lleno = buzones.every((b) => porcentaje(b) >= 100);
  const nivel = Math.min(...buzones.map((b) => b.nivel));
  const titulo = varios ? `Tienes ${buzones.length} buzones ${lleno ? 'sin espacio' : 'casi llenos'}` : `Buzón ${lleno ? 'sin espacio' : 'casi lleno'}`;
  const [sujeto, consecuencia] = varios
    ? ['Estos buzones', lleno ? 'están llenos y **no pueden recibir mensajes nuevos**.' : `han superado el ${nivel}\u00a0% de su espacio. **Cuando se llenen, no podrán recibir mensajes nuevos.**`]
    : [`El buzón ${buzones[0].email}`, lleno ? 'está lleno y **no puede recibir mensajes nuevos**.' : `ha alcanzado el ${nivel}\u00a0% de su espacio. **Cuando se llene, no podrá recibir mensajes nuevos.**`];
  return {
    subject: varios ? titulo : `${titulo}: ${buzones[0].email}`,
    label: 'Correo',
    preheader: 'Cómo liberar espacio para seguir recibiendo correo.',
    heading: titulo,
    paragraphs: [
      `${sujeto} ${consecuencia}`,
      '**Liberar espacio**\nGuarda antes una copia de los mensajes que debas conservar, como facturas o contratos. Elimina los mensajes con archivos adjuntos grandes que ya no necesites. Después, vacía la papelera y la carpeta de correo no deseado.',
      'Si necesitas más espacio, responde a este correo y te indicaremos las opciones disponibles.',
    ],
    details: buzones.map((b) => ({ label: b.email, value: `${porcentaje(b)}\u00a0% (${tamano(b.usedBytes)} de ${tamano(b.quotaMb * MB)})` })),
  };
}

// ---------------------------------------------------------------------------
// Revisión de una cuenta
// ---------------------------------------------------------------------------

/** Buzones que han subido de nivel desde su último aviso. Olvida los que ya no existen o se han vaciado. */
function buzonesPorAvisar(workspaceId: string, buzones: CuentaCorreoBuzon[]): BuzonCasiLleno[] {
  const avisados = new Map(
    negocioAll<{ mailbox_id: string; nivel: number }>('SELECT mailbox_id, nivel FROM avisos_buzon WHERE workspace_id = ?', workspaceId).map((f) => [f.mailbox_id, f.nivel]),
  );
  const olvidar = (id: string) => negocioRun('DELETE FROM avisos_buzon WHERE workspace_id = ? AND mailbox_id = ?', workspaceId, id);
  const existentes = new Set(buzones.map((b) => b.id));
  for (const id of avisados.keys()) if (!existentes.has(id)) olvidar(id);
  const out: BuzonCasiLleno[] = [];
  for (const b of buzones) {
    // Sin medida no se sabe nada: ni se avisa ni se olvida.
    if (b.usedBytes === null || !(b.quotaMb > 0)) continue;
    const pct = (b.usedBytes / (b.quotaMb * MB)) * 100;
    if (pct < REARME_PCT) {
      if (avisados.has(b.id)) olvidar(b.id);
      continue;
    }
    const nivel: NivelBuzon | null = pct >= 95 ? 95 : pct >= 80 ? 80 : null;
    if (nivel === null || b.status !== 'active' || nivel <= (avisados.get(b.id) ?? 0)) continue;
    out.push({ id: b.id, email: b.email, usedBytes: b.usedBytes, quotaMb: b.quotaMb, nivel });
  }
  return out.sort((a, b) => b.usedBytes / b.quotaMb - a.usedBytes / a.quotaMb);
}

const claveFallo = (workspaceId: string): string => `ws:${workspaceId}:mailbox_full_notice_failed`;

function anotarFallo(ws: WorkspaceRow, detalle: string): void {
  fireWorkspaceAlert({
    severity: 'warning',
    workspaceId: ws.id,
    // Interna: es un fallo nuestro (el cliente nunca ve un tipo que no esté en su lista cerrada).
    type: 'negocio',
    title: `No se ha podido avisar a ${ws.name} de un buzón casi lleno`,
    message: detalle.slice(0, 300),
    explanation: 'Se reintenta cada 6 horas. Si persiste, revisa el correo saliente o el correo de facturación de la cuenta.',
    dedupeKey: claveFallo(ws.id),
    quiet: true,
  });
}

async function revisarCuenta(ws: WorkspaceRow, nowMs: number): Promise<void> {
  const vista = await vistaCorreoCuenta(ws.id, { canManage: true });
  // Con el correo suspendido el aviso no toca: ya tiene el del impago.
  if (!vista.enabled || !vista.canManage) return;
  const buzones = buzonesPorAvisar(ws.id, vista.mailboxes);
  if (buzones.length === 0) return;
  const destino = ws.billing_email?.trim() ?? '';
  if (!destino) return anotarFallo(ws, 'La cuenta no tiene correo de facturación.');
  const texto = textoBuzonCasiLleno(buzones);
  const base = portalPublicUrl();
  const huella = createHash('sha256').update(buzones.map((b) => `${b.id}:${b.nivel}`).sort().join(',')).digest('hex').slice(0, 24);
  const res = await sendBrandMail({
    ...texto,
    to: destino,
    kind: 'mailbox_full',
    workspaceId: ws.id,
    paragraphs: [saludoCorreo(ws.contact_name || ws.name), ...texto.paragraphs],
    action: base ? { label: 'Ver los buzones', url: `${base}/clientes/correo` } : undefined,
    footnote: 'Te enviamos este aviso cuando un buzón alcanza el 80\u00a0% y el 95\u00a0% de su espacio.',
    // Se anota después de enviar: si un reinicio cae entre medias, esta clave evita el segundo correo.
    idempotencyKey: `buzon-lleno:${ws.id}:${huella}`,
  });
  if (!res.ok) return anotarFallo(ws, res.error);
  for (const b of buzones) {
    negocioRun(
      `INSERT INTO avisos_buzon (workspace_id, mailbox_id, nivel, enviado_en) VALUES (?, ?, ?, ?)
       ON CONFLICT (workspace_id, mailbox_id) DO UPDATE SET nivel = excluded.nivel, enviado_en = excluded.enviado_en`,
      ws.id,
      b.id,
      b.nivel,
      nowMs,
    );
  }
  resolveAlertsByDedupe(claveFallo(ws.id));
  auditSystem('mailbox_full_notice_sent', `${ws.name}: ${buzones.length} ${buzones.length === 1 ? 'buzón' : 'buzones'}`, { type: 'workspace', id: ws.id });
}

// ---------------------------------------------------------------------------
// Ciclo
// ---------------------------------------------------------------------------

let ultimaMs = 0;
let enCurso = false;

/** Solo para las pruebas: la siguiente llamada revisa sin esperar 6 horas. */
export function olvidarRevisionBuzones(): void {
  ultimaMs = 0;
}

/** Revisión de todas las cuentas activas. Nunca lanza ni se solapa; un fallo de una cuenta no afecta a las demás. */
export async function avisosBuzonTick(nowMs: number): Promise<void> {
  if (enCurso || nowMs - ultimaMs < CADA_MS) return;
  if (!getBillingAutomation().emailOnMailboxFull || !mailwayConfigured() || !mailReady()) return;
  enCurso = true;
  ultimaMs = nowMs;
  try {
    for (const ws of listWorkspaces()) {
      if (ws.status !== 'active') continue;
      try {
        await revisarCuenta(ws, nowMs);
      } catch {
        // Mailway sin respuesta: ya tiene su propia alerta y se vuelve a mirar en la siguiente revisión.
      }
    }
  } finally {
    enCurso = false;
  }
}
