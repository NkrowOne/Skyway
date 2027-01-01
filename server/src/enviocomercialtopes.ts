/**
 * Cuántos correos a negocios salen como mucho, por semana y servidor. Las cifras
 * son de Ventas (`empresa/ventas/topes-envio.json` y `calendario-por-pasos.md`,
 * 25-12-2026) y del presidente (22, 23 y 25-12-2026). Es un techo, no una orden:
 * cada grupo de correos necesita además su «sí».
 *
 * Desde el 25-12-2026 salen solo del servidor aparte («nuevo»). El principal, donde
 * están los clientes, no envía ninguno (presidente: «Necesitamos separarlo del
 * principal»). Sigue en la tabla porque Skyway cuenta también lo que saliera de él.
 *
 * Van en el código a propósito: subir un tope pasa por una revisión y queda en el
 * historial. Ningún agente puede cambiarlos con su clave.
 */
export const SERVIDORES = ['principal', 'nuevo'] as const;
export type Servidor = (typeof SERVIDORES)[number];

export interface Tope {
  dia: number;
  semana: number;
}

interface Tramo extends Record<Servidor, Tope> {
  desde: string;
  /** `null`: sin fecha de fin. */
  hasta: string | null;
  /** Los dos servidores juntos, en una semana. */
  total: number;
}

export interface TopesDelDia extends Record<Servidor, Tope> {
  total: number;
}

/** Decisión del presidente (25-12-2026): desde el principal no sale ninguno; el aparte admite hasta 90 por semana. */
const TECHO: TopesDelDia = { principal: { dia: 0, semana: 0 }, nuevo: { dia: 18, semana: 90 }, total: 90 };

/**
 * Con las seis condiciones del 8-2-2027 cumplidas (`calendario-por-pasos.md`, apartado
 * 5) se pasa de este total por semana, y no antes. Los pasos siguientes ya están en la
 * tabla: subir esta cifra, con Legal y Ciberseguridad, es lo que los activa.
 */
const TOTAL_CONFORME = 20;

const tramo = (desde: string, hasta: string | null, dia: number, semana: number): Tramo => ({
  desde,
  hasta,
  principal: { dia: 0, semana: 0 },
  nuevo: { dia, semana },
  total: semana,
});

const TRAMOS: readonly Tramo[] = [
  tramo('2027-01-04', '2027-01-10', 5, 5),
  tramo('2027-01-11', '2027-01-17', 5, 10),
  tramo('2027-01-18', '2027-01-24', 8, 15),
  tramo('2027-01-25', '2027-02-07', 10, 20),
  tramo('2027-02-08', '2027-02-21', 10, 40),
  tramo('2027-02-22', '2027-03-07', 12, 60),
  tramo('2027-03-08', '2027-03-14', 18, 90),
  tramo('2027-03-15', '2027-03-21', 15, 72),
  tramo('2027-03-22', '2027-04-04', 0, 0),
  tramo('2027-04-05', '2027-04-11', 12, 60),
  tramo('2027-04-12', null, 18, 90),
];

/** Como mucho, la mitad del día al mismo proveedor de correo (Ciberseguridad, 23-12-2026). Uno siempre cabe. */
export const maximoPorProveedor = (dia: number): number => Math.max(1, Math.floor(dia / 2));

/** Entre dos correos del mismo servidor. */
export const ENTRE_CORREOS_MS = 3 * 60_000;

/** Festivos en los que no se escribe a nadie. */
const SIN_ENVIO = new Set(['2027-01-01', '2027-01-06', '2027-03-19']);

const mediodia = (dia: string) => new Date(`${dia}T12:00:00Z`);

export const sumarDias = (dia: string, n: number): string => new Date(mediodia(dia).getTime() + n * 86_400_000).toISOString().slice(0, 10);

/** El lunes de la semana de un día «AAAA-MM-DD». */
export const lunesDe = (dia: string): string => sumarDias(dia, -((mediodia(dia).getUTCDay() + 6) % 7));

export interface Ajuste {
  /** Un paso menos por cada parada reciente por correos devueltos. */
  pasosMenos?: number;
  /** La semana anterior un proveedor retrasó algún correo. */
  mitad?: boolean;
}

const menor = (a: Tope, b: Tope): Tope => ({ dia: Math.min(a.dia, b.dia), semana: Math.min(a.semana, b.semana) });
const alMenosUno = (n: number) => (n > 0 ? Math.max(1, Math.floor(n / 2)) : 0);

/** Los topes de un día en Madrid; `null` si ese día no se envía a nadie. */
export function topesDe(dia: string, { pasosMenos = 0, mitad = false }: Ajuste = {}, conforme = TOTAL_CONFORME): TopesDelDia | null {
  if ([0, 6].includes(mediodia(dia).getUTCDay()) || SIN_ENVIO.has(dia)) return null;
  const i = TRAMOS.findIndex((t) => dia >= t.desde && (t.hasta === null || dia <= t.hasta));
  if (i < 0 || TRAMOS[i].total === 0) return null;
  const pasos = TRAMOS.slice(0, i + 1).filter((t) => t.total > 0);
  let t = pasos[Math.max(0, pasos.length - 1 - pasosMenos)];
  // Sin la conformidad vale el último paso que sí la tiene, no la semana entera parada.
  if (t.total > conforme) t = pasos.filter((p) => p.total <= conforme).at(-1) ?? pasos[0];
  const topes = { principal: menor(t.principal, TECHO.principal), nuevo: menor(t.nuevo, TECHO.nuevo), total: Math.min(t.total, TECHO.total) };
  if (!mitad) return topes;
  const medio = (x: Tope): Tope => ({ dia: alMenosUno(x.dia), semana: alMenosUno(x.semana) });
  return { principal: medio(topes.principal), nuevo: medio(topes.nuevo), total: alMenosUno(topes.total) };
}
