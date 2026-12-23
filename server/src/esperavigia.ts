/**
 * Quién trabaja: solo el servidor que atiende el nombre público del panel.
 *
 * Skyway pregunta por su propio nombre (`https://<panel>/api/health`) y compara
 * el identificador de la respuesta con el suyo, que nace con cada arranque
 * (`INSTANCIA`). Si contesta otro servidor, este deja de trabajar y avisa: es lo
 * que ocurre cuando el servidor anterior vuelve después de mudarse a otro.
 *
 * - «Este»: se trabaja, y se vuelve a preguntar cada pocos minutos.
 * - «Otro»: se confirma varias veces y se pasa a espera (`espera.ts`). No vuelve
 *   a trabajar hasta que una persona lo activa, y solo si el nombre ya llega aquí.
 * - Sin respuesta (la red, el certificado, una instalación que no llega a su
 *   propio nombre): se trabaja, salvo en los primeros minutos tras arrancar, que
 *   es cuando el servidor anterior puede estar volviendo.
 *
 * Todo trabajo programado que sale del servidor (cobros, facturas, renovaciones,
 * correos, despliegues, Mailway) pregunta antes con `trabajoPermitido`, `siActivo`
 * o `cuandoActivo`. Lo comprueba `server/test/espera.test.ts`.
 */
import crypto from 'crypto';
import { z } from 'zod';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { resolveAlertsByDedupe } from './db';
import { enEspera, INSTANCIA, MotivoEspera, ponerEnEspera, quitarEspera } from './espera';
import { primaryPanelDomain } from './paneldomain';

export type Atiende =
  | { quien: 'este' }
  /** Otro Skyway. `enEspera` es null si su versión todavía no lo dice. */
  | { quien: 'otro'; enEspera: boolean | null; version: string }
  | { quien: 'desconocido' }
  /** Instalación sin dominio del panel: no hay nombre por el que preguntar. */
  | { quien: 'sin_nombre' };

const PLAZO_MS = 8_000;
/** Lo que vale una respuesta «este» antes de volver a preguntar. */
const VALE_MS = 4 * 60_000;
/** Cada cuánto se mira la marca y, si toca, el nombre. */
const REPASO_MS = 15_000;
/** Un «otro» se confirma este número de veces antes de dejar de trabajar. */
const CONFIRMACIONES = 3;
/** Sin respuesta, lo que se espera tras arrancar antes de trabajar. */
const MARGEN_ARRANQUE_S = 5 * 60;
const DEDUPE = 'system:espera';

/**
 * Solo un Skyway cuenta como «otro». Mailway y muchos programas también contestan
 * `{"ok":true}` en su comprobación de salud: si el nombre del panel llegara a uno
 * de ellos por un error de rutas, este servidor dejaría de cobrar y de renovar.
 * Las versiones anteriores a `name` no lo llevan, pero siempre dicen su versión.
 */
const saludSchema = z.object({
  ok: z.literal(true),
  name: z.literal('skyway').optional(),
  version: z.string().max(40),
  instancia: z.string().max(64).optional(),
  enEspera: z.boolean().optional(),
});

let pausaConfirmarMs = 10_000;
/** Solo para las pruebas: la pausa entre dos confirmaciones. */
export function ajustarPausaConfirmar(ms: number): void {
  pausaConfirmarMs = ms;
}

/**
 * Pregunta por el nombre público del panel y dice quién contesta. El parámetro
 * que cambia en cada petición evita la respuesta guardada de un proxy: la de
 * antes de un reinicio trae otro identificador y parecería otro servidor.
 */
export async function quienAtiende(instancia: string = INSTANCIA): Promise<Atiende> {
  const dominio = primaryPanelDomain();
  if (!dominio) return { quien: 'sin_nombre' };
  try {
    const res = await fetch(`https://${dominio}/api/health?n=${crypto.randomBytes(6).toString('hex')}`, {
      redirect: 'manual',
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(PLAZO_MS),
    });
    if (!res.ok) return { quien: 'desconocido' };
    const salud = saludSchema.safeParse(await res.json());
    if (!salud.success) return { quien: 'desconocido' };
    if (salud.data.instancia === instancia) return { quien: 'este' };
    return { quien: 'otro', enEspera: salud.data.enEspera ?? null, version: salud.data.version };
  } catch {
    return { quien: 'desconocido' };
  }
}

let ultima: { at: number; quien: Atiende['quien']; sinRespuesta: number } | null = null;
let comprobando: Promise<void> | null = null;

function caducada(): boolean {
  if (!ultima) return true;
  const vale = ultima.quien === 'este' ? VALE_MS : Math.min(REPASO_MS * 2 ** ultima.sinRespuesta, VALE_MS);
  return Date.now() - ultima.at >= vale;
}

async function comprobar(): Promise<void> {
  let r = await quienAtiende();
  for (let i = 1; r.quien === 'otro' && i < CONFIRMACIONES; i++) {
    await new Promise((resolve) => setTimeout(resolve, pausaConfirmarMs));
    r = await quienAtiende();
  }
  ultima = { at: Date.now(), quien: r.quien, sinRespuesta: r.quien === 'desconocido' ? (ultima?.sinRespuesta ?? 0) + 1 : 0 };
  if (r.quien === 'otro' && !enEspera()) {
    ponerEnEspera('otro_servidor');
    revisarCambio();
  }
}

/** ¿Puede este servidor hacer ahora un trabajo que sale de él? */
export async function trabajoPermitido(): Promise<boolean> {
  if (enEspera()) return false;
  if (!primaryPanelDomain()) return true;
  if (caducada()) {
    comprobando ??= comprobar().finally(() => {
      comprobando = null;
    });
    await comprobando;
  }
  if (enEspera()) return false;
  return ultima?.quien !== 'desconocido' || process.uptime() > MARGEN_ARRANQUE_S;
}

/** Hace el trabajo solo si este servidor está activo. Para los que se repiten: el siguiente ciclo lo reintenta. */
export async function siActivo(trabajo: () => unknown): Promise<void> {
  if (await trabajoPermitido()) await trabajo();
}

const alActivarse: (() => unknown)[] = [];
/** Hace el trabajo en cuanto este servidor esté activo. Para los del arranque, que no se repiten. */
export function cuandoActivo(trabajo: () => unknown): void {
  void trabajoPermitido().then((si) => {
    if (si) void trabajo();
    else alActivarse.push(trabajo);
  });
}

// ---------- entrar y salir ----------

const DETALLE_MOTIVO: Record<MotivoEspera, string> = {
  restauracion: 'restaurado desde una copia',
  mudanza: 'cerrado por el traslado a otro servidor',
  otro_servidor: 'el dominio del panel apunta a otro servidor',
};

let estabaEnEspera: boolean | null = null;

/**
 * Lo que acompaña a cada cambio, lo pida quien lo pida (el panel, la terminal o
 * la vigilancia): auditoría, alerta y los trabajos que esperaban.
 */
function revisarCambio(): void {
  const espera = enEspera();
  const antes = estabaEnEspera;
  estabaEnEspera = !!espera;
  if (espera && antes === false) {
    auditSystem('servidor_en_espera', DETALLE_MOTIVO[espera.motivo]);
    if (espera.motivo === 'otro_servidor') {
      const dominio = primaryPanelDomain() ?? 'del panel';
      fireAlert({
        severity: 'critical',
        type: 'servidor_en_espera',
        title: 'Este servidor ha pasado a espera',
        message: `El dominio ${dominio} apunta a otro servidor de Skyway. Este ha detenido los cobros, las facturas, la renovación de dominios y los correos para no duplicarlos.`,
        explanation: `Si has cambiado de servidor, es el comportamiento previsto: comprueba el nuevo y apaga este. En caso contrario, corrige la dirección del dominio ${dominio} y, cuando vuelva a apuntar a este servidor, actívalo desde el panel.`,
        dedupeKey: DEDUPE,
        aunEnEspera: true,
      });
    }
  }
  if (!espera && antes) {
    auditSystem('servidor_activado', primaryPanelDomain() ?? 'sin dominio del panel');
    resolveAlertsByDedupe(DEDUPE);
  }
}

export type RechazoActivar = { code: 'otro_servidor' | 'sin_comprobar'; error: string };

/** Por qué no se puede activar todavía, o null si se puede. */
export function impedimentoParaActivar(atiende: Atiende, sinComprobar: boolean): RechazoActivar | null {
  const nombre = primaryPanelDomain();
  if (atiende.quien === 'otro') {
    return {
      code: 'otro_servidor',
      error: `El dominio ${nombre} apunta todavía a otro servidor. Cambia antes su dirección y espera a que llegue a este.`,
    };
  }
  if (atiende.quien !== 'este' && !sinComprobar) {
    return {
      code: 'sin_comprobar',
      error: nombre
        ? `No se ha podido comprobar a qué servidor apunta el dominio ${nombre}. Activa este solo si el anterior está apagado.`
        : 'Este servidor no tiene dominio del panel y no se puede comprobar si hay otro en marcha. Actívalo solo si el anterior está apagado.',
    };
  }
  return null;
}

/** Activa este servidor si el nombre del panel ya llega a él. Devuelve el impedimento, o null si queda activo. */
export async function activarServidor(sinComprobar: boolean): Promise<RechazoActivar | null> {
  if (!enEspera()) return null;
  const atiende = await quienAtiende();
  const impedimento = impedimentoParaActivar(atiende, sinComprobar);
  if (impedimento) return impedimento;
  ultima = { at: Date.now(), quien: atiende.quien, sinRespuesta: 0 };
  quitarEspera();
  // La auditoría la hace la ruta, con el nombre de la persona.
  estabaEnEspera = false;
  resolveAlertsByDedupe(DEDUPE);
  void repasar();
  return null;
}

async function repasar(): Promise<void> {
  revisarCambio();
  if (!(await trabajoPermitido())) return;
  for (const trabajo of alActivarse.splice(0)) void trabajo();
}

let reloj: NodeJS.Timeout | null = null;

/** Al arrancar y con el panel ya atendiendo: la primera pregunta tiene que poder contestarla este mismo proceso. */
export function iniciarVigilanciaEspera(avisar: (msg: string) => void): void {
  if (reloj) return;
  estabaEnEspera = !!enEspera();
  if (estabaEnEspera) avisar('Este servidor está en espera: no factura, no renueva y no envía correos hasta que se active desde el panel');
  void repasar();
  reloj = setInterval(() => void repasar(), REPASO_MS);
  reloj.unref();
}

export function detenerVigilanciaEspera(): void {
  if (reloj) clearInterval(reloj);
  reloj = null;
}

/** Solo para las pruebas: como recién arrancado. */
export function olvidarVigilanciaEspera(): void {
  detenerVigilanciaEspera();
  ultima = null;
  comprobando = null;
  estabaEnEspera = null;
  alActivarse.length = 0;
}
