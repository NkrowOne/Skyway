// El orden de las listas del panel. Cada lista declara sus columnas y el orden viaja en la dirección
// (`?orden=fecha`, `?orden=-fecha`), con la misma forma que en el panel de Nubimio
// (`src/lib/gestion/orden.ts`): una dirección copiada enseña la misma lista en los dos.
//
// `clave` es el primer sentido de la columna, el que más se pide: de la A a la Z en un texto y de
// mayor a menor (lo más reciente, lo más caro) en una fecha o en un número. `-clave` es el contrario.

export type TipoColumna = 'texto' | 'fecha' | 'numero';
/** Lo que vale una fila en una columna. Un valor vacío (null, undefined o '') va siempre al final. */
export type Valor = string | number | null | undefined;
export interface Columna<T> {
  clave: string;
  texto: string;
  tipo: TipoColumna;
  valor: (fila: T) => Valor;
  /** Cómo se leen los dos sentidos cuando «de la A a la Z» o «de mayor a menor» no dicen nada. */
  sentidos?: readonly [string, string];
}
export interface Orden<T> {
  columnas: readonly Columna<T>[];
  clave: string;
  inverso: boolean;
  /** Lo que lleva la dirección: vacío con el orden inicial. */
  valor: string;
}

const escribir = (clave: string, inverso: boolean): string => `${inverso ? '-' : ''}${clave}`;

/** El orden pedido en la dirección; una columna que no está en la lista se ignora y queda el inicial. */
export function leerOrden<T>(pedido: string | null | undefined, columnas: readonly Columna<T>[], inicial: string): Orden<T> {
  const leer = (texto: string) => {
    const inverso = texto.startsWith('-');
    const clave = inverso ? texto.slice(1) : texto;
    return columnas.some((c) => c.clave === clave) ? { clave, inverso } : null;
  };
  const actual = leer(pedido ?? '') ?? leer(inicial) ?? { clave: columnas[0]?.clave ?? '', inverso: false };
  const valor = escribir(actual.clave, actual.inverso);
  return { columnas, ...actual, valor: valor === inicial ? '' : valor };
}

const deMayorAMenor = (tipo: TipoColumna, inverso: boolean): boolean => (tipo === 'texto') === inverso;

/** El sentido de la columna, o null si la lista no va ordenada por ella. */
export function sentidoDe<T>(orden: Orden<T>, clave: string): 'asc' | 'desc' | null {
  const columna = orden.columnas.find((c) => c.clave === clave);
  if (!columna || orden.clave !== clave) return null;
  return deMayorAMenor(columna.tipo, orden.inverso) ? 'desc' : 'asc';
}

/** El orden que pone un clic en la cabecera de una columna: el suyo o, si ya está puesto, el contrario. */
export const alPulsar = <T>(orden: Orden<T>, clave: string): string => escribir(clave, orden.clave === clave && !orden.inverso);

const SENTIDOS: Record<TipoColumna, readonly [string, string]> = {
  texto: ['de la A a la Z', 'de la Z a la A'],
  fecha: ['más reciente primero', 'más antigua primero'],
  numero: ['de mayor a menor', 'de menor a mayor'],
};

/** «Importe: de mayor a menor». */
export function textoDeOrden<T>(orden: Orden<T>, valor: string): string {
  const inverso = valor.startsWith('-');
  const columna = orden.columnas.find((c) => c.clave === (inverso ? valor.slice(1) : valor));
  return columna ? `${columna.texto}: ${(columna.sentidos ?? SENTIDOS[columna.tipo])[inverso ? 1 : 0]}` : '';
}

/** Las opciones del desplegable «Ordenar por»: cada columna, en sus dos sentidos. */
export function opcionesDeOrden<T>(orden: Orden<T>): { valor: string; texto: string }[] {
  return orden.columnas.flatMap((c) => [escribir(c.clave, false), escribir(c.clave, true)].map((valor) => ({ valor, texto: textoDeOrden(orden, valor) })));
}

/** La opción elegida en ese desplegable. */
export const opcionActual = <T>(orden: Orden<T>): string => escribir(orden.clave, orden.inverso);

const comparador = new Intl.Collator('es', { sensitivity: 'base', numeric: true });

/** La lista en el orden pedido, en una copia. Las filas que empatan se quedan como llegan. */
export function ordenarPor<T>(lista: readonly T[], orden: Orden<T>): T[] {
  const columna = orden.columnas.find((c) => c.clave === orden.clave);
  if (!columna) return [...lista];
  const signo = sentidoDe(orden, columna.clave) === 'desc' ? -1 : 1;
  const vacio = (v: Valor) => v === null || v === undefined || v === '';
  return lista
    .map((fila) => ({ fila, v: columna.valor(fila) }))
    .sort((a, b) => {
      if (vacio(a.v) || vacio(b.v)) return Number(vacio(a.v)) - Number(vacio(b.v));
      const d = typeof a.v === 'number' && typeof b.v === 'number' ? a.v - b.v : comparador.compare(String(a.v), String(b.v));
      return d * signo;
    })
    .map((x) => x.fila);
}
