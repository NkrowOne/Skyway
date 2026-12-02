import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAuth } from '../auth';
import { verificarEnCloudflare } from '../cloudflaredns';
import { getSetting } from '../db';
import { refreshTraefikAcme, tlsBlocked, tlsEnabled } from '../tls';
import { checkDomain, getServerIp, getServerIpv6 } from '../domains';
import { rateLimit } from '../ratelimit';

const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Tope de comprobaciones de DNS por usuario y minuto. Cada una consulta al
 * resolutor (y, sin IP configurada, a un servicio externo): sin tope, el panel
 * servía de proxy para sondear dominios ajenos a granel.
 */
const CHECKS_POR_MINUTO = 30;

/**
 * Espera entre dos comprobaciones sin caché del mismo dominio (botón «Volver a
 * comprobar»). Cada una pregunta a los servidores DNS del dominio, que son de
 * un tercero: sin espera, pulsar el botón seguido los sondeaba en bucle.
 */
export const ESPERA_SIN_CACHE_MS = 60_000;
/** Por encima de este número de dominios se olvidan los que ya cumplieron la espera. */
const MAX_DOMINIOS_EN_ESPERA = 1000;
/** Última comprobación sin caché de cada dominio (instante en ms). */
const ultimaSinCache = new Map<string, number>();

/** Segundos que faltan para poder comprobar sin caché el dominio, o 0. */
function esperaSinCache(domain: string, ahora: number): number {
  const ultima = ultimaSinCache.get(domain);
  if (ultima === undefined || ahora - ultima >= ESPERA_SIN_CACHE_MS) return 0;
  return Math.ceil((ultima + ESPERA_SIN_CACHE_MS - ahora) / 1000);
}

function anotarSinCache(domain: string, ahora: number): void {
  ultimaSinCache.delete(domain);
  ultimaSinCache.set(domain, ahora);
  if (ultimaSinCache.size <= MAX_DOMINIOS_EN_ESPERA) return;
  for (const [d, t] of ultimaSinCache) {
    if (ahora - t < ESPERA_SIN_CACHE_MS) break; // en orden de inserción: el resto es más reciente
    ultimaSinCache.delete(d);
  }
}

export async function domainRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  app.get('/api/domains/server-ip', async () => ({ ...(await getServerIp()), ipv6: getServerIpv6() }));

  /**
   * Lo que el editor de dominios necesita de los ajustes del servidor, para
   * cualquier usuario. `GET /settings` es solo del admin: sin esto, a un
   * propietario el panel le pintaba «configura tu dominio raíz» con un
   * formulario que le contestaba 403, en vez del subdominio de su servicio.
   * Ni el email de Let's Encrypt ni el resto de ajustes salen de aquí.
   */
  app.get('/api/domains/config', async () => {
    await refreshTraefikAcme();
    return {
      rootDomain: getSetting('rootDomain'),
      tls: tlsEnabled(),
      // El ajuste está puesto, pero Traefik no tiene un correo válido para
      // Let's Encrypt: el editor lo dice en vez de prometer TLS (ver tls.ts).
      tlsBlocked: tlsBlocked(),
    };
  });

  app.post('/api/domains/check', { preHandler: rateLimit({ max: CHECKS_POR_MINUTO, windowMs: 60_000 }) }, async (req, reply) => {
    const body = z
      .object({ domain: z.string().trim().toLowerCase().max(253), sinCache: z.boolean().optional() })
      .parse(req.body);
    if (!DOMAIN_RE.test(body.domain)) {
      return reply.code(400).send({ error: `"${body.domain}" no parece un dominio válido (ej: app.midominio.com)` });
    }
    if (body.sinCache) {
      const ahora = Date.now();
      const espera = esperaSinCache(body.domain, ahora);
      if (espera > 0) {
        reply.header('Retry-After', String(espera));
        return reply.code(429).send({
          error: `Se acaba de comprobar ${body.domain}. Puedes volver a comprobarlo en ${espera} s.`,
          code: 'espera_sin_cache',
          retryAfter: espera,
        });
      }
      anotarSinCache(body.domain, ahora);
    }
    // Un nombre con el proxy de Cloudflare se comprueba con su API, que usa el
    // token del operador: solo para el administrador. A cualquier otro se le
    // da la comprobación de siempre (desde fuera, sin saber a dónde lleva).
    const verificar = currentUser(req)?.role === 'admin' ? verificarEnCloudflare : undefined;
    return { check: await checkDomain(body.domain, { verificar, sinCache: body.sinCache }) };
  });
}
