/**
 * Certificados que viajan con un proyecto a otro servidor (`trasladocertificados.ts`):
 * solo los de sus nombres, nunca en lugar de uno mejor y sin tocar los demás ni la
 * cuenta de Let's Encrypt del destino.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ejecutarMudanza } from '../src/tools/mudanza';
import { Acme, leerAcme, unirCertificados } from '../src/trasladocertificados';

// Certificados autofirmados del 23-12-2026, sin su clave: web.prueba.test hasta el
// 11-7-2027 y hasta el 27-1-2028, y uno con fija.prueba.test y www.prueba.test.
const CORTO = 'MIIBfzCCASagAwIBAgIUG1nbti1+JpfrXof+DKIpjjMWnnswCgYIKoZIzj0EAwIwGjEYMBYGA1UEAwwPd2ViLnBydWViYS50ZXN0MB4XDTI2MTIyMzAxNTIxMFoXDTI3MDcxMTAxNTIxMFowGjEYMBYGA1UEAwwPd2ViLnBydWViYS50ZXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEdrtvHO/5b3Y/RslzcMHfhG6YgsGJOsy26ulafsnJq+rBDi17lVg01Qj3shVFnZEiNdIZhGmVin7He5dQOdmVCKNKMEgwHwYDVR0jBBgwFoAU3KlGoNLcBiWPufi+URBZZuuvwEQwGgYDVR0RBBMwEYIPd2ViLnBydWViYS50ZXN0MAkGA1UdEwQCMAAwCgYIKoZIzj0EAwIDRwAwRAIgawydNuGHjAHQmMZaI0gIZ1rN6gLXqbP4i4bwECbsI7YCIDtS0wk6+g7BZ5nhrc4HqlPFNbdH2orUmjkBvL/D/x8b';
const LARGO = 'MIIBgDCCASagAwIBAgIUaQ11yEm/S1ptdDfm5YboYGUku/UwCgYIKoZIzj0EAwIwGjEYMBYGA1UEAwwPd2ViLnBydWViYS50ZXN0MB4XDTI2MTIyMzAxNTIxMFoXDTI4MDEyNzAxNTIxMFowGjEYMBYGA1UEAwwPd2ViLnBydWViYS50ZXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1+Lf2wv3xzadDXr25BjTmBFbTrwr8zMHlMTWuJ/g/Z3C/fdwQJnghOfiIOKefOWaxtm4fViQ8ha2+G0yJZNNAaNKMEgwHwYDVR0jBBgwFoAU/L5B4lkLpV7UEUsd0bxNgvcnJMIwGgYDVR0RBBMwEYIPd2ViLnBydWViYS50ZXN0MAkGA1UdEwQCMAAwCgYIKoZIzj0EAwIDSAAwRQIhAKZq7I3FGITIAoAEBknh/Noz0Ni4g9T1PV1+YkWBORZ7AiBMkrj6WJ9H8AXwr1hZdrd3lcosqoyE4v5DQLEvYIKWNw==';
const DOS = 'MIIBlDCCATqgAwIBAgIUQ6Vk6Cr/7szpMKhRSWeMpjRGhmYwCgYIKoZIzj0EAwIwGzEZMBcGA1UEAwwQZmlqYS5wcnVlYmEudGVzdDAeFw0yNjEyMjMwMTUyMTBaFw0yODAxMjcwMTUyMTBaMBsxGTAXBgNVBAMMEGZpamEucHJ1ZWJhLnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATTqVzAVSD+bAStPXOn4FFd1nxj3Oe/MbIRJJaq2AoGcEB2+h8cNknruTtFSCf198EKlxftpIogShmfyoopvJ3Eo1wwWjAfBgNVHSMEGDAWgBRIEi4B7+CgHB9CGdbUjL2/fhfHhjAsBgNVHREEJTAjghBmaWphLnBydWViYS50ZXN0gg93d3cucHJ1ZWJhLnRlc3QwCQYDVR0TBAIwADAKBggqhkjOPQQDAgNIADBFAiEA3rdMyIap02Gla0MOfJ9YTWIDgVsQfMPKTTJbkmsfn14CIBCClbA4WeEY7ArFCAV8NbOkrqGfkJL/fGPJ89ttFLBn';

const cert = (der: string, main: string, sans?: string[]) => ({
  domain: { main, ...(sans ? { sans } : {}) },
  certificate: Buffer.from(`-----BEGIN CERTIFICATE-----\n${der.replace(/(.{64})/g, '$1\n').trim()}\n-----END CERTIFICATE-----\n`).toString('base64'),
  key: `clave-de-${main}`,
  Store: 'default',
});
const corto = cert(CORTO, 'web.prueba.test');
const largo = cert(LARGO, 'web.prueba.test');
const dos = cert(DOS, 'fija.prueba.test', ['www.prueba.test']);
const ajeno = cert(DOS, 'ajeno.test');
const acme = (...Certificates: ReturnType<typeof cert>[]): Acme => ({ le: { Account: { Email: 'a@b.es' }, Certificates } });
const enEnero = Date.UTC(2027, 0, 1);
const enOtono = Date.UTC(2027, 9, 1);
const lista = (a: Acme) => a.le?.Certificates ?? [];

describe('unirCertificados', () => {
  it('lleva solo los de los nombres pedidos y conserva la cuenta y los demás', () => {
    const r = unirCertificados(acme(ajeno), acme(corto, dos), ['web.prueba.test'], enEnero);
    expect(r).toMatchObject({ nuevos: ['web.prueba.test'], sin: [] });
    expect(r.acme.le?.Account).toEqual({ Email: 'a@b.es' });
    expect(lista(r.acme)).toEqual([ajeno, corto]);
  });

  it('un certificado con varios nombres viaja una vez', () => {
    const r = unirCertificados({}, acme(dos), ['fija.prueba.test', 'www.prueba.test'], enEnero);
    expect(r.nuevos).toEqual(['fija.prueba.test']);
    expect(lista(r.acme)).toEqual([dos]);
    expect(r.sin).toEqual([]);
  });

  it('sustituye uno que caduca antes y nunca uno que caduca después', () => {
    expect(lista(unirCertificados(acme(corto), acme(largo), ['web.prueba.test'], enEnero).acme)).toEqual([largo]);
    const alReves = unirCertificados(acme(largo), acme(corto), ['web.prueba.test'], enEnero);
    expect(alReves.nuevos).toEqual([]);
    expect(lista(alReves.acme)).toEqual([largo]);
  });

  it('no lleva uno caducado ni ilegible, y dice qué nombres se quedan sin él', () => {
    const roto = { ...corto, certificate: 'bm8=' };
    const r = unirCertificados({ le: null }, acme(corto, roto), ['web.prueba.test', '*.prueba.test'], enOtono);
    expect(r).toMatchObject({ nuevos: [], sin: ['web.prueba.test'] });
    expect(lista(r.acme)).toEqual([]);
  });
});

describe('mudanza certificados', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-certificados-'));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const orden = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await ejecutarMudanza(['certificados', ...argv], { out: (l) => out.push(l), err: (l) => err.push(l), leerEntrada: async () => '', aPantalla: false });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('simula, aplica con los permisos de Traefik y repetirla no cambia nada', async () => {
    const origen = path.join(dir, 'origen.json');
    const destino = path.join(dir, 'acme.json');
    fs.writeFileSync(origen, JSON.stringify(acme(largo)));
    const base = ['--nombres', 'web.prueba.test,otra.test', '--origen', origen, '--destino', destino];
    const r = await orden(...base);
    expect(JSON.parse(r.out)).toEqual({ nuevos: ['web.prueba.test'], sin: ['otra.test'] });
    expect(r.out).not.toContain('clave-de');
    expect(fs.existsSync(destino)).toBe(false);
    await orden(...base, '--aplicar', 'si');
    expect(fs.statSync(destino).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(destino, 'utf8')).le.Certificates).toEqual([largo]);
    expect(JSON.parse((await orden(...base)).out).nuevos).toEqual([]);
  });

  it('conserva la lectura de un resolutor todavía sin cuenta ACME', () => {
    const fichero = path.join(dir, 'sin-cuenta.json');
    fs.writeFileSync(fichero, JSON.stringify({ le: { Certificates: [] } }));
    expect(leerAcme(fichero)).toEqual({ le: { Certificates: [] } });
  });

  it('un fichero que no es de Traefik no se toca ni se enseña', async () => {
    const origen = path.join(dir, 'origen.json');
    const roto = path.join(dir, 'roto.json');
    fs.writeFileSync(roto, '{"le": "secreto"}');
    const r = await orden('--nombres', 'web.prueba.test', '--origen', origen, '--destino', roto, '--aplicar', 'si');
    expect(r.code).toBe(1);
    expect(r.err).not.toContain('"secreto"');
    expect(fs.readFileSync(roto, 'utf8')).toBe('{"le": "secreto"}');
  });
});
