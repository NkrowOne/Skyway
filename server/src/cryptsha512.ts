import crypto from 'crypto';

/**
 * `crypt(3)` con SHA-512 (`$6$sal$hash`, el esquema de Ulrich Drepper).
 *
 * Es el formato de contraseña que nginx entiende en `auth_basic_user_file` y
 * que no es reversible ni barato de atacar: `{SHA}` y `{SSHA}` son una sola
 * pasada de SHA-1, y bcrypt exigiría una dependencia. La contraseña de una web
 * protegida acaba dentro de la imagen de la web, así que se guarda así y nunca
 * en claro.
 *
 * Se implementa a mano porque Node no trae `crypt`: son 5000 vueltas de
 * SHA-512 (el valor por defecto del esquema) con el relleno que fija la
 * especificación. Una prueba lo compara con `openssl passwd -6`.
 */

const ALFABETO = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const VUELTAS = 5000;

/** Orden en el que el esquema recorre los 64 bytes del resumen al codificarlo. */
const ORDEN: readonly (readonly [number, number, number])[] = [
  [0, 21, 42], [22, 43, 1], [44, 2, 23], [3, 24, 45], [25, 46, 4], [47, 5, 26], [6, 27, 48],
  [28, 49, 7], [50, 8, 29], [9, 30, 51], [31, 52, 10], [53, 11, 32], [12, 33, 54], [34, 55, 13],
  [56, 14, 35], [15, 36, 57], [37, 58, 16], [59, 17, 38], [18, 39, 60], [40, 61, 19], [62, 20, 41],
];

function sha512(...partes: Buffer[]): Buffer {
  const h = crypto.createHash('sha512');
  for (const p of partes) h.update(p);
  return h.digest();
}

/** `origen` repetido (y truncado) hasta ocupar `longitud` bytes. */
function repetir(origen: Buffer, longitud: number): Buffer {
  const out = Buffer.alloc(longitud);
  for (let i = 0; i < longitud; i++) out[i] = origen[i % origen.length];
  return out;
}

function base64De24(b2: number, b1: number, b0: number, n: number): string {
  let w = (b2 << 16) | (b1 << 8) | b0;
  let out = '';
  for (let i = 0; i < n; i++) {
    out += ALFABETO[w & 0x3f];
    w >>>= 6;
  }
  return out;
}

/** Sal aleatoria de 16 caracteres del alfabeto de crypt. */
export function salCrypt(): string {
  const bytes = crypto.randomBytes(16);
  let out = '';
  for (const b of bytes) out += ALFABETO[b % ALFABETO.length];
  return out;
}

/**
 * Hash `$6$sal$…` de una contraseña. La sal admite hasta 16 caracteres del
 * alfabeto de crypt; sin ella se genera una.
 */
export function cryptSha512(password: string, sal: string = salCrypt()): string {
  if (!/^[./0-9A-Za-z]{1,16}$/.test(sal)) throw new Error('Sal no válida');
  const clave = Buffer.from(password, 'utf8');
  const salt = Buffer.from(sal, 'ascii');

  const b = sha512(clave, salt, clave);
  const a = crypto.createHash('sha512');
  a.update(clave);
  a.update(salt);
  let resto = clave.length;
  for (; resto > 64; resto -= 64) a.update(b);
  a.update(b.subarray(0, resto));
  for (let i = clave.length; i > 0; i >>>= 1) a.update(i & 1 ? b : clave);
  let c = a.digest();

  const dp = crypto.createHash('sha512');
  for (let i = 0; i < clave.length; i++) dp.update(clave);
  const p = repetir(dp.digest(), clave.length);

  const ds = crypto.createHash('sha512');
  for (let i = 0; i < 16 + c[0]; i++) ds.update(salt);
  const s = repetir(ds.digest(), salt.length);

  for (let i = 0; i < VUELTAS; i++) {
    const h = crypto.createHash('sha512');
    h.update(i & 1 ? p : c);
    if (i % 3) h.update(s);
    if (i % 7) h.update(p);
    h.update(i & 1 ? c : p);
    c = h.digest();
  }

  let out = '';
  for (const [x, y, z] of ORDEN) out += base64De24(c[x], c[y], c[z], 4);
  out += base64De24(0, 0, c[63], 2);
  return `$6$${sal}$${out}`;
}
