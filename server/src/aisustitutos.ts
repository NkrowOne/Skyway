/**
 * Cambio automático de los modelos de IA que retira su proveedor (Eduardo,
 * 25-12-2026): nadie tiene que quitarlos ni cambiarlos a mano.
 *
 * La vigilancia (`aiciclo.ts`) lee cada día qué se retira. Aquí se decide:
 *
 * - Si nadie usa el modelo, se deja de ofrecer. Si alguien lo usa, se avisa a su
 *   cuenta y se cambia 7 días antes de la retirada: queda margen para volver atrás.
 * - El sustituto es siempre del MISMO proveedor (otro sería otro encargado del
 *   tratamiento de datos) y cuesta como mucho un `MAX_SUBIDA_PCT` más. Primero, el
 *   que recomienda el proveedor; si no cabe, el más parecido. Si no hay ninguno, no
 *   se cambia nada y se avisa a la administración.
 * - En el gateway basta con apuntarlo: la petición al modelo anterior la atiende el
 *   nuevo (`modeloVigente`). A un servicio que nombra el modelo en una de sus
 *   variables se le cambia esa variable y se despliega con la misma imagen; si el
 *   despliegue falla, la variable vuelve a su valor y sigue la versión en marcha.
 * - Ningún tope cambia. Una subida de precio no se cobra hasta 30 días después del aviso.
 */
import { CambioServicio, guardarSustitucion, modeloVigente, PLAZO_SUBIDA_MS, setSustitucionAutomatica, Sustitucion, sustitucionAutomatica, sustituciones } from './aialias';
import type { AvisoCiclo } from './aiciclofuentes';
import type { ModeloVigilado } from './aiciclo';
import { costPlusPrice, getAllowedModels, saleFromCost, setAllowedModels, workspaceBillingMode } from './aigateway';
import { allowAvailableModels, getAvailableModels, getListUsd, ListPrice } from './aiprices';
import { AiProvider, getProviderApiKey, modeloEnProveedor, providerOf, providerVendor } from './aiproviders';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { BrandMail, canSendMail, saludoCorreo, sendBrandMail } from './brandmail';
import { destinatarioDe } from './clientaccounts';
import {
  activeDeploymentIdsForServices, appliedConfigRevs, bumpConfigRev, getEnv, getProject, getProjectVars, getService, getWorkspace,
  getModelPrice, lastSuccessfulImage, negocioAll, negocioRun, patchEnv, resolveAlertsByDedupe, servicesWithPendingChanges, transaction,
} from './db';
import { triggerDeploy } from './deploy/deployer';
import { imageExists } from './docker/containers';
import { fechaLargaMadrid } from './fechamadrid';
import { markManualAction } from './monitor';
import type { AiModelPriceRow } from './types';
import { esWebSubida } from './webestatica';

const DIA = 86_400_000;
/** «Un poco más caro» (Eduardo, 25-12-2026): lo máximo que puede subir sin preguntar. */
export const MAX_SUBIDA_PCT = 25;
/** Antes de la retirada: si el sustituto falla, el anterior aún responde. */
const ANTELACION_MS = 7 * DIA;
/** Los servicios se despliegan de uno en uno y a esta hora (Madrid): sin copias ni actualizaciones en marcha. */
const HORA_DESDE = 5;
const HORA_HASTA = 8;
const horaMadrid = (ms: number): number => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', hourCycle: 'h23' }).format(ms));

/** Variables que nombran el modelo que usa un programa (sin `SKYWAY_WATCHDOG_MODELS`, que solo informa). */
export const VARIABLES_MODELO = [
  'OPENAI_MODEL', 'ANTHROPIC_MODEL', 'GEMINI_MODEL', 'GOOGLE_GEMINI_MODEL', 'AI_MODEL', 'SKYWAY_AI_MODEL',
  'GEMINI_TRANSLATION_MODEL', 'GEMINI_SOCIAL_MODEL', 'GEMINI_VIDEO_MODEL', 'NUBIMIO_CHAT_MODELO',
];

// ---------- elegir ----------

/** Precio comparable: tres partes de entrada por una de salida, lo habitual en un chat. */
const precioMedio = (p: ListPrice): number => (3 * p.in + p.out) / 4;
const variacion = (antes: ListPrice, despues: ListPrice): number => Math.round((precioMedio(despues) / precioMedio(antes) - 1) * 1000) / 10;
/** La gama dentro de su familia: es lo que dice para qué sirve el modelo. */
const gama = (m: string): string => /flash-lite|nano|mini|luna|terra|sol|astra|flash|pro|haiku|sonnet|opus|fable/.exec(m)?.[0] ?? '';
/** Versiones de prueba, de un sector o de una tarea: no son el equivalente de un modelo general. */
const ESPECIAL = /preview|healthcare|codex|customtools|cyber|latest|mythos|audio|realtime|image|tts/;

export interface Candidatos {
  tarifas: Record<string, ListPrice>;
  /** Modelos que se pueden usar hoy: permitidos o disponibles para la clave del operador. */
  utilizables: Set<string>;
  /** Modelos que el proveedor retira, ha retirado o sustituye. */
  salientes: Map<string, AvisoCiclo>;
}

/** El sustituto de un modelo, de mejor a peor candidato. Pura. */
export function candidatosDe(aviso: AvisoCiclo, c: Candidatos): { model: string; variacionPct: number | null }[] {
  const provider = providerOf(aviso.model);
  const antes = c.tarifas[aviso.model];
  const vale = (m: string) => m !== aviso.model && providerOf(m) === provider && !!c.tarifas[m] && precioMedio(c.tarifas[m]) > 0 && c.utilizables.has(m) && !c.salientes.has(m);
  // El recomendado puede retirarse también: se sigue hasta uno que se quede.
  const oficiales: string[] = [];
  const cola = [...aviso.reemplazos];
  const vistos = new Set<string>();
  while (cola.length && vistos.size < 20) {
    const m = cola.shift()!;
    if (vistos.has(m)) continue;
    vistos.add(m);
    const sale = c.salientes.get(m);
    if (sale) cola.push(...sale.reemplazos);
    else if (vale(m)) oficiales.push(m);
  }
  const conVariacion = (m: string) => ({ model: m, variacionPct: antes ? variacion(antes, c.tarifas[m]) : null });
  // Si el proveedor ya responde con otro y ninguno cabe en el límite, ese es el que se está usando: se
  // adopta y se avisa a la administración (Finanzas, 25-12-2026).
  const impuestos = aviso.estado === 'redirigido' ? oficiales.map(conVariacion) : [];
  // Sin el precio anterior no se puede saber si el nuevo sube: lo decide una persona.
  if (!antes || precioMedio(antes) <= 0) return impuestos;
  const cabe = (x: { variacionPct: number | null }) => x.variacionPct !== null && x.variacionPct <= MAX_SUBIDA_PCT;
  const parecidos = Object.keys(c.tarifas)
    .filter((m) => vale(m) && !oficiales.includes(m) && !ESPECIAL.test(m))
    .map(conVariacion)
    // Mucho más barato es otra categoría de modelo, no un equivalente.
    .filter((x) => cabe(x) && x.variacionPct! >= -60)
    .sort((a, b) => Number(gama(b.model) === gama(aviso.model)) - Number(gama(a.model) === gama(aviso.model)) || Math.abs(a.variacionPct!) - Math.abs(b.variacionPct!) || b.model.localeCompare(a.model));
  return [...[...oficiales.map(conVariacion).filter(cabe), ...parecidos].slice(0, 5), ...impuestos.filter((x) => !cabe(x))];
}

/** Cuándo se cambia uno que alguien usa: 7 días antes de la retirada, o ya si ha ocurrido. */
export function cuandoAplicar(aviso: AvisoCiclo, now: number): number {
  if (aviso.estado !== 'anunciado' || !aviso.fecha) return now;
  return Math.max(now, Date.parse(`${aviso.fecha}T00:00:00Z`) - ANTELACION_MS);
}

// ---------- aviso a las cuentas ----------

const cuentasDe = (m: ModeloVigilado): string[] => [
  ...new Set([...m.cuentas, ...m.proyectos.map((id) => getProject(id)?.workspace_id)].filter((id): id is string => !!id && !!getWorkspace(id))),
];

interface Subida { pct: number; antes: string; despues: string }

/** Precio de venta por millón de tokens, como en el presupuesto: sin IVA. */
function precioVisible(row: AiModelPriceRow): string {
  const e = (micros: number) => new Intl.NumberFormat('es-ES', { style: 'currency', currency: row.currency }).format(saleFromCost(micros, row.margin_pct) / 1e8);
  return `${e(row.cost_micros_in)} de entrada y ${e(row.cost_micros_out)} de salida por millón de tokens, + IVA`;
}

/** Cuánto le sube el precio a quien paga por modelo. null: no sube. */
function subidaDeVenta(antes: AiModelPriceRow, despues: AiModelPriceRow): Subida | null {
  const medio = (p: AiModelPriceRow) => saleFromCost(3 * p.cost_micros_in + p.cost_micros_out, p.margin_pct);
  const pct = Math.round((medio(despues) / medio(antes) - 1) * 100);
  // Aunque la media no suba, la entrada o la salida pueden hacerlo: se dice igual.
  const algo = saleFromCost(despues.cost_micros_in, despues.margin_pct) > saleFromCost(antes.cost_micros_in, antes.margin_pct) || saleFromCost(despues.cost_micros_out, despues.margin_pct) > saleFromCost(antes.cost_micros_out, antes.margin_pct);
  return algo ? { pct, antes: precioVisible(antes), despues: precioVisible(despues) } : null;
}

/** Texto del aviso. Pura, para probarla sin correo. */
export function textoCambioDeModelo(o: {
  proveedor: string; antes: string; despues: string; aplicarAt: number; retirada: string | null; subeDesde: number;
  /** El cambio ya se ha hecho: el proveedor lo había retirado. */
  hecho: boolean;
  precio: 'igual' | 'proveedor' | Subida;
}): Pick<BrandMail, 'subject' | 'label' | 'preheader' | 'heading' | 'paragraphs' | 'details'> {
  const sube = typeof o.precio === 'object' ? o.precio : null;
  const precio = sube
    ? `${sube.pct > 0 ? `El precio por uso del nuevo modelo aumenta alrededor de un ${sube.pct} % de media.` : 'El precio por uso del nuevo modelo cambia, aunque de media no aumenta.'} **No se aplicará hasta el ${fechaLargaMadrid(o.subeDesde)}**; hasta entonces, el precio máximo será el actual. Si no estás de acuerdo, responde a este correo antes de esa fecha para solicitar la baja del servicio de IA sin coste. La baja será efectiva desde el día de tu respuesta.`
    : o.precio === 'igual'
      // La misma cuenta puede tener además un servicio que paga al proveedor: solo se habla de lo que cobra Nubimio.
      ? 'El precio que pagas a Nubimio no aumenta.'
      : 'El nuevo modelo es facturado según la tarifa del proveedor.';
  return {
    subject: 'Cambio del modelo de IA de tu servicio',
    label: 'Inteligencia artificial',
    preheader: sube ? 'El precio por uso cambia. Consulta la fecha y las condiciones de baja sin coste.' : 'El cambio es automático y no requiere ninguna acción por tu parte.',
    heading: 'Cambio del modelo de IA',
    paragraphs: [
      o.hecho
        ? `${o.proveedor} ha retirado el modelo de IA que utilizaba tu servicio. Se ha sustituido por un modelo equivalente del mismo proveedor. **No es necesaria ninguna acción por tu parte.**`
        : `${o.proveedor} retirará el modelo de IA que utiliza tu servicio. Se sustituirá automáticamente por un modelo equivalente del mismo proveedor. **No es necesaria ninguna acción por tu parte.**`,
      precio,
      `Si ${o.hecho ? '' : 'después del cambio '}detectas diferencias en las respuestas, responde a este correo y las revisaremos.`,
    ],
    details: [
      { label: o.hecho ? 'Modelo anterior' : 'Modelo actual', value: o.antes },
      { label: 'Nuevo modelo', value: o.despues },
      { label: 'Fecha del cambio', value: fechaLargaMadrid(o.aplicarAt) },
      ...(sube ? [{ label: 'Precio actual', value: sube.antes }, { label: 'Nuevo precio', value: sube.despues }] : []),
      ...(o.retirada ? [{ label: `Retirada de ${o.proveedor}`, value: fechaLargaMadrid(Date.parse(`${o.retirada}T12:00:00Z`)) }] : []),
    ],
  };
}

const avisosDevueltos = (workspaceId: string) =>
  negocioAll<{ to_addr: string; ts: number }>("SELECT to_addr, ts FROM mail_log WHERE workspace_id = ? AND kind = 'ai_model_change' AND devuelto_at IS NOT NULL", workspaceId);

/** Un correo devuelto no es un aviso (Legal, 25-12-2026): el plazo de la subida empieza con el que sí llegue. */
function olvidarAvisosDevueltos(): void {
  for (const s of Object.values(sustituciones())) {
    const avisadas = Object.fromEntries(Object.entries(s.avisadas).filter(([id, at]) => !avisosDevueltos(id).some((d) => Math.abs(d.ts - at) < 3_600_000)));
    if (Object.keys(avisadas).length < Object.keys(s.avisadas).length) guardarSustitucion({ ...s, avisadas });
  }
}

/** Avisa a cada cuenta una sola vez. Si un correo falla, se repite al día siguiente. */
async function avisarCuentas(s: Sustitucion, m: ModeloVigilado, now: number): Promise<void> {
  if (!s.sustituto || !canSendMail()) return;
  for (const id of cuentasDe(m)) {
    if (s.avisadas[id] !== undefined) continue;
    const ws = getWorkspace(id)!;
    const destino = destinatarioDe(ws)?.correo;
    // A una dirección que lo ha devuelto no se insiste: mientras tanto se respeta el precio anterior.
    const devueltos = avisosDevueltos(id);
    if (!destino || devueltos.some((d) => d.to_addr === destino)) continue;
    const porGateway = negocioAll<{ incluida: number }>("SELECT incluida FROM workspace_api_keys WHERE workspace_id = ? AND status <> 'revoked'", id);
    // Lo que Skyway no ofrece no pasa por el gateway: quien lo usa se lo paga al proveedor, aunque tenga clave de Skyway.
    const alProveedor = !s.permitido || porGateway.length === 0;
    const pagaPorModelo = !alProveedor && porGateway.some((k) => !k.incluida) && (s.provider !== 'gemini' || workspaceBillingMode(ws) === 'cost_plus');
    let precio: 'igual' | 'proveedor' | Subida = alProveedor ? 'proveedor' : 'igual';
    if (pagaPorModelo) {
      const [antes, despues] = [costPlusPrice(s.model), costPlusPrice(s.sustituto)];
      // Sin los dos precios no se puede decir cuánto cambia: se avisa cuando se sepan.
      if (!antes || !despues) continue;
      precio = subidaDeVenta(antes, despues) ?? 'igual';
    }
    const texto = textoCambioDeModelo({ proveedor: providerVendor(s.provider), antes: s.model, despues: s.sustituto, aplicarAt: s.aplicarAt, retirada: s.fecha, hecho: s.aplicadaAt !== null, precio, subeDesde: now + PLAZO_SUBIDA_MS });
    const r = await sendBrandMail({
      ...texto,
      paragraphs: [saludoCorreo(ws.contact_name || ws.name), ...texto.paragraphs],
      to: destino,
      kind: 'ai_model_change',
      workspaceId: id,
      idempotencyKey: `cambio-modelo:${id}:${s.model}:${s.sustituto}:${devueltos.length}`,
    });
    if (!r.ok) continue;
    s.avisadas[id] = now;
    // Tras una espera: lo que una persona haya decidido mientras tanto se conserva.
    const actual = sustituciones()[s.model];
    if (actual) guardarSustitucion({ ...actual, avisadas: { ...actual.avisadas, [id]: now } });
  }
}

// ---------- aplicar ----------

const claveAlerta = (model: string) => `ai:sustitucion:${model}`;

/** Ofrece el sustituto con el margen del que releva: el de fábrica cambiaría lo que se gana sin que nadie lo decida. */
const ofrecerSustituto = (model: string, sustituto: string) => allowAvailableModels([sustituto], getModelPrice(model)?.margin_pct);

/** Deja de ofrecer el modelo y ofrece su sustituto, con precio. Lanza si no se le puede poner precio. */
async function cambiarPermitidos(model: string, sustituto: string | null): Promise<void> {
  if (sustituto && !getAllowedModels().includes(sustituto)) await ofrecerSustituto(model, sustituto);
  if (sustituto && !costPlusPrice(sustituto)) throw new Error('El sustituto no tiene precio configurado.');
  const permitidos = getAllowedModels();
  if (permitidos.includes(model)) setAllowedModels(permitidos.filter((x) => x !== model));
}

async function aplicar(s: Sustitucion, now: number): Promise<void> {
  // Lo que no se ofrecía no estrena un modelo nuevo en la lista: solo cambia quien lo nombra.
  if (s.permitido || getAllowedModels().includes(s.model)) await cambiarPermitidos(s.model, s.sustituto);
  const actual = sustituciones()[s.model] ?? s;
  if (actual.estado === 'deshecha') return;
  guardarSustitucion({ ...actual, estado: 'aplicada', aplicadaAt: now });
  auditSystem('ai_model_replaced', s.sustituto ? `${s.model} → ${s.sustituto}` : `${s.model} deja de ofrecerse (sin uso)`, { type: 'system', id: 'ai-gateway' });
}

/**
 * Una pasada tras leer las fuentes. Devuelve los modelos ya resueltos, de los
 * que la vigilancia no tiene que avisar a nadie.
 */
export async function sustituirRetirados(
  modelos: ModeloVigilado[],
  avisos: AvisoCiclo[],
  urgente: (a: AvisoCiclo) => boolean,
  enUso: (m: ModeloVigilado) => boolean,
  now: number,
): Promise<Set<string>> {
  const resueltos = new Set<string>();
  olvidarAvisosDevueltos();
  if (!sustitucionAutomatica()) return resueltos;
  const salientes = new Map(avisos.filter((a) => a.estado === 'retirado' || a.estado === 'redirigido' || a.estado === 'anunciado').map((a) => [a.model, a]));
  const c: Candidatos = { tarifas: getListUsd(), salientes, utilizables: new Set([...getAllowedModels(), ...getAvailableModels().filter((m) => m.listed !== false).map((m) => m.model)]) };
  for (const m of modelos) {
    const aviso = avisos.find((a) => a.model === m.model);
    if (!aviso) continue;
    // Una fecha mínima, un modelo antiguo o un anuncio sin fecha no son una retirada: se avisa a la
    // administración, como siempre, y se cambiará cuando la haya.
    if (!salientes.has(m.model) || (aviso.estado === 'anunciado' && !aviso.fecha)) continue;
    if (!urgente(aviso)) continue;
    let s: Sustitucion | undefined = sustituciones()[m.model];
    if (s?.estado === 'deshecha') continue;
    const usado = enUso(m);
    if (!s || s.estado === 'sin_sustituto') {
      const elegido = await primeroDisponible(m.provider, candidatosDe(aviso, c));
      if (elegido === 'sin_respuesta') continue;
      if (!elegido && usado) {
        guardarSustitucion({ ...nueva(m, aviso, now), estado: 'sin_sustituto' });
        continue;
      }
      s = { ...nueva(m, aviso, now), sustituto: elegido?.model ?? null, variacionPct: elegido?.variacionPct ?? null, aplicarAt: usado ? cuandoAplicar(aviso, now) : now };
      guardarSustitucion(s);
      if ((s.variacionPct ?? 0) > MAX_SUBIDA_PCT) {
        fireAlert({ severity: 'warning', type: 'ai_lifecycle', title: `El cambio de ${s.model} sube el precio un ${Math.round(s.variacionPct!)} %`, message: `${providerVendor(s.provider)} ya responde con ${s.sustituto} y no hay otro equivalente más barato.`,
          explanation: 'Revisa el cambio en «Cambios de modelo». Al cliente no se le cobra la subida hasta 30 días después de su aviso.', dedupeKey: `${claveAlerta(s.model)}:sube` });
      }
    }
    // Escrito en el código del programa: no hay variable que cambiar y lo tiene que ver una persona.
    const conVariable = new Set(serviciosQueNombran(m.model).map((d) => d.serviceId));
    if (!(m.servicios ?? []).some((id) => !conVariable.has(id))) resueltos.add(m.model);
    try {
      // Aplicada pero vuelta a permitir a mano: se retira otra vez, porque ya no responde.
      if (s.estado === 'aplicada') {
        if (m.permitido) await cambiarPermitidos(s.model, s.sustituto);
      } else if (now >= s.aplicarAt) await aplicar(s, now);
      // Con fecha: el nuevo se ofrece ya, con su precio, para poder decirlo en el aviso.
      else if (m.permitido && s.sustituto && !getAllowedModels().includes(s.sustituto)) await ofrecerSustituto(s.model, s.sustituto);
      const guardada = sustituciones()[m.model];
      const afectadas = guardada ? [...new Set([...guardada.afectadas, ...cuentasDe(m)])] : [];
      if (guardada && afectadas.length > guardada.afectadas.length) guardarSustitucion({ ...guardada, afectadas });
      const actual = sustituciones()[m.model];
      if (usado && actual) await avisarCuentas(actual, m, now).catch(() => undefined);
      resolveAlertsByDedupe(claveAlerta(m.model));
    } catch {
      fireAlert({ severity: 'warning', type: 'ai_lifecycle', title: `No se ha podido cambiar el modelo ${m.model}`, message: 'Falta el precio del modelo nuevo. Se volverá a intentar automáticamente.', dedupeKey: claveAlerta(m.model), repetirTrasMs: 7 * DIA });
    }
  }
  return resueltos;
}

const nueva = (m: ModeloVigilado, aviso: AvisoCiclo, now: number): Sustitucion => ({
  model: m.model, provider: m.provider, sustituto: null, estado: 'programada', fecha: aviso.fecha, detectadaAt: now, aplicarAt: now, aplicadaAt: null,
  variacionPct: null, permitido: m.permitido, afectadas: cuentasDe(m), avisadas: {}, servicios: [],
});

/** El primero que la clave del operador puede usar de verdad (consulta la ficha del modelo: no gasta). */
async function primeroDisponible(p: AiProvider, candidatos: { model: string; variacionPct: number | null }[]) {
  if (!getProviderApiKey(p)) return candidatos[0] ?? null;
  for (const c of candidatos) {
    const hay = await modeloEnProveedor(p, c.model);
    if (hay === null) return 'sin_respuesta' as const;
    if (hay) return c;
  }
  return null;
}

// ---------- los servicios que nombran el modelo ----------

type Destino = Pick<CambioServicio, 'serviceId' | 'clave'>;

/** Servicios cuya configuración nombra el modelo. La variable del servicio gana a la del proyecto. */
function serviciosQueNombran(model: string): Destino[] {
  const marcas = VARIABLES_MODELO.map(() => '?').join(',');
  const propias = negocioAll<{ id: string; key: string }>(
    `SELECT s.id, e.key FROM env_vars e JOIN services s ON s.id = e.service_id WHERE e.key IN (${marcas}) AND TRIM(e.value) = ? AND s.type <> 'database'`, ...VARIABLES_MODELO, model);
  const compartidas = negocioAll<{ id: string; key: string }>(
    `SELECT s.id, p.key FROM project_vars p JOIN services s ON s.project_id = p.project_id WHERE p.key IN (${marcas}) AND TRIM(p.value) = ? AND s.type <> 'database'
      AND NOT EXISTS (SELECT 1 FROM env_vars x WHERE x.service_id = s.id AND x.key = p.key)`, ...VARIABLES_MODELO, model);
  return [...propias.map((v) => ({ serviceId: v.id, clave: v.key })), ...compartidas.map((v) => ({ serviceId: v.id, clave: v.key }))];
}

/**
 * Siempre en el servicio, también si la heredaba del proyecto: cambiar la
 * compartida dejaría a los demás con cambios sin desplegar. Gana a la compartida.
 */
function escribirVariable(d: Destino, valor: string): void {
  patchEnv(d.serviceId, { [d.clave]: valor }, []);
  bumpConfigRev([d.serviceId]);
}

function guardarServicio(model: string, cambio: CambioServicio): void {
  const s = sustituciones()[model];
  if (!s) return;
  guardarSustitucion({ ...s, servicios: [...s.servicios.filter((x) => x.serviceId !== cambio.serviceId || x.clave !== cambio.clave), cambio] });
}

const alertaServicio = (id: string) => `ai:sustitucion:servicio:${id}`;

function avisarServicio(serviceId: string, model: string, porque: string): void {
  fireAlert({ severity: 'warning', type: 'ai_lifecycle', serviceId, title: `«${getService(serviceId)?.name ?? serviceId}» sigue con el modelo ${model}`, message: porque,
    explanation: 'Cambia el modelo en las variables del servicio y despliega.', dedupeKey: alertaServicio(serviceId), repetirTrasMs: 7 * DIA });
}

/** Quien ya no nombra un modelo retirado (lo ha cambiado una persona) no tiene nada pendiente. */
function cerrarAvisosResueltos(): void {
  const abiertos = negocioAll<{ clave: string }>("SELECT dedupe_key AS clave FROM alerts WHERE resolved_at IS NULL AND dedupe_key LIKE 'ai:sustitucion:servicio:%'");
  if (abiertos.length === 0) return;
  const siguen = new Set(Object.values(sustituciones()).filter((s) => s.estado === 'aplicada').flatMap((s) => serviciosQueNombran(s.model)).map((d) => alertaServicio(d.serviceId)));
  for (const { clave } of abiertos) if (!siguen.has(clave)) resolveAlertsByDedupe(clave);
}

/**
 * Cómo acabó el despliegue del cambio. Manda el suyo: si salió bien, da igual que
 * falle otro posterior. Si no terminó (un reinicio lo corta y se repite con otra
 * fila, o alguien desplegó encima), deciden los que vinieron después, que ya
 * llevan la variable nueva.
 */
function estadoDelCambio(c: CambioServicio): 'en marcha' | 'hecho' | 'fallido' {
  const filas = negocioAll<{ status: string }>(
    'SELECT status FROM deployments WHERE service_id = ? AND rowid >= (SELECT rowid FROM deployments WHERE id = ?)', c.serviceId, c.despliegue);
  if (filas.some((f) => f.status === 'success')) return 'hecho';
  return filas.some((f) => ['queued', 'building', 'deploying'].includes(f.status)) ? 'en marcha' : 'fallido';
}

/** Sigue el despliegue en marcha. Devuelve si hay que esperar. */
function seguirDespliegues(): boolean {
  let esperando = false;
  for (const s of Object.values(sustituciones())) {
    for (const c of s.servicios) {
      if (c.estado !== 'desplegando') continue;
      const estado = estadoDelCambio(c);
      if (estado === 'en marcha') {
        esperando = true;
        continue;
      }
      if (estado === 'hecho') {
        guardarServicio(s.model, { ...c, estado: 'hecho' });
        resolveAlertsByDedupe(alertaServicio(c.serviceId));
        continue;
      }
      // Marca del fallo y restauración en la misma escritura. Se revierte el
      // valor realmente aplicado, no el alias (que puede haber vuelto a cambiar).
      const restaurado = transaction(() => {
        guardarServicio(s.model, { ...c, estado: 'fallido' });
        if (!getService(c.serviceId)) return false; // eliminado mientras tanto
        if (getEnv(c.serviceId)[c.clave] !== (c.valorAplicado ?? modeloVigente(s.model))) return false;
        // Si el servicio heredaba la variable, quitar el override mantiene la herencia.
        // Las filas antiguas no contienen este dato: conservar su comportamiento.
        if (c.valorPropioAnterior === null) patchEnv(c.serviceId, {}, [c.clave]);
        else patchEnv(c.serviceId, { [c.clave]: c.valorPropioAnterior ?? s.model }, []);
        // Vuelve a ser lo que está en marcha: con otra revisión figuraría «con cambios sin desplegar».
        if (getService(c.serviceId)?.config_rev === c.rev) negocioRun('UPDATE services SET config_rev = config_rev - 1 WHERE id = ?', c.serviceId);
        else bumpConfigRev([c.serviceId]);
        return true;
      });
      // Si una persona cambió la variable mientras tanto, no anunciar que se restauró.
      const service = getService(c.serviceId);
      if (service && (getEnv(c.serviceId)[c.clave] ?? getProjectVars(service.project_id)[c.clave])?.trim() === s.model) {
        avisarServicio(c.serviceId, s.model, restaurado
          ? 'El despliegue con el modelo nuevo ha fallado y se ha restablecido el anterior.'
          : 'El despliegue con el modelo nuevo ha fallado y el servicio sigue con el modelo anterior.');
      }
    }
  }
  return esperando;
}

let ocupado = false;
/** Cada minuto, del planificador: cambia un servicio cada vez. */
export async function serviciosSustitutosTick(now = Date.now(), existe: (tag: string) => Promise<boolean> = imageExists): Promise<void> {
  if (ocupado) return;
  ocupado = true;
  try {
    if (seguirDespliegues() || !sustitucionAutomatica()) return;
    const hora = horaMadrid(now);
    if (hora < HORA_DESDE || hora >= HORA_HASTA) return;
    cerrarAvisosResueltos();
    for (const s of Object.values(sustituciones())) {
      if (s.estado !== 'aplicada' || !s.sustituto) continue;
      for (const d of serviciosQueNombran(s.model)) {
        if (s.servicios.some((x) => x.serviceId === d.serviceId && x.clave === d.clave && x.estado === 'fallido')) continue;
        if (await cambiarServicio(s, d, existe)) return;
      }
    }
  } finally {
    ocupado = false;
  }
}

/** No confiar en una lectura anterior del servicio: las consultas a Docker
 * no bloquean las acciones del operador ni el resto del planificador. */
function candidatoServicio(s: Sustitucion, d: Destino) {
  const actual = sustituciones()[s.model];
  if (!sustitucionAutomatica() || actual?.estado !== 'aplicada' || !actual.sustituto ||
      actual.servicios.some((x) => x.serviceId === d.serviceId && x.clave === d.clave && x.estado === 'fallido')) return null;
  const service = getService(d.serviceId);
  if (!service || service.type === 'database') return null;
  const propio = getEnv(service.id)[d.clave];
  if ((propio ?? getProjectVars(service.project_id)[d.clave])?.trim() !== s.model) return null;
  // El sustituto puede haberse retirado también: se pone el que responde hoy.
  const nuevo = modeloVigente(s.model);
  if (nuevo === s.model || !appliedConfigRevs([service.id]).has(service.id)) return null;
  if (activeDeploymentIdsForServices([service.id]).length > 0) return null;
  if (servicesWithPendingChanges([service]).size > 0) {
    avisarServicio(service.id, s.model, 'Tiene otros cambios sin desplegar y no se ha tocado.');
    return null;
  }
  // Una imagen pública se descarga otra vez al desplegar y puede traer otra versión: lo decide una persona.
  if (service.type !== 'git' && !esWebSubida(service)) {
    avisarServicio(service.id, s.model, 'El servicio utiliza una imagen: al desplegarlo se descarga de nuevo y podría cambiar de versión.');
    return null;
  }
  return { service, nuevo, propio };
}

/** Devuelve si ha empezado un despliegue: el siguiente servicio espera a que termine. */
async function cambiarServicio(s: Sustitucion, d: Destino, existe: (tag: string) => Promise<boolean>): Promise<boolean> {
  const candidato = candidatoServicio(s, d);
  if (!candidato) return false;
  const { service, nuevo } = candidato;
  // Parado a mano: un despliegue lo pondría en marcha. Toma la variable en el próximo.
  if (service.stopped_at) {
    transaction(() => {
      escribirVariable(d, nuevo);
      guardarServicio(s.model, { ...d, despliegue: null, estado: 'hecho' });
    });
    return false;
  }
  // Siempre la imagen en marcha: compilar publicaría cambios que nadie ha publicado.
  const imagen = lastSuccessfulImage(service.id);
  const disponible = !!imagen && await existe(imagen).catch(() => false);
  // Mientras esperaba, pudo llegar una parada, editarse una variable, desactivarse
  // la sustitución o desplegarse una versión nueva. Ni tocar nada ni arrancar la antigua.
  const actual = candidatoServicio(s, d);
  if (!actual || actual.service.stopped_at || actual.nuevo !== nuevo ||
      actual.service.config_rev !== service.config_rev || actual.service.project_id !== service.project_id ||
      lastSuccessfulImage(service.id) !== imagen) return false;
  if (!imagen || !disponible) {
    avisarServicio(service.id, s.model, 'No se conserva la versión en marcha para desplegarla con el modelo nuevo.');
    return false;
  }
  // Una sola reserva durable. Ante una caída o excepción se conservan las
  // tres escrituras o ninguna: variable, despliegue y seguimiento. El
  // desplegador publica y encola solo tras guardarla.
  transaction(() => {
    escribirVariable(d, nuevo);
    const dep = triggerDeploy(service.id, 'modelo-ia', { imageTag: imagen });
    guardarServicio(s.model, { ...d, despliegue: dep.id, rev: getService(service.id)?.config_rev, estado: 'desplegando',
      valorPropioAnterior: actual.propio ?? null, valorAplicado: nuevo });
    auditSystem('ai_model_replaced', `${service.name}: ${d.clave} ${s.model} → ${nuevo}`, { type: 'service', id: service.id });
  });
  markManualAction(service.id);
  return true;
}

/** El proveedor no reconoce el sustituto: las peticiones fallan y lo tiene que ver una persona. */
export function avisarSustitutoCaido(pedido: string, model: string): void {
  fireAlert({ severity: 'critical', type: 'ai_lifecycle', title: `El modelo ${model} no responde`, message: `Sustituye a ${pedido} y las peticiones están fallando.`,
    explanation: 'Deshaz el cambio en «Cambios de modelo» o permite otro modelo.', dedupeKey: `${claveAlerta(pedido)}:caido`, repetirTrasMs: DIA });
}

// ---------- panel ----------

export function vistaSustituciones() {
  return {
    activas: sustitucionAutomatica(),
    maxSubidaPct: MAX_SUBIDA_PCT,
    cambios: Object.values(sustituciones())
      .sort((a, b) => b.detectadaAt - a.detectadaAt)
      .map(({ avisadas, afectadas: _internas, ...s }) => ({ ...s, cuentasAvisadas: Object.keys(avisadas).length })),
  };
}

export { setSustitucionAutomatica };

/** Vuelve al modelo anterior en el gateway; no se repite automáticamente. Las variables ya cambiadas no se tocan. */
export function deshacerSustitucion(model: string): boolean {
  const s = Object.hasOwn(sustituciones(), model) ? sustituciones()[model] : undefined;
  if (!s || s.estado === 'deshecha') return false;
  guardarSustitucion({ ...s, estado: 'deshecha' });
  resolveAlertsByDedupe(claveAlerta(model));
  resolveAlertsByDedupe(`${claveAlerta(model)}:caido`);
  if (s.permitido && s.estado === 'aplicada' && !getAllowedModels().includes(model)) setAllowedModels([...getAllowedModels(), model]);
  return true;
}
