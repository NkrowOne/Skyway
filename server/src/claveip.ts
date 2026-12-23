import { isIPv6 } from 'node:net';

/**
 * Por quién se cuenta en un tope por IP. Una conexión IPv6 dispone de un /64
 * entero y puede cambiar de dirección en cada intento: cuenta como una sola,
 * igual que en el escudo (`escudo/traefik/escudo.yml`). Una IPv4 no cambia.
 *
 * Solo para contar. En la auditoría se guarda la dirección completa.
 */
export function claveIp(ip: string): string {
  const sinZona = ip.split('%')[0];
  if (!isIPv6(sinZona)) return ip;
  // Una IPv4 escrita como IPv6 (`::ffff:192.0.2.1`) es esa IPv4.
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(sinZona);
  if (v4) return v4[1];
  // URL la deja en su forma corta, con los cuatro últimos bytes en hexadecimal.
  const [antes, despues] = new URL(`http://[${sinZona}]`).hostname.slice(1, -1).split('::');
  const izquierda = antes ? antes.split(':') : [];
  const derecha = despues ? despues.split(':') : [];
  const grupos = [...izquierda, ...Array<string>(8 - izquierda.length - derecha.length).fill('0'), ...derecha];
  return `${grupos.slice(0, 4).join(':')}::/64`;
}
