/**
 * Las consultas de la analítica completa, en otro hilo. SQLite es síncrono y un
 * año de una web con muchas visitas tarda segundos: en el hilo principal
 * pararía el panel entero.
 *
 * De una en una y con un tiempo máximo. Pasado este, quien preguntó recibe el
 * error y el hilo se descarta; el siguiente espera a que termine, porque una
 * consulta de SQLite en marcha no se corta.
 */
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Almacen } from './almacen';
import type { OPERACIONES } from './consultorhilo';
import { TOPES } from './topes';

type Operaciones = typeof OPERACIONES;
type Argumentos<K extends keyof Operaciones> = Operaciones[K] extends (a: Almacen, ...args: infer A) => unknown ? A : never;

/** La consulta ha tardado demasiado o hay demasiadas esperando. */
export class ConsultaOcupada extends Error {
  readonly statusCode = 503;
}

const FALLO = 'No se han podido leer los datos de la analítica.';

export class Consultor {
  private hilo: Worker | null = null;
  private turno: Promise<unknown> = Promise.resolve();
  private esperando = 0;

  constructor(private readonly carpeta: string) {}

  consultar<K extends keyof Operaciones>(op: K, ...args: Argumentos<K>): Promise<ReturnType<Operaciones[K]>> {
    if (this.esperando >= TOPES.consultasEnEspera) return Promise.reject(new ConsultaOcupada('Hay demasiadas consultas en curso. Inténtalo de nuevo en unos segundos.'));
    this.esperando += 1;
    return new Promise((bien, mal) => {
      this.turno = this.turno.then(() => this.preguntar({ op, args }, bien as (dato: unknown) => void, mal)).catch(mal).finally(() => (this.esperando -= 1));
    });
  }

  /** Acaba cuando el hilo queda libre, que puede ser después de responder. */
  private async preguntar(pregunta: object, bien: (dato: unknown) => void, mal: (err: Error) => void): Promise<void> {
    const hilo = (this.hilo ??= this.arrancar());
    const roto = await new Promise<boolean>((listo) => {
      const acabar = (descartar: boolean): void => {
        clearTimeout(reloj);
        hilo.off('message', respuesta).off('error', caido).off('exit', caido);
        listo(descartar);
      };
      const reloj = setTimeout(() => {
        mal(new ConsultaOcupada('La consulta tarda demasiado. Elige un periodo más corto.'));
        acabar(true);
      }, TOPES.consultaMs);
      const respuesta = (r: { dato?: unknown; error?: string }): void => {
        if (r.error === undefined) bien(r.dato);
        else mal(new Error(FALLO, { cause: r.error }));
        acabar(false);
      };
      const caido = (err?: unknown): void => {
        mal(new Error(FALLO, { cause: err }));
        acabar(true);
      };
      hilo.on('message', respuesta).on('error', caido).on('exit', caido);
      hilo.postMessage(pregunta);
    });
    if (roto) await this.cerrar();
  }

  private arrancar(): Worker {
    const fichero = path.join(__dirname, `consultorhilo${path.extname(__filename)}`);
    // En desarrollo y en las pruebas el fichero es TypeScript.
    const hilo = fichero.endsWith('.ts')
      ? new Worker(`require('tsx/cjs'); require(${JSON.stringify(fichero)});`, { eval: true, workerData: this.carpeta })
      : new Worker(fichero, { workerData: this.carpeta });
    // Un error tardío de un hilo ya descartado no puede tumbar el proceso.
    hilo.on('error', () => undefined);
    hilo.unref();
    return hilo;
  }

  async cerrar(): Promise<void> {
    const hilo = this.hilo;
    this.hilo = null;
    await hilo?.terminate();
  }
}
