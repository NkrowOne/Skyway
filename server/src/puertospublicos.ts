import { z } from 'zod';
import { negocioAll } from './db';
import { ProtocoloPuerto, PuertoExtra } from './types';
import { puertosDeLaPlataforma, puertosVistosAbiertos } from './vigiaaccesos';

/**
 * Puertos públicos adicionales de un servicio (`config.extraPorts`), TCP o UDP.
 *
 * El puerto principal sigue siendo `hostPort`, con su protocolo (TCP) y sus
 * reglas: un servicio sin adicionales se crea exactamente igual que antes. Aquí
 * está lo propio de los adicionales: cuáles no se pueden abrir, con quién entran
 * en conflicto y cuál se asigna cuando no se elige ninguno.
 *
 * TCP y UDP son espacios distintos: el 25565/tcp de un servicio y el 25565/udp de
 * otro conviven.
 */

export const MAXIMO_PUERTOS_EXTRA = 10;

/** Por debajo están SSH, la web, el correo, el DNS, NTP…: ninguno es de un servicio. */
const PRIMER_PUERTO_PUBLICO = 1024;

/** Por debajo del rango que Linux usa para las conexiones salientes (32768 en adelante). */
const RANGO_ASIGNADO = { desde: 20_000, hasta: 29_999 } as const;

/**
 * Protocolos UDP que responden mucho más de lo que reciben. El origen de un
 * paquete UDP se puede falsificar, así que uno abierto sirve para atacar a
 * terceros desde este servidor (y el proveedor puede cortarlo). No se admiten ni
 * como puerto público ni como puerto del servicio.
 */
const UDP_AMPLIFICABLES: ReadonlySet<number> = new Set([
  17, 19, 53, 69, 111, 123, 137, 138, 161, 389, 520, // QOTD, chargen, DNS, TFTP, portmap, NTP, NetBIOS, SNMP, CLDAP, RIP
  1900, 3283, 3702, 5353, 5683, 10_001, 11_211, // SSDP, ARD, WS-Discovery, mDNS, CoAP, Ubiquiti, Memcached
]);

const numeroDePuerto = (mensaje: string) =>
  z.number({ invalid_type_error: mensaje, required_error: mensaje }).int(mensaje).min(1, mensaje).max(65_535, mensaje);

export const puertosExtraSchema = z
  .array(
    z
      .object({
        protocol: z.enum(['tcp', 'udp'], { errorMap: () => ({ message: 'El protocolo de un puerto es TCP o UDP.' }) }),
        port: numeroDePuerto('Indica el puerto del servicio de cada puerto adicional, de 1 a 65535.'),
        /** Ausente o null: lo asigna Skyway. */
        hostPort: numeroDePuerto('El puerto público va de 1024 a 65535.').nullable().optional(),
      })
      .strict(),
  )
  .max(MAXIMO_PUERTOS_EXTRA, `Un servicio admite hasta ${MAXIMO_PUERTOS_EXTRA} puertos adicionales.`);

export type PuertosExtraPedidos = z.output<typeof puertosExtraSchema>;

interface ConfigConPuertos {
  hostPort?: number | null;
  extraPorts?: PuertoExtra[];
}

export const nombrePuerto = (puerto: number, protocolo: ProtocoloPuerto): string => `${puerto}/${protocolo}`;

/** «19132/udp → 19132», para el registro del despliegue, la auditoría y los avisos. */
export const describirPuertos = (puertos: readonly PuertoExtra[]): string =>
  puertos.map((p) => `${nombrePuerto(p.hostPort, p.protocol)} → ${p.port}`).join(', ');

/** Los puertos del servidor que publica un servicio, como «25565/tcp». */
function publicadosPor(cfg: ConfigConPuertos): string[] {
  return [
    ...(cfg.hostPort ? [nombrePuerto(cfg.hostPort, 'tcp')] : []),
    ...(cfg.extraPorts ?? []).map((p) => nombrePuerto(p.hostPort, p.protocol)),
  ];
}

/**
 * Qué servicio publica cada puerto, sin contar `serviceId`. Cuenta también los
 * detenidos: al iniciarlos volverían a pedir el suyo.
 */
function ocupados(serviceId: string): Map<string, string> {
  const mapa = new Map<string, string>();
  for (const s of negocioAll<{ id: string; name: string; config: string }>('SELECT id, name, config FROM services')) {
    if (s.id === serviceId) continue;
    for (const p of publicadosPor(JSON.parse(s.config) as ConfigConPuertos)) if (!mapa.has(p)) mapa.set(p, s.name);
  }
  return mapa;
}

/** El primer puerto de esta configuración que ya publica otro servicio de este servidor. */
export function puertoEnConflicto(cfg: ConfigConPuertos, serviceId: string): { puerto: string; servicio: string } | null {
  const mapa = ocupados(serviceId);
  for (const puerto of publicadosPor(cfg)) {
    const servicio = mapa.get(puerto);
    if (servicio) return { puerto, servicio };
  }
  return null;
}

/**
 * Al cambiar el puerto principal: ¿lo publica alguien como adicional? Entre
 * puertos principales no se comprueba, como hasta ahora: dos servicios que se
 * alternan (uno detenido) pueden compartirlo.
 */
export function principalEnConflicto(hostPort: number, serviceId: string, propios: readonly PuertoExtra[]): string | null {
  const buscado = (p: PuertoExtra) => p.protocol === 'tcp' && p.hostPort === hostPort;
  if (propios.some(buscado)) return `El puerto ${nombrePuerto(hostPort, 'tcp')} está repetido en este servicio.`;
  const otro = negocioAll<{ id: string; name: string; config: string }>('SELECT id, name, config FROM services').find(
    (s) => s.id !== serviceId && ((JSON.parse(s.config) as ConfigConPuertos).extraPorts ?? []).some(buscado),
  );
  return otro ? `El puerto ${nombrePuerto(hostPort, 'tcp')} ya lo utiliza el servicio «${otro.name}».` : null;
}

function motivoNoPermitido(p: { protocol: ProtocoloPuerto; port: number; hostPort?: number | null }, reservados: ReadonlySet<string>): string | null {
  if (p.protocol === 'udp') {
    const abusable = [p.port, p.hostPort].find((n) => n != null && UDP_AMPLIFICABLES.has(n));
    if (abusable) return `El puerto ${nombrePuerto(abusable, 'udp')} no se puede publicar: se utiliza para ataques de amplificación contra terceros.`;
  }
  if (p.hostPort == null) return null;
  if (p.hostPort < PRIMER_PUERTO_PUBLICO) return `El puerto público va de ${PRIMER_PUERTO_PUBLICO} a 65535: los anteriores están reservados para el servidor.`;
  if (reservados.has(nombrePuerto(p.hostPort, p.protocol))) return `El puerto ${nombrePuerto(p.hostPort, p.protocol)} está reservado para la plataforma.`;
  return null;
}

/**
 * Los puertos adicionales que se guardan: los pedidos, con número donde no se
 * eligió ninguno. El asignado queda guardado y no cambia en los despliegues; si
 * se vuelve a pedir el mismo sin número, se conserva el que tenía.
 *
 * Los que el servicio ya tenía no se vuelven a comprobar: guardar otro ajuste no
 * puede fallar por un puerto que nadie ha tocado.
 */
export function resolverPuertosExtra(
  pedidos: PuertosExtraPedidos,
  o: { serviceId: string; hostPort: number | null; actuales: readonly PuertoExtra[] },
): { puertos: PuertoExtra[] } | { error: string; status: 400 | 409 } {
  const reservados = puertosDeLaPlataforma();
  const deOtros = ocupados(o.serviceId);
  const abiertos = puertosVistosAbiertos();
  const propios = new Set(publicadosPor({ hostPort: o.hostPort }));
  const yaEstaba = (p: PuertoExtra) => o.actuales.some((a) => a.protocol === p.protocol && a.port === p.port && a.hostPort === p.hostPort);

  // Primero los elegidos: uno asignado nunca ocupa el que se pide más abajo.
  for (const p of pedidos) {
    if (p.hostPort != null) {
      const clave = nombrePuerto(p.hostPort, p.protocol);
      if (propios.has(clave)) return { status: 400, error: `El puerto ${clave} está repetido en este servicio.` };
      propios.add(clave);
      if (yaEstaba({ ...p, hostPort: p.hostPort })) continue;
      const otro = deOtros.get(clave);
      if (otro) return { status: 409, error: `El puerto ${clave} ya lo utiliza el servicio «${otro}».` };
    }
    const motivo = motivoNoPermitido(p, reservados);
    if (motivo) return { status: 400, error: motivo };
  }

  const libre = (clave: string) => !propios.has(clave) && !deOtros.has(clave) && !reservados.has(clave);
  const puertos: PuertoExtra[] = [];
  for (const p of pedidos) {
    let hostPort = p.hostPort ?? null;
    if (hostPort === null) {
      hostPort =
        o.actuales.find((a) => a.protocol === p.protocol && a.port === p.port && !propios.has(nombrePuerto(a.hostPort, a.protocol)))?.hostPort ?? null;
      for (let n: number = RANGO_ASIGNADO.desde; hostPort === null && n <= RANGO_ASIGNADO.hasta; n++) {
        const clave = nombrePuerto(n, p.protocol);
        // Uno abierto por un programa ajeno a Skyway haría fallar el despliegue.
        if (libre(clave) && !abiertos.has(clave) && !(p.protocol === 'udp' && UDP_AMPLIFICABLES.has(n))) hostPort = n;
      }
      if (hostPort === null) return { status: 409, error: 'No quedan puertos públicos libres para asignar. Indica uno.' };
      propios.add(nombrePuerto(hostPort, p.protocol));
    }
    puertos.push({ protocol: p.protocol, port: p.port, hostPort });
  }
  return { puertos };
}
