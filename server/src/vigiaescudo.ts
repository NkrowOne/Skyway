import { fireAlert } from './alerts';
import { resolveAlertsByDedupe } from './db';
import { execInContainer } from './docker/containers';
import { TRAEFIK_CONTAINER } from './redesborde';

/**
 * Vigía del escudo de las webs (docs/ESCUDO.md).
 *
 * El escudo falla abierto: si CrowdSec se para, las webs siguen, sin
 * cortafuegos y sin que se note desde fuera. Por eso se comprueba cada minuto,
 * con un ataque de prueba lanzado desde dentro de Traefik (`escudo/sonda.sh`),
 * y se avisa por todos los canales de alertas.
 */

export const ESCUDO_ALERT_TYPE = 'escudo_sin_proteccion';
/** Fallos seguidos antes de avisar: un reinicio de CrowdSec dura menos de un minuto. */
export const FALLOS_ESCUDO_PARA_AVISAR = 2;

const DEDUPE = `system:${ESCUDO_ALERT_TYPE}`;

/** Qué significa cada salida de `escudo/sonda.sh`, salvo 0 (protege). */
const MOTIVOS: Record<number, string> = {
  3: 'Traefik ha arrancado sin CrowdSec. La causa puede ser el valor de SKYWAY_ESCUDO en el .env o un error durante el arranque («docker logs skyway-traefik»).',
  4: 'CrowdSec no responde a Traefik.',
  5: 'CrowdSec responde, pero no bloquea el ataque de prueba.',
};

type Sonda = () => Promise<number | null>;

const sondaReal: Sonda = async () => {
  const r = await execInContainer(TRAEFIK_CONTAINER, 'exec sh /escudo/sonda.sh', { timeoutMs: 10_000, maxOutput: 1_000 });
  return r.exitCode;
};

let sonda: Sonda = sondaReal;
let fallos = 0;
let enMarcha: Promise<void> | null = null;

/** Solo para las pruebas: cambia la sonda (null, la real) y olvida los fallos. */
export function fijarSondaEscudoParaPruebas(s: Sonda | null): void {
  sonda = s ?? sondaReal;
  fallos = 0;
}

async function comprobar(): Promise<void> {
  // Sin respuesta o con otra salida no se sabe nada del escudo: Docker ocupado,
  // Traefik parado (de eso avisan otras alertas) o un proxy que no es el de Skyway.
  const salida = await sonda().catch(() => null);
  if (salida === 0) {
    fallos = 0;
    resolveAlertsByDedupe(DEDUPE);
    return;
  }
  const motivo = salida === null ? undefined : MOTIVOS[salida];
  if (!motivo) return;
  fallos += 1;
  if (fallos < FALLOS_ESCUDO_PARA_AVISAR) return;
  fireAlert({
    severity: 'critical',
    type: ESCUDO_ALERT_TYPE,
    title: 'El escudo de las webs no está activo',
    message: `${motivo} Las webs siguen funcionando, pero sin el cortafuegos.`,
    explanation:
      'En el servidor, revisa «docker logs skyway-crowdsec» y vuelve a arrancarlo con «docker compose up -d crowdsec traefik». La alerta se cierra automáticamente cuando el escudo vuelve a bloquear el ataque de prueba. Más información en docs/ESCUDO.md.',
    dedupeKey: DEDUPE,
  });
}

/** Lo llama index.ts cada minuto. Nunca lanza ni se solapa. */
export function vigilarEscudoTick(): Promise<void> {
  enMarcha ??= comprobar()
    .catch(() => undefined)
    .finally(() => {
      enMarcha = null;
    });
  return enMarcha;
}
