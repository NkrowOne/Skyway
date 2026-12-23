/**
 * Calendario fiscal con avisos (encargo de Finanzas n.º 6). Skyway solo avisa: no
 * presenta ni paga nada. Los avisos entran en «Pendiente» y, con él, en el resumen
 * diario.
 *
 * - Un plazo solo se ve y avisa si se cumple su condición (hay gastos con esa
 *   retención, ventas a otro país de la Unión…): se comprueba al leer, no se guarda.
 * - Las fechas son días del calendario en Madrid. Las restas entre días se hacen
 *   sobre el calendario, así que el cambio de hora no mueve ningún aviso.
 * - Las fechas salen de `plazosfiscalesesquema.ts`; una cambiada a mano se respeta.
 */
import { PREFIJO_NIF_IVA } from './countries';
import { getSetting, negocioAll, negocioGet, negocioRun, setSetting } from './db';
import { diaMadrid, inicioDiaMadrid } from './fechamadrid';
import type { CondicionPlazo } from './plazosfiscalesesquema';

interface PlazoRow {
  id: string;
  modelo: string;
  periodo: string;
  concepto: string;
  desde: string;
  hasta: string;
  domiciliar_hasta: string | null;
  condicion: CondicionPlazo;
  estado_fecha: 'oficial' | 'provisional';
  fuente: string;
  presentado_at: number | null;
  presentado_por: string | null;
  nota: string;
}

export interface PlazoFiscal {
  id: string;
  modelo: string;
  periodo: string;
  concepto: string;
  desde: string;
  hasta: string;
  domiciliarHasta: string | null;
  estadoFecha: 'oficial' | 'provisional';
  fuente: string;
  presentadoAt: number | null;
  presentadoPor: string | null;
  nota: string;
}

const publico = (p: PlazoRow): PlazoFiscal => ({
  id: p.id,
  modelo: p.modelo,
  periodo: p.periodo,
  concepto: p.concepto,
  desde: p.desde,
  hasta: p.hasta,
  domiciliarHasta: p.domiciliar_hasta,
  estadoFecha: p.estado_fecha,
  fuente: p.fuente,
  presentadoAt: p.presentado_at,
  presentadoPor: p.presentado_por,
  nota: p.nota,
});

// ---------- régimen de IVA ----------

export type RegimenIva = 'trimestral' | 'anual';
const AJUSTE_REGIMEN = 'billing.regimenIva';
export const getRegimenIva = (): RegimenIva => (getSetting(AJUSTE_REGIMEN) === 'anual' ? 'anual' : 'trimestral');
export const setRegimenIva = (r: RegimenIva): void => setSetting(AJUSTE_REGIMEN, r === 'anual' ? r : null);

// ---------- condiciones ----------

/** A partir de este importe anual con un mismo cliente o proveedor hay que declararlo (modelo 347). */
const LIMITE_TERCEROS_CENTS = 300_506;
const PAISES_UE = Object.keys(PREFIJO_NIF_IVA);
const HUECOS_UE = PAISES_UE.map(() => '?').join(',');
/** Un gasto que sigue en pie: ni es una anulación ni está anulado. */
const EN_PIE = 'g.anula_id IS NULL AND NOT EXISTS (SELECT 1 FROM gastos a WHERE a.anula_id = g.id)';
const EMITIDA = "i.status IN ('issued', 'paid') AND i.issued_at >= ? AND i.issued_at < ?";

interface Intervalo {
  /** Días AAAA-MM-DD, los dos incluidos. */
  desde: string;
  hasta: string;
  /** Los mismos, en instantes; el fin, excluido. */
  desdeMs: number;
  hastaMs: number;
}

function intervaloDe(periodo: string): Intervalo {
  const anio = Number(periodo.slice(0, 4));
  const t = /T$/.test(periodo) ? Number(periodo[5]) : null;
  const primero = t ? (t - 1) * 3 + 1 : 1;
  const ultimo = t ? t * 3 : 12;
  const desdeMs = inicioDiaMadrid(anio, primero, 1);
  const hastaMs = ultimo === 12 ? inicioDiaMadrid(anio + 1, 1, 1) : inicioDiaMadrid(anio, ultimo + 1, 1);
  return { desde: diaMadrid(desdeMs), hasta: diaMadrid(hastaMs - 1), desdeMs, hastaMs };
}

const hay = (sql: string, ...valores: unknown[]): boolean => !!negocioGet(`${sql} LIMIT 1`, ...valores);
const hayRetencion = (clase: string, p: Intervalo): boolean => hay(`SELECT 1 FROM gastos g WHERE g.retencion_clase = ? AND g.fecha BETWEEN ? AND ? AND ${EN_PIE}`, clase, p.desde, p.hasta);

const CONDICIONES: Record<CondicionPlazo, (p: Intervalo) => boolean> = {
  siempre: () => true,
  iva_trimestral: () => getRegimenIva() === 'trimestral',
  iva_anual: () => getRegimenIva() === 'anual',
  retencion_profesional: (p) => hayRetencion('profesional', p),
  retencion_alquiler: (p) => hayRetencion('alquiler', p),
  intracomunitario: (p) =>
    hay(`SELECT 1 FROM gastos g WHERE g.fecha BETWEEN ? AND ? AND g.pais IN (${HUECOS_UE}) AND ${EN_PIE}`, p.desde, p.hasta, ...PAISES_UE) ||
    hay(`SELECT 1 FROM workspace_invoices i WHERE ${EMITIDA} AND UPPER(i.client_country) IN (${HUECOS_UE})`, p.desdeMs, p.hastaMs, ...PAISES_UE),
  // Con IVA. La retención no descuenta: el importe de la operación es la base más el IVA.
  terceros: (p) =>
    hay(
      `SELECT 1 FROM gastos g WHERE g.fecha BETWEEN ? AND ? GROUP BY CASE WHEN g.nif <> '' THEN g.nif ELSE g.proveedor END
       HAVING ABS(SUM(g.base_cents + g.cuota_iva_cents)) > ?`,
      p.desde,
      p.hasta,
      LIMITE_TERCEROS_CENTS,
    ) ||
    hay(
      `SELECT 1 FROM workspace_invoices i WHERE ${EMITIDA} GROUP BY COALESCE(NULLIF(i.client_tax_id, ''), i.workspace_id)
       HAVING ABS(SUM(i.total_cents + i.irpf_cents)) > ?`,
      p.desdeMs,
      p.hastaMs,
      LIMITE_TERCEROS_CENTS,
    ),
};

const aplica = (p: PlazoRow): boolean => CONDICIONES[p.condicion]?.(intervaloDe(p.periodo)) ?? true;

// ---------- lectura y cambios ----------

const leer = (id: string): PlazoRow | undefined => negocioGet<PlazoRow>('SELECT * FROM plazos_fiscales WHERE id = ?', id);

/** Los que terminan en ese año y se aplican, por fecha. */
export const listarPlazos = (anio: number): PlazoFiscal[] =>
  negocioAll<PlazoRow>('SELECT * FROM plazos_fiscales WHERE hasta BETWEEN ? AND ? ORDER BY hasta, modelo', `${anio}-01-01`, `${anio}-12-31`)
    .filter(aplica)
    .map(publico);

/** Null si no existe. Marcarlo dos veces no cambia ni la fecha ni la persona. */
export function marcarPresentado(id: string, presentado: boolean, quien: string, ahora = Date.now()): PlazoFiscal | null {
  if (presentado) negocioRun('UPDATE plazos_fiscales SET presentado_at = ?, presentado_por = ? WHERE id = ? AND presentado_at IS NULL', ahora, quien, id);
  else negocioRun('UPDATE plazos_fiscales SET presentado_at = NULL, presentado_por = NULL WHERE id = ?', id);
  const p = leer(id);
  return p ? publico(p) : null;
}

export interface CambioPlazo {
  desde?: string;
  hasta?: string;
  domiciliarHasta?: string | null;
  estadoFecha?: 'oficial' | 'provisional';
  nota?: string;
}

/** El plazo cambiado, el motivo por el que no se puede o null si no existe. */
export function cambiarPlazo(id: string, c: CambioPlazo): PlazoFiscal | string | null {
  const p = leer(id);
  if (!p) return null;
  const desde = c.desde ?? p.desde;
  const hasta = c.hasta ?? p.hasta;
  const domiciliar = c.domiciliarHasta === undefined ? p.domiciliar_hasta : c.domiciliarHasta;
  if (desde > hasta) return 'El plazo no puede terminar antes de empezar.';
  if (domiciliar && (domiciliar < desde || domiciliar > hasta)) return 'La fecha para domiciliar tiene que estar dentro del plazo.';
  negocioRun(
    'UPDATE plazos_fiscales SET desde = ?, hasta = ?, domiciliar_hasta = ?, estado_fecha = ?, nota = ? WHERE id = ?',
    desde, hasta, domiciliar, c.estadoFecha ?? p.estado_fecha, c.nota ?? p.nota, id,
  );
  return publico(leer(id)!);
}

// ---------- avisos ----------

const DIA_MS = 86_400_000;
const diaUtc = (dia: string): number => Date.parse(`${dia}T00:00:00Z`);
/** Días de calendario entre dos días. */
export const diasEntre = (desde: string, hasta: string): number => Math.round((diaUtc(hasta) - diaUtc(desde)) / DIA_MS);

const FECHA_LARGA = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const enTexto = (dia: string): string => FECHA_LARGA.format(diaUtc(dia));
const ORDINAL = ['', 'primer', 'segundo', 'tercer', 'cuarto'];
const periodoEnTexto = (periodo: string): string => (/T$/.test(periodo) ? `del ${ORDINAL[Number(periodo[5])]} trimestre` : `de ${periodo}`);
/** «del modelo 303», y la declaración anual del IVA, que no se llama por su número. */
const deModelo = (modelo: string): string => (/^\d/.test(modelo) ? `del modelo ${modelo}` : 'de la declaración anual del IVA');

/** Días que faltan a los que se avisa. */
const ESCALONES = [2, 7, 15] as const;

export interface AvisoFiscal {
  id: string;
  tipo: 'plazo_fiscal' | 'calendario_fiscal';
  gravedad: 'urgente' | 'atencion';
  titulo: string;
  detalle: string;
  desde: number;
  omitible: boolean;
}

function avisoDe(p: PlazoRow, hoy: string): AvisoFiscal | null {
  const limite = p.domiciliar_hasta ?? p.hasta;
  const faltan = diasEntre(hoy, limite);
  const escalon = ESCALONES.find((e) => faltan <= e);
  if (escalon === undefined) return null;
  const pasado = hoy > p.hasta;
  const urgente = escalon === 2;
  const frases = [
    pasado
      ? `El plazo ${deModelo(p.modelo)} ${periodoEnTexto(p.periodo)} terminó el ${enTexto(p.hasta)} y no está marcado como presentado.`
      : `El plazo ${deModelo(p.modelo)} ${periodoEnTexto(p.periodo)} termina el ${enTexto(p.hasta)}.`,
    p.domiciliar_hasta && !pasado
      ? hoy > p.domiciliar_hasta
        ? `El plazo para domiciliar el pago terminó el ${enTexto(p.domiciliar_hasta)}.`
        : `Si domicilias el pago, termina el ${enTexto(p.domiciliar_hasta)}.`
      : '',
    p.estado_fecha === 'provisional' ? 'La fecha es provisional: compruébala en el calendario oficial.' : '',
  ];
  const [a, m, d] = p.desde.split('-').map(Number);
  return {
    // El escalón va en el id: cada uno es un aviso nuevo, aunque se haya omitido el anterior.
    id: `plazo:${p.id}:${pasado ? 'pasado' : escalon}`,
    tipo: 'plazo_fiscal',
    gravedad: urgente ? 'urgente' : 'atencion',
    titulo: `${/^\d/.test(p.modelo) ? `Modelo ${p.modelo}` : p.modelo}: ${p.concepto}`,
    detalle: frases.filter(Boolean).join(' '),
    desde: inicioDiaMadrid(a, m, d),
    omitible: !urgente,
  };
}

/** Lo que hay que tener presente hoy: plazos sin presentar y, en diciembre, el calendario del año próximo. */
export function plazosFiscalesPendientes(ahora: number): AvisoFiscal[] {
  const hoy = diaMadrid(ahora);
  const avisos = negocioAll<PlazoRow>(
    'SELECT * FROM plazos_fiscales WHERE presentado_at IS NULL AND COALESCE(domiciliar_hasta, hasta) <= ? ORDER BY hasta, modelo',
    new Date(diaUtc(hoy) + ESCALONES[2] * DIA_MS).toISOString().slice(0, 10),
  )
    .map((p) => (aplica(p) ? avisoDe(p, hoy) : null))
    .filter((a): a is AvisoFiscal => a !== null);

  const anio = Number(hoy.slice(0, 4));
  if (hoy.slice(5, 7) === '12') {
    const proximo = `${anio + 1}`;
    const completo = hay('SELECT 1 FROM plazos_fiscales WHERE periodo = ?', `${proximo}-1T`);
    const provisional = hay("SELECT 1 FROM plazos_fiscales WHERE estado_fecha = 'provisional' AND presentado_at IS NULL AND hasta BETWEEN ? AND ?", `${proximo}-01-01`, `${proximo}-12-31`);
    if (!completo || provisional) {
      avisos.push({
        id: `calendario-fiscal:${proximo}`,
        tipo: 'calendario_fiscal',
        gravedad: 'atencion',
        titulo: 'El calendario fiscal del año próximo necesita revisión',
        detalle: `Faltan fechas de ${proximo} o son provisionales. Compáralas con el calendario oficial de la Agencia Tributaria.`,
        desde: inicioDiaMadrid(anio, 12, 1),
        omitible: true,
      });
    }
  }
  return avisos;
}
