/**
 * Cifrado del paquete anual de facturas (`scripts/copias/facturas-cifrado.sh`,
 * docs/COPIAS.md §9.1): ida y vuelta, y que cualquier cambio en el fichero o
 * una contraseña mala lo hacen fallar sin escribir nada. El formato se
 * comprueba además con el `crypto` de Node, para que no dependa solo del script.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(__dirname, '../../scripts/copias/facturas-cifrado.sh');
const CONTRASENA = 'contraseña de prueba, larga 123';
const VUELTAS = 600_000;

let dir: string;
let original: Buffer;
let cifrado: Buffer;
const en = (nombre: string) => path.join(dir, nombre);
const ejecutar = (...args: string[]) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8' });

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facturas-cifrado-'));
  original = crypto.randomBytes(5000);
  fs.writeFileSync(en('paquete.zip'), original);
  fs.writeFileSync(en('contrasena'), `${CONTRASENA}\n`);
  fs.writeFileSync(en('otra'), 'otra contraseña\n');
  const r = ejecutar('cifrar', '2027', en('paquete.zip'), en('paquete.enc'), en('contrasena'));
  expect(r.status, r.stderr).toBe(0);
  cifrado = fs.readFileSync(en('paquete.enc'));
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Descifra unos bytes; si falla, no puede quedar ningún fichero de salida. */
function descifrar(bytes: Buffer, contrasena = 'contrasena') {
  fs.writeFileSync(en('entrada.enc'), bytes);
  fs.rmSync(en('salida.zip'), { force: true });
  const r = ejecutar('descifrar', en('entrada.enc'), en('salida.zip'), en(contrasena));
  return { ...r, salida: fs.existsSync(en('salida.zip')) ? fs.readFileSync(en('salida.zip')) : null };
}

describe('facturas-cifrado.sh', () => {
  it('descifra lo que cifra, dice el año y no deja leer el original', () => {
    const r = descifrar(cifrado);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('2027');
    expect(r.salida?.equals(original)).toBe(true);
    expect(cifrado.includes(original.subarray(0, 32))).toBe(false);
  });

  it('el formato es el documentado: dos claves distintas y HMAC-SHA256 de todo lo anterior', () => {
    expect(cifrado.subarray(0, 23).toString()).toBe('SKYWAY-FACTURAS-1 2027\n');
    const cuerpo = cifrado.subarray(0, -32);
    const claveMac = crypto.pbkdf2Sync(CONTRASENA, cifrado.subarray(23, 31), VUELTAS, 32, 'sha256');
    expect(crypto.createHmac('sha256', claveMac).update(cuerpo).digest().equals(cifrado.subarray(-32))).toBe(true);
    expect(cifrado.subarray(31, 39).toString()).toBe('Salted__');
    const claves = crypto.pbkdf2Sync(CONTRASENA, cifrado.subarray(39, 47), VUELTAS, 48, 'sha256');
    expect(claves.subarray(0, 32).equals(claveMac)).toBe(false);
    const d = crypto.createDecipheriv('aes-256-cbc', claves.subarray(0, 32), claves.subarray(32));
    expect(Buffer.concat([d.update(cuerpo.subarray(47)), d.final()]).equals(original)).toBe(true);
  });

  it.each([
    ['el año de la cabecera', 21],
    ['la sal del HMAC', 25],
    ['la sal del cifrado', 41],
    ['el texto cifrado', 2000],
    ['el HMAC', -1],
  ])('un bit cambiado en %s hace fallar la recuperación, sin escribir nada', (_donde, posicion) => {
    const alterado = Buffer.from(cifrado);
    alterado[posicion < 0 ? alterado.length + posicion : posicion] ^= 1;
    const r = descifrar(alterado);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('alterado');
    expect(r.salida).toBeNull();
  });

  it('recupera un paquete de varios megas, más grande que el búfer de una tubería', () => {
    const grande = crypto.randomBytes(3_000_000);
    fs.writeFileSync(en('grande.zip'), grande);
    const c = ejecutar('cifrar', '2027', en('grande.zip'), en('grande.enc'), en('contrasena'));
    expect(c.status, c.stderr).toBe(0);
    const r = descifrar(fs.readFileSync(en('grande.enc')));
    expect(r.status, r.stderr).toBe(0);
    expect(r.salida?.equals(grande)).toBe(true);
  });

  it('un paquete cortado o una contraseña mala tampoco se recuperan', () => {
    for (const r of [descifrar(cifrado.subarray(0, -16)), descifrar(cifrado.subarray(0, 40)), descifrar(cifrado, 'otra')]) {
      expect(r.status).toBe(1);
      expect(r.salida).toBeNull();
    }
  });
});
