import crypto from 'crypto';
import { z } from 'zod';
import { fireAlert } from './alerts';
import { getSetting, resolveAlertsByDedupe, setSetting, transaction } from './db';
import { enEspera, INSTANCIA } from './espera';

const MINUTO = 60_000;
export const TICK_SCHEDULER_MS = 10 * MINUTO;
const MARGEN_MS = 20 * MINUTO;

/** Solo estas tareas pueden crear filas y avisos. No guarda los argumentos,
 * resultados de negocio, identificadores de clientes, ni excepciones ajenas. */
export const TAREAS_SCHEDULER = {
  ciclo: { nombre: 'Ciclo del planificador', maxMs: 60 * MINUTO },
  copia_panel: { nombre: 'Copia diaria del panel', maxMs: 20 * MINUTO },
  copias_externas: { nombre: 'Vigilancia de las copias externas', maxMs: 2 * MINUTO },
  qonto: { nombre: 'Lectura de ingresos de Qonto', maxMs: 5 * MINUTO },
  stripe: { nombre: 'Repaso de los cobros de Stripe', maxMs: 5 * MINUTO },
  facturacion: { nombre: 'Evaluación contable y de impago', maxMs: 5 * MINUTO },
  alta_web: { nombre: 'Repaso de las altas de servicios', maxMs: 30 * MINUTO },
} as const;
export type TareaScheduler = keyof typeof TAREAS_SCHEDULER;

const estadoSchema = z.enum(['never', 'running', 'success', 'checked', 'skipped', 'failed', 'interrupted']);
const omisionSchema = z.enum(['not_due', 'not_configured', 'not_active']);
const errorSchema = z.enum(['exception', 'incomplete', 'failure', 'interrupted']);
type Estado = z.infer<typeof estadoSchema>;

const resultadoSchema = z.union([
  z.object({ estado: z.enum(['success', 'checked']) }),
  z.object({ estado: z.literal('skipped'), motivo: omisionSchema }),
  z.object({ estado: z.literal('failed'), error: z.enum(['exception', 'incomplete', 'failure']) }),
]);
export type ResultadoScheduler = z.infer<typeof resultadoSchema>;

const marca = z.number().finite().nonnegative().nullable();
const filaSchema = z.object({
  version: z.literal(1),
  estado: estadoSchema,
  ultimoInicio: marca,
  ultimoFin: marca,
  ultimoExito: marca,
  duracionMs: marca,
  siguienteComprobacion: marca,
  omision: omisionSchema.nullable(),
  error: errorSchema.nullable(),
  // Identifican una ejecución que aún no ha acabado; nunca salen por la API.
  instancia: z.string().max(64).nullable(),
  turno: z.string().max(64).nullable(),
});
type Fila = z.infer<typeof filaSchema>;

function vacia(): Fila {
  return {
    version: 1, estado: 'never', ultimoInicio: null, ultimoFin: null, ultimoExito: null,
    duracionMs: null, siguienteComprobacion: null, omision: null, error: null, instancia: null, turno: null,
  };
}

const claves = Object.keys(TAREAS_SCHEDULER) as TareaScheduler[];
const clave = (tarea: TareaScheduler) => `scheduler.registro.${tarea}`;
const dedupe = (tarea: TareaScheduler) => `system:scheduler:${tarea}`;

/** Las escrituras del marcador, inicio y fin usan las transacciones durables
 * de Skyway. Una fila por tarea, incluso tras volver a arrancar. */
export class RegistroScheduler {
  private enCurso = new Set<TareaScheduler>();
  private ultimoAvisoRegistro = new Map<TareaScheduler, number>();

  constructor(
    private readonly instancia: string,
    private readonly reloj: () => number = Date.now,
    private readonly enPausa: () => boolean = () => enEspera() !== null,
  ) {}

  private leer(tarea: TareaScheduler): Fila {
    const raw = getSetting(clave(tarea));
    if (raw === null) return vacia();
    try {
      const resultado = filaSchema.safeParse(JSON.parse(raw));
      if (resultado.success) return resultado.data;
    } catch { /* el registro no contiene una fila válida */ }
    // No se expone el texto ilegible ni se toma por una ejecución correcta.
    return { ...vacia(), estado: 'failed', error: 'incomplete' };
  }

  private guardar(tarea: TareaScheduler, fila: Fila): void {
    transaction(() => setSetting(clave(tarea), JSON.stringify(fila)));
  }

  private avisarRegistro(tarea: TareaScheduler): void {
    const ahora = this.reloj();
    const anterior = this.ultimoAvisoRegistro.get(tarea);
    if (anterior !== undefined && ahora - anterior < 60 * MINUTO) return;
    this.ultimoAvisoRegistro.set(tarea, ahora);
    console.warn(`[scheduler] No se pudo actualizar el registro de «${TAREAS_SCHEDULER[tarea].nombre}».`);
  }

  /** No transforma una ejecución perdida en un fin o éxito inventados. En
   * cada arranque, solo las tareas sin plazo previo reciben el plazo inicial. */
  inicializar(): void {
    const ahora = this.reloj();
    for (const tarea of claves) {
      try {
        const fila = this.leer(tarea);
        if (fila.estado === 'running' && fila.instancia === this.instancia && this.enCurso.has(tarea)) continue;
        if (fila.estado === 'running') {
          fila.estado = 'interrupted';
          fila.error = 'interrupted';
          fila.omision = null;
          fila.instancia = null;
          fila.turno = null;
        }
        fila.siguienteComprobacion ??= ahora + TICK_SCHEDULER_MS;
        this.guardar(tarea, fila);
      } catch {
        this.avisarRegistro(tarea);
      }
    }
  }

  /** Una ejecución por tarea en este proceso. Un bloqueo que se alarga se
   * avisa, no se vuelve a lanzar encima para tratar de arreglarlo. Si el
   * propio registro falla, no se impide por ello el trabajo existente. */
  async ejecutar(tarea: TareaScheduler, trabajo: () => ResultadoScheduler | Promise<ResultadoScheduler>): Promise<ResultadoScheduler | undefined> {
    if (this.enCurso.has(tarea)) return undefined;
    this.enCurso.add(tarea);
    const inicio = this.reloj();
    const turno = crypto.randomUUID();
    let registrada = false;
    try {
      try {
        this.guardar(tarea, {
          ...this.leer(tarea), estado: 'running', ultimoInicio: inicio,
          siguienteComprobacion: inicio + TICK_SCHEDULER_MS,
          omision: null, error: null, instancia: this.instancia, turno,
        });
        registrada = true;
      } catch {
        this.avisarRegistro(tarea);
      }
      let resultado: ResultadoScheduler;
      try {
        const leido = resultadoSchema.safeParse(await trabajo());
        resultado = leido.success ? leido.data : { estado: 'failed', error: 'incomplete' };
      } catch {
        resultado = { estado: 'failed', error: 'exception' };
      }

      if (registrada) {
        try {
          const previa = this.leer(tarea);
          // Una ejecución antigua no puede cerrar la revisión de otro arranque.
          if (previa.instancia === this.instancia && previa.turno === turno) {
            const fin = this.reloj();
            this.guardar(tarea, {
              ...previa,
              estado: resultado.estado, ultimoFin: fin, duracionMs: Math.max(0, fin - inicio),
              ultimoExito: resultado.estado === 'success' ? fin : previa.ultimoExito,
              siguienteComprobacion: fin + TICK_SCHEDULER_MS,
              omision: resultado.estado === 'skipped' ? resultado.motivo : null,
              error: resultado.estado === 'failed' ? resultado.error : null,
              instancia: null, turno: null,
            });
            this.comprobarAlerta(tarea);
          }
        } catch {
          this.avisarRegistro(tarea);
        }
      }
      return resultado;
    } finally {
      this.enCurso.delete(tarea);
    }
  }

  private pausa(ahora: number): 'servidor_en_espera' | 'sin_actividad' | null {
    if (this.enPausa()) return 'servidor_en_espera';
    const ciclo = this.leer('ciclo');
    // La guarda de actividad también puede no dejar trabajar en el arranque.
    // Una omisión reciente es conocida y no un ciclo que se perdió en silencio.
    if (ciclo.estado === 'skipped' && ciclo.omision === 'not_active' &&
        ciclo.siguienteComprobacion !== null && ahora <= ciclo.siguienteComprobacion + MARGEN_MS) return 'sin_actividad';
    return null;
  }

  private atraso(tarea: TareaScheduler, fila: Fila, ahora: number): 'running_timeout' | 'missed_check' | null {
    if (fila.estado === 'running') {
      return fila.ultimoInicio !== null && ahora - fila.ultimoInicio > TAREAS_SCHEDULER[tarea].maxMs
        ? 'running_timeout' : null;
    }
    return fila.siguienteComprobacion !== null && ahora > fila.siguienteComprobacion + MARGEN_MS
      ? 'missed_check' : null;
  }

  /** Solo atributos operativos previstos; el turno, la instancia y el texto
   * de los errores no se incluyen ni siquiera para la administración. */
  resumen() {
    const ahora = this.reloj();
    const pausa = this.pausa(ahora);
    return {
      comprobadoAt: ahora,
      pausa,
      intervaloMs: TICK_SCHEDULER_MS,
      margenMs: MARGEN_MS,
      tareas: claves.map((tarea) => {
        const fila = this.leer(tarea);
        const atraso = pausa ? null : this.atraso(tarea, fila, ahora);
        const estado: Estado | 'stale' = atraso ? 'stale' : fila.estado;
        return {
          tarea, nombre: TAREAS_SCHEDULER[tarea].nombre, estado, ultimoEstado: fila.estado,
          ultimoInicio: fila.ultimoInicio, ultimoFin: fila.ultimoFin, ultimoExito: fila.ultimoExito,
          duracionMs: fila.duracionMs, duracionEnCursoMs: fila.estado === 'running' && fila.ultimoInicio !== null
            ? Math.max(0, ahora - fila.ultimoInicio) : null, siguienteComprobacion: fila.siguienteComprobacion,
          maxDuracionMs: TAREAS_SCHEDULER[tarea].maxMs, omision: fila.omision,
          error: fila.error, atraso,
        };
      }),
    };
  }

  private comprobarAlerta(tarea: TareaScheduler): void {
    const ahora = this.reloj();
    if (this.pausa(ahora)) return;
    const fila = this.leer(tarea);
    const atraso = this.atraso(tarea, fila, ahora);
    if (!atraso && fila.estado !== 'failed' && fila.estado !== 'interrupted') {
      if (['success', 'checked', 'skipped'].includes(fila.estado)) resolveAlertsByDedupe(dedupe(tarea));
      return;
    }
    const problema = atraso === 'running_timeout'
      ? 'Lleva más tiempo del previsto en marcha.'
      : atraso === 'missed_check'
        ? 'No ha vuelto a comprobarse en el plazo previsto.'
        : fila.estado === 'interrupted'
          ? 'El proceso anterior no llegó a registrar el fin de la ejecución.'
          : 'La última ejecución no terminó correctamente.';
    fireAlert({
      severity: 'warning',
      type: 'scheduler_task',
      title: `Tarea programada: ${TAREAS_SCHEDULER[tarea].nombre}`,
      message: problema,
      explanation: 'Revisa el estado del planificador en la administración (/api/system/scheduler). La comprobación no vuelve a lanzar una tarea que aún está en marcha.',
      dedupeKey: dedupe(tarea),
    });
  }

  /** Independiente del ciclo de trabajo; también se ejecuta mientras un
   * ciclo largo conserva su cerrojo. No consulta servicios externos. */
  comprobar(): void {
    for (const tarea of claves) {
      try {
        this.comprobarAlerta(tarea);
      } catch {
        this.avisarRegistro(tarea);
      }
    }
  }
}

export const registroScheduler = new RegistroScheduler(INSTANCIA);
