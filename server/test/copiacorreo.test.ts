import { describe, expect, it } from 'vitest';
import { copiaDeCorreo } from '../src/copiacorreo';

describe('copia del texto de un correo', () => {
  it('conserva el contenido', () => {
    const t = 'Cambiamos el modelo gpt-4.1-mini por gpt-5-mini el 3 de enero de 2027. Importe: 12,00 €.\nCódigo de cliente: NB-1042\nhttps://nubimio.com/clientes/primeros-pasos';
    expect(copiaDeCorreo(t)).toBe(t);
  });

  it('tapa lo que sigue a una ruta con enlace secreto y no se bloquea', () => {
    expect(copiaDeCorreo('https://nubimio.com/presupuesto/abc-def')).toBe('https://nubimio.com/presupuesto/[oculto]');
    const t0 = Date.now();
    copiaDeCorreo(`https://${'.'.repeat(2_000_000)}a`);
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it('no guarda lo que abre una cuenta', () => {
    const casos: [string, string][] = [
      ['Acceder: https://nubimio.com/clientes/acceso?t=Zm9vYmFyMTIzNDU2', 'Zm9v'],
      ['Restablecer la contraseña: https://skyway.nubimio.com/crear-contrasena?t=abc123def456', 'abc123'],
      ['Ver: https://nubimio.com/p/9f8a7b6c5d4e3f2a1b0c9d8e', '9f8a7b'],
      ['Código: Xk9#pQ-22', 'Xk9'],
      ['Tu código de verificación de WhatsApp es 482913. Caduca en 10 minutos.', '482913'],
      ['Tu contraseña es girasol', 'girasol'],
      ['Contraseña: caballo batería', 'caballo'],
      ['Clave: sky_abcdef123456', 'abcdef'],
    ];
    for (const [texto, secreto] of casos) expect(copiaDeCorreo(texto), texto).not.toContain(secreto);
  });
});
