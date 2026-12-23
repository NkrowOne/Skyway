/**
 * Los datos de la propia empresa que leen los agentes (`agentesauth.ts`): las
 * visitas de las webs propias, los resultados de la captación, si funcionan las
 * conexiones y la actividad de la plataforma. Antes salían de rutas del panel, que además abren lo de los
 * clientes; aquí sale solo la cuenta, montada campo a campo como en
 * `agentesvistas.ts`.
 */
import { embudoCaptacion } from './captacioncircuito';
import { listarConexiones } from './conexiones';
import { getSetting, listAudit, listProjects, listServicesForProjects, negocioAll } from './db';
import { dominioPrincipal } from './dominioprincipal';
import type { detalle } from './medicion/consultas';
import { almacen, consultor } from './medicion/webs';
import { ESTADOS_CAPTACION } from './routes/captacion';
import { tituloAccion } from './timeline';
import { detalleDeWeb, registroDeVisitasActivo } from './visitas';
import { mideRecorridos } from './visitasregla';

/** Hoy hay una; el tope evita que una respuesta crezca sin medida. */
const MAX_WEBS = 20;

/**
 * El nombre de un botón, el de una campaña y la dirección de una página llegan del
 * navegador de quien entra, que puede escribir lo que quiera: a un agente solo le
 * llegan con la forma de un nombre o de una dirección.
 */
const BOTON = /^\p{L}[\p{L}\d :.-]{0,59}$/u;
const CAMPANA = /^[\p{L}\d_.-]{0,40}$/u;
const ORIGEN = /^\p{L}[\p{L}\d ,'()-]{0,39}$/u;
const RUTA = /^(?:\/[\p{L}\d._~-]{0,80})*$/u;
const siEs = (forma: RegExp, v: string): string => (forma.test(v) ? v : '…');
/** Las páginas de una lista; `null` son las que se cuentan juntas. */
const conRuta = <T extends { path: string | null }>(paginas: T[]): T[] => paginas.map((p) => ({ ...p, path: p.path === null ? null : siEs(RUTA, p.path) }));

/**
 * La analítica completa sin lo que describe a una persona cuando hay pocas
 * visitas: provincia, país, navegador, idioma, pantalla, horas y recorridos se
 * quedan en el panel (docs/ANALITICA.md).
 */
function vistaAnalitica(d: ReturnType<typeof detalle>) {
  return {
    desde: d.since,
    total: d.total,
    anterior: d.previous,
    permiso: d.consent,
    dias: d.days,
    paginas: conRuta(d.pages),
    contactos: { ...d.contacts, byPage: conRuta(d.contacts.byPage) },
    botones: d.buttons.map((b) => ({ ...b, name: siEs(BOTON, b.name) })),
    origenes: d.sources,
    campanas: d.campaigns.map((c) => ({ ...c, source: siEs(CAMPANA, c.source ?? ''), medium: siEs(CAMPANA, c.medium ?? ''), name: siEs(CAMPANA, c.name ?? '') })),
  };
}

/**
 * Las visitas de las webs que un administrador ha marcado como propias
 * (`mideRecorridos`), nunca las de un cliente: el recuento de todas las visitas
 * y, de quien acepta las cookies, la analítica completa.
 */
export async function visitasPropias(dias: number) {
  const webs = [...listServicesForProjects(listProjects().map((p) => p.id)).values()].flat().filter(mideRecorridos).slice(0, MAX_WEBS);
  const hayAnalitica = almacen() !== null;
  return {
    dias,
    // En falso, Traefik no escribe el registro y los ceros no significan nada.
    contando: registroDeVisitasActivo(),
    webs: await Promise.all(
      webs.map(async (s) => {
        const r = detalleDeWeb(s, dias);
        return {
          id: s.id,
          dominio: dominioPrincipal((s.config as { domains?: string[] }).domains, getSetting('rootDomain')),
          recuento: { desde: r.since, total: r.total, anterior: r.previous, enMovil: r.mobileVisits, dias: r.days, paginas: conRuta(r.pages), origenes: r.sources },
          analitica: hayAnalitica ? vistaAnalitica(await consultor.consultar('detalle', s.id, dias)) : null,
        };
      }),
    ),
  };
}

const SEMANA_MS = 7 * 86_400_000;

/**
 * Cuántas solicitudes han llegado por la web y cómo conocieron a la empresa, y
 * cuántas ampliaciones han pedido los clientes. Ninguna en concreto ni de quién es.
 */
function solicitudesRecibidas(now: number) {
  const filas = negocioAll<{ origen: string; total: number; semana: number }>(
    `SELECT CASE WHEN json_extract(meta, '$.recomendacion') IS NOT NULL THEN 'Recomendación de un cliente' ELSE COALESCE(json_extract(meta, '$.origen'), '') END AS origen,
            COUNT(*) AS total, SUM(created_at >= ?) AS semana
       FROM requests WHERE source = 'web_form' GROUP BY 1 ORDER BY total DESC, origen`,
    now - SEMANA_MS,
  );
  const [ampliaciones] = negocioAll<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE source = 'portal' AND kind = 'quote'");
  return {
    total: filas.reduce((n, f) => n + f.total, 0),
    semana: filas.reduce((n, f) => n + f.semana, 0),
    porOrigen: filas.map((f) => ({ origen: f.origen ? siEs(ORIGEN, f.origen) : null, total: f.total })),
    ampliaciones: ampliaciones.n,
  };
}

/** Cuántos negocios hay en cada paso y en cada estado de la captación, y cuántas solicitudes, sin nombrar a nadie. */
export function resultadosCaptacion(now = Date.now()) {
  const { pasos, estados, bajas } = embudoCaptacion().embudo;
  return { pasos, estados: Object.fromEntries(ESTADOS_CAPTACION.map((e) => [e, estados[e] ?? 0])), bajas, solicitudes: solicitudesRecibidas(now) };
}

/** Qué servicio externo está conectado y si funciona. El detalle puede llevar el nombre de una cuenta o el error de un proveedor: no sale. */
export const estadoDeConexiones = () => listarConexiones().map(({ id, grupo, nombre, estado, comprobadaEn }) => ({ id, grupo, nombre, estado, comprobadaEn }));

/** El actor de la auditoría es un correo o el nombre de una clave: aquí, solo de qué clase es. */
function autorDe(actor: string): 'sistema' | 'agentes' | 'token' | 'persona' {
  if (actor === 'sistema') return 'sistema';
  if (actor.startsWith('agentes:')) return 'agentes';
  return actor.includes(' · token:') ? 'token' : 'persona';
}

/** Un identificador de Skyway (`svc_16a3…`). El destino de una acción también puede ser un correo o un dominio: esos no salen. */
const identificador = (v: string | null | undefined): string | null => (v && /^[a-z]{2,8}_[0-9a-f]{8,40}$/.test(v) ? v : null);
/** El nombre de una acción o de un tipo de destino lo escribe el código; con otra forma, no sale. */
const nombre = (v: string | null): string | null => (v && /^[a-z0-9]+(?:_[a-z0-9]+){0,7}$/.test(v) && v.length <= 60 ? v : null);

/**
 * Qué se ha hecho en la plataforma y cuándo. Sin quién, sin la IP y sin el
 * detalle, que lleva nombres, dominios y textos libres.
 */
export const actividad = (o: { limite: number; accion?: string }) =>
  listAudit({ limit: o.limite, action: o.accion }).map((a) => ({
    fecha: a.ts,
    accion: nombre(a.action),
    titulo: tituloAccion(a.action),
    autor: autorDe(a.actor),
    destino: nombre(a.target_type),
    id: identificador(a.target_id),
    cuenta: identificador(a.workspace_id),
  }));
