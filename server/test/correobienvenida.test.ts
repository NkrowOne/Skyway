import { describe, expect, it } from 'vitest';
import { correoPrimerosPasos } from '../src/correobienvenida';

const base = { conWeb: true, dominio: 'clinica-ejemplo.es', buzonesPendientes: ['info@clinica-ejemplo.es'], areaUrl: 'https://nubimio.com' };
const texto = (c: ReturnType<typeof correoPrimerosPasos>) => JSON.stringify(c);

describe('correo de primeros pasos', () => {
  it('explica el buzón, los cambios y enlaza la guía sin parámetros de seguimiento', () => {
    const c = correoPrimerosPasos(base);
    expect(texto(c)).toContain('**Configurar el buzón**');
    expect(texto(c)).toContain('**Solicitar un cambio**');
    expect(c.action?.url).toBe('https://nubimio.com/clientes/primeros-pasos');
  });

  it('con los buzones ya configurados no recuerda la configuración', () => {
    const c = correoPrimerosPasos({ ...base, buzonesPendientes: [] });
    expect(texto(c)).not.toMatch(/configurar/i);
    expect(c.subject).toBe('Ayuda y cambios en tu web y tu correo');
    expect(texto(c)).toContain('el correo ya está configurado');
    expect(c.details).toHaveLength(1);
  });

  it('con varios buzones los nombra todos', () => {
    const c = correoPrimerosPasos({ ...base, buzonesPendientes: ['a@clinica-ejemplo.es', 'b@clinica-ejemplo.es'] });
    expect(c.details[1]).toEqual({ label: 'Buzones sin configurar', value: 'a@clinica-ejemplo.es, b@clinica-ejemplo.es' });
  });

  it('solo con correo no menciona ninguna web', () => {
    expect(texto(correoPrimerosPasos({ ...base, conWeb: false }))).not.toMatch(/\bweb\b/i);
  });

  it('sin la dirección del Área de clientes va sin botón', () => {
    const c = correoPrimerosPasos({ ...base, areaUrl: null });
    expect(c.action).toBeUndefined();
    expect(texto(c)).not.toContain('guía');
  });

  it('no contiene ofertas, precios ni peticiones de reseña (condiciones de Legal)', () => {
    for (const conWeb of [true, false]) expect(texto(correoPrimerosPasos({ ...base, conWeb }))).not.toMatch(/€|oferta|descuento|reseña|recomienda/i);
  });
});
