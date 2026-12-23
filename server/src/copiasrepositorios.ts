/**
 * Qué repositorios guarda la copia externa diaria y con qué conexión de GitHub
 * se descargan: los de los servicios que ya se despliegan desde GitHub y los
 * que la administración añade en Ajustes → Copias externas (código de la
 * empresa que no despliega ningún servicio).
 *
 * Solo se utiliza la conexión del operador. La cuenta de GitHub que conecta un
 * cliente se dio para desplegar su web, no para guardar su código (condición de
 * Ciberseguridad; ampliarlo lo decide Legal).
 */
import { z } from 'zod';
import { getProject, getService, getSetting, getUserByEmail, listGithubInstallationsForProject, setSetting } from './db';
import { empaquetarRepositorio, PaqueteRepositorio } from './deploy/paqueterepo';
import { getGithubRepo, parseGithubSlug } from './github/client';
import { credencialesGlobalesPermitidas, installationTokenFor, resolveGitAuth } from './github/resolve';
import { leerSecreto } from './ajustessecretos';
import { GitConfig, ProjectRow } from './types';

const AJUSTE = 'copiasRepositorios';
const MAX_REPOSITORIOS = 20;

/** `propietario/repositorio`, con los límites de GitHub. Nunca «.» ni «..»: es también su sitio dentro de la copia. */
const RE_REPOSITORIO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export const repositoriosSchema = z
  .array(z.string().trim().regex(RE_REPOSITORIO, 'Escribe cada repositorio como «propietario/repositorio».'))
  .max(MAX_REPOSITORIOS, `Se admiten ${MAX_REPOSITORIOS} repositorios como máximo.`)
  .transform((lista) => [...new Map(lista.map((r) => [r.toLowerCase(), r])).values()]);

/** Los que añade la administración. Un ajuste ilegible no detiene la copia. */
export function repositoriosAdicionales(): string[] {
  try {
    const leidos = repositoriosSchema.safeParse(JSON.parse(getSetting(AJUSTE) || '[]'));
    return leidos.success ? leidos.data : [];
  } catch {
    return [];
  }
}

export function guardarRepositoriosAdicionales(lista: string[]): void {
  setSetting(AJUSTE, JSON.stringify(lista));
}

/** El repositorio de un servicio como `propietario/repositorio`; null si no está en GitHub. */
export function repositorioDe(cfg: GitConfig): string | null {
  const slug = parseGithubSlug(cfg.repoUrl);
  const nombre = slug ? `${slug.owner}/${slug.repo}` : '';
  return RE_REPOSITORIO.test(nombre) ? nombre : null;
}

/** No es un fallo: ese repositorio no se guarda, y se dice por qué. */
export class RepositorioNoCopiado extends Error {}

/** `created_by` guarda el correo de quien conectó la cuenta y, si fue con un token, su nombre detrás. */
function laConectoAdministracion(creadaPor: string): boolean {
  return getUserByEmail(creadaPor.split(' · ')[0])?.role === 'admin';
}

async function credencialDelServicio(project: ProjectRow, cfg: GitConfig): Promise<string | null> {
  const auth = await resolveGitAuth(project, cfg, { touch: false });
  const propia =
    auth.creadaPor != null ? laConectoAdministracion(auth.creadaPor) : credencialesGlobalesPermitidas(project, cfg);
  if (!propia) {
    throw new RepositorioNoCopiado('El repositorio no se descarga con la conexión de GitHub de la administración: su código no se guarda en la copia.');
  }
  return auth.token;
}

/** Credencial para un repositorio que no es de ningún servicio: solo las del operador. */
async function credencialDelOperador(propietario: string): Promise<string | null> {
  const instalacion = listGithubInstallationsForProject('').find(
    (i) => i.project_id === null && i.suspended === 0 && i.account_login.toLowerCase() === propietario.toLowerCase(),
  );
  if (instalacion) return installationTokenFor(instalacion, { touch: false });
  return leerSecreto('githubToken');
}

type Destino = Pick<PaqueteRepositorio, 'salida'>;

async function ficha(nombre: string, token: string | null) {
  const [propietario, repo] = nombre.split('/');
  const leida = await getGithubRepo(token, propietario, repo);
  if (!leida) throw new Error('El repositorio no existe o la conexión de GitHub no tiene acceso.');
  return leida;
}

/** Al añadir uno: null si la conexión del operador lo lee; si no, el motivo. */
export async function comprobarAccesoOperador(nombre: string): Promise<string | null> {
  try {
    await ficha(nombre, await credencialDelOperador(nombre.split('/')[0]));
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

async function empaquetar(nombre: string, token: string | null, destino: Destino): Promise<void> {
  const { sizeKb } = await ficha(nombre, token);
  if (sizeKb == null) throw new Error('GitHub no ha dicho cuánto ocupa el repositorio.');
  await empaquetarRepositorio({ url: `https://github.com/${nombre}.git`, token, bytes: sizeKb * 1024, ...destino });
}

/** Paquete del repositorio con el que se despliega un servicio. */
export async function empaquetarServicio(servicioId: string, destino: Destino = {}): Promise<void> {
  const service = getService(servicioId);
  const project = service && getProject(service.project_id);
  if (!service || !project || service.type !== 'git') throw new Error('No hay ningún servicio de repositorio con ese identificador.');
  const cfg = service.config as GitConfig;
  const nombre = repositorioDe(cfg);
  if (!nombre) throw new RepositorioNoCopiado('El repositorio no es de GitHub, o su dirección lleva credenciales: su código no se guarda en la copia.');
  await empaquetar(nombre, await credencialDelServicio(project, cfg), destino);
}

/** Paquete de uno de los repositorios que ha añadido la administración. */
export async function empaquetarAdicional(nombre: string, destino: Destino = {}): Promise<void> {
  const repo = repositoriosAdicionales().find((r) => r.toLowerCase() === nombre.toLowerCase());
  if (!repo) throw new Error('El repositorio no está en la lista de Ajustes → Copias externas.');
  await empaquetar(repo, await credencialDelOperador(repo.split('/')[0]), destino);
}
