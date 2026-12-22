/**
 * Rangos IPv4 publicados por Cloudflare para su proxy
 * (https://www.cloudflare.com/ips-v4). Lista fija a propósito: consultarla en
 * cada comprobación añadiría una salida a internet y un punto de fallo, y
 * cambia muy de tarde en tarde.
 */
export const CLOUDFLARE_IPV4 = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
] as const;

/**
 * Rangos IPv6 publicados por Cloudflare (https://www.cloudflare.com/ips-v6).
 * La comprobación del DNS solo mira IPv4; estos, junto a los IPv4, son los
 * que Traefik considera de Cloudflare en el 443 para respetar su
 * X-Forwarded-For (docker-compose.yml; una prueba comprueba que coinciden).
 */
export const CLOUDFLARE_IPV6 = [
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
] as const;
