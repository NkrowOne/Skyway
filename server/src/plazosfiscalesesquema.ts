/**
 * Tabla del calendario fiscal (`plazosfiscales.ts`) y sus fechas. Va aparte
 * porque la crea `initDb` (`db.ts`), que no puede importar la lógica.
 *
 * Las fechas se siembran en cada arranque con `INSERT OR IGNORE`: una versión
 * nueva añade las suyas y nunca pisa una cambiada a mano. Un plazo nuevo se añade
 * a la lista con un id que no se haya usado.
 */
import type Database from 'better-sqlite3';

export type CondicionPlazo = 'siempre' | 'iva_trimestral' | 'iva_anual' | 'retencion_profesional' | 'retencion_alquiler' | 'intracomunitario' | 'terceros';

interface PlazoSembrado {
  modelo: string;
  /** Trimestre («2027-1T») o año («2027») que se declara. */
  periodo: string;
  concepto: string;
  desde: string;
  hasta: string;
  domiciliarHasta: string | null;
  condicion: CondicionPlazo;
  provisional?: boolean;
}

/** Calendario del contribuyente de 2027 (AEAT), leído el 22-12-2026. */
const FUENTE_2027 = 'https://sede.agenciatributaria.gob.es/Sede/ayuda/calendario-contribuyente/calendario-contribuyente-2027.html';
/** El de 2028 no está publicado: plazos generales, con el traslado al siguiente día hábil. */
const FUENTE_PROVISIONAL = 'Plazos generales. El calendario oficial de 2028 aún no está publicado.';

const IVA = 'Declaración del IVA';
const PAGO_IRPF = 'Pago a cuenta del IRPF';
/** El texto de la siembra; `crearEsquemaPlazos` corrige el que se sembró antes. */
const CONCEPTO_036 = 'Elegir la declaración anual del IVA para 2028 o renunciar a ella';
const RET_PROFESIONALES = 'Retenciones a profesionales';
const RET_ALQUILER = 'Retenciones del alquiler de un local';
const INTRACOMUNITARIAS = 'Operaciones con otros países de la Unión Europea';

const trimestral = (modelo: string, concepto: string, condicion: CondicionPlazo, domicilia = true): PlazoSembrado[] =>
  ([['1T', '04'], ['2T', '07'], ['3T', '10']] as const).map(([t, mes]) => ({
    modelo,
    periodo: `2027-${t}`,
    concepto,
    desde: `2027-${mes}-01`,
    hasta: `2027-${mes}-20`,
    domiciliarHasta: domicilia ? `2027-${mes}-15` : null,
    condicion,
  }));
const enEnero = (modelo: string, periodo: string, concepto: string, condicion: CondicionPlazo, dia: string, domiciliar: string | null): PlazoSembrado => ({
  modelo,
  periodo,
  concepto,
  desde: '2028-01-01',
  hasta: `2028-01-${dia}`,
  domiciliarHasta: domiciliar && `2028-01-${domiciliar}`,
  condicion,
  provisional: true,
});

export const PLAZOS_SEMBRADOS: readonly PlazoSembrado[] = [
  { modelo: '036', periodo: '2027', concepto: 'Elegir la declaración anual del IVA para 2027', desde: '2027-03-01', hasta: '2027-03-31', domiciliarHasta: null, condicion: 'siempre' },
  ...trimestral('303', IVA, 'iva_trimestral'),
  ...trimestral('130', PAGO_IRPF, 'siempre'),
  ...trimestral('111', RET_PROFESIONALES, 'retencion_profesional'),
  ...trimestral('115', RET_ALQUILER, 'retencion_alquiler'),
  ...trimestral('349', INTRACOMUNITARIAS, 'intracomunitario', false),
  { modelo: '036', periodo: '2028', concepto: CONCEPTO_036, desde: '2027-12-01', hasta: '2027-12-31', domiciliarHasta: null, condicion: 'siempre' },
  enEnero('111', '2027-4T', RET_PROFESIONALES, 'retencion_profesional', '20', '15'),
  enEnero('115', '2027-4T', RET_ALQUILER, 'retencion_alquiler', '20', '15'),
  enEnero('303', '2027-4T', IVA, 'iva_trimestral', '31', '25'),
  enEnero('390', '2027', 'Resumen anual del IVA', 'iva_trimestral', '31', null),
  enEnero('IVA anual', '2027', 'Declaración anual del IVA', 'iva_anual', '31', '25'),
  enEnero('130', '2027-4T', PAGO_IRPF, 'siempre', '31', '25'),
  enEnero('349', '2027-4T', INTRACOMUNITARIAS, 'intracomunitario', '31', null),
  enEnero('190', '2027', 'Resumen anual de retenciones a profesionales', 'retencion_profesional', '31', null),
  enEnero('180', '2027', 'Resumen anual de retenciones del alquiler', 'retencion_alquiler', '31', null),
  { modelo: '347', periodo: '2027', concepto: 'Operaciones con terceros de más de 3.005,06 €', desde: '2028-02-01', hasta: '2028-02-29', domiciliarHasta: null, condicion: 'terceros', provisional: true },
];

export const idDePlazo = (p: { modelo: string; periodo: string }): string => `${p.modelo.toLowerCase().replace(/\s+/g, '-')}-${p.periodo.toLowerCase()}`;

export function sembrarPlazos(db: Database.Database): void {
  const poner = db.prepare(
    `INSERT OR IGNORE INTO plazos_fiscales (id, modelo, periodo, concepto, desde, hasta, domiciliar_hasta, condicion, estado_fecha, fuente)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const p of PLAZOS_SEMBRADOS) {
    poner.run(idDePlazo(p), p.modelo, p.periodo, p.concepto, p.desde, p.hasta, p.domiciliarHasta, p.condicion, p.provisional ? 'provisional' : 'oficial', p.provisional ? FUENTE_PROVISIONAL : FUENTE_2027);
  }
}

export function crearEsquemaPlazos(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plazos_fiscales (
      id TEXT PRIMARY KEY,
      modelo TEXT NOT NULL,
      -- «2027-1T» o «2027»: lo que se declara, no cuándo se presenta.
      periodo TEXT NOT NULL,
      concepto TEXT NOT NULL,
      -- Días del calendario en Madrid, AAAA-MM-DD.
      desde TEXT NOT NULL,
      hasta TEXT NOT NULL,
      domiciliar_hasta TEXT,
      condicion TEXT NOT NULL,
      estado_fecha TEXT NOT NULL CHECK (estado_fecha IN ('oficial', 'provisional')),
      fuente TEXT NOT NULL DEFAULT '',
      presentado_at INTEGER,
      presentado_por TEXT,
      nota TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_plazos_hasta ON plazos_fiscales(hasta);
  `);
  sembrarPlazos(db);
  // La siembra no toca una fila que ya existe: el texto anterior se corrige aquí.
  db.prepare("UPDATE plazos_fiscales SET concepto = ? WHERE id = '036-2028' AND concepto = 'Elegir o dejar la declaración anual del IVA para 2028'").run(CONCEPTO_036);
}
