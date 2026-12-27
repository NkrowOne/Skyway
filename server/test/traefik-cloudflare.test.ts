/**
 * Traefik detrás del proxy de Cloudflare: en el 443 respeta el
 * X-Forwarded-For de Cloudflare, y solo de sus rangos, para que las apps
 * reciban la IP del visitante. La lista del docker-compose.yml tiene que ser
 * exactamente la de `CLOUDFLARE_IPV4` y `CLOUDFLARE_IPV6`, y en el 80 no se
 * confía en nadie: el bucle del modo «Flexible» tiene que seguir viéndose (si
 * Traefik creyera el «https» que Cloudflare manda por el 80, la web se
 * serviría sin cifrar entre Cloudflare y el servidor sin que nadie lo notara).
 */
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6 } from '../src/domains';

const compose = fs.readFileSync(path.resolve(__dirname, '../../docker-compose.yml'), 'utf8');
/** Los flags de los «command» del compose (`- --algo=valor`). */
const flags = compose
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l.startsWith('- --'))
  .map((l) => l.slice(2));

describe('Traefik detrás del proxy de Cloudflare', () => {
  it('en el 443 confía exactamente en los rangos publicados de Cloudflare', () => {
    const confianza = flags.filter((f) => f.startsWith('--entrypoints.websecure.forwardedHeaders.trustedIPs='));
    expect(confianza).toHaveLength(1);
    expect(confianza[0].split('=')[1].split(',')).toEqual([...CLOUDFLARE_IPV4, ...CLOUDFLARE_IPV6]);
  });

  it('en el 80 no confía en nadie, y en ningún puerto en cualquiera', () => {
    expect(flags.filter((f) => f.startsWith('--entrypoints.web.forwardedHeaders'))).toEqual([]);
    expect(flags.filter((f) => f.includes('forwardedHeaders.insecure'))).toEqual([]);
  });

  // Por IPv6, Docker entrega la conexión con la IP de su puente: la del visitante
  // se pierde y un tope por IP los cuenta a todos juntos.
  it('ningún puerto se publica por IPv6', () => {
    const puertos = compose.split('\n').flatMap((l) => l.match(/^\s*- "([\d.:]+)(?:\/(?:tcp|udp))?"/)?.[1] ?? []);
    expect(puertos.length).toBeGreaterThan(2);
    expect(puertos.filter((p) => !/^(0\.0\.0\.0|127\.0\.0\.1):\d+:\d+$/.test(p))).toEqual([]);
  });

  it('la entrada opcional por IPv6 publica los mismos puertos, con una red propia que da IPv6 solo a Traefik', () => {
    const ipv6 = fs.readFileSync(path.resolve(__dirname, '../../docker-compose.ipv6.yml'), 'utf8');
    const puertosDe = (texto: string, prefijo: string) => texto.split('\n').flatMap((l) => (l.includes(`- "${prefijo}`) ? [l.split(prefijo)[1].split('"')[0]] : []));
    // Solo la entrada de las webs: el SFTP (servicio «sftp») va por IPv4.
    const entrada = compose.slice(compose.indexOf('\n  traefik:'));
    expect(puertosDe(ipv6, '[::]:')).toEqual(puertosDe(entrada, '0.0.0.0:'));
    expect(ipv6).toContain('enable_ipv6: true');
    expect(ipv6.match(/^ {2}[\w-]+:$/gm)).toEqual(['  traefik:', '  skyway-ipv6:']);
    expect(compose).not.toContain('enable_ipv6');
  });

  it('HTTP/3 va en el 443, con su puerto UDP publicado: sin él, el navegador esperaría a un puerto cerrado', () => {
    expect(flags).toContain('--entrypoints.websecure.http3=true');
    expect(compose).toContain('- "0.0.0.0:443:443/udp"');
  });
});
