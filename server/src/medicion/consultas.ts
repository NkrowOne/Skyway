/**
 * Lo que enseña la analítica completa (docs/ANALITICA.md). Todo es de quien ha
 * aceptado las cookies: nunca se presenta como el total ni se estima el resto.
 *
 * Una visita suelta lleva el día y la parte del día, nunca la hora ni el número
 * del visitante: «formulario enviado, 10:32» bastaría para saber de quién es.
 */
import { diaDe } from '../visitasdatos';
import type { Almacen } from './almacen';
import { nombreDeProvincia } from './provincias';
import { HORAS } from './topes';

const TOP = 20;
/** Páginas de un recorrido que se comparan para saber cuáles se repiten. */
const PASOS_CAMINO = 5;
export const VISITAS_POR_PAGINA = 10;
const MAX_FILAS_CSV = 20_000;

export interface Periodo {
  desde: string;
  hasta: string;
}

const menosDias = (dia: string, n: number): string => new Date(Date.parse(`${dia}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

/** Los `dias` días naturales que acaban hoy (Madrid) y los anteriores de la misma duración. */
export function periodos(dias: number, ahora = Date.now()): { actual: Periodo; anterior: Periodo } {
  const hoy = diaDe(ahora);
  return {
    actual: { desde: menosDias(hoy, dias - 1), hasta: hoy },
    anterior: { desde: menosDias(hoy, dias * 2 - 1), hasta: menosDias(hoy, dias) },
  };
}

export interface TotalAnalitica {
  /** Visitantes únicos que han aceptado las cookies. */
  visitors: number;
  newVisitors: number;
  visits: number;
  pageviews: number;
  /** Media de segundos por visita, con la página a la vista y en uso. */
  secondsPerVisit: number;
  /** Visitas de una sola página y sin ningún contacto. */
  singlePageVisits: number;
  /** Llamadas, WhatsApp, correo, mapa, reservas y formularios. */
  contacts: number;
}

export interface Consentimiento {
  accepted: number;
  rejected: number;
  withdrawn: number;
}

class Consulta {
  constructor(
    private readonly a: Almacen,
    private readonly web: string,
    private readonly p: Periodo,
  ) {}

  /** Filas de las visitas del periodo (`v`), con lo que se le añada. */
  visitas<T>(columnas: string, resto = '', ...valores: unknown[]): T[] {
    return this.a.recorridos
      .prepare(`SELECT ${columnas} FROM visitas v WHERE v.web = ? AND v.dia BETWEEN ? AND ? ${resto}`)
      .all(this.web, this.p.desde, this.p.hasta, ...valores) as T[];
  }

  /** Filas de los pasos (`p`) de esas visitas. */
  pasos<T>(columnas: string, resto = '', ...valores: unknown[]): T[] {
    return this.a.recorridos
      .prepare(`SELECT ${columnas} FROM visitas v JOIN pasos p ON p.visita = v.id WHERE v.web = ? AND v.dia BETWEEN ? AND ? ${resto}`)
      .all(this.web, this.p.desde, this.p.hasta, ...valores) as T[];
  }

  total(): TotalAnalitica {
    return this.visitas<TotalAnalitica>(`
      COUNT(DISTINCT v.numero) AS visitors,
      COUNT(DISTINCT CASE WHEN v.nueva THEN v.numero END) AS newVisitors,
      COUNT(*) AS visits,
      COALESCE(SUM(v.paginas), 0) AS pageviews,
      COALESCE(CAST(ROUND(AVG(v.segundos)) AS INTEGER), 0) AS secondsPerVisit,
      COALESCE(SUM(v.paginas = 1 AND v.contactos = 0), 0) AS singlePageVisits,
      COALESCE(SUM(v.contactos), 0) AS contacts`)[0];
  }

  consentimiento(): Consentimiento {
    return this.a.medicion
      .prepare(
        `SELECT COALESCE(SUM(aceptados), 0) AS accepted, COALESCE(SUM(rechazados), 0) AS rejected, COALESCE(SUM(retirados), 0) AS withdrawn
           FROM totales_dia WHERE web = ? AND dia BETWEEN ? AND ?`,
      )
      .get(this.web, this.p.desde, this.p.hasta) as Consentimiento;
  }

  /** Visitas, visitantes y contactos agrupados por una columna. */
  por<K extends string>(columnas: Record<K, string>, donde = ''): (Record<K, string | null> & { visits: number; visitors: number; contacts: number })[] {
    const lista = (Object.entries(columnas) as [K, string][]).map(([alias, c]) => `v.${c} AS ${alias}`).join(', ');
    const grupo = (Object.values(columnas) as string[]).map((c) => `v.${c}`).join(', ');
    return this.visitas(
      `${lista}, COUNT(*) AS visits, COUNT(DISTINCT v.numero) AS visitors, SUM(v.contactos) AS contacts`,
      `${donde} GROUP BY ${grupo} ORDER BY visits DESC, ${grupo} LIMIT ${TOP}`,
    );
  }
}

/** '' es «otras»: lo que pasó del tope de valores distintos. */
const oNulo = (v: string | null): string | null => v || null;

export interface Resumen {
  since: string | null;
  total: TotalAnalitica;
  /** El periodo anterior de la misma duración; null si no hay datos de todo él. */
  previous: TotalAnalitica | null;
  consent: Consentimiento;
}

export function resumen(a: Almacen, web: string, dias: number, ahora = Date.now()): Resumen {
  const { actual, anterior } = periodos(dias, ahora);
  const since = (a.medicion.prepare('SELECT MIN(dia) AS dia FROM totales_dia WHERE web = ?').get(web) as { dia: string | null }).dia;
  const c = new Consulta(a, web, actual);
  return {
    since,
    total: c.total(),
    previous: since !== null && since <= anterior.desde ? new Consulta(a, web, anterior).total() : null,
    consent: c.consentimiento(),
  };
}

/** El resumen de varias webs, de una sola vez. */
export const resumenes = (a: Almacen, webs: string[], dias: number): Resumen[] => webs.map((w) => resumen(a, w, dias));

export function detalle(a: Almacen, web: string, dias: number, ahora = Date.now()) {
  const { actual } = periodos(dias, ahora);
  const c = new Consulta(a, web, actual);
  const general = resumen(a, web, dias, ahora);

  const porDia = new Map(
    c.visitas<{ day: string; visitors: number; visits: number; pageviews: number; contacts: number }>(
      'v.dia AS day, COUNT(DISTINCT v.numero) AS visitors, COUNT(*) AS visits, SUM(v.paginas) AS pageviews, SUM(v.contactos) AS contacts',
      'GROUP BY v.dia',
    ).map((f) => [f.day, f]),
  );
  const days = Array.from({ length: dias }, (_, i) => {
    const day = menosDias(actual.hasta, dias - 1 - i);
    return porDia.get(day) ?? { day, visitors: 0, visits: 0, pageviews: 0, contacts: 0 };
  });

  const salidas = new Map(c.visitas<{ ruta: string; n: number }>('v.salida AS ruta, COUNT(*) AS n', 'GROUP BY v.salida').map((f) => [f.ruta, f.n]));
  const entradas = new Map(c.visitas<{ ruta: string; n: number }>('v.entrada AS ruta, COUNT(*) AS n', 'GROUP BY v.entrada').map((f) => [f.ruta, f.n]));
  const pages = c
    .pasos<{ path: string; pageviews: number; visitors: number; seconds: number; scroll: number }>(
      `p.ruta AS path, COUNT(*) AS pageviews, COUNT(DISTINCT v.numero) AS visitors,
       CAST(ROUND(AVG(p.segundos)) AS INTEGER) AS seconds, CAST(ROUND(AVG(p.bajado)) AS INTEGER) AS scroll`,
      `AND p.tipo = 'pagina' GROUP BY p.ruta ORDER BY pageviews DESC, p.ruta LIMIT ${TOP}`,
    )
    .map((f) => ({ ...f, path: oNulo(f.path), entries: entradas.get(f.path) ?? 0, exits: salidas.get(f.path) ?? 0 }));

  const journeys = (
    a.recorridos
      .prepare(
        `SELECT camino, COUNT(*) AS visits, SUM(contactos) AS contacts FROM (
           SELECT v.contactos,
             (SELECT json_group_array(q.ruta) FROM (SELECT ruta FROM pasos WHERE visita = v.id AND tipo = 'pagina' ORDER BY n LIMIT ${PASOS_CAMINO}) q) AS camino
             FROM visitas v WHERE v.web = ? AND v.dia BETWEEN ? AND ?)
          GROUP BY camino ORDER BY visits DESC, camino LIMIT ${TOP}`,
      )
      .all(web, actual.desde, actual.hasta) as { camino: string; visits: number; contacts: number }[]
  ).map((f) => ({ paths: (JSON.parse(f.camino) as string[]).map(oNulo), visits: f.visits, contacts: f.contacts }));

  return {
    ...general,
    days,
    pages,
    /** Recorridos más repetidos: sus primeras páginas, en orden. */
    journeys,
    contacts: {
      byType: c.pasos<{ type: string; count: number }>("p.tipo AS type, COUNT(*) AS count", "AND p.tipo NOT IN ('pagina', 'boton') GROUP BY p.tipo ORDER BY count DESC, p.tipo"),
      byPage: c
        .pasos<{ path: string; count: number }>('p.ruta AS path, COUNT(*) AS count', `AND p.tipo NOT IN ('pagina', 'boton') GROUP BY p.ruta ORDER BY count DESC, p.ruta LIMIT ${TOP}`)
        .map((f) => ({ ...f, path: oNulo(f.path) })),
    },
    buttons: c.pasos<{ name: string; count: number }>('p.nombre AS name, COUNT(*) AS count', `AND p.tipo = 'boton' GROUP BY p.nombre ORDER BY count DESC, p.nombre LIMIT ${TOP}`),
    sources: c.por({ source: 'origen' }).map((f) => ({ ...f, source: oNulo(f.source) })),
    campaigns: c.por({ source: 'fuente', medium: 'medio', name: 'campana' }, "AND v.fuente || v.medio || v.campana <> ''"),
    /** Visitas por día de la semana (0 = lunes) y hora. Vacío si con ello se sabría la hora de una visita. */
    hours:
      !HORAS.periodos.includes(dias) || general.total.visits < HORAS.visitasMinimas
        ? []
        : c.visitas<{ weekday: number; hour: number; visits: number }>(
            "(CAST(strftime('%w', v.dia) AS INTEGER) + 6) % 7 AS weekday, v.hora AS hour, COUNT(*) AS visits",
            'GROUP BY weekday, hour ORDER BY weekday, hour',
          ),
    provinces: c.por({ code: 'provincia' }, 'AND v.provincia IS NOT NULL').map((f) => ({ ...f, name: nombreDeProvincia(f.code ?? '') })),
    countries: c.por({ code: 'pais' }),
    devices: c.por({ name: 'dispositivo' }),
    browsers: c.por({ name: 'navegador' }),
    systems: c.por({ name: 'sistema' }),
    languages: c.por({ name: 'idioma' }),
    screens: c.por({ name: 'pantalla' }),
  };
}

// ---------- visitas una a una ----------

const PARTE = "CASE WHEN v.hora < 6 THEN 'madrugada' WHEN v.hora < 14 THEN 'mañana' WHEN v.hora < 21 THEN 'tarde' ELSE 'noche' END";

export interface FiltroVisitas {
  /** Solo las que han acabado en algún contacto. */
  contact?: boolean;
  /** Solo las que pasan por esta página. */
  path?: string;
}

interface FilaVisita {
  id: number;
  etiqueta: number;
  day: string;
  daypart: string;
  nueva: number;
  seconds: number;
  pageviews: number;
  contacts: number;
  source: string;
  campaignSource: string;
  campaignMedium: string;
  campaignName: string;
  device: string;
  browser: string;
  system: string;
  country: string | null;
  province: string | null;
}

function filasDeVisitas(a: Almacen, web: string, p: Periodo, f: FiltroVisitas, limite: number, salto: number): FilaVisita[] {
  const filtros = `${f.contact ? 'AND v.contactos > 0' : ''} ${f.path === undefined ? '' : "AND EXISTS (SELECT 1 FROM pasos x WHERE x.visita = v.id AND x.tipo = 'pagina' AND x.ruta = @path)"}`;
  // «Visitante 3»: un orden dentro del periodo, que no sirve para nada fuera de él.
  return a.recorridos
    .prepare(
      `WITH etiquetas AS (
         SELECT numero, ROW_NUMBER() OVER (ORDER BY MIN(id)) AS etiqueta FROM visitas WHERE web = @web AND dia BETWEEN @desde AND @hasta GROUP BY numero)
       SELECT v.id, e.etiqueta, v.dia AS day, ${PARTE} AS daypart, v.nueva AS nueva, v.segundos AS seconds, v.paginas AS pageviews,
              v.contactos AS contacts, v.origen AS source, v.fuente AS campaignSource, v.medio AS campaignMedium, v.campana AS campaignName,
              v.dispositivo AS device, v.navegador AS browser, v.sistema AS system, v.pais AS country, v.provincia AS province
         FROM visitas v JOIN etiquetas e ON e.numero = v.numero
        WHERE v.web = @web AND v.dia BETWEEN @desde AND @hasta ${filtros}
        ORDER BY v.id DESC LIMIT @limite OFFSET @salto`,
    )
    .all({ web, desde: p.desde, hasta: p.hasta, limite, salto, ...(f.path === undefined ? {} : { path: f.path }) }) as FilaVisita[];
}

export function visitas(a: Almacen, web: string, dias: number, pagina: number, filtro: FiltroVisitas = {}, ahora = Date.now()) {
  const { actual } = periodos(dias, ahora);
  // Una de más: dice si hay otra página sin contarlas todas.
  const filas = filasDeVisitas(a, web, actual, filtro, VISITAS_POR_PAGINA + 1, (pagina - 1) * VISITAS_POR_PAGINA);
  const pasos = a.recorridos.prepare('SELECT tipo AS type, ruta AS path, nombre AS name, segundos AS seconds, bajado AS scroll FROM pasos WHERE visita = ? ORDER BY n');
  return {
    page: pagina,
    more: filas.length > VISITAS_POR_PAGINA,
    visits: filas.slice(0, VISITAS_POR_PAGINA).map(({ id, etiqueta, nueva, campaignSource, campaignMedium, campaignName, ...f }) => ({
      visitor: etiqueta,
      returning: nueva === 0,
      ...f,
      source: oNulo(f.source),
      province: f.province && nombreDeProvincia(f.province),
      campaign: campaignSource || campaignMedium || campaignName ? { source: campaignSource, medium: campaignMedium, name: campaignName } : null,
      steps: (pasos.all(id) as { type: string; path: string; name: string; seconds: number; scroll: number }[]).map((s) =>
        s.type === 'pagina'
          ? { type: s.type, path: oNulo(s.path), seconds: s.seconds, scroll: s.scroll }
          : { type: s.type, path: oNulo(s.path), name: s.name || null },
      ),
    })),
  };
}

const COLUMNAS = [
  // La primera lleva la aclaración completa: en el fichero no hay otro sitio que la diga (Legal).
  'Visitante con cookies aceptadas', 'Día', 'Parte del día', 'Recurrente', 'Páginas', 'Segundos', 'Contactos', 'Origen', 'Campaña: fuente', 'Campaña: medio', 'Campaña: nombre',
  'Dispositivo', 'Navegador', 'Sistema', 'País', 'Provincia', 'Recorrido',
];

/** Una celda de CSV. Una ruta o una campaña las inventa cualquiera: nada que Excel ejecute como fórmula. */
function celda(v: string | number): string {
  const s = String(v);
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
}

/** Una fila por visita. Con BOM y «;», que es como lo abre Excel en español. */
export function visitasCsv(a: Almacen, web: string, dias: number, ahora = Date.now()): string {
  const { actual } = periodos(dias, ahora);
  const caminos = new Map(
    new Consulta(a, web, actual)
      .visitas<{ id: number; camino: string }>(
        `v.id, (SELECT json_group_array(q.t) FROM (SELECT CASE WHEN tipo = 'pagina' THEN ruta ELSE '[' || tipo || ']' END AS t FROM pasos WHERE visita = v.id ORDER BY n) q) AS camino`,
        `ORDER BY v.id DESC LIMIT ${MAX_FILAS_CSV}`,
      )
      .map((f) => [f.id, (JSON.parse(f.camino) as string[]).map((r) => r || 'otras').join(' > ')]),
  );
  const filas = filasDeVisitas(a, web, actual, {}, MAX_FILAS_CSV, 0).map((v) => [
    v.etiqueta, v.day, v.daypart, v.nueva ? 'no' : 'sí', v.pageviews, v.seconds, v.contacts, v.source || 'otras', v.campaignSource, v.campaignMedium,
    v.campaignName, v.device, v.browser, v.system, v.country ?? '', nombreDeProvincia(v.province ?? '') ?? '', caminos.get(v.id) ?? '',
  ]);
  return `\ufeff${[COLUMNAS, ...filas].map((f) => f.map(celda).join(';')).join('\r\n')}\r\n`;
}

// ---------- solicitudes de una persona ----------

/** Todo lo que hay de un número de visitante, que aporta la persona desde «Preferencias de cookies». */
export function datosDeVisitante(a: Almacen, web: string, numero: string) {
  const permiso = a.medicion.prepare('SELECT version, at, retirado_at FROM permisos WHERE numero = ? AND web = ?').get(numero, web) as
    | { version: string; at: number; retirado_at: number | null }
    | undefined;
  if (!permiso) return null;
  const filas = a.recorridos.prepare('SELECT * FROM visitas WHERE numero = ? AND web = ? ORDER BY id').all(numero, web) as Record<string, unknown>[];
  const pasos = a.recorridos.prepare('SELECT tipo, ruta, nombre, segundos, bajado FROM pasos WHERE visita = ? ORDER BY n');
  return { permiso, visitas: filas.map(({ id, web: _w, cuenta: _c, numero: _n, ...v }) => ({ ...v, pasos: pasos.all(id) })) };
}
