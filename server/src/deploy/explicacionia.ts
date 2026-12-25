import { modeloVigente } from '../aialias';
import { getGeminiApiKey, getGeminiBaseUrl, tokensFromUsageMetadata } from '../aigateway';
import { getListUsd, getPricesConfig } from '../aiprices';
import { CUENTA_USO_INTERNO } from '../aiusage';
import { getEnv, getSetting, listServices, recordAiUsageEvent, setSetting } from '../db';
import { maskSecrets, tacharDatosPersonales } from '../help/runtime';
import { topeTotalAlcanzado } from '../topeia';
import { DeploymentRow, Diagnosis, GitConfig, ImageConfig, ServiceRow } from '../types';
import { randomToken } from '../util';
import { resolveServiceEnv } from '../variables';

/**
 * Explicación de un despliegue fallido redactada por la IA (Gemini).
 *
 * Complementa al diagnóstico por reglas, no lo sustituye: las reglas dan una
 * respuesta fija y comprobable; la IA lee el registro entero y lo cuenta con
 * palabras sencillas, también cuando ninguna regla reconoce el fallo. Solo
 * explica: nunca aplica cambios.
 *
 * Lo que sale hacia Google va limpio: los valores de las variables del
 * servicio se tachan del registro antes de enviarlo, igual que cualquier cosa
 * con forma de secreto o de dato personal, y de las variables solo viajan los
 * nombres. La clave de los agentes lee el registro con la misma limpieza.
 */

/** Modelo por defecto: Gemini 4 Hydrogen, el rápido y barato de la familia 4. */
export const MODELO_EXPLICACION_POR_DEFECTO = 'gemini-4-hydrogen';

/** Cuánto registro se envía: el principio (constructor, rama) y, sobre todo, el final. */
const LINEAS_INICIO = 40;
const LINEAS_FINAL = 220;
const MAX_CARACTERES_REGISTRO = 24_000;
/** Un valor más corto que esto («1», «true», «3000») no es un secreto y taparlo estropearía el registro. */
const MIN_LARGO_SECRETO = 6;
const TIMEOUT_MS = 60_000;

export interface ExplicacionIA {
  resumen: string;
  causa: string;
  pasos: string[];
  modelo: string;
  creada: number;
}

export function getModeloExplicacion(): string {
  return modeloVigente(getSetting('ai.explainModel') || MODELO_EXPLICACION_POR_DEFECTO);
}

export function setModeloExplicacion(modelo: string | null): void {
  setSetting('ai.explainModel', modelo);
}

/** Activada salvo que el administrador la apague. Sin clave de Gemini no hay a quién preguntar. */
export function explicacionActivada(): boolean {
  return getSetting('ai.explainEnabled') !== '0';
}

export function setExplicacionActivada(activa: boolean): void {
  setSetting('ai.explainEnabled', activa ? '1' : '0');
}

export function explicacionDisponible(): boolean {
  return explicacionActivada() && !!getGeminiApiKey();
}

const SISTEMA = [
  'Eres el asistente de diagnóstico de Skyway, una plataforma de despliegue autoalojada (como Railway): construye repositorios',
  'de GitHub con su Dockerfile o con Nixpacks, o ejecuta imágenes Docker, y los publica con Traefik en un único servidor.',
  'Tu tarea es explicar por qué ha fallado un despliegue a una persona que no es experta en sistemas.',
  '',
  'Reglas:',
  '- Escribe en español de España, con un registro profesional y neutro, tuteo y frases cortas. Sin coloquialismos, metáforas ni humor.',
  '- Básate solo en los datos que recibes. Si no bastan para saber la causa, dilo claramente y propón qué mirar.',
  '- Cuando una línea del registro demuestre la causa, cítala entre comillas latinas «…».',
  '- Los pasos se hacen en el panel de Skyway (pestaña «Variables»; «Ajustes del servicio»: puerto interno, rama, directorio raíz,',
  '  volúmenes persistentes, comando de arranque; botón «Desplegar») o en el repositorio. Nómbralos así.',
  '- Si la imagen es una base de datos (PostgreSQL, MySQL…) creada como repositorio o imagen, recuerda que el tipo «Base de datos»',
  '  de Skyway genera las credenciales, el volumen y las copias de seguridad.',
  '- Nunca inventes ni pidas valores de contraseñas o tokens: los secretos del registro aparecen tachados (•••).',
  '- Como máximo 5 pasos, cada uno una acción concreta.',
  '',
  'Responde solo con JSON: {"resumen": una o dos frases, "causa": la causa con su prueba, "pasos": lista de acciones}.',
].join('\n');

const ESQUEMA = {
  type: 'OBJECT',
  properties: {
    resumen: { type: 'STRING' },
    causa: { type: 'STRING' },
    pasos: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['resumen', 'causa', 'pasos'],
};

/**
 * Los valores que no pueden salir en el registro de un servicio: sus variables,
 * tal como se guardan y ya resueltas (`${{Postgres.DATABASE_URL}}` lleva la
 * contraseña de la base), y los argumentos de construcción.
 */
export function secretosDelServicio(service: ServiceRow): string[] {
  const cfg = service.config as Partial<GitConfig>;
  // El valor de una referencia puede salir a trozos (solo la contraseña de la URL): cuentan las variables de sus hermanos.
  const hermanos = listServices(service.project_id).flatMap((s) => Object.values(getEnv(s.id)));
  return [...hermanos, ...Object.values(resolveServiceEnv(service)), ...Object.values(cfg.buildArgs ?? {})];
}

/** Tacha los valores dados y todo lo que tenga forma de secreto o de dato personal. */
export function limpiarParaIA(texto: string, secretos: readonly string[]): string {
  let limpio = texto;
  // Los más largos primero: si uno contiene a otro, se tacha entero.
  for (const s of [...new Set(secretos)].filter((v) => v.length >= MIN_LARGO_SECRETO).sort((a, b) => b.length - a.length)) {
    limpio = limpio.split(s).join('•••');
  }
  return tacharDatosPersonales(maskSecrets(limpio));
}

/** Principio y final del registro, sin sellos de tiempo (no aportan y gastan tokens). */
function extractoDelRegistro(logs: string): string {
  const lineas = logs.split('\n').map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T\S+ /, ''));
  const partes =
    lineas.length <= LINEAS_INICIO + LINEAS_FINAL
      ? lineas
      : [...lineas.slice(0, LINEAS_INICIO), `[… ${lineas.length - LINEAS_INICIO - LINEAS_FINAL} líneas omitidas …]`, ...lineas.slice(-LINEAS_FINAL)];
  const texto = partes.join('\n');
  return texto.length > MAX_CARACTERES_REGISTRO ? `[…]\n${texto.slice(-MAX_CARACTERES_REGISTRO)}` : texto;
}

/** Lo que se cuenta del servicio: forma y nombres, nunca valores. */
function fichaDelServicio(service: ServiceRow, env: Record<string, string>): string {
  const cfg = service.config as Partial<GitConfig & ImageConfig>;
  const datos: string[] = [`Tipo de servicio: ${service.type === 'git' ? 'repositorio de GitHub' : service.type === 'image' ? 'imagen Docker' : service.type}`];
  if (service.type === 'git') {
    datos.push(`Rama: ${cfg.branch ?? '?'}`, `Constructor: ${cfg.builder ?? 'automático'}`);
    if (cfg.rootDir) datos.push(`Directorio raíz: ${cfg.rootDir}`);
  }
  if (cfg.image) datos.push(`Imagen: ${cfg.image}`);
  if (cfg.port) datos.push(`Puerto interno: ${cfg.port}`);
  const vols = (cfg.volumes ?? []).map((v) => v.containerPath);
  datos.push(`Volúmenes persistentes: ${vols.length > 0 ? vols.join(', ') : 'ninguno'}`);
  const nombres = Object.keys(env);
  datos.push(`Variables definidas (solo nombres): ${nombres.length > 0 ? nombres.join(', ') : 'ninguna'}`);
  return datos.join('\n');
}

function entradaParaIA(deployment: DeploymentRow, service: ServiceRow, diag: Diagnosis | null): string {
  const env = getEnv(service.id);
  const bloques = [
    `## Servicio\n${fichaDelServicio(service, env)}`,
    `## Error que registró Skyway\n${deployment.error ?? '(sin mensaje)'}`,
  ];
  if (diag) {
    bloques.push(
      `## Diagnóstico automático (reglas de Skyway)\nTítulo: ${diag.title}\nCausa: ${diag.cause}\nSolución: ${diag.fix}` +
        (diag.evidence ? `\nLínea del error: ${diag.evidence}` : ''),
    );
  }
  bloques.push(`## Registro del despliegue\n${extractoDelRegistro(deployment.logs || '')}`);
  return limpiarParaIA(bloques.join('\n\n'), secretosDelServicio(service));
}

/** Error con un mensaje listo para enseñar en el panel. */
export class ErrorExplicacion extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function mensajeDeEstado(status: number, modelo: string): string {
  if (status === 401 || status === 403) return `La clave de Gemini no es válida o no tiene acceso al modelo ${modelo}. Revísala en Contabilidad → IA de los clientes.`;
  if (status === 404) return `El modelo ${modelo} no existe en la API de Gemini. Cámbialo en Contabilidad → IA de los clientes.`;
  if (status === 429) return 'Gemini ha limitado las peticiones de esta clave. Inténtalo de nuevo en unos minutos.';
  return `Gemini no ha respondido correctamente (código ${status}). Inténtalo de nuevo más tarde.`;
}

/** Texto de la respuesta, sin las partes de razonamiento. */
function textoDeLaRespuesta(json: any): string {
  const partes: any[] = json?.candidates?.[0]?.content?.parts ?? [];
  return partes
    .filter((p) => typeof p?.text === 'string' && !p.thought)
    .map((p) => p.text as string)
    .join('');
}

/** Interpreta el JSON de la IA tolerando un bloque ```json alrededor. */
export function interpretarRespuesta(texto: string, modelo: string): ExplicacionIA {
  const limpio = texto.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let datos: any;
  try {
    datos = JSON.parse(limpio);
  } catch {
    throw new ErrorExplicacion('La respuesta de la IA no tiene el formato esperado. Inténtalo de nuevo.', 502);
  }
  const resumen = typeof datos?.resumen === 'string' ? datos.resumen.trim() : '';
  const causa = typeof datos?.causa === 'string' ? datos.causa.trim() : '';
  const pasos = Array.isArray(datos?.pasos) ? datos.pasos.filter((p: unknown): p is string => typeof p === 'string' && !!p.trim()).map((p: string) => p.trim()).slice(0, 5) : [];
  if (!resumen && !causa) throw new ErrorExplicacion('La IA no ha devuelto ninguna explicación. Inténtalo de nuevo.', 502);
  return { resumen, causa, pasos, modelo, creada: Date.now() };
}

async function llamarGemini(clave: string, modelo: string, entrada: string, conEsquema: boolean): Promise<Response> {
  const url = `${getGeminiBaseUrl()}/v1beta/models/${encodeURIComponent(modelo)}:generateContent`;
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': clave },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SISTEMA }] },
      contents: [{ role: 'user', parts: [{ text: entrada }] }],
      // Sin temperatura: los modelos Gemini 4 rechazan los valores fuera de su rango.
      // El tope incluye el razonamiento, que en estos modelos va activado por defecto.
      generationConfig: {
        responseMimeType: 'application/json',
        ...(conEsquema ? { responseSchema: ESQUEMA } : {}),
        maxOutputTokens: 8192,
      },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/**
 * Apunta el gasto como uso interno: no se factura a nadie, pero cuenta en el
 * tope total. Un modelo sin tarifa conocida se cuenta con la más cara de Gemini:
 * si falla, que sea por exceso.
 */
function apuntarGasto(modelo: string, respuesta: any): void {
  if (!respuesta?.usageMetadata) return;
  const t = tokensFromUsageMetadata(respuesta.usageMetadata);
  const tarifas = getListUsd();
  const usd =
    tarifas[modelo] ??
    Object.entries(tarifas).filter(([m]) => m.startsWith('gemini-')).map(([, p]) => p).reduce((a, p) => (p.out > a.out ? p : a));
  const cfg = getPricesConfig();
  recordAiUsageEvent({
    idempotencyKey: `explicacion:${typeof respuesta.responseId === 'string' ? respuesta.responseId : randomToken(12)}`,
    workspaceId: CUENTA_USO_INTERNO,
    keyId: null,
    provider: 'gemini',
    model: modelo,
    billing: 'cost_plus',
    currency: cfg.currency,
    tokensIn: t.in,
    tokensCacheRead: t.cacheIn,
    tokensCacheWrite5m: 0,
    tokensCacheWrite1h: 0,
    tokensOut: t.out,
    costMicros: Math.round(((t.in * usd.in + t.cacheIn * usd.cache + t.out * usd.out) / 1e6) * (cfg.fxRate ?? 1) * 100 * 1e6),
    saleMicros: 0,
    incluida: false,
    estimated: false,
    ts: Date.now(),
  });
}

/** Pide a Gemini la explicación de un despliegue fallido. */
export async function explicarDespliegue(deployment: DeploymentRow, service: ServiceRow, diag: Diagnosis | null): Promise<ExplicacionIA> {
  const clave = getGeminiApiKey();
  if (!clave || !explicacionActivada()) {
    throw new ErrorExplicacion('La explicación con IA no está disponible: requiere la clave de Gemini en Contabilidad → IA de los clientes.', 409);
  }
  if (topeTotalAlcanzado()) {
    throw new ErrorExplicacion('La explicación con IA no está disponible: se ha alcanzado el tope total de IA de este mes.', 409);
  }
  const modelo = getModeloExplicacion();
  const entrada = entradaParaIA(deployment, service, diag);
  let res: Response;
  try {
    res = await llamarGemini(clave, modelo, entrada, true);
    // Un modelo que no admita el esquema responde 400: se repite pidiendo solo JSON.
    if (res.status === 400) {
      await res.text().catch(() => '');
      res = await llamarGemini(clave, modelo, entrada, false);
    }
  } catch (err: any) {
    const aTiempo = err?.name !== 'TimeoutError' && err?.name !== 'AbortError';
    throw new ErrorExplicacion(aTiempo ? 'No se ha podido conectar con Gemini. Inténtalo de nuevo más tarde.' : 'Gemini no ha respondido a tiempo. Inténtalo de nuevo.', 502);
  }
  if (!res.ok) {
    await res.text().catch(() => '');
    throw new ErrorExplicacion(mensajeDeEstado(res.status, modelo), 502);
  }
  const json = await res.json().catch(() => null);
  apuntarGasto(modelo, json);
  return interpretarRespuesta(textoDeLaRespuesta(json), modelo);
}
