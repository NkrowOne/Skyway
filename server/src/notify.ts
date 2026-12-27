import { leerSecreto } from './ajustessecretos';
import { getSetting, setSetting } from './db';
import { enEspera } from './espera';
import { probarClave } from './probarclave';
import { cifrarSecreto, descifrarSecreto } from './registrador';
import { AlertSeverity } from './types';

export interface OutgoingAlert {
  severity: AlertSeverity;
  title: string;
  message: string;
  explanation?: string | null;
  project?: string | null;
  service?: string | null;
  /**
   * Notificación de prueba de Ajustes. El canal de GitHub no abre una incidencia
   * por ella: solo comprueba que la clave puede leer las incidencias del repo.
   */
  prueba?: boolean;
  /** Sale también con el servidor en espera: el aviso de que ha pasado a ese estado. */
  aunEnEspera?: boolean;
}

/** Canal que falló y el motivo (sin URLs ni tokens: solo estado HTTP o código de red). */
export interface ChannelFailure {
  channel: string;
  error: string;
  /** El canal ha dicho que no (clave o dirección mal): repetirlo daría lo mismo. */
  definitivo?: boolean;
}

/** El canal ha contestado con un error. Uno 4xx es suyo; 408, 429 y 5xx se pasan con el tiempo. */
class ErrorDeCanal extends Error {
  constructor(message: string, readonly definitivo: boolean) {
    super(message);
  }
}

const SEVERITY_EMOJI: Record<AlertSeverity, string> = {
  critical: '🔴',
  warning: '🟡',
  info: '🔵',
};

const TIMEOUT_MS = 6000;

/**
 * POST JSON con timeout. Consume SIEMPRE el cuerpo de la respuesta: undici
 * reserva la conexión del pool hasta que el cuerpo se lee o se cancela, y un
 * cuerpo abandonado la dejaba pinzada (con Telegram, que responde por keep-alive,
 * acababan agotándose). El texto leído sirve además para explicar un error HTTP.
 */
async function post(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const detalle = await res.text().catch(() => {
    void res.body?.cancel().catch(() => undefined);
    return '';
  });
  if (!res.ok) {
    const resumen = detalle.replace(/\s+/g, ' ').trim().slice(0, 160);
    const definitivo = res.status < 500 && res.status !== 408 && res.status !== 429;
    throw new ErrorDeCanal(`HTTP ${res.status}${resumen ? `: ${resumen}` : ''}`, definitivo);
  }
}

/** Repositorio «propietario/nombre» al que van los encargos. */
export const REPO_GITHUB_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/**
 * Clave de las incidencias. Se guarda cifrada (AES-256-GCM, con la clave fuera
 * de la base de datos): una copia de `skyway.db` no basta para usarla. Un valor
 * que no se puede descifrar cuenta como ausente.
 */
export function claveIncidenciasGithub(): string | null {
  return descifrarSecreto(getSetting('alertGithubIssuesToken'));
}

/** Guarda la clave cifrada; vacía la quita. */
export function guardarClaveIncidenciasGithub(clave: string): void {
  setSetting('alertGithubIssuesToken', clave ? cifrarSecreto(clave) : null);
}

/** Etiquetas de las incidencias: Programación las busca por `incidencia`. */
const ETIQUETAS_GITHUB = ['skyway', 'incidencia'];

async function github(token: string, metodo: string, ruta: string, cuerpo?: unknown): Promise<unknown> {
  const res = await fetch(`https://api.github.com${ruta}`, {
    method: metodo,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'skyway',
      ...(cuerpo ? { 'content-type': 'application/json' } : {}),
    },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const detalle = await res.text().catch(() => '');
  if (!res.ok) {
    const resumen = detalle.replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error(`HTTP ${res.status}${resumen ? `: ${resumen}` : ''}`);
  }
  return detalle ? JSON.parse(detalle) : null;
}

/** Título de la incidencia: el mismo aviso del mismo servicio da el mismo título. */
export function tituloIncidencia(alert: OutgoingAlert): string {
  const contexto = [alert.project, alert.service].filter(Boolean).join(' / ');
  return `[Skyway] ${alert.title}${contexto ? ` (${contexto})` : ''}`.slice(0, 250);
}

/** El plan ante incidentes vive en el mismo repositorio que recibe los encargos. */
export function cuerpoIncidencia(alert: OutgoingAlert, repo: string): string {
  return [
    `**Gravedad:** ${alert.severity === 'critical' ? 'crítica' : 'aviso'}`,
    alert.project ? `**Proyecto:** ${alert.project}` : null,
    alert.service ? `**Servicio:** ${alert.service}` : null,
    '',
    `**Problema:** ${alert.message}`,
    '',
    `**Arreglo propuesto:** ${alert.explanation || 'el aviso no trae uno; sigue el plan ante incidentes.'}`,
    '',
    `Plan ante incidentes: https://github.com/${repo}/blob/HEAD/docs/INCIDENTES.md. Incidencia creada automáticamente por Skyway con el aviso; ciérrala al resolver el problema.`,
  ]
    .filter((l) => l !== null)
    .join('\n');
}

/**
 * Encargo a Programación: una incidencia de GitHub por aviso. Los avisos ya
 * llegan sin repetir mientras siguen abiertos (`insertAlert`), pero un servicio
 * que cae y vuelve varias veces abriría una incidencia cada vez: si ya hay una
 * abierta con el mismo título, se comenta en ella. Los de información (una
 * recuperación) no abren nada.
 */
async function enviarAGithub(token: string, repo: string, alert: OutgoingAlert): Promise<void> {
  if (alert.severity === 'info' && !alert.prueba) return;
  // Un aviso puede nombrar a un cliente o su dominio. Se mira en cada envío: un repositorio privado puede hacerse público.
  const { private: privado } = (await github(token, 'GET', `/repos/${repo}`)) as { private?: unknown };
  if (privado !== true) throw new Error('el repositorio no es privado y los avisos pueden incluir nombres de clientes');
  if (alert.prueba) {
    await github(token, 'GET', `/repos/${repo}/issues?per_page=1`);
    return;
  }
  const titulo = tituloIncidencia(alert);
  const abiertas = (await github(token, 'GET', `/repos/${repo}/issues?state=open&labels=${ETIQUETAS_GITHUB[0]}&per_page=100`)) as {
    number: number;
    title: string;
    pull_request?: unknown;
  }[];
  const previa = abiertas.find((i) => i.title === titulo && !i.pull_request);
  if (previa) {
    await github(token, 'POST', `/repos/${repo}/issues/${previa.number}/comments`, {
      body: `Se ha vuelto a producir: ${alert.message}`,
    });
    return;
  }
  await github(token, 'POST', `/repos/${repo}/issues`, { title: titulo, body: cuerpoIncidencia(alert, repo), labels: ETIQUETAS_GITHUB });
}

/**
 * Describe un fallo de red sin filtrar la URL (la de Telegram lleva el token):
 * el mensaje de undici es genérico («fetch failed») y el código útil va en `cause`.
 */
function describeError(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: unknown } }).cause;
    const code = typeof cause?.code === 'string' ? cause.code : err.name === 'TimeoutError' ? `timeout ${TIMEOUT_MS} ms` : null;
    return code ? `${err.message} (${code})` : err.message;
  }
  return String(err);
}

/**
 * Envía la alerta a todos los canales configurados (best-effort) y devuelve los
 * que fallaron con su motivo. Los envíos van EN PARALELO: en serie, tres canales
 * con 6 s de timeout cada uno retenían al llamante hasta 18 s. Con `solo`, no
 * repite los canales a los que ya ha llegado.
 */
export async function dispatchToChannelsDetailed(alert: OutgoingAlert, solo?: readonly string[]): Promise<ChannelFailure[]> {
  // En espera, los canales son los del servidor que trabaja: aquí quedan solo en el panel.
  if (enEspera() && !alert.aunEnEspera) return [];
  const context = [alert.project, alert.service].filter(Boolean).join(' / ');
  const text = `${SEVERITY_EMOJI[alert.severity]} [Skyway] ${alert.title}${context ? ` — ${context}` : ''}\n${alert.message}${alert.explanation ? `\n\n${alert.explanation}` : ''}`;

  const todos: { channel: string; run: () => Promise<void> }[] = [];

  const generic = getSetting('alertWebhookUrl');
  if (generic) {
    todos.push({
      channel: 'webhook',
      run: () =>
        post(generic, {
          source: 'skyway',
          severity: alert.severity,
          title: alert.title,
          message: alert.message,
          explanation: alert.explanation ?? null,
          project: alert.project ?? null,
          service: alert.service ?? null,
          ts: Date.now(),
        }),
    });
  }

  const discord = getSetting('alertDiscordUrl');
  if (discord) {
    todos.push({ channel: 'discord', run: () => post(discord, { content: text.slice(0, 1900) }) });
  }

  const tgToken = leerSecreto('alertTelegramToken');
  const tgChat = getSetting('alertTelegramChat');
  if (tgToken && tgChat) {
    todos.push({
      channel: 'telegram',
      run: () => post(`https://api.telegram.org/bot${tgToken}/sendMessage`, { chat_id: tgChat, text: text.slice(0, 4000) }),
    });
  }

  const ghRepo = getSetting('alertGithubRepo');
  const ghToken = claveIncidenciasGithub();
  if (ghRepo && ghToken) {
    todos.push({ channel: 'github', run: () => enviarAGithub(ghToken, ghRepo, alert) });
  }

  const envios = solo ? todos.filter((e) => solo.includes(e.channel)) : todos;
  const resultados = await Promise.allSettled(envios.map((e) => e.run()));
  const failures: ChannelFailure[] = [];
  resultados.forEach((r, i) => {
    if (r.status !== 'rejected') return;
    const definitivo = r.reason instanceof ErrorDeCanal && r.reason.definitivo;
    failures.push({ channel: envios[i].channel, error: describeError(r.reason), ...(definitivo ? { definitivo } : {}) });
  });
  return failures;
}

/**
 * Igual que `dispatchToChannelsDetailed`, pero devuelve solo los nombres de los
 * canales que fallaron (lo que muestra la UI de ajustes).
 */
export async function dispatchToChannels(alert: OutgoingAlert): Promise<string[]> {
  return (await dispatchToChannelsDetailed(alert)).map((f) => f.channel);
}

/** Comprueba cada canal sin enviar nada. Un webhook propio no tiene cómo comprobarse. */
export async function probarCanales(): Promise<void> {
  const tgToken = leerSecreto('alertTelegramToken');
  const tgChat = getSetting('alertTelegramChat');
  const discord = getSetting('alertDiscordUrl');
  const ghRepo = getSetting('alertGithubRepo');
  const ghToken = claveIncidenciasGithub();
  await Promise.all([
    tgToken && tgChat ? probarClave('Telegram', `https://api.telegram.org/bot${tgToken}/getChat?chat_id=${encodeURIComponent(tgChat)}`, { rechazo: [400, 401, 403, 404] }) : null,
    discord ? probarClave('Discord', discord, { rechazo: [401, 403, 404] }) : null,
    // 301: el repositorio ha cambiado de nombre y sigue recibiendo los avisos.
    ghRepo && ghToken ? probarClave('GitHub', `https://api.github.com/repos/${ghRepo}`, { headers: { authorization: `Bearer ${ghToken}`, 'user-agent': 'skyway' }, rechazo: [401, 403, 404], admite: [301] }) : null,
  ]);
}

export function channelsConfigured(): string[] {
  const list: string[] = [];
  if (getSetting('alertWebhookUrl')) list.push('webhook');
  if (getSetting('alertDiscordUrl')) list.push('discord');
  if (leerSecreto('alertTelegramToken') && getSetting('alertTelegramChat')) list.push('telegram');
  if (getSetting('alertGithubRepo') && claveIncidenciasGithub()) list.push('github');
  return list;
}
