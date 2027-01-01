import { z } from 'zod';
import { fireAlert } from './alerts';
import { getSetting, negocioAll, resolveAlertsByDedupe, setSetting } from './db';

/**
 * Accesos al servidor que no pasan por el escudo de las webs: SSH y los puertos
 * abiertos (docs/ESCUDO.md, «SSH y puertos»).
 *
 * El panel no puede mirar el host. Cada día lo lee `scripts/accesos/accesos.sh` y
 * deja aquí la lectura (`tools/accesos.ts`); esto la compara con lo esperado y
 * avisa. Nadie cambia nada automáticamente: cerrar SSH por error deja a la
 * persona que administra sin entrada.
 */

export const ACCESOS_ALERT_TYPE = 'accesos_servidor';
const CLAVE = 'accesos.lectura';
/** Desde cuándo se espera la primera lectura. */
const CLAVE_DESDE = 'accesos.desde';
const DIA = 86_400_000;
/** Sin una lectura más reciente que esto, la comprobación ha dejado de funcionar. */
const LECTURA_CADUCA_MS = 3 * DIA;
/** Lo que tarda en volver una alerta que alguien ha cerrado sin arreglar la causa. */
const CERRADA_A_MANO_MS = 30 * DIA;

/**
 * Los puertos que abre la plataforma: la web (443/udp es HTTP/3) y el correo de
 * Mailway. 68 y 546/udp son los de pedir dirección por DHCP. El de SSH sale de su
 * configuración y los de los servicios, de su ficha.
 */
export const PUERTOS_ESPERADOS: readonly string[] = [
  '80/tcp', '443/tcp', '443/udp',
  '25/tcp', '465/tcp', '587/tcp', '993/tcp', '4190/tcp',
  '68/udp', '546/udp',
];

const puerto = z.number().int().min(1).max(65_535);

export const lecturaSchema = z
  .object({
    formato: z.literal(1),
    puertos: z.array(z.string().regex(/^\d{1,5}\/(tcp|udp)$/)).max(2_000),
    /** null: SSH no está instalado o no se ha podido leer su configuración. */
    ssh: z
      .object({ puertos: z.array(puerto).max(20), contrasena: z.boolean(), interactivo: z.boolean(), root: z.string().max(40).nullable() })
      .strict()
      .nullable(),
    fail2ban: z.boolean(),
  })
  .strict();

type Lectura = z.output<typeof lecturaSchema>;

/** Guarda la lectura del día. Lanza si no es la que escribe `accesos.sh`. */
export function guardarLectura(datos: unknown, ahora = Date.now()): void {
  setSetting(CLAVE, JSON.stringify({ fecha: ahora, lectura: lecturaSchema.parse(datos) }));
}

export interface SituacionAccesos {
  fecha: string;
  ssh: Lectura['ssh'];
  fail2ban: boolean;
  puertosInesperados: string[];
}

function puertosDeServicios(): string[] {
  const principales = negocioAll<{ puerto: number }>(
    "SELECT json_extract(config, '$.hostPort') AS puerto FROM services WHERE json_extract(config, '$.hostPort') > 0",
  ).map((s) => `${s.puerto}/tcp`);
  const adicionales = negocioAll<{ puerto: number; protocolo: string }>(
    `SELECT json_extract(p.value, '$.hostPort') AS puerto, json_extract(p.value, '$.protocol') AS protocolo
       FROM services, json_each(services.config, '$.extraPorts') AS p`,
  ).map((p) => `${p.puerto}/${p.protocolo}`);
  return [...principales, ...adicionales];
}

/** El de SFTP (contenedor `skyway-sftp`) se publica siempre, con los archivos de las webs apagados o no. */
const puertoSftp = (): string => `${Number(process.env.SFTP_PORT) || 2222}/tcp`;

function ultimaLectura(): { fecha: number; lectura: Lectura } | null {
  const guardada = getSetting(CLAVE);
  return guardada ? (JSON.parse(guardada) as { fecha: number; lectura: Lectura }) : null;
}

const puertosSsh = (lectura: Lectura | undefined): string[] => (lectura?.ssh?.puertos ?? [22]).map((p) => `${p}/tcp`);

/** Los que ningún servicio puede publicar como adicional: los de la plataforma, SSH, SFTP y el panel (solo en local). */
export function puertosDeLaPlataforma(): Set<string> {
  return new Set([...PUERTOS_ESPERADOS, puertoSftp(), ...puertosSsh(ultimaLectura()?.lectura), '4000/tcp']);
}

/** Los que estaban abiertos en la última lectura del servidor. */
export function puertosVistosAbiertos(): Set<string> {
  return new Set(ultimaLectura()?.lectura.puertos ?? []);
}

/** La última lectura, comparada con lo esperado; null si aún no hay ninguna. */
export function situacionAccesos(): SituacionAccesos | null {
  const ultima = ultimaLectura();
  if (!ultima) return null;
  const { fecha, lectura } = ultima;
  const esperados = new Set([...PUERTOS_ESPERADOS, puertoSftp(), ...puertosSsh(lectura), ...puertosDeServicios()]);
  return {
    fecha: new Date(fecha).toISOString(),
    ssh: lectura.ssh,
    fail2ban: lectura.fail2ban,
    puertosInesperados: lectura.puertos.filter((p) => !esperados.has(p)),
  };
}

/** Una instalación en la que la tarea diaria no se ha podido activar no enviaría nunca nada, y nadie lo notaría. */
function primeraLecturaPerdida(ahora: number): boolean {
  const desde = Number(getSetting(CLAVE_DESDE));
  if (desde) return ahora - desde > LECTURA_CADUCA_MS;
  setSetting(CLAVE_DESDE, String(ahora));
  return false;
}

type Aviso = Pick<Parameters<typeof fireAlert>[0], 'severity' | 'title' | 'message' | 'explanation'>;

const DETENIDA = {
  severity: 'warning',
  title: 'Comprobación de accesos detenida',
  explanation: 'En el servidor, revisa «journalctl -u skyway-accesos». La alerta se cierra automáticamente con la siguiente comprobación correcta.',
} as const;

function avisosDe(s: SituacionAccesos, ahora: number): Map<string, Aviso> {
  const avisos = new Map<string, Aviso>();
  const dias = Math.floor((ahora - Date.parse(s.fecha)) / DIA);
  if (ahora - Date.parse(s.fecha) > LECTURA_CADUCA_MS) {
    avisos.set('atrasada', {
      ...DETENIDA,
      message: `La última comprobación de SSH y de los puertos abiertos es de hace ${dias} días.`,
    });
  }
  if (!s.ssh) {
    avisos.set('ssh-ilegible', {
      severity: 'warning',
      title: 'No se ha podido comprobar SSH',
      message: 'El servidor no ha podido leer la configuración de SSH.',
      explanation: 'En el servidor, ejecuta «sudo sshd -t» para comprobar si la configuración tiene un error.',
    });
  } else if (s.ssh.contrasena || s.ssh.interactivo) {
    avisos.set('contrasena', {
      severity: 'critical',
      title: 'SSH admite contraseña',
      message: `El servidor permite acceder por SSH con una contraseña, sin una clave.${s.fail2ban ? '' : ' Además, los intentos repetidos no se bloquean.'}`,
      explanation:
        'Desactiva el acceso con contraseña desde la consola del servidor. Antes, comprueba que puedes acceder con tu clave y deja abierta otra sesión hasta confirmar que sigue funcionando. Los pasos están en docs/ESCUDO.md, «SSH y puertos».',
    });
  }
  for (const p of s.puertosInesperados) {
    avisos.set(`puerto:${p}`, {
      severity: 'warning',
      title: `Puerto ${p} abierto en el servidor`,
      message: `El puerto ${p} admite conexiones externas y no corresponde a Skyway, a Mailway ni a ningún servicio.`,
      explanation: `En el servidor, «sudo ss -ltnup» muestra qué programa lo utiliza. Si no es necesario, detén ese programa o haz que escuche solo en 127.0.0.1.`,
    });
  }
  return avisos;
}

/** Lo llama index.ts cada cinco minutos: abre las alertas que tocan y cierra las que ya no. */
export function vigilarAccesosTick(ahora = Date.now()): void {
  try {
    const s = situacionAccesos();
    const avisos = s ? avisosDe(s, ahora) : new Map<string, Aviso>();
    if (!s && primeraLecturaPerdida(ahora)) avisos.set('atrasada', { ...DETENIDA, message: 'El servidor no ha enviado ninguna comprobación de SSH ni de los puertos abiertos.' });
    const clave = (motivo: string) => `system:${ACCESOS_ALERT_TYPE}:${motivo}`;
    const vigentes = new Set([...avisos.keys()].map(clave));
    const abiertas = negocioAll<{ dedupe_key: string }>('SELECT dedupe_key FROM alerts WHERE type = ? AND resolved_at IS NULL', ACCESOS_ALERT_TYPE);
    for (const a of abiertas) if (!vigentes.has(a.dedupe_key)) resolveAlertsByDedupe(a.dedupe_key);
    // Si la cerró una persona, ya lo sabe: no vuelve hasta que pase el plazo. No se usa
    // `repetirTrasMs`, que también callaría un problema resuelto que vuelve a aparecer.
    const cerradas = new Set(
      negocioAll<{ dedupe_key: string }>('SELECT dedupe_key FROM alerts WHERE type = ? AND dismissed_at > ?', ACCESOS_ALERT_TYPE, ahora - CERRADA_A_MANO_MS).map((a) => a.dedupe_key),
    );
    for (const [motivo, aviso] of avisos) {
      if (!cerradas.has(clave(motivo))) fireAlert({ ...aviso, type: ACCESOS_ALERT_TYPE, dedupeKey: clave(motivo) });
    }
  } catch (err) {
    console.error('No se han podido comprobar los accesos al servidor:', err);
  }
}
