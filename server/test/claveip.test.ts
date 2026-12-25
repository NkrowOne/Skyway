import { describe, expect, it } from 'vitest';
import { loginBlocked, recordLoginFailure } from '../src/auth';
import { claveIp } from '../src/claveip';

describe('por quién se cuenta en un tope por IP', () => {
  it('una IPv4 es ella misma, también escrita como IPv6', () => {
    expect(claveIp('192.0.2.1')).toBe('192.0.2.1');
    expect(claveIp('::ffff:192.0.2.1')).toBe('192.0.2.1');
  });

  it('todas las direcciones de un /64 son la misma, escritas como sea', () => {
    for (const ip of ['2001:db8:1:2::1', '2001:DB8:1:2:ffff:ffff:ffff:ffff', '2001:0db8:0001:0002:0:0:0:9']) expect(claveIp(ip)).toBe('2001:db8:1:2::/64');
    expect(claveIp('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(claveIp('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(claveIp('::1')).toBe('0:0:0:0::/64');
    expect(claveIp('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('lo que no es una dirección se queda como está', () => {
    for (const x of ['', 'unix']) expect(claveIp(x)).toBe(x);
  });

  it('cambiar de dirección dentro de la misma conexión no da más intentos de acceso', () => {
    for (let i = 1; i <= 50; i++) recordLoginFailure(`2001:db8:9:9::${i.toString(16)}`);
    expect(loginBlocked('2001:db8:9:9:abcd::1')).toBe(true);
    expect(loginBlocked('2001:db8:9:8::1')).toBe(false);
  });
});
