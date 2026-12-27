import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bloquesDe, formaDe, sinFormato, trozosDe } from '../src/components/whatsapp/formato';

describe('mensajes de WhatsApp: el formato', () => {
  it('negrita, cursiva, tachado y código, también uno dentro de otro', () => {
    expect(trozosDe('*Precio:* 199 €')).toEqual([{ estilo: 'negrita', dentro: ['Precio:'] }, ' 199 €']);
    expect(trozosDe('a _b_ ~c~ `*d*`')).toEqual(['a ', { estilo: 'cursiva', dentro: ['b'] }, ' ', { estilo: 'tachado', dentro: ['c'] }, ' ', { estilo: 'codigo', dentro: ['*d*'] }]);
    expect(trozosDe('*_hola_*')).toEqual([{ estilo: 'negrita', dentro: [{ estilo: 'cursiva', dentro: ['hola'] }] }]);
  });

  it('lo que no es una marca se queda como está', () => {
    for (const t of ['nota_2_final_v3', '3 * 4 * 5', '5*3*2', '*sin cerrar', '*dos\nlíneas*', '* suelto*', '****', '<b>hola</b>', 'https://a.test/una_ruta_larga']) expect(trozosDe(t)).toEqual([t]);
  });

  it('listas, citas y bloques de código', () => {
    expect(bloquesDe('*Servicios*\n- Web\n- *Correo*\n\n1. Uno\n> Cita\n```\n*tal cual*\n```\nFin')).toEqual([
      { clase: 'texto', trozos: [{ estilo: 'negrita', dentro: ['Servicios'] }] },
      { clase: 'lista', puntos: [{ marca: '•', trozos: ['Web'] }, { marca: '•', trozos: [{ estilo: 'negrita', dentro: ['Correo'] }] }, { marca: '1.', trozos: ['Uno'] }] },
      { clase: 'cita', trozos: ['Cita'] },
      { clase: 'codigo', texto: '*tal cual*' },
      { clase: 'texto', trozos: ['Fin'] },
    ]);
    expect(bloquesDe('Uno\n\nDos')).toEqual([{ clase: 'texto', trozos: ['Uno\n\nDos'] }]);
  });

  it('en la lista de conversaciones, sin las marcas', () => {
    expect(sinFormato('*Web Esencial*\n449 € de _alta_')).toBe('Web Esencial\n449 € de alta');
  });

  it('un mensaje hecho a propósito no bloquea la pantalla', () => {
    const antes = performance.now();
    for (const t of ['*a'.repeat(2048), '*a '.repeat(1365), '*_~`'.repeat(1024), ' *a* '.repeat(800), '```'.repeat(1365)]) bloquesDe(t);
    expect(performance.now() - antes).toBeLessThan(1500);
  });
});

describe('mensajes de WhatsApp: sus partes', () => {
  it('separa las tarjetas de los mensajes que se guardaron solo con su texto', () => {
    expect(formaDe({ tipo: 'tarjetas', texto: 'Estos son nuestros servicios.\n\n*Web*\n199 €.\n\n*Correo*\n49 €.' })).toEqual({
      cuerpo: 'Estos son nuestros servicios.',
      tarjetas: [{ texto: '*Web*\n199 €.' }, { texto: '*Correo*\n49 €.' }],
    });
    // Otro mensaje con la misma escritura no es de tarjetas.
    expect(formaDe({ tipo: 'texto', texto: 'Hola\n\n*Web*\n199 €' })).toEqual({ cuerpo: 'Hola\n\n*Web*\n199 €' });
    expect(formaDe({ tipo: 'tarjetas', texto: 'Sin títulos' })).toEqual({ cuerpo: 'Sin títulos' });
  });

  it('con su forma, manda la forma; si no trae cuerpo, su texto', () => {
    expect(formaDe({ tipo: 'botones', texto: 'Hola', forma: { botones: ['Sí'] } })).toEqual({ cuerpo: 'Hola', botones: ['Sí'] });
    expect(formaDe({ tipo: 'lista', texto: 'Factura 1\nElige', forma: { titulo: 'Factura 1', cuerpo: 'Elige' } }).cuerpo).toBe('Elige');
    expect(formaDe({ tipo: 'tarjetas', texto: 'Todo junto', forma: { tarjetas: [{ texto: 'Web' }] } }).cuerpo).toBeUndefined();
  });

  it('las imágenes que envía el asistente están en la bandeja', () => {
    const hay = readdirSync(new URL('../src/components/whatsapp/imagenes', import.meta.url)).map((f) => f.replace('.webp', ''));
    for (const n of ['bienvenida', 'web-una-pagina', 'web', 'web-profesional', 'asistente', 'reservas', 'correo', 'idiomas', 'blog', 'pagina', 'bono', 'tienda']) expect(hay).toContain(n);
  });
});
