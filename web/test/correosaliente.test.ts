import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api';
import { mensajeError, tipoCorreo } from '../src/components/CorreoSaliente';
import { tipoAlerta } from '../src/utils';

/** Los valores literales de `clave: '…'` del servidor que tienen cerca otra propiedad del mismo objeto. */
function literales(clave: string, cerca: RegExp): string[] {
  const raiz = fileURLToPath(new URL('../../server/src', import.meta.url));
  const vistos = new Set<string>();
  for (const f of readdirSync(raiz, { recursive: true, encoding: 'utf8' })) {
    if (!f.endsWith('.ts')) continue;
    const lineas = readFileSync(join(raiz, f), 'utf8').split('\n');
    lineas.forEach((linea, i) => {
      // Fuera los validadores de zod: enumeran lo que llega en una petición, no lo que se crea.
      const valores = new RegExp(`^\\s*${clave}: (?!z\\.)(.*)`).exec(linea)?.[1].match(/(?<!\[|=== )'[a-z_]+'/g) ?? [];
      if (valores.length && cerca.test(lineas.slice(Math.max(0, i - 14), i + 14).join('\n'))) for (const v of valores) vistos.add(v.slice(1, -1));
    });
  }
  return [...vistos].sort();
}
/** El texto que sale cuando un tipo de correo no tiene el suyo. */
const respaldo = (k: string) => (k.charAt(0).toUpperCase() + k.slice(1)).replace(/_/g, ' ');

describe('tipoAlerta', () => {
  it('cada alerta que crea el servidor tiene su texto en español', () => {
    const tipos = literales('type', /\b(dedupeKey|severity)\b/);
    expect(tipos).toContain('overdue_held');
    expect(tipos.filter((t) => tipoAlerta(t) === 'Aviso')).toEqual([]);
  });
  it('una alerta desconocida no enseña su nombre interno', () => {
    expect(tipoAlerta('algo_nuevo')).toBe('Aviso');
  });
});

describe('tipoCorreo', () => {
  it('traduce los tipos conocidos', () => {
    expect(tipoCorreo('quote_reminder')).toBe('Recordatorio de presupuesto');
    expect(tipoCorreo('portal_access')).toBe('Acceso al Área de clientes');
  });
  it('cada tipo que envía el servidor tiene su texto en español', () => {
    // Los `kind` de `sendBrandMail` y `deliverMail`: ninguno debe caer en el texto de respaldo.
    // `change` es el tipo de una solicitud del cliente, no el de un correo.
    const tipos = literales('kind', /\bsubject\b/).filter((k) => k !== 'change');
    expect(tipos).toContain('legal_sign');
    expect(tipos.filter((k) => tipoCorreo(k) === respaldo(k))).toEqual([]);
  });
  it('deja legible un tipo desconocido', () => {
    expect(tipoCorreo('nuevo_tipo')).toBe('Nuevo tipo');
  });
});

describe('mensajeError', () => {
  it('traduce el código y conserva el mensaje si no lo conoce', () => {
    expect(mensajeError(new ApiError(409, 'x', 'mailbox_suspended'))).toContain('suspendido');
    expect(mensajeError(new ApiError(500, 'Fallo raro', 'otro'))).toBe('Fallo raro');
  });
});
