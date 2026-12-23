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
  textoDeHtml,
  vistaAjustesRespuestas,
} from '../src/respuestascorreo';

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

describe('quitarCita y textoDeHtml', () => {
  // Un correo lo escribe cualquiera: ninguno puede dejar Skyway parado mientras lo lee.
  it.each<[string, () => string]>([
    ['etiquetas sin cerrar', () => textoDeHtml('<a '.repeat(66_000))],
    ['estilos sin cerrar', () => textoDeHtml('<style '.repeat(28_000))],
    ['citas sin cerrar', () => textoDeHtml('<blockquote>'.repeat(16_000))],
    ['espacios detrás de «escribió»', () => quitarCita(`El lunes escribió${' '.repeat(200_000)}x`)],
    ['letras con tilde', () => String(interpretarEleccion('á'.repeat(200_000), OPCIONES))],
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
    expect(textoDeHtml('<div>La 2</div><blockquote>1. otro.es</blockquote><p>Gracias &amp; saludos</p>').trim()).toBe('La 2\n\nGracias & saludos');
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
