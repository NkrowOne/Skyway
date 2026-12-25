/**
 * Variables de un servicio o de un proyecto tal y como las lee quien no trae la
 * sesión del navegador (un token). Lo que un token lee acaba en el registro de
 * un script o en la conversación de un agente: los secretos salen tapados.
 *
 * Falla cerrado: se enseña solo lo que es inofensivo por su nombre y por su forma.
 * Un valor tapado que vuelve en una escritura conserva el guardado, para que leer,
 * cambiar una variable y enviar la lista entera no borre las contraseñas.
 */
import type { FastifyRequest } from 'fastify';

/** Con qué se tapa un valor en las respuestas. Lo reconoce el instalador de Mailway: no lo cambies solo aquí. */
export const VALOR_TAPADO = '•••';

const NOMBRE_SECRETO = /pass|pwd|secret|token|key|clave|contrase|cred|auth|salt|sign|firma|dsn|cookie|session|private|cert|seed|jwt|hash|(^|_)pin(_|$)|user|usuario|mail|webhook/i;
const REFERENCIA = /\$\{\{\s*([^{}]*?)\s*\}\}/g;

/** Interruptor, número corto, palabras en minúsculas (modelo, entorno, equipo) o el origen de una dirección. */
function formaInofensiva(valor: string): boolean {
  if (valor === '' || /^(true|false|\d{1,6})$/i.test(valor)) return true;
  if (/^[a-z]{1,16}([-_.:][a-z0-9]{1,12}){0,5}$/.test(valor)) return true;
  // Sin usuario, ruta ni parámetros: la ruta de un webhook es un secreto.
  return /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?\/?$/i.test(valor);
}

function seEnsena(nombre: string, valor: string): boolean {
  return !NOMBRE_SECRETO.test(nombre) && formaInofensiva(valor);
}

/** Lo escrito en la variable: una referencia dice de dónde sale el valor, no cuál es. */
function guardadoTapado(nombre: string, valor: string): string {
  if (seEnsena(nombre, valor)) return valor;
  const resto = valor.replace(REFERENCIA, '');
  return resto !== valor && (resto === '' || seEnsena(nombre, resto)) ? valor : VALOR_TAPADO;
}

/** ¿Hay que tapar los secretos en la respuesta? Todo lo que no sea la sesión del navegador. */
export const tapaSecretos = (req: FastifyRequest): boolean => req.authMethod !== 'cookie';

export function variablesPara(req: FastifyRequest, vars: Record<string, string>): Record<string, string> {
  if (!tapaSecretos(req)) return vars;
  return Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, guardadoTapado(k, v)]));
}

/** Las ya resueltas. Una que apunta a un secreto (`${{db.PGPASSWORD}}`) se tapa aunque su nombre no lo diga. */
export function resueltasPara(req: FastifyRequest, resueltas: Record<string, string>, guardadas: Record<string, string>): Record<string, string> {
  if (!tapaSecretos(req)) return resueltas;
  const deSecreto = (k: string) => [...(guardadas[k] ?? '').matchAll(REFERENCIA)].some(([, ref]) => NOMBRE_SECRETO.test(ref.split('.').at(-1)!));
  return Object.fromEntries(Object.entries(resueltas).map(([k, v]) => [k, seEnsena(k, v) && !deSecreto(k) ? v : VALOR_TAPADO]));
}

/** Sustituye los valores que vuelven tapados por los guardados; `sinValor` es la primera variable que no tenía ninguno. */
export function destaparCon(guardadas: Record<string, string>, nuevas: Record<string, string>): { vars: Record<string, string>; sinValor: string | null } {
  const vars: Record<string, string> = {};
  let sinValor: string | null = null;
  for (const [k, v] of Object.entries(nuevas)) {
    if (v !== VALOR_TAPADO) vars[k] = v;
    else if (Object.hasOwn(guardadas, k)) vars[k] = guardadas[k];
    else sinValor ??= k;
  }
  return { vars, sinValor };
}

export const errorSinValor = (nombre: string) => ({
  error: `«${VALOR_TAPADO}» es un valor oculto, no el de «${nombre}», que todavía no existe. Escribe el valor.`,
  code: 'masked_value',
});
