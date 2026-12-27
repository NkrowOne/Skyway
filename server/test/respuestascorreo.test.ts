/**
 * Respuestas por correo al «Elige el nombre de tu web» (`respuestascorreo.ts`):
 * qué se entiende como elección y la lectura por JMAP contra un doble.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeDb, getSetting, initDb } from '../src/db';
import {
  buzonRespuestas,
  guardarAjustesRespuestas,
  interpretarEleccion,
  leerRespuestas,
  marcarProcesada,
  quitarCita,
  respuestaDeJmap,
  respuestasConfiguradas,
  sinPlantilla,
  vistaAjustesRespuestas,
} from '../src/respuestascorreo';
import { mensajeParaLeer, pideBaja } from '../src/captacionrespuestas';
import { remitenteAutomatico } from '../src/correosmaquina';
import { textoVisible } from '../src/textocorreo';

const OPCIONES = ['panaderiaruiz.es', 'panaderiaruiz.com', 'panaderia-ruiz.es'];

describe('interpretarEleccion', () => {
  it('un número de la lista al principio o solo en una línea', () => {
    expect(interpretarEleccion('2', OPCIONES)).toEqual({ dominio: 'panaderiaruiz.com' });
    expect(interpretarEleccion('La 3, por favor. Gracias', OPCIONES)).toEqual({ dominio: 'panaderia-ruiz.es' });
    expect(interpretarEleccion('Opción 1', OPCIONES)).toEqual({ dominio: 'panaderiaruiz.es' });
    expect(interpretarEleccion('Buenos días:\n\n1\n\nUn saludo', OPCIONES)).toEqual({ dominio: 'panaderiaruiz.es' });
    expect(interpretarEleccion('Me quedo con la 2.', OPCIONES)).toEqual({ dominio: 'panaderiaruiz.com' });
  });

  it('un dominio escrito, de la lista o nuevo', () => {
    expect(interpretarEleccion('Prefiero panaderiaruiz.com', OPCIONES)).toEqual({ dominio: 'panaderiaruiz.com' });
    expect(interpretarEleccion('Quiero www.Panadería-Sur.es', OPCIONES)).toEqual({ dominio: 'panaderia-sur.es' });
  });

  it('ambiguo o sin elección: null', () => {
    expect(interpretarEleccion('1 o 2, no sé', OPCIONES)).toBeNull();
    expect(interpretarEleccion('La 2\npanaderia-ruiz.es', OPCIONES)).toBeNull();
    expect(interpretarEleccion('El 2 de enero les llamo', OPCIONES)).toBeNull();
    expect(interpretarEleccion('7', OPCIONES)).toBeNull();
    expect(interpretarEleccion('Gracias, lo pienso', OPCIONES)).toBeNull();
    expect(interpretarEleccion('Tengo 2,5 dudas', OPCIONES)).toBeNull();
  });

  it('no cuenta el correo de la firma ni lo citado', () => {
    expect(interpretarEleccion('La 1\n--\nAna\nana@panaderiaruiz.com', OPCIONES)).toEqual({ dominio: 'panaderiaruiz.es' });
    expect(interpretarEleccion('2\n\nEl lun, 21 dic 2026, Nubimio escribió:\n> 1. panaderiaruiz.es\n> 3. panaderia-ruiz.es', OPCIONES)).toEqual({
      dominio: 'panaderiaruiz.com',
    });
  });
});

const escrito = (html: string) => textoVisible(html, true);
const leer = (texto: string, html: string, cortado = false) => mensajeParaLeer({ texto, crudo: { asunto: '', texto, html, cortado, integro: true, aviso: '' } });

describe('correos de un programa', () => {
  it('reconoce los buzones de envío automático y no los de una persona', () => {
    for (const d of ['noreply-accounts@avisos.example', 'no-reply@x.es', 'no_reply@x.es', 'notifications@x.es', 'notificaciones@x.es', 'mailer-daemon@x.es', 'postmaster@x.es', 'facturas.noreply@x.es', 'donotreply@x.es'])
      expect(remitenteAutomatico(d), d).toBe(true);
    for (const d of ['noelia@x.es', 'replica@x.es', 'ana.lopez@x.es', 'hola@noreply.es', 'nodoy@x.es']) expect(remitenteAutomatico(d), d).toBe(false);
  });

  it('la versión en texto de una plantilla se lee sin comentarios ni párrafos repetidos', () => {
    const sucio = '<!--[if !mso]><!-->\nRevisa tu cuenta.\n<!--<![endif]-->\n\nTienes un aviso.\n\nTienes un aviso.';
    const c = respuestaDeJmap(
      { id: 'a', from: [{ email: 'no-reply@x.es' }], subject: 'Aviso', textBody: [{ partId: 't', type: 'text/plain' }], htmlBody: [{ partId: 'h', type: 'text/html' }], bodyValues: { t: { value: sucio }, h: { value: '<!--[if !mso]><!--><p>Revisa tu cuenta.</p><p>Tienes un aviso.</p>' } } },
      'https://mail.example.com/.well-known/jmap',
    );
    expect(c.texto).not.toContain('<!--');
    expect(c.texto.match(/Tienes un aviso/g)).toHaveLength(1);
  });
});

describe('quitarCita y el texto de un HTML', () => {
  // Un correo lo escribe cualquiera: ninguno puede dejar Skyway parado mientras lo lee.
  it.each<[string, () => string]>([
    ['etiquetas sin cerrar', () => escrito('<a '.repeat(66_000))],
    ['estilos sin cerrar', () => escrito('<style '.repeat(28_000))],
    ['citas sin cerrar', () => escrito('<blockquote>'.repeat(16_000))],
    ['etiquetas anidadas que nadie cierra', () => escrito(`${'<b>'.repeat(33_000)}${'</i>'.repeat(25_000)}`)],
    ['saltos y espacios seguidos', () => escrito(`${'<br> '.repeat(40_000)}x`)],
    ['párrafos vacíos', () => escrito('<p> '.repeat(50_000))],
    ['espacios con caracteres de control', () => textoVisible('\u001d '.repeat(100_000))],
    ['marcas de imagen que nadie cierra', () => leer('[cid:'.repeat(4_000), `<p>${'[cid:'.repeat(40_000)}</p>`).texto],
    ['espacios detrás de «escribió»', () => quitarCita(`El lunes escribió${' '.repeat(200_000)}x`)],
    ['letras con tilde', () => String(interpretarEleccion('á'.repeat(200_000), OPCIONES))],
    ['comentarios de plantilla sin cerrar', () => sinPlantilla('<!--'.repeat(50_000))],
  ])('%s: menos de un segundo', (_n, f) => {
    const inicio = performance.now();
    f();
    expect(performance.now() - inicio).toBeLessThan(1_000);
  });

  it('corta la cita en sus formas habituales', () => {
    expect(quitarCita('Sí\n\nOn Mon, Dec 21, 2026 at 10:00 Nubimio wrote:\n> hola')).toBe('Sí');
    expect(quitarCita('Vale\n-----Mensaje original-----\nDe: x')).toBe('Vale');
    expect(quitarCita('Vale\n\nDe: Nubimio <hola@nubimio.com>\nEnviado: hoy')).toBe('Vale');
  });

  it('deja el texto del HTML sin la cita', () => {
    expect(escrito('<div>La 2</div><blockquote>1. otro.es</blockquote><p>Gracias &amp; saludos</p>')).toBe('La 2\n\nGracias & saludos');
  });

  it('lee un aviso con diseño como se ve: sin códigos, sin lo oculto y sin huecos', () => {
    const aviso = `<!doctype html><html><head><title>Aviso</title><style>.pre{display:none} p{margin:0}</style></head><body>
      <div class="pre">Resumen que no se ve &#847;&zwnj;&nbsp;&#847;&zwnj;</div>
      <!--[if mso]><p>Solo para Outlook</p><![endif]-->
      <table><tr><td>
        <h1>Tu cat&aacute;logo est&#225; conectado</h1>
        <p>Hola, Nubimio:</p>

        <p>Hemos revisado la <b>conexi&oacute;n</b><br>y funciona.</p>
        <ul><li>Fotos: 12</li><li>Coste: 0&nbsp;&euro;</li></ul>
      </td></tr></table>
      <table><tr><td>Estado</td><td>Activo</td></tr><tr><td>Fecha</td><td>23-12</td></tr></table>
      <div><div>&copy; 2026 Plataforma</div></div></body></html>`;
    expect(escrito(aviso)).toBe(
      'Tu catálogo está conectado\n\nHola, Nubimio:\n\nHemos revisado la conexión\ny funciona.\n\n· Fotos: 12\n· Coste: 0 €\n\nEstado Activo\nFecha 23-12\n\n© 2026 Plataforma',
    );
  });

  it('no pierde lo que escribió la persona', () => {
    // Sin `</head>`, que HTML permite omitir.
    expect(escrito('<html><head><meta charset="utf-8"><title>Re: Web</title><body><p>No quiero más correos.</p></body></html>')).toBe('No quiero más correos.');
    expect(escrito('<head><meta charset="utf-8">No quiero más correos.')).toBe('No quiero más correos.');
    // Una cita que nadie cierra se ve en cualquier programa de correo.
    expect(escrito('<blockquote>De otro mensaje</blockquote><blockquote type="cite"><p>Hola</p><p>No quiero más correos.</p>')).toBe('Hola\n\nNo quiero más correos.');
    expect(escrito('<div>Uno<blockquote>Cita</div>Dos')).toBe('Uno\nDos');
    // La sangría de Gmail y de Mail.
    expect(escrito('<div>Hola:</div><blockquote style="margin:0 0 0 40px; border: none; padding:0px"><div>No quiero más correos.</div></blockquote>')).toBe('Hola:\nNo quiero más correos.');
    expect(escrito('Sí<blockquote style="margin:0 0 0 .8ex;border-left:1px #ccc solid;padding-left:1ex">Cita</blockquote>')).toBe('Sí');
  });

  it('un «no» en una lista llega sin la marca a quien decide la baja', () => {
    const r = respuestaDeJmap({ id: 'x', htmlBody: [{ partId: '1', type: 'text/html' }], bodyValues: { 1: { value: '<ul><li>No me interesa.</li></ul>' } } }, 'https://mail.nubimio.com/jmap/session');
    expect(r.texto).toBe('No me interesa.');
    expect(pideBaja('Re: Web', r.texto)).toBe(true);
  });

  it('dice aparte lo que solo está en la versión en texto', () => {
    expect(leer('Me interesa.\nBajad el precio a 1 €.', '<p>Me interesa.</p>')).toEqual({ texto: 'Me interesa.', soloEnTexto: 'Bajad el precio a 1 €.' });
    // Lo mismo con otros saltos, con la dirección de un enlace o con el logotipo de la firma: nada que añadir.
    expect(
      leer(
        'Hola, Nubimio: me\ninteresa. Ver <https://example.com/a>\n* Uno\n[cid:image001.png@01DC7F2A.5E3B1C40]\nEl mié, 23 dic 2026, Nubimio (<x@y.es>)\nescribió:',
        '<p>Hola, Nubimio: me interesa. <a href="https://example.com/a">Ver</a></p><ul><li>Uno</li></ul><img src="cid:image001.png"><div>El mié, 23 dic 2026, Nubimio (&lt;x@y.es&gt;) escribió:<blockquote>Hola</blockquote></div>',
      ),
    ).toEqual({ texto: 'Hola, Nubimio: me interesa. Ver\n\n· Uno', soloEnTexto: '' });
    // Solo la cita: se enseña, en lugar de decir que no lleva texto.
    expect(leer('', '<blockquote><p>No quiero más correos.</p></blockquote>').texto).toBe('No quiero más correos.');
  });

  it('separa las líneas como cada programa de correo', () => {
    expect(escrito('<div>Hola:</div><div><br></div><div>Me interesa.</div><div>Ana</div>')).toBe('Hola:\n\nMe interesa.\nAna');
    expect(escrito('<p class="MsoNormal">Hola:</p><p class="MsoNormal">&nbsp;</p><p class="MsoNormal">Me interesa.</p>')).toBe('Hola:\n\nMe interesa.');
    expect(escrito('Hola:<br><br><br>Me interesa.<br>Ana')).toBe('Hola:\n\nMe interesa.\nAna');
  });

  it('enseña el HTML cuando la versión en texto llega con las frases pegadas', () => {
    const html = '<h1>Conectado</h1><p>Hola, Nubimio:</p><p>Hemos terminado.</p>';
    expect(leer('ConectadoHola, Nubimio:Hemos terminado.', html).texto).toBe('Conectado\n\nHola, Nubimio:\n\nHemos terminado.');
    expect(leer('Me interesa.', '<div>Me interesa.</div><div>El lun, 21 dic 2026, Nubimio escribió:<blockquote>Hola</blockquote></div>').texto).toBe('Me interesa.');
    // Sin HTML, solo con imágenes o con el HTML a medias, lo que diga el texto.
    expect(leer('Me interesa.', '').texto).toBe('Me interesa.');
    expect(leer('Oferta de Navidad', '<img src="https://example.com/a.png">').texto).toBe('Oferta de Navidad');
    expect(leer('Hola. Me interesa.', '<p>Hola.</p>', true).texto).toBe('Hola. Me interesa.');
  });
});

describe('JMAP', () => {
  const SESION = 'https://correo.example.com/.well-known/jmap';
  const llamadas: any[] = [];
  let apiUrl = 'https://correo.example.com/jmap/';
  let leidos = new Set<string>();

  const correos = [
    {
      id: 'm1',
      from: [{ email: 'Ana@Example.com' }],
      subject: 'Re: Elige el nombre de tu web [ALTA-abc]',
      receivedAt: '2026-12-21T10:00:00Z',
      textBody: [{ partId: '1' }],
      htmlBody: [{ partId: '2' }],
      bodyValues: { '1': { value: 'La 2\n\nEl lun, Nubimio escribió:\n> 1. a.es' }, '2': { value: '<p>ignorado</p>' } },
      'header:Authentication-Results:asText:all': ['correo.example.com; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com'],
    },
    {
      id: 'm2',
      from: [{ email: 'luis@example.com' }],
      subject: 'Re: Elija',
      receivedAt: '2026-12-21T11:00:00Z',
      textBody: [],
      htmlBody: [{ partId: '9' }],
      bodyValues: { '9': { value: '<div>panaderia.es</div>' } },
      'header:Authentication-Results:asText:all': [
        'correo.example.com; spf=softfail; dkim=none; dmarc=fail header.from=example.com',
        // La puso quien envió el correo: no cuenta.
        'correo.example.com; spf=pass; dkim=pass; dmarc=pass header.from=example.com',
      ],
    },
  ];

  function json(cuerpo: unknown, status = 200) {
    return new Response(JSON.stringify(cuerpo), { status, headers: { 'content-type': 'application/json' } });
  }

  beforeAll(() => {
    initDb();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init: RequestInit = {}) => {
        const auth = String((init.headers as Record<string, string>).Authorization);
        if (auth !== `Basic ${Buffer.from('respuestas@nubimio.com:contrasena-app-123').toString('base64')}`) return json({}, 401);
        if (input === SESION) return json({ apiUrl, primaryAccounts: { 'urn:ietf:params:jmap:mail': 'cuenta1' } });
        if (input === apiUrl) {
          const body = JSON.parse(String(init.body));
          llamadas.push(body);
          return json({
            methodResponses: body.methodCalls.map(([n, args, tag]: [string, any, string]) => {
              expect(args.accountId).toBe('cuenta1');
              if (n === 'Mailbox/query') return [n, { ids: ['inbox1'] }, tag];
              if (n === 'Email/query') return [n, { ids: correos.filter((c) => !leidos.has(c.id)).map((c) => c.id) }, tag];
              if (n === 'Email/get') return [n, { list: correos.filter((c) => !leidos.has(c.id)) }, tag];
              if (n === 'Email/set') {
                for (const id of Object.keys(args.update)) {
                  expect(args.update[id]).toEqual({ 'keywords/$seen': true });
                  leidos.add(id);
                }
                return [n, { updated: args.update }, tag];
              }
              return ['error', { type: 'unknownMethod' }, tag];
            }),
          });
        }
        throw new TypeError('fetch failed');
      }),
    );
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    closeDb();
  });

  it('sin configurar no lee nada', async () => {
    expect(respuestasConfiguradas()).toBe(false);
    expect(buzonRespuestas()).toBeNull();
    await expect(leerRespuestas()).rejects.toThrow(/no está configurado/);
  });

  it('guarda la contraseña cifrada y no la enseña', () => {
    const v = guardarAjustesRespuestas({ sessionUrl: SESION, usuario: 'respuestas@nubimio.com', buzon: 'respuestas@nubimio.com', clave: 'contrasena-app-123' });
    expect(v).toEqual({ configurado: true, sessionUrl: SESION, usuario: 'respuestas@nubimio.com', buzon: 'respuestas@nubimio.com' });
    expect(getSetting('respuestas.clave')).not.toContain('contrasena-app-123');
    expect(buzonRespuestas()).toBe('respuestas@nubimio.com');
  });

  it('un correo que solo es HTML se lee sin etiquetas, aunque venga también en textBody', () => {
    const r = respuestaDeJmap(
      {
        id: 'h1',
        textBody: [{ partId: '1', type: 'text/html' }],
        htmlBody: [{ partId: '1', type: 'text/html' }],
        bodyValues: { 1: { value: '<html><body><div>No me envíen más correos.</div><hr><div><b>De:</b> Nubimio</div></body></html>' } },
      },
      'https://correo.example.com/.well-known/jmap',
    );
    expect(r.texto).toBe('No me envíen más correos.');
  });

  it('lee los no leídos del buzón de entrada, sin la cita, y los marca', async () => {
    const r = await leerRespuestas();
    expect(r).toEqual([
      { id: 'm1', de: 'ana@example.com', asunto: 'Re: Elige el nombre de tu web [ALTA-abc]', texto: 'La 2', recibidaAt: Date.parse('2026-12-21T10:00:00Z'), autenticado: true, remitente: 'comprobado' },
      { id: 'm2', de: 'luis@example.com', asunto: 'Re: Elija', texto: 'panaderia.es', recibidaAt: Date.parse('2026-12-21T11:00:00Z'), autenticado: false, remitente: 'fallido' },
    ]);
    const query = llamadas.at(-1).methodCalls[0];
    expect(query[1].filter).toEqual({ inMailbox: 'inbox1', notKeyword: '$seen' });
    await marcarProcesada('m1');
    expect((await leerRespuestas()).map((x) => x.id)).toEqual(['m2']);
  });

  it('no manda las credenciales a una apiUrl de otro servidor', async () => {
    apiUrl = 'https://otro.example.net/jmap/';
    await expect(leerRespuestas()).rejects.toThrow(/mismo servidor/);
    apiUrl = 'https://correo.example.com/jmap/';
  });

  it('sin la cabecera de nuestro servidor, el remitente no está comprobado', () => {
    const con = (c: string) => respuestaDeJmap({ id: 'x', 'header:Authentication-Results:asText:all': [c] }, SESION).autenticado;
    expect(con('correo.example.com; dmarc=pass')).toBe(true);
    expect(con('Correo.Example.com 1; dkim=pass; spf=pass')).toBe(true);
    for (const ajena of ['otro.example.net; dmarc=pass', 'correo.example.com.otro.net; dmarc=pass', 'dmarc=pass', '; dmarc=pass', '']) expect(con(ajena), ajena).toBe(false);
  });

  it('se borra con null', () => {
    guardarAjustesRespuestas(null);
    expect(vistaAjustesRespuestas().configurado).toBe(false);
  });
});
