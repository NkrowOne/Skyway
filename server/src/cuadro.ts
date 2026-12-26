/**
 * Cuadro de mando de la empresa: las cifras que ve de un vistazo quien la
 * dirige, en la portada del panel de Nubimio (`GET /api/gestion/resumen?cuadro=1`).
 *
 * Reglas del módulo:
 * - No calcula nada por su cuenta si otra pantalla ya lo calcula: el embudo,
 *   los gastos, las renovaciones y las copias salen de su función, para que el
 *   cuadro y la pantalla de detalle digan siempre lo mismo.
 * - Lo que no se ha cobrado nunca cuenta como ingreso: `cobrado` son facturas
 *   pagadas, por su fecha de cobro.
 * - Solo lectura y sin red: base de datos y el estado que deja el host.
 * - Cada bloque va aislado: si uno falla vale null (el panel dice que falta el
 *   dato) y los demás se enseñan. Un 0 solo sale si de verdad es 0.
 */
import { anioMadrid, inicioDiaMadrid, inicioMesMadrid } from './fechamadrid';
import { embudoCaptacion } from './captacioncircuito';
import { COPIA_ATRASADA_MS, copiasInstaladas, leerEstadoCopias } from './copiasexternas';
import { getWorkspace, negocioGet } from './db';
import { buscarGastos, diaDe } from './gastos';
import { proximasRenovaciones } from './renovaciones';

/** Renovaciones que se anuncian: con dos meses da tiempo a hablar con el cliente. */
export const DIAS_RENOVACIONES = 60;
const DIA = 86_400_000;

export type EstadoCopiasCuadro = 'al_dia' | 'atrasada' | 'fallida' | 'sin_configurar' | 'sin_datos';

export interface Cuadro {
  /**
   * Con IVA, hasta hoy. Lo gastado es base más IVA de los gastos apuntados, por
   * fecha de factura: la retención de IRPF no se resta, porque también se paga
   * (a Hacienda). Lo cobrado este mes ya va en `invoices.paidThisMonthCents`.
   */
  dinero: { cobradoAnioCents: number; gastadoMesCents: number; gastadoAnioCents: number } | null;
  /** Negocios que han llegado a cada paso y respuestas que esperan contestación. */
  captacion: { presentadas: number; respondieron: number; aceptadas: number; sinAtender: number } | null;
  altas: { enCurso: number; atencion: number } | null;
  renovaciones: { dias: number; total: number; importeCents: number; proxima: { workspaceId: string; nombre: string; venceMs: number } | null } | null;
  /** `activos`: deberían estar en marcha (publicados alguna vez y sin parar). `sinPublicar`: su publicación ha fallado y nunca ha salido bien. */
  servicios: { activos: number; caidos: number; sinPublicar: number; servidoresCaidos: number } | null;
  copias: { estado: EstadoCopiasCuadro; ultimaAt: number | null } | null;
}

function aislado<T>(nombre: string, leer: () => T): T | null {
  try {
    return leer();
  } catch (e) {
    console.error(`[cuadro] ${nombre}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Facturas pagadas desde un momento, por su fecha de cobro. */
export function cobradoDesde(desde: number, moneda: string): number {
  return negocioGet<{ n: number }>(
    "SELECT COALESCE(SUM(total_cents), 0) AS n FROM workspace_invoices WHERE status = 'paid' AND paid_at >= ? AND UPPER(currency) = ?",
    desde,
    moneda,
  )!.n;
}

function dinero(ahora: number, moneda: string): NonNullable<Cuadro['dinero']> {
  const mes = inicioMesMadrid(ahora);
  const anio = inicioDiaMadrid(anioMadrid(ahora), 1, 1);
  const gastado = (desde: number): number => {
    const t = buscarGastos({ desde: diaDe(desde), hasta: diaDe(ahora), porPagina: 1 }).totales;
    return t.baseCents + t.cuotaIvaCents;
  };
  return {
    cobradoAnioCents: cobradoDesde(anio, moneda),
    gastadoMesCents: gastado(mes),
    gastadoAnioCents: gastado(anio),
  };
}

function captacion(): NonNullable<Cuadro['captacion']> {
  const { pasos } = embudoCaptacion().embudo;
  const paso = (id: string): number => pasos.find((p) => p.id === id)?.total ?? 0;
  return {
    presentadas: paso('presentadas'),
    respondieron: paso('respondieron'),
    aceptadas: paso('aceptadas'),
    // Lo mismo que cuenta como pendiente en Captación → Respuestas del panel: un
    // mensaje automático no espera respuesta, salvo que sea sobre datos o legal.
    sinAtender: negocioGet<{ n: number }>(
      `SELECT COUNT(*) AS n FROM captacion_respuestas
        WHERE atendida_at IS NULL AND enviada_at IS NULL
          AND (ia_motivo IN ('datos', 'legal') OR tipo = 'baja' OR (tipo <> 'automatica' AND categoria IS NOT 'automatico'))`,
    )!.n,
  };
}

function altas(): NonNullable<Cuadro['altas']> {
  return negocioGet<{ enCurso: number; atencion: number }>(
    `SELECT COUNT(*) AS enCurso, COALESCE(SUM(estado = 'atencion'), 0) AS atencion
       FROM altas_web WHERE estado NOT IN ('hecho', 'cancelada')`,
  )!;
}

function renovaciones(ahora: number, moneda: string): NonNullable<Cuadro['renovaciones']> {
  const proximas = proximasRenovaciones(ahora).filter((r) => r.venceMs <= ahora + DIAS_RENOVACIONES * DIA);
  const primera = proximas[0];
  return {
    dias: DIAS_RENOVACIONES,
    total: proximas.length,
    importeCents: proximas.filter((r) => r.currency === moneda).reduce((t, r) => t + r.totalCents, 0),
    proxima: primera ? { workspaceId: primera.workspaceId, nombre: getWorkspace(primera.workspaceId)?.name ?? '', venceMs: primera.venceMs } : null,
  };
}

function servicios(): NonNullable<Cuadro['servicios']> {
  // Caído es lo que ha visto el monitor (su alerta sigue abierta), no el último
  // despliegue: un servicio bien desplegado puede caerse después. Uno que nunca
  // se ha publicado bien no está en funcionamiento aunque no tenga alerta.
  const publicado = "EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s.id AND d.status = 'success')";
  return negocioGet<NonNullable<Cuadro['servicios']>>(
    `SELECT (SELECT COUNT(*) FROM services s WHERE s.stopped_at IS NULL AND ${publicado}) AS activos,
            (SELECT COUNT(DISTINCT a.service_id) FROM alerts a JOIN services s ON s.id = a.service_id
              WHERE a.resolved_at IS NULL AND a.type IN ('service_down', 'crash_loop') AND s.stopped_at IS NULL AND ${publicado}) AS caidos,
            (SELECT COUNT(*) FROM services s WHERE s.stopped_at IS NULL AND NOT ${publicado}
              AND EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s.id AND d.status = 'failed')) AS sinPublicar,
            (SELECT COUNT(*) FROM servers WHERE status = 'down') AS servidoresCaidos`,
  )!;
}

function copias(ahora: number): NonNullable<Cuadro['copias']> {
  const { valor, ilegible } = leerEstadoCopias();
  if (ilegible) return { estado: 'sin_datos', ultimaAt: null };
  if (!copiasInstaladas(valor)) return { estado: 'sin_configurar', ultimaAt: null };
  const fin = Date.parse(valor.ultimaCorrecta?.fin ?? '');
  const ultimaAt = Number.isFinite(fin) ? fin : null;
  if (valor.ultima?.resultado === 'fallida') return { estado: 'fallida', ultimaAt };
  return { estado: ultimaAt !== null && ahora - ultimaAt <= COPIA_ATRASADA_MS ? 'al_dia' : 'atrasada', ultimaAt };
}

export function cuadroDeMando(moneda: string, ahora = Date.now()): Cuadro {
  return {
    dinero: aislado('dinero', () => dinero(ahora, moneda)),
    captacion: aislado('captación', captacion),
    altas: aislado('altas', altas),
    renovaciones: aislado('renovaciones', () => renovaciones(ahora, moneda)),
    servicios: aislado('servicios', servicios),
    copias: aislado('copias', () => copias(ahora)),
  };
}
