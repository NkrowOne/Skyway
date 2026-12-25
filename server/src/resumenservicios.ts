/**
 * Qué tiene activo una cuenta y cuántas visitas ha recibido su web en un año:
 * las líneas que el recordatorio de 30 días añade al importe de la renovación
 * (`renovaciones.ts`), para que el cliente vea lo que renueva.
 *
 * Solo datos comprobados: una línea que no se puede saber (Mailway no responde,
 * la web no mide sus visitas o todavía no tiene) no sale, y nunca retrasa el
 * recordatorio.
 */
import { fechaCorreo } from './brandmail';
import { vistaCorreoCuenta } from './cuentacorreo';
import { getSetting, listServicesForProjects, listWorkspaceProjects } from './db';
import { dominioPrincipal } from './dominioprincipal';
import { cuentaConContrato } from './legal';
import type { ProjectRow } from './types';
import { resumenDeWeb, websQueMiden } from './visitas';
import { diaDe } from './visitasdatos';

export interface LineaResumen {
  label: string;
  value: string;
}

const DIAS_ANO = 365;
const DAY = 86_400_000;
/** Direcciones que se nombran; una cuenta normal tiene una o dos. */
const MAX_WEBS = 5;

const numero = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');

function websActivas(proyectos: readonly ProjectRow[]): string[] {
  const raiz = getSetting('rootDomain');
  const dominios = [...listServicesForProjects(proyectos.map((p) => p.id)).values()]
    .flat()
    // Una maqueta es una propuesta, no un servicio del cliente.
    .filter((s) => s.type !== 'database' && !s.stopped_at && !s.slug.startsWith('maqueta-'))
    .map((s) => dominioPrincipal((s.config as { domains?: string[] }).domains, raiz))
    .filter((d): d is string => d !== null);
  return [...new Set(dominios)].sort();
}

function lineaDeWebs(webs: readonly string[]): LineaResumen[] {
  if (webs.length === 0) return [];
  const resto = webs.length - MAX_WEBS;
  return [{ label: webs.length > 1 ? 'Webs activas' : 'Web activa', value: webs.slice(0, MAX_WEBS).join(', ') + (resto > 0 ? ` y ${resto} más` : '') }];
}

async function lineaDeBuzones(workspaceId: string): Promise<LineaResumen[]> {
  const correo = await vistaCorreoCuenta(workspaceId, { canManage: false });
  const activos = correo.enabled ? correo.mailboxes.filter((m) => m.status === 'active').length : 0;
  return activos > 0 ? [{ label: 'Buzones de correo activos', value: String(activos) }] : [];
}

/**
 * El recuento básico, el mismo que el cliente ve en su Área. Solo con el contrato
 * de encargo aceptado, aunque alguien haya activado la medida a mano (Legal).
 */
function lineaDeVisitas(workspaceId: string, proyectos: readonly ProjectRow[], ahora: number): LineaResumen[] {
  if (!cuentaConContrato(workspaceId)) return [];
  const webs = websQueMiden(proyectos).map((s) => resumenDeWeb(s, DIAS_ANO, ahora));
  const visitas = webs.reduce((n, w) => n + w.total.visits, 0);
  if (visitas === 0) return [];
  // Con menos de un año de recuento se dice desde cuándo: si no, la cifra parecería la de los 12 meses.
  const desde = webs.map((w) => w.since).filter((d): d is string => d !== null).sort()[0];
  const parcial = desde > diaDe(ahora - (DIAS_ANO - 1) * DAY);
  return [
    parcial
      ? { label: `Visitas desde el ${fechaCorreo(Date.parse(`${desde}T12:00:00Z`))}`, value: numero(visitas) }
      : { label: 'Visitas en los últimos 12 meses', value: numero(visitas) },
  ];
}

/** Nunca lanza: el recordatorio sale igual, sin la línea que haya fallado. */
export async function resumenDeServicios(workspaceId: string, ahora = Date.now()): Promise<LineaResumen[]> {
  const partes = [
    () => lineaDeWebs(websActivas(listWorkspaceProjects(workspaceId))),
    () => lineaDeBuzones(workspaceId),
    () => lineaDeVisitas(workspaceId, listWorkspaceProjects(workspaceId), ahora),
  ];
  const lineas: LineaResumen[] = [];
  for (const parte of partes) {
    try {
      lineas.push(...(await parte()));
    } catch {
      /* sin esa línea */
    }
  }
  return lineas;
}
