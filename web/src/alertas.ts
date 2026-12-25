import type { Alert } from './types';

const GRAVEDAD: Record<string, number> = { critical: 0, warning: 1, info: 2 };

export interface GrupoAlertas<A extends Alert = Alert> {
  clave: string;
  type: string;
  nombre: string | null;
  severity: Alert['severity'];
  alertas: A[];
  /** Lo que distingue cada alerta dentro del grupo («Bar La Plaza»), en el mismo orden. */
  asuntos: string[];
  /** Mensaje y consejo, solo si son idénticos en todas: se dicen una vez en la cabecera. */
  mensaje: string | null;
  consejo: string | null;
}

/** «Factura vencida: Bar», «Factura vencida: Hotel» → «Bar», «Hotel». Sin un separador común, los títulos enteros. */
export function asuntosDe(titulos: readonly string[]): string[] {
  let comun = titulos[0] ?? '';
  for (const t of titulos) while (!t.startsWith(comun)) comun = comun.slice(0, -1);
  const corte = Math.max(...[': ', ' — ', ' · '].map((s) => (comun.includes(s) ? comun.lastIndexOf(s) + s.length : 0)));
  // Si un título acaba justo en el separador no queda nada que enseñar.
  return titulos.some((t) => t.length === corte) ? [...titulos] : titulos.map((t) => t.slice(corte));
}

const iguales = <A>(lista: readonly A[], valor: (a: A) => string | null): string | null => {
  const primero = valor(lista[0]);
  return primero && lista.every((a) => valor(a) === primero) ? primero : null;
};

/**
 * Las alertas abiertas del mismo tipo y gravedad van juntas: doce facturas
 * vencidas son un asunto, no doce tarjetas con el mismo consejo. Lo más grave
 * primero y, a igual gravedad, lo más reciente. Un tipo sin nombre no se agrupa.
 */
export function agruparAlertas<A extends Alert>(alertas: readonly A[]): GrupoAlertas<A>[] {
  const grupos = new Map<string, A[]>();
  for (const a of alertas) {
    const clave = a.nombre ? `${a.type}:${a.severity}` : a.id;
    const grupo = grupos.get(clave);
    if (grupo) grupo.push(a);
    else grupos.set(clave, [a]);
  }
  return [...grupos]
    .map(([clave, lista]): GrupoAlertas<A> => {
      const orden = [...lista].sort((a, b) => b.ts - a.ts);
      return {
        clave,
        type: orden[0].type,
        nombre: orden[0].nombre ?? null,
        severity: orden[0].severity,
        alertas: orden,
        asuntos: asuntosDe(orden.map((a) => a.title)),
        mensaje: iguales(orden, (a) => a.message),
        consejo: iguales(orden, (a) => a.explanation ?? null),
      };
    })
    .sort((a, b) => (GRAVEDAD[a.severity] ?? 3) - (GRAVEDAD[b.severity] ?? 3) || b.alertas[0].ts - a.alertas[0].ts);
}
