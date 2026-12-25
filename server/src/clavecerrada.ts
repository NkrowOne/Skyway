/**
 * Claves de lista cerrada: la credencial de un programa que solo abre unas
 * pocas rutas. Aquí está lo que toda clave de este tipo repite (formato, hash,
 * caducidad, límite por minuto, lista de rutas y actor de la auditoría); cada
 * clave aporta su prefijo, sus rutas y dónde se guarda.
 *
 * Nació con la clave de encargos (`encargoswebauth.ts`). Las anteriores
 * (`gestionauth.ts`, `captacionauth.ts`, `whatsappauth.ts`) siguen con su
 * propio código hasta que se pasen aquí, cada una en su cambio.
 *
 * Reglas que cumple cualquier clave hecha con este módulo:
 * - Lista cerrada: se compara el método y el PATRÓN de la ruta que resolvió
 *   Fastify, nunca la URL recibida. Una ruta nueva no se abre sin añadirla.
 * - Solo se guarda el hash SHA-256, y se busca en cada petición, sin caché:
 *   revocarla corta al instante. `buscar` solo debe devolver claves vigentes.
 * - No es una persona: `currentUser` (`auth.ts`) tiene que devolver null cuando
 *   `de(req)` no es null, para que no se use la cookie que viaje con ella.
 */
import crypto from 'crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomToken } from './util';

const TOUCH_INTERVAL_MS = 60_000;
const VENTANA_MS = 60_000;
const DIA_MS = 86_400_000;

export interface ClaveGuardada {
  id: string;
  name: string;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

interface Opciones<K extends ClaveGuardada> {
  /** Con guion bajo final: `ske_`. */
  prefijo: string;
  /** Encabeza los códigos de error (`encargos_key_invalid`) y el actor de la auditoría. */
  codigo: string;
  /** Para los mensajes: «La clave de encargos no es válida». */
  nombre: string;
  rutas: ReadonlySet<string>;
  /** Restricción adicional de una clave concreta, nunca amplía la lista general. */
  permite?: (key: K, ruta: string) => boolean;
  porMinuto: number;
  /** La clave con ese hash si no está revocada ni caducada. */
  buscar: (hash: string, ahora: number) => K | undefined;
  /** Anota el último uso; como mucho, una vez por minuto. */
  tocar: (id: string, ahora: number) => void;
}

export function hashClave(secreto: string): string {
  return crypto.createHash('sha256').update(secreto).digest('hex');
}

/** Una clave nueva: el secreto, que se entrega una vez, y lo que se guarda. */
export function nuevoSecreto(prefijo: string, dias: number, ahora = Date.now()) {
  const secreto = `${prefijo}${randomToken(24)}`;
  return { secreto, hash: hashClave(secreto), prefijoVisible: secreto.slice(0, 12), caduca: ahora + dias * DIA_MS };
}

export function estadoClave(k: ClaveGuardada, ahora = Date.now()): 'active' | 'expired' | 'revoked' {
  return k.revoked_at ? 'revoked' : k.expires_at <= ahora ? 'expired' : 'active';
}

export function claveCerrada<K extends ClaveGuardada>(o: Opciones<K>) {
  const formato = new RegExp(`^${o.prefijo}[0-9a-f]{48}$`);
  // Solo entran claves vigentes: el mapa no pasa de unas pocas entradas.
  const ventanas = new Map<string, { desde: number; n: number }>();

  /** El valor de `Authorization: Bearer`, si lleva este prefijo; null si no. */
  function de(req: FastifyRequest): string | null {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    const raw = header.slice(7).trim();
    return raw.startsWith(o.prefijo) ? raw : null;
  }

  /** Segundos de espera si la clave ha agotado su minuto; null si puede seguir. */
  function espera(keyId: string, ahora: number): number | null {
    let v = ventanas.get(keyId);
    if (!v || ahora - v.desde >= VENTANA_MS) {
      v = { desde: ahora, n: 0 };
      ventanas.set(keyId, v);
    }
    if (v.n >= o.porMinuto) return Math.max(1, Math.ceil((v.desde + VENTANA_MS - ahora) / 1000));
    v.n += 1;
    return null;
  }

  /** La clave de la petición; si no pasa, responde el rechazo y devuelve null. */
  function admitir(req: FastifyRequest, reply: FastifyReply): K | null {
    const raw = de(req);
    const ahora = Date.now();
    const key = raw && formato.test(raw) ? o.buscar(hashClave(raw), ahora) : undefined;
    if (!key) {
      reply.code(401).send({ error: `La clave ${o.nombre} no es válida o ha caducado.`, code: `${o.codigo}_key_invalid` });
      return null;
    }
    if (!key.last_used_at || ahora - key.last_used_at > TOUCH_INTERVAL_MS) o.tocar(key.id, ahora);
    const segundos = espera(key.id, ahora);
    if (segundos !== null) {
      reply.header('Retry-After', String(segundos));
      reply.code(429).send({ error: 'Demasiadas peticiones. Espera unos instantes.', code: 'rate_limited' });
      return null;
    }
    const ruta = `${req.method} ${req.routeOptions?.url ?? ''}`;
    if (!o.rutas.has(ruta) || (o.permite && !o.permite(key, ruta))) {
      reply.code(403).send({ error: `La clave ${o.nombre} no abre esta ruta.`, code: `${o.codigo}_route_forbidden` });
      return null;
    }
    return key;
  }

  return { de, admitir, actor: (key: K): string => `${o.codigo}:${key.name}` };
}
