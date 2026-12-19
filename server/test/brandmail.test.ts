/**
 * Correo de marca: todo escapado, sin imágenes remotas, solo enlaces http(s) y
 * sin SMTP no se rompe nada.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { brandName, canSendMail, getPortalSettings, normalizePublicUrl, renderBrandMail, savePortalSettings, sendBrandMail } from '../src/brandmail';
import { closeDb, initDb } from '../src/db';

beforeAll(() => initDb());
afterAll(() => closeDb());

describe('renderBrandMail', () => {
  it('escapa todo lo que viene de fuera y no carga imágenes remotas', () => {
    const { html, text } = renderBrandMail(
      {
        heading: '<script>alert(1)</script>',
        paragraphs: ['Hola <b>Ana</b> & "compañía"', 'Segunda\nlínea'],
        details: [{ label: '<i>Total</i>', value: '1.000 €' }],
        action: { label: 'Ver <presupuesto>', url: 'https://www.nubimio.test/presupuesto/abc' },
        footnote: "O'Brien",
      },
      'Marca <Mala>',
    );
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Hola &lt;b&gt;Ana&lt;/b&gt; &amp; &quot;compañía&quot;');
    expect(html).toContain('Marca &lt;Mala&gt;');
    expect(html).toContain('Segunda<br>línea');
    expect(html).not.toMatch(/<img\b/i);
    expect(html).toContain('href="https://www.nubimio.test/presupuesto/abc"');
    expect(text).toContain('https://www.nubimio.test/presupuesto/abc');
    expect(text).toContain('Hola <b>Ana</b>');
  });

  it('descarta enlaces que no son http(s)', () => {
    const { html } = renderBrandMail({ heading: 'X', paragraphs: [], action: { label: 'Pulsa', url: 'javascript:alert(1)' } }, 'Marca');
    expect(html).not.toContain('javascript:');
  });
});

describe('ajustes y envío', () => {
  it('normaliza la URL pública y usa la marca configurada', () => {
    expect(normalizePublicUrl('https://www.nubimio.test/')).toBe('https://www.nubimio.test');
    savePortalSettings({ publicUrl: 'https://www.nubimio.test/', brandName: 'Nubimio' });
    expect(getPortalSettings().publicUrl).toBe('https://www.nubimio.test');
    expect(brandName()).toBe('Nubimio');
  });

  it('sin SMTP no lanza: devuelve el error', async () => {
    expect(canSendMail()).toBe(false);
    const r = await sendBrandMail({ to: 'ana@cliente.test', subject: 'Asunto\r\nBcc: otro@malo.test', heading: 'Hola', paragraphs: ['Texto'] });
    expect(r.ok).toBe(false);
  });
});
