/**
 * Una prueba con la IA de verdad y casos inventados: mientras no se supere, lo
 * que depende de ella no se entrega. Se repite sin intervención cuando cambian
 * el modelo, las instrucciones o los casos (su huella), y si falla, como mucho
 * cada seis horas.
 */
import { auditSystem } from './audit';
import { getSetting, setSetting } from './db';
import { paradaIaInterna } from './iainterna';
import { safeParse } from './util';

const HORA_MS = 3_600_000;
const REPETIR_MS = 6 * HORA_MS;
const A_LA_VEZ = 8;

export interface ResultadoPrueba {
  huella: string;
  at: number;
  /** Los casos que no pasan. Vacío: superada. */
  fallan: string[];
}
type Superada = true | 'sin_ia_interna' | 'sin_comprobar';
/** Lo que da un caso. `sin_ia_interna`: no ha contestado, y no dice nada de cómo lo hace. `falla` y `pasa` con texto: por qué, para el registro de actividad. */
export type ResultadoCaso = 'pasa' | 'falla' | 'sin_ia_interna' | { falla: string } | { pasa: string };

export interface PruebaIa {
  /** El último resultado con el modelo y las instrucciones de ahora. */
  ultima: () => ResultadoPrueba | null;
  /** La hace si falta. */
  superada: () => Promise<Superada>;
}

export function crearPrueba<T extends { id: string }>(p: { ajuste: string; accion: string; huella: () => string; casos: readonly T[]; probar: (caso: T) => Promise<ResultadoCaso> }): PruebaIa {
  let probando: Promise<Superada> | null = null;

  const ultima = (): ResultadoPrueba | null => {
    const r = safeParse<ResultadoPrueba | null>(getSetting(p.ajuste), null);
    return r?.huella === p.huella() ? r : null;
  };

  async function hacer(): Promise<Superada> {
    const fallan: string[] = [];
    const detalle: string[] = [];
    const aparte: string[] = [];
    for (let i = 0; i < p.casos.length; i += A_LA_VEZ) {
      const tanda = p.casos.slice(i, i + A_LA_VEZ);
      const r = await Promise.all(tanda.map(p.probar));
      if (r.includes('sin_ia_interna')) return 'sin_ia_interna';
      tanda.forEach((c, j) => {
        const x = r[j];
        if (x === 'pasa') return;
        if (typeof x === 'object' && 'pasa' in x) {
          aparte.push(`${c.id} (${x.pasa})`);
          return;
        }
        fallan.push(c.id);
        detalle.push(typeof x === 'object' ? `${c.id} (${x.falla})` : c.id);
      });
    }
    setSetting(p.ajuste, JSON.stringify({ huella: p.huella(), at: Date.now(), fallan } satisfies ResultadoPrueba));
    const texto = fallan.length ? `no pasan: ${detalle.join(', ')}` : `${p.casos.length} de ${p.casos.length}`;
    auditSystem(p.accion, aparte.length ? `${texto}; superados: ${aparte.join(', ')}` : texto);
    return fallan.length ? 'sin_comprobar' : true;
  }

  return {
    ultima,
    async superada() {
      const hecha = ultima();
      if (hecha?.fallan.length === 0) return true;
      if (hecha && Date.now() - hecha.at < REPETIR_MS) return 'sin_comprobar';
      return (probando ??= hacer().finally(() => (probando = null)));
    },
  };
}

let intentoAt = 0;
/** Hace las que falten sin esperar a que alguien pida algo, para saber antes si se superan. Nunca lanza. */
export async function pruebasIaTick(pruebas: readonly PruebaIa[], ahora = Date.now()): Promise<void> {
  if (ahora - intentoAt < HORA_MS) return;
  try {
    if (paradaIaInterna()) return;
    for (const p of pruebas) {
      if (p.ultima()) continue;
      intentoAt = ahora;
      await p.superada();
    }
  } catch {
    /* Se intenta otra vez dentro de una hora. */
  }
}
