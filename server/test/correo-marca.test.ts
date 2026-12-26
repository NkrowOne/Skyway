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
  montarBrandMail,
  renderBrandMail,
  saveBrandLogo,
  separarDestacados,
  savePortalSettings,
  validarLogo,
} from '../src/brandmail';
import { getBillingProfile } from '../src/company';
import { closeDb, initDb, setSetting } from '../src/db';
import { CID_CABECERA } from '../src/bandacorreo';
import { LOGO_POR_DEFECTO_PNG } from '../src/logomarca';
import { construirMime } from '../src/mailer';
import { pasosParaAceptar } from '../src/trasladoentrada';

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

  it('pasos con dibujo y enlace: opacos, solo donde caben imágenes y sin pasar de las cinco que admite Mailway', () => {
    const correo = { ...msg, to: 'ana@cliente.test', subject: 'Acepta', details: [], pasos: pasosParaAceptar('IONOS') };
    const { html, htmlSinImagenes, text, imagenes } = montarBrandMail(correo);
    expect(imagenes).toHaveLength(5);
    expect(new Set(imagenes.map((i) => i.cid)).size).toBe(5);
    for (const i of imagenes) expect(html).toContain(`src="cid:${i.cid}"`);
    for (const { dibujo } of correo.pasos) {
      expect(medidasPng(dibujo!.imagen.content)).toEqual({ width: dibujo!.ancho * 2, height: dibujo!.alto * 2 });
      expect(dibujo!.imagen.content.length).toBeLessThan(20_000);
      // Con paleta y sin transparencia: en modo oscuro se ve igual.
      expect(dibujo!.imagen.content.includes('tRNS')).toBe(false);
    }
    expect(htmlSinImagenes).not.toMatch(/<img\b/i);
    for (const h of [html, htmlSinImagenes]) expect(h).toMatch(/<a href="https:\/\/www\.nic\.es\/[^"]+"[^>]*>Crear la contraseña<\/a>/);
    expect(text).toMatch(/2\. Crea tu contraseña.*\n   Crear la contraseña: https:\/\/www\.nic\.es\/.*\n3\. /);
  });

  it('logotipo por cid, etiqueta, preencabezado, negrita, móvil y modo oscuro', () => {
    savePortalSettings({ publicUrl: 'https://www.marca.test', supportEmail: 'hola@marca.test', activity: 'Webs y correo' });
    const { html, htmlSinLogo, text } = renderBrandMail(msg, contextoMarca());
    expect(html).toContain(`src="cid:${CID_CABECERA}"`);
    expect(html).toContain('width="600" height="176" alt="Nubimio · Presupuesto"');
    expect(html).not.toMatch(/<img[^>]+src="https?:/i);
    expect(htmlSinLogo).not.toMatch(/<img\b/i);
    expect(htmlSinLogo).toContain('Nubimio</span>');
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

  it('el botón va detrás de la frase que lo explica, no al final', () => {
    const orden = (html: string, textos: string[]) => {
      const donde = textos.map((t) => html.indexOf(t));
      expect(donde).not.toContain(-1);
      expect(donde).toEqual([...donde].sort((a, b) => a - b));
    };
    const { html, text } = renderBrandMail({ ...msg, paragraphs: ['Hola, Laura:', 'Primera frase.', 'Segunda frase.'], details: [{ label: 'Concepto', value: 'Web' }] }, 'Marca');
    orden(html, ['Hola, Laura:', 'Primera frase.', '>Revisar y aceptar el presupuesto</a>', 'Segunda frase.', '>Concepto</td>']);
    // En texto no hay botón que buscar: la dirección va al final, como siempre.
    orden(text, ['Primera frase.', 'Segunda frase.', 'Concepto: Web', 'Revisar y aceptar el presupuesto: https://']);
    // Una frase que anuncia una lista no se separa de ella.
    orden(renderBrandMail({ ...msg, paragraphs: ['Han llegado estas solicitudes:', '· Una', '· Otra', 'Fin.'] }, 'Marca').html, ['· Una', '· Otra', '>Revisar y aceptar', 'Fin.']);
  });

  it('un buzón o un dominio largo se parte en el título, los párrafos y la nota: no ensancha la tarjeta en un móvil', () => {
    const { html } = renderBrandMail({ ...msg, paragraphs: ['Tu buzón **administracion.general@asesoria-fernandez-villaverde.es** está activo.'], footnote: 'Nota' }, 'Marca');
    for (const etiqueta of ['<h1 ', '<p class="txt" style="margin:0 0 16px', '<p class="sub" style="margin:18px']) {
      const i = html.indexOf(etiqueta);
      expect(i).toBeGreaterThan(-1);
      expect(html.slice(i, html.indexOf('>', i))).toContain('word-break:break-word;');
    }
  });

  it('en un móvil, la etiqueta va encima si algún dato no cabe a su lado: un buzón, un dominio o un IBAN', () => {
    const tabla = (value: string) => renderBrandMail({ ...msg, details: [{ label: 'Concepto', value: 'Web' }, { label: 'Dato', value }] }, 'Marca').html;
    for (const largo of ['laura@clinica.es', 'clinica-ejemplo.es', 'ES00 0000 0000 0000 0000 0000']) expect(tabla(largo)).toContain('class="apila"');
    for (const corto of ['Talleres Ruiz S.L.', '1.284', '15 de diciembre de 2026']) expect(tabla(corto)).not.toContain('class="apila"');
    expect(tabla('Web')).toContain('@media (max-width:480px){.apila,');
  });

  it('el botón no es tinta ni blanco: los modos oscuros que no leen los estilos lo dejarían del color del fondo', () => {
    const { html } = renderBrandMail(msg, contextoMarca());
    const color = /class="btn"[^>]*><tr><td align="center" bgcolor="(#[0-9a-f]{6})"/.exec(html)![1]!;
    const luz = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contraste = (a: string, b: string) => (Math.max(luz(a), luz(b)) + 0.05) / (Math.min(luz(a), luz(b)) + 0.05);
    expect(contraste(color, '#ffffff')).toBeGreaterThan(4.5);
    // El fondo de Gmail y el nuestro en modo oscuro.
    for (const fondo of ['#202124', '#161b28']) expect(contraste(color, fondo)).toBeGreaterThan(3);
    // Y el modo oscuro no lo cambia.
    expect(html).not.toContain('.btn td{');
  });

  it('una elección: cada opción con su botón y la acción general como enlace', () => {
    const { html, text } = renderBrandMail(
      {
        ...msg,
        choices: [
          { label: '1. uno.es', url: 'https://marca.test/dominio/a?elegir=uno.es', boton: 'Elegir' },
          { label: '2. dos.com', url: 'https://marca.test/dominio/a?elegir=dos.com', detalle: '+5,00 € + IVA', boton: 'Elegir' },
        ],
        action: { label: 'Gestionar dominio', url: 'https://marca.test/dominio/a' },
      },
      'Marca',
    );
    expect(html.match(/bgcolor="#007e9c"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Elegir dos.com"');
    expect(html).toContain('+5,00&nbsp;€ + IVA');
    expect(html).toMatch(/font-weight:600;">Gestionar dominio<\/a><\/p>/);
    expect(text).toContain('2. dos.com (+5,00 € + IVA): https://marca.test/dominio/a?elegir=dos.com');
  });

  it('en la respuesta de una persona, la dirección de un presupuesto nuestro sola en su línea es el botón', () => {
    const url = 'https://www.marca.test/presupuesto/abc';
    const respuesta = (p: string) => renderBrandMail({ heading: 'Re: Web', paragraphs: ['Hola, Laura:', p], respuesta: true, sinFirma: true }, contextoMarca());
    const con = respuesta(`Aquí tienes el presupuesto:\n${url}\nGracias.`);
    expect(con.html).toMatch(/presupuesto:<\/p><table[^>]*class="btn"/);
    expect(con.html).toContain(`<a href="${url}" style="display:inline-block;`);
    expect(con.html).toContain('>Gracias.</p>');
    expect(con.text).toContain(url);
    // Dentro de una frase, o de otra web, sigue siendo un enlace.
    for (const p of [`Está en ${url} desde ayer.`, 'https://otra.test/presupuesto/abc']) expect(respuesta(p).html).not.toContain('class="btn"');
  });

  it('aviso interno: su pie y su etiqueta', () => {
    const { html, text } = renderBrandMail({ heading: 'Presupuesto aceptado', paragraphs: ['Revisa el borrador.'], internal: true }, contextoMarca());
    expect(html).toContain('Aviso interno de Skyway para la administración. No se envía a clientes.');
    expect(html).toContain('alt="Nubimio · Aviso interno"');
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

describe('pasos numerados', () => {
  const conPasos = { ...msg, paragraphs: ['Hola:', 'Solo falta que lo aceptes.', 'Después.'], pasos: ['Abre el correo de **otra@empresa.test**.', 'Pulsa «Acepte» <b>'], details: [{ label: 'Fecha límite', value: '5 de enero de 2027' }, { label: 'Cuota anual', value: '12,00 €' }], action: { label: 'Ver el estado', url: 'https://uno.test/' } };

  it('van tras la frase y la fecha, antes del botón, y escapados', () => {
    const { html } = renderBrandMail(conPasos, 'Marca');
    const orden = ['Solo falta que lo aceptes.', '5 de enero de&nbsp;2027', '<strong>otra@empresa.test</strong>', '&lt;b&gt;', 'Ver el estado', 'Después.', '12,00&nbsp;€'].map((t) => html.indexOf(t));
    expect(orden).toEqual([...orden].sort((a, b) => a - b));
    expect(orden[0]).toBeGreaterThan(0);
  });

  it('en el texto plano llevan su número y el mismo orden', () => {
    expect(renderBrandMail(conPasos, 'Marca').text).toContain('Solo falta que lo aceptes.\n\nFecha límite: 5 de enero de 2027\n\n1. Abre el correo de otra@empresa.test.\n2. Pulsa «Acepte» <b>\n\nDespués.\n\nCuota anual: 12,00 €\n\nVer el estado: https://uno.test/');
  });
});

describe('lo destacado del resumen', () => {
  const datos = (...d: [string, string][]) => d.map(([label, value]) => ({ label, value }));
  const nombres = (...d: [string, string][]) => separarDestacados(datos(...d)).destacados.map((x) => x.label);

  it('el importe con su fecha, con impuestos antes que sin ellos', () => {
    expect(nombres(['Factura', 'FAC-1'], ['Importe', '10,00 €'], ['Vencimiento', '1 de enero de 2027'])).toEqual(['Importe', 'Vencimiento']);
    expect(nombres(['Importe', '51,00 € + IVA'], ['Importe con IVA', '61,71 €'], ['Fecha de renovación', '20 de enero de 2027'])).toEqual(['Importe con IVA', 'Fecha de renovación']);
    expect(nombres(['Vencimiento', '1 de enero de 2027'], ['Importe pendiente', '10,00 €'], ['Suspensión prevista', '15 de enero de 2027'])).toEqual(['Importe pendiente', 'Suspensión prevista']);
  });

  it('los precios de un presupuesto, todos o ninguno', () => {
    expect(nombres(['Pago único', '1,00 €'], ['Cuota anual', '2,00 €'])).toEqual(['Pago único', 'Cuota anual']);
    expect(nombres(['Pago único', '1,00 €'], ['Cuota mensual', '3,00 €'], ['Cuota anual', '2,00 €'])).toEqual([]);
  });

  it('un código, y nada si no hay qué destacar; lo destacado no se repite debajo', () => {
    expect(nombres(['Dominio', 'uno.es'], ['Código', 'Xy7#kP2q'])).toEqual(['Código']);
    expect(nombres(['Cuenta', 'Clínica'])).toEqual([]);
    expect(nombres(['Cuota anual', '12,00 €'], ['Fecha límite', '5 de enero de 2027'])).toEqual(['Fecha límite']);
    expect(nombres(['Factura', 'FAC-1'], ['Vencimiento', '1 de enero de 2027'])).toEqual([]);
    expect(nombres(['Importe', 'x'.repeat(61)])).toEqual([]);
    const { html } = renderBrandMail({ ...msg, details: datos(['Concepto', 'Web'], ['Pago único', '145,20 € (impuestos incluidos)'], ['Cuota anual', '47,19 € al año (impuestos incluidos)']) }, 'Marca');
    expect(html.split('145,20&nbsp;€')).toHaveLength(2);
    expect(html).toContain('>impuestos incluidos</span>');
    expect(html).toContain('>al año (impuestos incluidos)</span>');
    // Una cifra larga se encoge: dos juntas no caben en un móvil pequeño.
    expect(html).not.toContain('larga"');
    expect(renderBrandMail({ ...msg, details: datos(['Pago único', '1.234,56 €']) }, 'Marca').html).toContain('class="val cifra larga"');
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
  it('el de Nubimio por defecto es un PNG de 528×112', () => {
    expect(medidasPng(LOGO_POR_DEFECTO_PNG)).toEqual({ width: 528, height: 112 });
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
        html: `<img src="cid:${CID_CABECERA}">`,
        attachments: [
          { filename: 'logo.png', contentType: 'image/png', content: png(264, 56), contentId: CID_CABECERA },
          { filename: 'f.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') },
        ],
      },
    );
    expect(mime).toContain('multipart/related');
    expect(mime).toContain(`Content-ID: <${CID_CABECERA}>`);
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
