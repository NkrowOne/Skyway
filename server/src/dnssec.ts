/**
 * DNSSEC de los dominios registrados con Nubimio (`registros_dominio`), en
 * Cloudflare y en Dondominio.
 *
 * Todos lo llevan activado; el cliente lo quita o lo vuelve a poner en su Área de
 * clientes (`dnssec_quiere`). Aquí se decide qué toca y cuándo; el paso con cada
 * registrador es de `ajustarDnssec` (`registrador.ts`).
 *
 * Un DNSSEC mal puesto deja el dominio sin web y sin correo, así que:
 * - los dominios que ya existían se activan de uno en uno, con una hora entre ellos;
 * - después se comprueba que el dominio se valida y, si no, se retira y se avisa;
 * - tras un fallo no se activa ninguno más en una semana;
 * - un dominio que se va (se ha pedido su código de traslado, o su cuenta ya no
 *   tiene servicios) lo pierde antes de cambiar de proveedor.
 */
import { auditSystem } from './audit';
import { notifyAdmin } from './brandmail';
import { getSetting, negocioAll, negocioGet, negocioRun, setSetting } from './db';
import { EstadoDnssec, RegistradorError, ajustarDnssec } from './registrador';
import { sinServicios } from './renovaciones';

const HORA = 60 * 60_000;
const DAY = 24 * HORA;

/** Cada cuánto se mira un dominio, según cómo está. */
const EN_CURSO_MS = 15 * 60_000;
const ESTABLE_MS = DAY;
/** Durante el primer día activo se mira cada hora: es cuando se vería un fallo. */
const RECIEN_ACTIVO_MS = HORA;
/** Entre la activación de un dominio y la del siguiente. */
export const ENTRE_ACTIVACIONES_MS = HORA;
const PAUSA_TRAS_FALLO_MS = 7 * DAY;
/** Una activación normal termina en horas; pasado esto se avisa, porque puede tener esperando a los demás dominios. */
const ATASCADO_MS = 3 * DAY;
const AJUSTE_FALLO = 'dnssec.falloAt';
const AJUSTE_INICIO = 'dnssec.inicioAt';
const AJUSTE_AVISO = 'dnssec.avisoAt';

interface FilaDnssec {
  id: string;
  dominio: string;
  workspace_id: string | null;
  expira_at: number | null;
  titular_correo: string | null;
  dnssec_quiere: number;
  dnssec_estado: EstadoDnssec | 'error' | null;
  dnssec_at: number | null;
  dnssec_activo_at: number | null;
  dnssec_activando_at: number | null;
  registrador: string | null;
}

const COLUMNAS = 'id, dominio, workspace_id, expira_at, titular_correo, dnssec_quiere, dnssec_estado, dnssec_at, dnssec_activo_at, dnssec_activando_at, registrador';
const VIGENTES = "estado = 'hecho' AND trasladado_at IS NULL";

/** Lo que ve el cliente. */
export interface DominioDeCuenta {
  id: string;
  dominio: string;
  dnssec: { activado: boolean; estado: 'activo' | 'activando' | 'desactivando' | 'desactivado' | 'no_disponible' };
  /** Cuándo caduca. Falta si el registrador aún no lo ha dicho o si el dominio es de otra empresa. */
  caduca?: number;
}

function vista(f: FilaDnssec): DominioDeCuenta {
  const activado = f.dnssec_quiere === 1;
  const e = f.dnssec_estado;
  const estado = activado
    ? e === 'activo'
      ? 'activo'
      : e === 'dns_ajeno' || e === 'ds_ajeno'
        ? 'no_disponible'
        : 'activando'
    : e === 'quitado'
      ? 'desactivado'
      : 'desactivando';
  return { id: f.id, dominio: f.dominio, dnssec: { activado, estado }, ...(f.expira_at ? { caduca: f.expira_at } : {}) };
}

export function dominiosDeCuenta(workspaceId: string): DominioDeCuenta[] {
  return negocioAll<FilaDnssec>(`SELECT ${COLUMNAS} FROM registros_dominio WHERE workspace_id = ? AND ${VIGENTES} ORDER BY dominio`, workspaceId).map(vista);
}

/** Un dominio vigente de la cuenta, o undefined si no existe o es de otra. */
export function dominioDeCuenta(workspaceId: string, id: string): DominioDeCuenta | undefined {
  const f = negocioGet<FilaDnssec>(`SELECT ${COLUMNAS} FROM registros_dominio WHERE id = ? AND workspace_id = ? AND ${VIGENTES}`, id, workspaceId);
  return f && vista(f);
}

/** Guarda lo que quiere el cliente; el cambio lo hace la tarea en el minuto siguiente. null = el dominio no es de la cuenta. */
export function elegirDnssec(workspaceId: string, id: string, activado: boolean): { dominio: DominioDeCuenta; cambia: boolean } | null {
  const leer = () => negocioGet<FilaDnssec>(`SELECT ${COLUMNAS} FROM registros_dominio WHERE id = ? AND workspace_id = ? AND ${VIGENTES}`, id, workspaceId);
  const f = leer();
  if (!f) return null;
  const cambia = (f.dnssec_quiere === 1) !== activado;
  if (cambia) negocioRun('UPDATE registros_dominio SET dnssec_quiere = ?, dnssec_at = NULL WHERE id = ?', activado ? 1 : 0, id);
  return { dominio: vista(leer()!), cambia };
}

/**
 * Antes de trasladar un dominio a otro proveedor. Devuelve si lo tenía puesto o
 * a medias: en ese caso hay que esperar a que se retire antes de cambiar el DNS.
 */
export async function prepararSalidaDnssec(dominio: string): Promise<boolean> {
  const f = negocioGet<FilaDnssec>(`SELECT ${COLUMNAS} FROM registros_dominio WHERE dominio = ? AND ${VIGENTES}`, dominio);
  if (!f) return false;
  negocioRun('UPDATE registros_dominio SET dnssec_quiere = 0, dnssec_at = NULL WHERE id = ?', f.id);
  if (f.dnssec_estado === null || f.dnssec_estado === 'quitado') return false;
  // Si ahora no se puede, lo repite la tarea.
  await atender({ ...f, dnssec_quiere: 0 }, Date.now()).catch(() => undefined);
  return true;
}

const DOH = 'https://cloudflare-dns.com/dns-query';

async function codigoDns(dominio: string, sinValidar: boolean): Promise<number | null> {
  try {
    const q = new URLSearchParams({ name: dominio, type: 'SOA', ...(sinValidar ? { cd: '1' } : {}) });
    const r = await fetch(`${DOH}?${q}`, { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(10_000) });
    const cuerpo = (await r.json()) as { Status?: unknown };
    return r.ok && typeof cuerpo.Status === 'number' ? cuerpo.Status : null;
  } catch {
    return null;
  }
}

/** ¿Falla justo por DNSSEC? El dominio contesta sin validarlo y no contesta validándolo. Sin respuesta, no se sabe: no. */
async function noSeValida(dominio: string): Promise<boolean> {
  const SERVFAIL = 2;
  return (await codigoDns(dominio, false)) === SERVFAIL && (await codigoDns(dominio, true)) === 0;
}

const destino = (f: FilaDnssec) => (f.workspace_id ? { type: 'workspace', id: f.workspace_id } : undefined);

async function atender(f: FilaDnssec, ahora: number): Promise<void> {
  // Sin servicios en Nubimio, su titular lo va a trasladar: se retira con tiempo.
  const activar = f.dnssec_quiere === 1 && !sinServicios(f);
  let estado: FilaDnssec['dnssec_estado'];
  let siguiente = ahora;
  try {
    estado = await ajustarDnssec(f.dominio, activar, ahora);
    if (activar && (estado === 'activo' || estado === 'activando') && (await noSeValida(f.dominio))) {
      setSetting(AJUSTE_FALLO, String(ahora));
      negocioRun('UPDATE registros_dominio SET dnssec_quiere = 0 WHERE id = ?', f.id);
      auditSystem('domain_dnssec_failed', f.dominio, destino(f));
      estado = await ajustarDnssec(f.dominio, false, ahora);
      await avisar(f, 'DNSSEC retirado', [
        `Con DNSSEC activado, ${f.dominio} dejaba de responder a parte de las visitas. Se ha retirado automáticamente y el dominio puede tardar hasta un día en responder para todos.`,
        'No se activará en ningún otro dominio durante una semana. Revisa la causa antes de volver a activarlo en este.',
      ]);
    }
  } catch (err) {
    if (!(err instanceof RegistradorError)) throw err;
    estado = 'error';
    const motivo = err.message;
    // Tras un corte, en una hora.
    if (err.code === 'red') siguiente = ahora - espera(f, ahora) + HORA;
    // Un corte de red se reintenta en silencio; lo demás (un token sin permiso) necesita a una persona, y afecta a
    // todos los dominios por igual: el mismo motivo se dice una vez a la semana.
    const clave = `${AJUSTE_AVISO}:${motivo.slice(0, 120)}`;
    if (err.code !== 'red' && err.code !== 'no_configurado' && ahora - horaDe(clave) > 7 * DAY) {
      setSetting(clave, String(ahora));
      await avisar(f, 'DNSSEC sin aplicar', [`No se ha podido ${activar ? 'activar' : 'retirar'} DNSSEC en ${f.dominio}. El dominio sigue funcionando. Se vuelve a intentar cada día.`], motivo);
    }
  }
  // Un DS de otro proveedor es de una configuración anterior: retirarlo es decisión de una persona.
  if (estado === 'ds_ajeno' && f.dnssec_estado !== 'ds_ajeno') {
    await avisar(f, 'DNSSEC por revisar', [`${f.dominio} tiene en Dondominio un registro DS que no es de su zona de Cloudflare. Revísalo y retíralo en el panel de Dondominio: puede impedir que el dominio responda.`]);
  }
  if (estado !== f.dnssec_estado && (estado === 'activo' || estado === 'quitado') && f.dnssec_estado !== null) {
    auditSystem(estado === 'activo' ? 'domain_dnssec_on' : 'domain_dnssec_off', f.dominio, destino(f));
  }
  if (estado === 'activo' && f.dnssec_activo_at === null) negocioRun('UPDATE registros_dominio SET dnssec_activo_at = ? WHERE id = ?', ahora, f.id);
  if (estado === 'quitado') negocioRun('UPDATE registros_dominio SET dnssec_activo_at = NULL WHERE id = ?', f.id);
  if (estado === 'activando') {
    const desde = f.dnssec_activando_at ?? ahora;
    if (f.dnssec_activando_at === null) negocioRun('UPDATE registros_dominio SET dnssec_activando_at = ? WHERE id = ?', ahora, f.id);
    const clave = `${AJUSTE_AVISO}:atascado:${f.id}`;
    if (ahora - desde >= ATASCADO_MS && ahora - horaDe(clave) > 7 * DAY) {
      setSetting(clave, String(ahora));
      await avisar(f, 'DNSSEC sin terminar', [
        `La activación de DNSSEC en ${f.dominio} empezó hace más de tres días y no ha terminado. El dominio sigue funcionando.`,
        'Si es el primero de su registrador, los demás no se activan hasta que este termine. Revisa si el registro DS está publicado en el registrador.',
      ]);
    }
  } else if (estado !== 'error' && f.dnssec_activando_at !== null) {
    negocioRun('UPDATE registros_dominio SET dnssec_activando_at = NULL WHERE id = ?', f.id);
  }
  // Un error conserva el estado anterior: es lo último que se sabe de verdad.
  if (estado === 'error') negocioRun('UPDATE registros_dominio SET dnssec_estado = COALESCE(dnssec_estado, ?), dnssec_at = ? WHERE id = ?', estado, siguiente, f.id);
  else negocioRun('UPDATE registros_dominio SET dnssec_estado = ?, dnssec_at = ? WHERE id = ?', estado, ahora, f.id);
}

async function avisar(f: FilaDnssec, titulo: string, parrafos: string[], motivo?: string): Promise<void> {
  await notifyAdmin({
    subject: `${titulo}: ${f.dominio}`,
    label: 'Dominio',
    heading: titulo,
    alertTitle: `${titulo}: ${f.dominio}`,
    paragraphs: parrafos,
    details: [{ label: 'Dominio', value: f.dominio }, ...(motivo ? [{ label: 'Motivo', value: motivo }] : [])],
    workspaceId: f.workspace_id,
    dedupeKey: `dnssec:${f.dominio}`,
  });
}

/** Cuánto se espera para volver a mirarlo. */
function espera(f: FilaDnssec, ahora: number): number {
  if (f.dnssec_estado === 'activando' || f.dnssec_estado === 'quitando') return EN_CURSO_MS;
  return f.dnssec_estado === 'activo' && f.dnssec_activo_at !== null && ahora - f.dnssec_activo_at < DAY ? RECIEN_ACTIVO_MS : ESTABLE_MS;
}

/** El primer dominio de cada registrador termina de activarse antes de empezar el segundo: así un fallo afecta solo a uno. */
function esperaAlPrimero(f: FilaDnssec): boolean {
  const estados = negocioAll<{ e: string | null }>(`SELECT DISTINCT dnssec_estado AS e FROM registros_dominio WHERE registrador IS ? AND id <> ? AND ${VIGENTES}`, f.registrador, f.id).map((x) => x.e);
  return estados.includes('activando') && !estados.includes('activo');
}

/** Hora guardada en un ajuste (0 si no hay). */
const horaDe = (ajuste: string): number => Number(getSetting(ajuste)) || 0;

let enMarcha = false;

/** Tarea del programador: uno a uno, cada dominio aislado. Nunca lanza ni se solapa. */
export async function dnssecTick(ahora: number): Promise<void> {
  if (enMarcha) return;
  enMarcha = true;
  try {
    const filas = negocioAll<FilaDnssec>(`SELECT ${COLUMNAS} FROM registros_dominio WHERE ${VIGENTES} ORDER BY dnssec_at, created_at`);
    for (const f of filas) {
      if (f.dnssec_at !== null && ahora - f.dnssec_at < espera(f, ahora)) continue;
      const empieza = f.dnssec_quiere === 1 && (f.dnssec_estado === null || f.dnssec_estado === 'quitado' || f.dnssec_estado === 'error');
      if (empieza) {
        if (ahora - horaDe(AJUSTE_INICIO) < ENTRE_ACTIVACIONES_MS || ahora - horaDe(AJUSTE_FALLO) < PAUSA_TRAS_FALLO_MS || esperaAlPrimero(f)) continue;
        setSetting(AJUSTE_INICIO, String(ahora));
      }
      await atender(f, ahora).catch((err) => auditSystem('domain_dnssec_failed', `${f.dominio}: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`, destino(f)));
    }
  } catch {
    // La base puede estar cerrándose: se repite en el ciclo siguiente.
  } finally {
    enMarcha = false;
  }
}
