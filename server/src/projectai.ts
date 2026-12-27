/**
 * «IA del proyecto»: una clave del gateway de IA (`skai_…`) que Skyway emite
 * para un proyecto, entrega sola a sus servicios en cada despliegue y mide
 * aparte. Quien crea un proyecto la activa con una opción y no tiene que copiar
 * ninguna clave ni escribir ninguna URL.
 *
 * - La clave es una fila más de `workspace_api_keys` (mismo cobro, mismos topes
 *   y mismo corte por impago que las demás), marcada con `project_id`.
 * - El secreto se guarda cifrado (`secret_enc`) porque hay que volver a
 *   entregarlo en cada despliegue; nunca sale por la API después de crearla y
 *   nunca se copia en las variables del servicio, donde quedaría a la vista.
 * - Los contenedores de un proyecto no llegan al panel por la red interna, así
 *   que las URL que se entregan son las públicas del panel.
 * - El consumo es el de las claves que ha tenido el proyecto (`ai_usage_hourly`
 *   ya lleva la clave), también las renovadas.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  AI_PROVIDERS, PROXY_KEY_PREFIX, anyProviderConfigured, asAiProvider, billingViaFor, catalogSalePerMtok, costPlusPrice, currentCycleStartMs,
  getAiAccountDefaults, getAllowedModels, getProviderApiKey, hasCatalogPrices, providerLabel, providerOf, workspaceBillingMode,
} from './aigateway';
import type { AiBillingMode, AiProvider } from './aigateway';
import { ensureFreshPrices, getSyncState } from './aiprices';
import { repartirCentimos } from './aiusage';
import { tieneAsistenteActivo } from './asistente';
import { auditSystem } from './audit';
import { canManageProject, hashApiToken } from './auth';
import { getPortalSettings } from './brandmail';
import { getBillingProfile } from './company';
import { config } from './config';
import {
  aiUsageByKeysAndHour, aiUsageByKeysAndModel, appliedConfigRevs, bumpProjectConfigRev, createWorkspaceApiKey, getLastProjectAiKey, getProject, getProjectAiKey,
  getWorkspace, listProjectAiKeyIds, listServices, negocioAll, revokeProjectAiKeys, servicesWithPendingChanges, updateWorkspaceAi, updateWorkspaceApiKey,
} from './db';
import { aiEndpoints, cycleEndFrom } from './portalai';
import { skywayPublicUrl } from './sso';
import { corteDeCuenta } from './cortado';
import { esCuentaPropia } from './cuentapropia';
import { esCuentaDeCliente } from './legal';
import type { ProjectRow, UserRow, WorkspaceApiKeyRow, WorkspaceRow } from './types';
import { randomToken } from './util';

// ---------- secreto cifrado ----------

const KEY_FILE = 'ai-keys.key';

/** Clave de cifrado de los secretos de «IA del proyecto» (fichero propio, como `servers.key`). */
function claveCifrado(): Buffer {
  const file = path.join(config.dataDir, KEY_FILE);
  try {
    const hex = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  } catch {
    /* todavía no existe */
  }
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, key.toString('hex'), { mode: 0o600, flag: 'wx' });
    return key;
  } catch {
    // Otra llamada la creó entretanto: se usa la que quedó en disco.
    return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  }
}

function cifrar(secret: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', claveCifrado(), iv);
  const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url')}`;
}

function descifrar(enc: string | null | undefined): string | null {
  if (!enc || !enc.startsWith('v1.')) return null;
  try {
    const raw = Buffer.from(enc.slice(3), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', claveCifrado(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// ---------- variables que reciben los servicios ----------

/** Raíces del gateway que esperan los SDK (las mismas que se enseñan en el Área de clientes). */
const endpoints = aiEndpoints;

/** Nombres de variable de cada grupo; `secret` marca las que llevan la clave. */
interface VarGroup {
  /** Si el servicio ya define alguna de estas, el grupo entero no se toca. */
  guard: string[];
  vars: { name: string; value: string; secret: boolean }[];
}

/**
 * Variables de la IA del proyecto. Las `SKYWAY_AI_*` van siempre; los nombres
 * que leen solos los SDK oficiales (`ANTHROPIC_*`, `GEMINI_API_KEY`,
 * `OPENAI_*`…) van por grupos, uno por proveedor con clave del operador: clave y
 * URL juntas o ninguna. Mezclar la URL del gateway con una clave propia del
 * servicio mandaría esa clave al gateway, que la rechazaría.
 */
function varGroups(secret: string): VarGroup[] {
  const e = endpoints();
  const propias: VarGroup['vars'] = [{ name: 'SKYWAY_AI_API_KEY', value: secret, secret: true }];
  if (e.gemini) propias.push({ name: 'SKYWAY_AI_GEMINI_BASE_URL', value: e.gemini, secret: false });
  if (e.openai) propias.push({ name: 'SKYWAY_AI_OPENAI_BASE_URL', value: e.openai, secret: false });
  if (e.anthropic) propias.push({ name: 'SKYWAY_AI_ANTHROPIC_BASE_URL', value: e.anthropic, secret: false });
  // Cada variable propia se entrega por separado: ninguna depende de las demás.
  const groups: VarGroup[] = propias.map((v) => ({ guard: [v.name], vars: [v] }));
  if (e.anthropic) {
    groups.push({
      guard: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
      vars: [
        { name: 'ANTHROPIC_API_KEY', value: secret, secret: true },
        { name: 'ANTHROPIC_BASE_URL', value: e.anthropic, secret: false },
      ],
    });
  }
  if (e.gemini) {
    groups.push({
      guard: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL'],
      vars: [
        { name: 'GEMINI_API_KEY', value: secret, secret: true },
        { name: 'GOOGLE_GEMINI_BASE_URL', value: e.gemini, secret: false },
      ],
    });
  }
  // Solo con la clave de OpenAI del operador: sin ella, un servicio que use el SDK
  // de OpenAI por su cuenta empezaría a llamar a un gateway que no sirve sus modelos.
  if (e.openai && getProviderApiKey('openai')) {
    groups.push({
      guard: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
      vars: [
        { name: 'OPENAI_API_KEY', value: secret, secret: true },
        { name: 'OPENAI_BASE_URL', value: e.openai, secret: false },
      ],
    });
  }
  return groups;
}

/**
 * Añade al entorno de un despliegue las variables de la IA del proyecto, sin
 * pisar nada que el servicio ya defina. Sin clave viva, sin URL pública del
 * panel o sin poder descifrar el secreto no añade nada. Una clave suspendida sí
 * se entrega: el gateway la rechaza mientras dure el corte y vuelve a servir al
 * levantarlo, sin tener que desplegar otra vez.
 */
export function applyProjectAiEnv(env: Record<string, string>, projectId: string): string[] {
  const key = getProjectAiKey(projectId);
  if (!key || !skywayPublicUrl()) return [];
  const secret = descifrar(key.secret_enc);
  if (!secret) return [];
  const added: string[] = [];
  for (const group of varGroups(secret)) {
    if (group.guard.some((name) => env[name] !== undefined)) continue;
    for (const v of group.vars) {
      env[v.name] = v.value;
      added.push(v.name);
    }
  }
  return added;
}

// ---------- quién puede activarla ----------

export type ProjectAiReason =
  | 'no_workspace' | 'no_gateway' | 'no_panel_url' | 'not_enabled' | 'suspended' | 'self_service_disabled' | 'account_inactive' | 'forbidden'
  | 'not_billable';

const REASON_TEXT: Record<ProjectAiReason, string> = {
  no_gateway: 'Falta la clave de un proveedor de IA. Añádela en Contabilidad → IA de los clientes.',
  no_panel_url: 'Falta la dirección pública del panel: sin ella los servicios no pueden llegar al gateway de IA. Indícala en Área de clientes → Conexión con la web pública.',
  no_workspace: 'El proyecto no pertenece a ninguna cuenta de cliente: el consumo de IA no se podría facturar. Asígnalo a una cuenta para activar la IA.',
  forbidden: 'Solo la administración o el propietario de la cuenta pueden gestionar la IA del proyecto.',
  account_inactive: 'La cuenta está suspendida: no se puede activar la IA.',
  suspended: 'La cuenta está suspendida por impago: no se pueden emitir claves de IA hasta regularizar el pago.',
  self_service_disabled: 'La gestión de las claves de IA está desactivada. Solicítala a la administración.',
  not_enabled: 'La IA no está activada para esta cuenta. Solicita su activación a la administración.',
  not_billable: 'Ningún modelo de IA tiene precio con el que cobrar a esta cuenta. Revisa los precios por modelo en Contabilidad → IA → Beneficio por modelo.',
};

export const reasonText = (reason: ProjectAiReason): string => REASON_TEXT[reason];

/**
 * Lo máximo al mes que se puede comprometer sin la sesión de una persona, sumando
 * toda la IA de la empresa (Eduardo, 25-12-2026: «tope de 30 € mes»). Está en el
 * código a propósito: ningún token puede subirlo.
 */
export const TOPE_SIN_SESION_CENTS = 3_000;

/**
 * Lo que ya compromete este mes el resto de la IA de la empresa: el presupuesto de
 * cada clave viva, también las creadas con sesión, y lo gastado por las revocadas,
 * para que desactivarla o eliminar un proyecto no estrene tope. Además de las
 * claves de la empresa cuenta la IA incluida de cualquier cuenta sin contrato, que
 * también la paga la empresa. `salvo` es el proyecto (o la clave suelta) que cambia.
 */
function comprometidoEnOtras(salvo: string): number {
  const porGrupo = new Map<string, number>();
  for (const k of negocioAll<WorkspaceApiKeyRow>('SELECT * FROM workspace_api_keys')) {
    const grupo = k.project_id ?? k.id;
    const ws = grupo === salvo ? undefined : getWorkspace(k.workspace_id);
    if (!ws || !(esCuentaPropia(ws.id) || (k.incluida && !esCuentaDeCliente(ws.id)))) continue;
    const gastado = k.cycle_anchor === currentCycleStartMs(ws.billing_day) ? k.spend_cents_cycle : 0;
    // Una clave sin presupuesto no tiene límite: ocupa el tope entero.
    const suyo = k.status === 'revoked' ? gastado : Math.max(gastado, k.budget_cents_month ?? TOPE_SIN_SESION_CENTS);
    // La clave nueva de un proyecto hereda el gasto de la anterior: cuenta la mayor, no la suma.
    porGrupo.set(grupo, Math.max(porGrupo.get(grupo) ?? 0, suyo));
  }
  return [...porGrupo.values()].reduce((a, b) => a + b, 0);
}

/**
 * Lanza si, sin la sesión de una persona, no se puede dar ese presupuesto a la IA
 * de un proyecto (o a una clave) de la empresa. Se llama justo antes de escribir y
 * sin esperas entre medias: SQLite es síncrono, así que dos peticiones a la vez no
 * pueden pasar juntas.
 */
export function exigirTopeSinSesion(grupo: string, presupuesto: number | null | undefined): void {
  if (!presupuesto) throw new ProjectAiError(400, 'budget_required', 'Sin la sesión de una persona, la IA necesita un presupuesto mensual (budgetCentsMonth).');
  const disponible = Math.max(0, TOPE_SIN_SESION_CENTS - comprometidoEnOtras(grupo));
  if (presupuesto > disponible) {
    const euros = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');
    throw new ProjectAiError(
      409, 'budget_over_cap',
      `Sin la sesión de una persona, la IA de la empresa no puede pasar de ${euros(TOPE_SIN_SESION_CENTS)} € al mes en total. Quedan ${euros(disponible)} €.`,
    );
  }
}

/** Error de una acción de «IA del proyecto», con el estado HTTP y un código estable para el panel. */
export class ProjectAiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Por qué este usuario no puede activar la IA en un proyecto de esta cuenta
 * (null si puede). La administración no necesita que la cuenta tenga la IA
 * activada: al activar la del proyecto se activa la de la cuenta.
 */
export function projectAiBlock(user: UserRow, ws: WorkspaceRow | undefined, canManage: boolean): ProjectAiReason | null {
  if (!anyProviderConfigured()) return 'no_gateway';
  if (!skywayPublicUrl()) return 'no_panel_url';
  if (!ws) return 'no_workspace';
  if (!canManage) return 'forbidden';
  if (ws.status !== 'active' || corteDeCuenta(ws.id) === 'contrato') return 'account_inactive';
  if (ws.ai_suspended) return 'suspended';
  if (user.role !== 'admin') {
    if (!getPortalSettings().selfService.ai) return 'self_service_disabled';
    if (!ws.ai_enabled) return 'not_enabled';
  }
  return null;
}

export interface AiAvailability {
  available: boolean;
  canActivate: boolean;
  reason: ProjectAiReason | null;
  reasonText: string | null;
}

/**
 * Si se puede ofrecer «Activar la IA en este proyecto» al crear uno. Para un
 * propietario se mira su cuenta; para la administración, la cuenta elegida si
 * ya se sabe (si no, basta con que el gateway esté listo).
 */
export function aiAvailability(user: UserRow, workspaceId?: string | null): AiAvailability {
  const wsId = user.role === 'admin' ? workspaceId ?? null : user.workspace_id;
  const ws = wsId ? getWorkspace(wsId) : undefined;
  let reason = projectAiBlock(user, ws, user.role === 'admin' || user.role === 'owner');
  // Sin cuenta elegida todavía, la administración ve la opción: la cuenta se comprueba al crear.
  if (reason === 'no_workspace' && user.role === 'admin' && !wsId) reason = null;
  const available = reason !== 'no_gateway' && reason !== 'no_panel_url';
  return { available, canActivate: reason === null, reason, reasonText: reason ? REASON_TEXT[reason] : null };
}

// ---------- con qué se cobra ----------

interface ProviderStatus {
  provider: AiProvider;
  configured: boolean;
  billable: boolean;
  models: number;
  problem: string | null;
}

interface SalePrice {
  provider: AiProvider;
  model: string;
  currency: string;
  inCentsMtok: number;
  cacheCentsMtok: number;
  outCentsMtok: number;
}

/** micro-céntimos/Mtok de coste → céntimos/Mtok de venta con el margen del modelo (4 decimales). */
function ventaCentsMtok(costMicros: number, marginPct: number): number {
  const m = Math.max(0, Math.min(95, marginPct || 0));
  return Math.round((costMicros / 1e6 / (1 - m / 100)) * 10000) / 10000;
}

/**
 * Qué puede usar la cuenta y a qué precio de VENTA: por proveedor, si tiene
 * clave del operador y con qué cobrar; por modelo permitido, su tarifa por
 * millón de tokens. `mode` permite calcularlo para un modo de cobro distinto
 * del que tiene la cuenta (lo usa la activación antes de decidir cambiarlo).
 */
function tarifasDeLaCuenta(ws: WorkspaceRow, mode?: AiBillingMode): { providers: ProviderStatus[]; prices: SalePrice[]; catalogo: boolean } {
  const cuenta: WorkspaceRow = mode ? { ...ws, ai_billing_mode: mode } : ws;
  const allowed = getAllowedModels();
  const prices: SalePrice[] = [];
  let catalogo = false;
  const providers = AI_PROVIDERS.map((provider): ProviderStatus => {
    const nombre = providerLabel(provider);
    const configured = !!getProviderApiKey(provider);
    const models = allowed.filter((m) => providerOf(m) === provider);
    if (!configured) return { provider, configured, billable: false, models: 0, problem: `Falta la clave de ${nombre} del operador.` };
    if (models.length === 0) return { provider, configured, billable: false, models: 0, problem: `No hay ningún modelo de ${nombre} permitido.` };
    if (billingViaFor(cuenta, provider) === 'catalog') {
      const sale = hasCatalogPrices(ws.id) ? catalogSalePerMtok(ws.id) : null;
      if (!sale) {
        return { provider, configured, billable: false, models: 0, problem: 'La cuenta no tiene contratados los productos de IA del catálogo (entrada, caché y salida).' };
      }
      catalogo = true;
      for (const model of models) prices.push({ provider, model, currency: getBillingProfile().currency, ...sale });
      return { provider, configured, billable: true, models: models.length, problem: null };
    }
    let conPrecio = 0;
    for (const model of models) {
      const row = costPlusPrice(model);
      if (!row) continue;
      conPrecio += 1;
      prices.push({
        provider,
        model,
        currency: row.currency,
        inCentsMtok: ventaCentsMtok(row.cost_micros_in, row.margin_pct),
        cacheCentsMtok: ventaCentsMtok(row.cost_micros_cache, row.margin_pct),
        outCentsMtok: ventaCentsMtok(row.cost_micros_out, row.margin_pct),
      });
    }
    const sinPrecio = models.length - conPrecio;
    return {
      provider,
      configured,
      billable: conPrecio > 0,
      models: conPrecio,
      problem: conPrecio === 0 ? `Ningún modelo de ${nombre} tiene precio todavía.` : sinPrecio > 0 ? `${sinPrecio} modelo(s) de ${nombre} no tienen precio y no se pueden usar.` : null,
    };
  });
  prices.sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  return { providers, prices, catalogo };
}

// ---------- activar, renovar y desactivar ----------

/** Lo incluido no lo paga el cliente: sin un tope, un fallo de su web lo pagaría entero el operador. */
export const SIN_PRESUPUESTO = 'Una IA incluida en el servicio necesita un presupuesto mensual: ese consumo no se factura al cliente.';

const ASISTENTE_ACTIVO = 'El proyecto tiene un asistente con IA que ya se cobra por conversaciones: su uso no se puede facturar aparte. Desactiva antes el asistente.';

export interface ProjectAiLimits {
  /** Su consumo va incluido en el servicio contratado: no se factura. */
  included?: boolean;
  budgetCentsMonth?: number | null;
  rateLimitRpm?: number | null;
  /** La activa un token de API, sin una persona delante: siempre incluida y dentro de `TOPE_SIN_SESION_CENTS`. */
  sinSesion?: boolean;
}

/** Emite la clave del proyecto y la guarda (hash para el gateway, secreto cifrado para los despliegues). */
function emitirClave(
  project: ProjectRow,
  ws: WorkspaceRow,
  user: UserRow | null,
  campos: Pick<WorkspaceApiKeyRow, 'budget_cents_month' | 'rate_limit_rpm'> & Partial<Pick<WorkspaceApiKeyRow, 'spend_cents_cycle' | 'cycle_anchor' | 'incluida'>>,
): { secret: string; row: WorkspaceApiKeyRow } {
  const secret = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
  const row = createWorkspaceApiKey({
    workspace_id: ws.id,
    name: `IA del proyecto ${project.name}`.slice(0, 60),
    key_hash: hashApiToken(secret),
    prefix: secret.slice(0, PROXY_KEY_PREFIX.length + 8),
    // Sin lista propia: hereda los modelos permitidos por el operador.
    allowed_models: '[]',
    created_by: user?.id ?? null,
    project_id: project.id,
    secret_enc: cifrar(secret),
    ...campos,
  });
  // La clave llega a los servicios en el despliegue: quedan con cambios sin aplicar.
  bumpProjectConfigRev(project.id, { sinBases: true });
  return { secret, row };
}

/**
 * Activa la IA de un proyecto: deja la tarifa al día, emite su clave y la deja
 * lista para entregarla en el siguiente despliegue. La administración, además,
 * activa la IA de la cuenta si no lo estaba y, si la cuenta no tiene con qué
 * cobrar por el catálogo, la pasa al cobro por modelo (con aviso): la opción
 * tiene que dejar una clave que funcione, no una que rechace cada petición.
 * Un propietario no cambia nada de la cuenta y no elige presupuesto ni ritmo.
 * Si la clave anterior del proyecto iba incluida en el servicio, la nueva también,
 * con su mismo presupuesto: desactivar y activar no cambia lo contratado.
 */
export async function enableProjectAi(
  projectId: string,
  user: UserRow,
  limits: ProjectAiLimits = {},
): Promise<{ secret: string; row: WorkspaceApiKeyRow; notices: string[] }> {
  // Antes de cualquier comprobación: es lo único asíncrono, y entre comprobar y
  // escribir no puede haber ninguna espera (dos activaciones a la vez).
  await ensureFreshPrices();
  const project = getProject(projectId);
  if (!project) throw new ProjectAiError(404, 'not_found', 'Proyecto no encontrado');
  const ws = project.workspace_id ? getWorkspace(project.workspace_id) : undefined;
  const reason = projectAiBlock(user, ws, canManageProject(user, project));
  if (reason || !ws) throw new ProjectAiError(reason === 'forbidden' ? 403 : 409, reason ?? 'no_workspace', REASON_TEXT[reason ?? 'no_workspace']);
  if (getProjectAiKey(project.id)) throw new ProjectAiError(409, 'already_enabled', 'La IA ya está activada en este proyecto.');
  // Aquí y no en la ruta: después de la espera, dos activaciones a la vez no pueden pasar juntas del tope.
  if (limits.sinSesion) exigirTopeSinSesion(project.id, limits.budgetCentsMonth);

  const isAdmin = user.role === 'admin';
  const notices: string[] = [];
  const defaults = getAiAccountDefaults();
  const anterior = getLastProjectAiKey(project.id, ws.id);
  const heredada = anterior?.incluida ? anterior : undefined;
  const incluida = isAdmin && limits.included !== undefined ? limits.included : !!heredada;
  if (!incluida && tieneAsistenteActivo(project.id)) throw new ProjectAiError(409, 'assistant_active', ASISTENTE_ACTIVO);
  const presupuesto =
    isAdmin && limits.budgetCentsMonth !== undefined ? limits.budgetCentsMonth : incluida && heredada ? heredada.budget_cents_month : defaults.keyBudgetCents;
  if (incluida && presupuesto == null) throw new ProjectAiError(409, 'included_needs_budget', SIN_PRESUPUESTO);
  let modo: AiBillingMode | undefined;
  let tarifas = tarifasDeLaCuenta(ws, incluida ? 'cost_plus' : undefined);
  const gemini = tarifas.providers.find((p) => p.provider === 'gemini')!;
  if (isAdmin && !incluida && gemini.configured && !gemini.billable && workspaceBillingMode(ws) === 'catalog') {
    const porModelo = tarifasDeLaCuenta(ws, 'cost_plus');
    if (porModelo.providers.find((p) => p.provider === 'gemini')!.billable) {
      modo = 'cost_plus';
      tarifas = porModelo;
    }
  }
  if (!tarifas.providers.some((p) => p.billable)) throw new ProjectAiError(409, 'not_billable', REASON_TEXT.not_billable);

  if (isAdmin && !ws.ai_enabled) {
    updateWorkspaceAi(ws.id, { ai_enabled: 1 });
    notices.push(`Se ha activado la IA en la cuenta ${ws.name}.`);
    auditSystem('ws_ai_enabled', `IA activada en la cuenta ${ws.name} al activar la del proyecto ${project.name}`, { type: 'workspace', id: ws.id });
  }
  if (modo) {
    updateWorkspaceAi(ws.id, { ai_billing_mode: modo });
    notices.push(`La cuenta ${ws.name} no tiene contratados los productos de IA del catálogo: su consumo se cobra por modelo (coste del proveedor más el margen de cada modelo).`);
    auditSystem('ws_ai_billing_mode_set', `Cobro por modelo en la cuenta ${ws.name} al activar la IA del proyecto ${project.name}`, { type: 'workspace', id: ws.id });
  }
  for (const p of tarifas.providers) if (p.configured && p.problem) notices.push(p.problem);

  const { secret, row } = emitirClave(project, ws, user, {
    budget_cents_month: presupuesto,
    rate_limit_rpm: isAdmin && limits.rateLimitRpm !== undefined ? limits.rateLimitRpm : defaults.keyRateRpm,
    incluida: incluida ? 1 : 0,
    // El gasto del ciclo sigue: activarla otra vez no estrena presupuesto.
    // Sin sesión se hereda siempre, también de una clave que se facturaba.
    ...(incluida && (heredada || (limits.sinSesion && anterior)) ? { spend_cents_cycle: anterior!.spend_cents_cycle, cycle_anchor: anterior!.cycle_anchor } : {}),
  });
  return { secret, row, notices };
}

/**
 * Renueva la clave del proyecto: revoca la actual y emite otra con los mismos
 * topes. El gasto del ciclo pasa a la clave nueva, para que renovar no sirva
 * para estrenar presupuesto.
 */
export async function rotateProjectAi(projectId: string, user: UserRow): Promise<{ secret: string; row: WorkspaceApiKeyRow }> {
  await ensureFreshPrices();
  const project = getProject(projectId);
  if (!project) throw new ProjectAiError(404, 'not_found', 'Proyecto no encontrado');
  const ws = project.workspace_id ? getWorkspace(project.workspace_id) : undefined;
  const reason = projectAiBlock(user, ws, canManageProject(user, project));
  if (reason || !ws) throw new ProjectAiError(reason === 'forbidden' ? 403 : 409, reason ?? 'no_workspace', REASON_TEXT[reason ?? 'no_workspace']);
  const actual = getProjectAiKey(project.id);
  if (!actual) throw new ProjectAiError(409, 'not_enabled_in_project', 'La IA no está activada en este proyecto.');
  revokeProjectAiKeys(project.id);
  return emitirClave(project, ws, user, {
    budget_cents_month: actual.budget_cents_month,
    rate_limit_rpm: actual.rate_limit_rpm,
    spend_cents_cycle: actual.spend_cents_cycle,
    cycle_anchor: actual.cycle_anchor,
    incluida: actual.incluida,
  });
}

/**
 * Marca si el consumo de la IA del proyecto va incluido en el servicio contratado
 * o se factura. Vale desde la siguiente petición: las ya medidas, y las que están en
 * marcha, conservan el cobro con el que empezaron. La clave no cambia.
 */
export function setProjectAiIncluded(project: ProjectRow, included: boolean, budgetCentsMonth?: number | null): WorkspaceApiKeyRow {
  const key = getProjectAiKey(project.id);
  const ws = project.workspace_id ? getWorkspace(project.workspace_id) : undefined;
  if (!key || !ws) throw new ProjectAiError(409, 'not_enabled_in_project', 'La IA no está activada en este proyecto.');
  const presupuesto = budgetCentsMonth !== undefined ? budgetCentsMonth : key.budget_cents_month;
  if (included && presupuesto == null) throw new ProjectAiError(409, 'included_needs_budget', SIN_PRESUPUESTO);
  if (!included && tieneAsistenteActivo(project.id)) throw new ProjectAiError(409, 'assistant_active', ASISTENTE_ACTIVO);
  // Sin precio no se puede medir el coste, y el gateway rechazaría todas las peticiones.
  if (included && !tarifasDeLaCuenta(ws, 'cost_plus').providers.some((p) => p.billable)) throw new ProjectAiError(409, 'not_billable', REASON_TEXT.not_billable);
  updateWorkspaceApiKey(key.id, { incluida: included ? 1 : 0, budget_cents_month: presupuesto });
  return getProjectAiKey(project.id)!;
}

/**
 * Desactiva la IA del proyecto: revoca su clave (deja de servir al instante) y
 * marca los servicios con cambios sin aplicar, porque siguen teniendo las
 * variables hasta el siguiente despliegue. Idempotente. Devuelve si había clave.
 */
export function disableProjectAi(projectId: string): boolean {
  const revoked = revokeProjectAiKeys(projectId);
  if (revoked > 0) bumpProjectConfigRev(projectId, { sinBases: true });
  return revoked > 0;
}

/** Servicios del proyecto con cambios sin aplicar (para llamarla antes de tocar la clave). */
export function pendingServiceIds(projectId: string): Set<string> {
  return servicesWithPendingChanges(listServices(projectId));
}

// ---------- vista para el panel ----------

const HOUR_MS = 3_600_000;

/** Día natural (hora local del servidor, como los ciclos) de una hora de `ai_usage_hourly`. */
function diaDe(hour: number): string {
  const d = new Date(hour * HOUR_MS);
  const dd = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${dd(d.getMonth() + 1)}-${dd(d.getDate())}`;
}

/**
 * Consumo del proyecto en el ciclo en curso de su cuenta, por modelo y por día.
 * Siempre a precio de venta; el coste del proveedor solo con `conCoste` (la
 * administración). Las filas suman exactamente el total que se enseña.
 */
function consumo(project: ProjectRow, ws: WorkspaceRow, conCoste: boolean) {
  const cycleStart = currentCycleStartMs(ws.billing_day);
  const fromHour = Math.floor(cycleStart / HOUR_MS);
  const toHour = Math.ceil(Date.now() / HOUR_MS) + 1;
  const keyIds = listProjectAiKeyIds(project.id, ws.id);
  const filas = aiUsageByKeysAndModel(ws.id, keyIds, fromHour, toHour);
  const horas = aiUsageByKeysAndHour(ws.id, keyIds, fromHour, toHour);

  // Un mismo modelo puede tener filas en dos monedas o vías: para quien lo mira es un renglón.
  const modelos = new Map<string, { provider: AiProvider; model: string; requests: number; tokensIn: number; tokensCached: number; tokensOut: number; cost: number; sale: number }>();
  for (const r of filas) {
    const k = `${r.provider}\u0000${r.model}`;
    const m = modelos.get(k) ?? { provider: asAiProvider(r.provider), model: r.model, requests: 0, tokensIn: 0, tokensCached: 0, tokensOut: 0, cost: 0, sale: 0 };
    m.requests += r.requests;
    // La escritura de caché es entrada para quien paga: no se le enseña aparte.
    m.tokensIn += r.tokens_in + r.tokens_cache_write;
    m.tokensCached += r.tokens_cache_read;
    m.tokensOut += r.tokens_out;
    m.cost += r.cost_micros;
    m.sale += r.sale_micros;
    modelos.set(k, m);
  }
  const lista = [...modelos.values()];
  const saleCents = Math.round(lista.reduce((s, m) => s + m.sale, 0) / 1e6);
  const costCents = Math.round(lista.reduce((s, m) => s + m.cost, 0) / 1e6);
  const ventaModelo = repartirCentimos(lista.map((m) => m.sale), saleCents);
  const costeModelo = repartirCentimos(lista.map((m) => m.cost), costCents);
  const byModel = lista
    .map(({ cost: _c, sale: _s, ...m }, i) => ({ ...m, saleCents: ventaModelo[i], ...(conCoste ? { costCents: costeModelo[i] } : {}) }))
    .sort((a, b) => b.saleCents - a.saleCents || b.requests - a.requests || a.model.localeCompare(b.model));

  const dias = new Map<string, { requests: number; sale: number }>();
  for (const h of horas) {
    const d = dias.get(diaDe(h.hour)) ?? { requests: 0, sale: 0 };
    d.requests += h.requests;
    d.sale += h.sale_micros;
    dias.set(diaDe(h.hour), d);
  }
  const listaDias = [...dias.entries()].sort(([a], [b]) => a.localeCompare(b));
  const ventaDia = repartirCentimos(listaDias.map(([, d]) => d.sale), saleCents);
  return {
    cycleStart,
    cycleEnd: cycleEndFrom(cycleStart, ws.billing_day),
    currency: filas[0]?.currency || getBillingProfile().currency || 'EUR',
    requests: lista.reduce((s, m) => s + m.requests, 0),
    saleCents,
    ...(conCoste ? { costCents } : {}),
    byModel,
    byDay: listaDias.map(([day, d], i) => ({ day, requests: d.requests, saleCents: ventaDia[i] })),
  };
}

/**
 * Estado de la IA de un proyecto para el panel: si está activada, qué reciben
 * los servicios, a qué precio de venta se cobra y cuánto lleva consumido. Nunca
 * incluye el secreto ni, para quien no es administrador, el coste del proveedor.
 */
export function projectAiView(project: ProjectRow, user: UserRow) {
  const isAdmin = user.role === 'admin';
  const ws = project.workspace_id ? getWorkspace(project.workspace_id) : undefined;
  const canManage = canManageProject(user, project);
  const key = getProjectAiKey(project.id) ?? null;
  const incluida = !!key?.incluida;
  const tarifas = ws ? tarifasDeLaCuenta(ws, incluida ? 'cost_plus' : undefined) : null;
  let reason = projectAiBlock(user, ws, canManage);
  // Un propietario no puede arreglar la falta de precios: se le dice antes de que lo intente.
  if (!reason && tarifas && !isAdmin && !tarifas.providers.some((p) => p.billable)) reason = 'not_billable';
  const cycleStart = ws ? currentCycleStartMs(ws.billing_day) : 0;
  const services = listServices(project.id).filter((s) => s.type !== 'database');
  const desplegados = appliedConfigRevs(services.map((s) => s.id));
  const pendientes = servicesWithPendingChanges(services);
  const sync = getSyncState();
  const largos = (tarifas?.prices ?? []).some((p) => (costPlusPrice(p.model)?.long_threshold_tokens ?? 0) > 0);
  const notas = [
    incluida ? 'El consumo de este proyecto está incluido en el servicio: no se factura aparte.' : null,
    tarifas?.catalogo ? 'Los modelos de Gemini se cobran con los productos de IA contratados por la cuenta.' : null,
    largos ? 'Algunos modelos tienen una tarifa mayor en las peticiones con mucho contexto.' : null,
  ].filter(Boolean);
  return {
    enabled: !!key,
    canManage,
    canActivate: canManage && reason === null,
    reason,
    reasonText: reason ? REASON_TEXT[reason] : null,
    isAdmin,
    account: ws ? { id: ws.id, name: ws.name, aiEnabled: !!ws.ai_enabled, billingMode: workspaceBillingMode(ws) } : null,
    key: key
      ? {
          id: key.id,
          prefix: key.prefix,
          status: key.status === 'suspended' ? ('suspended' as const) : ('active' as const),
          included: incluida,
          // El presupuesto de lo incluido lo pone y lo paga el operador: al cliente no se le enseña.
          budgetCentsMonth: incluida && !isAdmin ? null : key.budget_cents_month,
          // El contador es del ciclo en el que se reancló por última vez.
          spendCentsCycle: key.cycle_anchor === cycleStart && (!incluida || isAdmin) ? key.spend_cents_cycle : 0,
          rateLimitRpm: key.rate_limit_rpm,
          lastUsedAt: key.last_used_at,
          createdAt: key.created_at,
        }
      : null,
    // Lo que recibe un servicio que no define ninguna de estas variables. El valor de las que llevan la clave no se enseña.
    variables: varGroups('').flatMap((g) => g.vars).map((v) => ({ name: v.name, value: v.secret ? null : v.value })),
    endpoints: endpoints(),
    providers: tarifas?.providers ?? [],
    prices: incluida && !isAdmin ? [] : (tarifas?.prices ?? []),
    pricesNote: notas.length ? notas.join(' ') : null,
    pricesUpdatedAt: sync.last?.ok ? sync.lastAt : null,
    services: services.map((s) => ({ id: s.id, name: s.name, deployed: desplegados.has(s.id), pending: pendientes.has(s.id) })),
    usage: ws
      ? consumo(project, ws, isAdmin)
      : { cycleStart: 0, cycleEnd: 0, currency: getBillingProfile().currency || 'EUR', requests: 0, saleCents: 0, byModel: [], byDay: [] },
  };
}
