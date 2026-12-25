/**
 * Plantilla de los correos de marca: logotipo incrustado (nunca remoto), pie
 * de los ajustes sin el titular ni su NIF, aviso interno, móvil y modo oscuro,
 * el logotipo que se sube y el MIME con la imagen en línea.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import {
  brandLogo,
  brandName,
  contextoMarca,
  fechaCorreo,
  saludoCorreo,
  hasCustomBrandLogo,
  medidasPng,
  renderBrandMail,
  saveBrandLogo,
  savePortalSettings,
  validarLogo,
} from '../src/brandmail';
import { getBillingProfile } from '../src/company';
import { closeDb, initDb, setSetting } from '../src/db';
import { CID_LOGO } from '../src/bandacorreo';
import { LOGO_POR_DEFECTO_PNG } from '../src/logomarca';
import { construirMime } from '../src/mailer';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let cookie = '';

/** PNG mínimo con su cabecera IHDR (lo único que se mira). */
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  cookie = String(setup.headers['set-cookie']).split(';')[0];
  setSetting(
    'billingProfile',
    JSON.stringify({ ...getBillingProfile(), companyName: 'Ana Ejemplo Titular', taxId: '00000000T', address: 'Calle Oficina 1, 28001 Madrid', email: 'hola@marca.test' }),
  );
});

afterAll(async () => {
  await app.close();
  closeDb();
});

const msg = {
  heading: 'Tu presupuesto PRE-2026-0001',
  paragraphs: ['Le enviamos el presupuesto de **web y correo profesional**.'],
  details: [{ label: 'Total', value: '145,20 €' }],
  action: { label: 'Revisar y aceptar el presupuesto', url: 'https://marca.test/presupuesto/abc' },
  label: 'Presupuesto',
  preheader: 'Tu presupuesto de web y correo profesional',
};

describe('marca', () => {
  it('nunca usa la razón social: la marca, el nombre comercial o «Nubimio»', () => {
    expect(brandName()).toBe('Nubimio');
    setSetting('billingProfile', JSON.stringify({ ...getBillingProfile(), tradeName: 'Marca Ejemplo' }));
    expect(brandName()).toBe('Marca Ejemplo');
    savePortalSettings({ brandName: 'Nubimio' });
    expect(brandName()).toBe('Nubimio');
  });
});

describe('renderBrandMail', () => {
  it('un correo que no admite respuestas lo avisa al pie, sin perder su nota', () => {
    const correo = renderBrandMail({ ...msg, footnote: 'Nota propia.', noReply: true }, contextoMarca());
    expect(correo.text).toContain('Nota propia.');
    expect(correo.text).toContain('no admite respuestas. Por favor, no respondas a este correo.');
    expect(correo.html).toContain('no admite respuestas');
    expect(renderBrandMail(msg, contextoMarca()).text).not.toContain('no admite respuestas');
  });

  it('despedida del equipo, una sola vez y al final del cuerpo; ni en avisos internos ni en códigos', () => {
    const { html, htmlSinLogo, text } = renderBrandMail({ ...msg, footnote: 'Nota propia.', noReply: true }, contextoMarca());
    for (const h of [html, htmlSinLogo]) expect(h.split('Un saludo,<br>El equipo de Nubimio')).toHaveLength(2);
    expect(text).toContain('Nota propia.\n\nUn saludo,\nEl equipo de Nubimio\n\nEste mensaje se ha enviado desde una dirección que no admite respuestas.');
    for (const extra of [{ internal: true }, { sinFirma: true }]) {
      const c = renderBrandMail({ ...msg, ...extra }, contextoMarca());
      expect(c.html + c.text).not.toContain('El equipo de');
    }
  });

  it('logotipo por cid, etiqueta, preencabezado, negrita, móvil y modo oscuro', () => {
    savePortalSettings({ publicUrl: 'https://www.marca.test', supportEmail: 'hola@marca.test', activity: 'Webs y correo' });
    const { html, htmlSinLogo, text } = renderBrandMail(msg, contextoMarca());
    expect(html).toContain(`src="cid:${CID_LOGO}"`);
    expect(html).toContain('width="132" height="80" alt="Nubimio"');
    expect(html).not.toMatch(/<img[^>]+src="https?:/i);
    expect(htmlSinLogo).not.toMatch(/<img\b/i);
    expect(htmlSinLogo).toContain('Nubimio</span>');
    expect(html).toContain('alt="Presupuesto"');
    expect(htmlSinLogo).toContain('>Presupuesto</td>');
    expect(html).toContain('display:none');
    expect(html).toContain('Tu presupuesto de web y correo profesional');
    expect(html).toContain('<strong>web y correo profesional</strong>');
    expect(html).toContain('<span style="white-space:nowrap;">PRE-2026-0001</span>');
    expect(html).toContain('145,20&nbsp;€');
    expect(html).toContain('prefers-color-scheme:dark');
    expect(html).toContain('max-width:620px');
    expect(html).toContain('name="color-scheme" content="light dark"');
    expect(text).toContain('web y correo profesional');
    expect(text).not.toContain('**');
  });

  it('pie del cliente: de los ajustes, con aviso legal y privacidad, y sin titular ni NIF', () => {
    const { html, text } = renderBrandMail(msg, { ...contextoMarca(), whatsapp: '+34 600 000 000' });
    for (const salida of [html, text]) {
      expect(salida).toContain('Calle Oficina 1, 28001 Madrid');
      expect(salida).toContain('marca.test');
      expect(salida).toContain('hola@marca.test');
      expect(salida).toContain('WhatsApp +34 600 000 000');
      expect(salida).toContain('Webs y correo');
      expect(salida).toContain('https://www.marca.test/aviso-legal');
      expect(salida).toContain('https://www.marca.test/privacidad');
      expect(salida).not.toContain('Ana Ejemplo Titular');
      expect(salida).not.toContain('00000000T');
    }
  });

  it('el pie solo enseña lo que existe: sin WhatsApp ni dirección, ni etiqueta ni separador suelto', () => {
    const { html, text } = renderBrandMail(msg, { ...contextoMarca(), whatsapp: '', address: '', activity: '' });
    expect(html).not.toContain('WhatsApp');
    expect(text).not.toContain('WhatsApp');
    expect(html).not.toMatch(/· ?<br>|<br> ?·|· ·/);
    expect(text).not.toMatch(/· *\n|\n *·/);
  });

  it('marca blanca sin logotipo: su nombre sin el cursor cian de Nubimio', () => {
    const ajena = renderBrandMail(msg, 'Acme Hosting').html;
    expect(ajena).toContain('Acme Hosting</span>');
    expect(ajena).not.toContain('#0bb5d8;">_');
    expect(renderBrandMail(msg, 'Nubimio').html).toContain('#0bb5d8;">_');
  });

  it('el IBAN del resumen se puede partir entre grupos: sin cortes, el correo sería más ancho que un móvil', () => {
    const { html } = renderBrandMail({ ...msg, details: [{ label: 'IBAN', value: 'ES00 0000 0000 0000 0000 0000' }] }, 'Marca');
    expect(html).toContain('word-break:break-word;">ES00 0000 0000 0000 0000 0000</td>');
  });

  it('aviso interno: su pie y su etiqueta', () => {
    const { html, text } = renderBrandMail({ heading: 'Presupuesto aceptado', paragraphs: ['Revisa el borrador.'], internal: true }, contextoMarca());
    expect(html).toContain('Aviso interno de Skyway para la administración. No se envía a clientes.');
    expect(html).toContain('alt="Aviso interno"');
    expect(html).not.toContain('logo-pie');
    expect(html).not.toContain('Calle Oficina 1');
    expect(text).toContain('No se envía a clientes');
  });

  it('la dirección del botón en texto solo con showUrl', () => {
    expect(renderBrandMail(msg, 'Marca').html).not.toContain('Si el botón no funciona');
    expect(renderBrandMail({ ...msg, showUrl: true }, 'Marca').html).toContain('Si el botón no funciona, copia esta dirección');
  });

  it('un dato vacío del resumen no sale', () => {
    const { html } = renderBrandMail({ ...msg, details: [{ label: 'Vacío', value: '  ' }, { label: 'Total', value: '1 €' }] }, 'Marca');
    expect(html).not.toContain('Vacío');
  });
});

describe('fecha y saludo', () => {
  it('fecha larga en hora de Madrid y saludo con o sin nombre', () => {
    expect(fechaCorreo(Date.UTC(2026, 11, 31, 12))).toBe('31 de diciembre de 2026');
    expect(fechaCorreo('2026-12-31T23:30:00Z')).toBe('1 de enero de 2027');
    expect(fechaCorreo('no')).toBe('');
    expect(saludoCorreo('Laura')).toBe('Hola, Laura:');
    expect(saludoCorreo('  ')).toBe('Hola:');
  });
});

describe('logotipo', () => {
  it('el de Nubimio por defecto es un PNG de 264×56', () => {
    expect(medidasPng(LOGO_POR_DEFECTO_PNG)).toEqual({ width: 264, height: 56 });
    expect(brandLogo().equals(LOGO_POR_DEFECTO_PNG)).toBe(true);
  });

  it('solo PNG y con tope de tamaño', () => {
    expect(validarLogo(Buffer.from('<svg/>'))).toMatch(/PNG/);
    expect(validarLogo(Buffer.alloc(300 * 1024))).toMatch(/KB/);
    expect(validarLogo(png(264, 56))).toBeNull();
  });

  it('un PNG que no se puede leer va suelto, con 40 px de alto como mucho', () => {
    saveBrandLogo(png(100, 100));
    const { html } = renderBrandMail(msg, contextoMarca());
    expect(html).toContain('width="40" height="40"');
    saveBrandLogo(null);
    expect(hasCustomBrandLogo()).toBe(false);
  });

  it('subirlo y quitarlo exige sesión; un fichero que no es PNG se rechaza', async () => {
    const headers = { cookie, ...SAME_ORIGIN, 'content-type': 'application/json' };
    const malo = await app.inject({ method: 'PUT', url: '/api/portal-admin/logo', headers, payload: JSON.stringify({ png: Buffer.from('GIF89a').toString('base64') }) });
    expect(malo.statusCode).toBe(400);
    expect(malo.json().code).toBe('invalid_logo');
    const bueno = await app.inject({ method: 'PUT', url: '/api/portal-admin/logo', headers, payload: JSON.stringify({ png: png(264, 56).toString('base64') }) });
    expect(bueno.statusCode, bueno.body).toBe(200);
    expect(bueno.json().customLogo).toBe(true);
    const ver = await app.inject({ method: 'GET', url: '/api/portal-admin/logo', headers: { cookie } });
    expect(ver.headers['content-type']).toBe('image/png');
    const quitar = await app.inject({ method: 'DELETE', url: '/api/portal-admin/logo', headers: { cookie, ...SAME_ORIGIN } });
    expect(quitar.json().customLogo).toBe(false);
    const sinSesion = await app.inject({ method: 'PUT', url: '/api/portal-admin/logo', headers: { ...SAME_ORIGIN, 'content-type': 'application/json' }, payload: '{"png":""}' });
    expect(sinSesion.statusCode).toBe(401);
  });

  it('la actividad del pie se guarda en los ajustes', async () => {
    const headers = { cookie, ...SAME_ORIGIN, 'content-type': 'application/json' };
    const r = await app.inject({ method: 'PUT', url: '/api/portal-admin/settings', headers, payload: JSON.stringify({ activity: 'Webs y correo profesional' }) });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().activity).toBe('Webs y correo profesional');
  });
});

describe('MIME con imagen en línea', () => {
  it('el logotipo va en un multipart/related con Content-ID e inline; un PDF sigue de adjunto', () => {
    const mime = construirMime(
      { host: 'smtp.test', port: 587, secure: false, user: '', pass: '', from: 'hola@marca.test', fromName: 'Marca' } as never,
      {
        to: 'ana@cliente.test',
        subject: 'Hola',
        text: 'Texto',
        html: `<img src="cid:${CID_LOGO}">`,
        attachments: [
          { filename: 'logo.png', contentType: 'image/png', content: png(264, 56), contentId: CID_LOGO },
          { filename: 'f.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') },
        ],
      },
    );
    expect(mime).toContain('multipart/related');
    expect(mime).toContain(`Content-ID: <${CID_LOGO}>`);
    expect(mime).toContain('Content-Disposition: inline; filename="logo.png"');
    expect(mime).toContain('Content-Disposition: attachment; filename="f.pdf"');
  });
});

describe('resumen del correo', () => {
  it('agrupa el IBAN en la versión visual y abre las direcciones sin «https://»', () => {
    const r = renderBrandMail(
      { heading: 'x', paragraphs: ['a'], details: [{ label: 'IBAN', value: 'ES7620770024003102575766' }, { label: 'Condiciones', value: 'Versión 1 · https://nubimio.com/legal/condiciones-dominios.' }] },
      'Nubimio',
    );
    expect(r.html).toContain('ES76 2077 0024 0031 0257 5766');
    expect(r.html).toContain('>nubimio.com/legal/condiciones-dominios</a>.');
    expect(r.text).toContain('https://nubimio.com/legal/condiciones-dominios');
  });
});
