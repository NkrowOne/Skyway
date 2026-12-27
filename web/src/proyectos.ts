import { coincide } from './busqueda';
import { Project } from './types';

// La lista de proyectos: buscar, ordenar y repartir por cliente. La usan Inicio y «Proyectos».

/**
 * Lo que se mueve o falla arriba, el resto por nombre. Un despliegue en marcha es
 * a lo que se entra a mirar; una alerta, lo que hay que atender; y lo demás debe
 * encontrarse sin buscar.
 */
export function compararProyectos(a: Project, b: Project): number {
  const despliegue = (p: Project) => ((p.activeDeploys ?? 0) > 0 ? 0 : 1);
  const alerta = (p: Project) => ((p.openAlerts ?? 0) > 0 ? 0 : 1);
  return despliegue(a) - despliegue(b) || alerta(a) - alerta(b) || a.name.localeCompare(b.name, 'es');
}

export const buscarProyectos = (proyectos: readonly Project[], texto: string): Project[] =>
  proyectos.filter((p) => coincide([p.name, p.slug, p.client, ...(p.services ?? []).map((s) => s.name)], texto));

export interface GrupoCliente {
  /** null: proyectos sin cuenta. */
  cliente: string | null;
  cuentaId: string | null;
  proyectos: Project[];
}

/** Un grupo por cuenta, en orden alfabético; lo que no tiene cuenta, al final. */
export function porCliente(proyectos: readonly Project[]): GrupoCliente[] {
  const grupos = new Map<string, GrupoCliente>();
  for (const p of [...proyectos].sort(compararProyectos)) {
    const clave = p.workspace_id ?? p.client ?? '';
    const grupo = grupos.get(clave) ?? { cliente: p.client || null, cuentaId: p.workspace_id ?? null, proyectos: [] };
    grupo.proyectos.push(p);
    grupos.set(clave, grupo);
  }
  return [...grupos.values()].sort((a, b) => Number(!a.cliente) - Number(!b.cliente) || (a.cliente ?? '').localeCompare(b.cliente ?? '', 'es'));
}
