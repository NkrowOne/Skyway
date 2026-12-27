/**
 * Quien escribe por WhatsApp sin tener cuenta: el negocio que contesta a una
 * propuesta va a una persona y el bot calla; un «no» registra la baja sin
 * contestar. Y lo que recibe en su teléfono quien atiende.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/brandmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/brandmail')>()),
  sendBrandMail: async () => ({ ok: true as const }),
  notifyAdmin: async () => undefined,
}));

import { createWorkspaceRow, getCaptacionOportunidad, getWorkspace, guardarCaptacionOportunidad, cambiarEstadoCaptacion, initDb, negocioAll, negocioRun, updateWorkspace } from '../src/db';
import { cerrarConversacion, derivar, getConversacion, marcarSalida, registrarEntrada, responderACliente, tomarSalida, verificarNumero, vistaConversacion, volverAlAsistente } from '../src/whatsapp';
import { AJUSTES_POR_DEFECTO, guardarAjustesWhatsapp } from '../src/whatsappavisos';
import { plantillasAprobadas } from './plantillaswhatsapp';

const ADMIN = '34699000111';
const HORA = 3_600_000;
const T0 = Date.parse('2027-01-12T11:00:00Z');

let n = 0;
const escribe = (waId: string, texto: string, ahora = T0, tipo: 'texto' | 'otro' = 'texto') => registrarEntrada({ waId, wamid: `wamid.n${++n}`, tipo, ...(tipo === 'texto' ? { texto } : {}) }, ahora);
const avisos = () => negocioAll<{ texto: string; no_antes_de: number; botones: string | null }>("SELECT * FROM whatsapp_salida WHERE tipo = 'aviso_admin' ORDER BY rowid");
const paraEl = (waId: string) => negocioAll("SELECT id FROM whatsapp_salida WHERE wa_id = ?", waId);

function negocio(slug: string, telefono: string, estado = 'presentada', mas: object = {}) {
  guardarCaptacionOportunidad({ slug, id_fuente: null, nombre: `Bar ${slug}`, estado: 'maqueta', datos: JSON.stringify({ telefono, correo: `hola@${slug}.test`, ...mas }) });
  if (estado !== 'maqueta') cambiarEstadoCaptacion(slug, 'maqueta', 'presentada');
  if (estado === 'aceptada') cambiarEstadoCaptacion(slug, 'presentada', 'aceptada');
}

beforeAll(() => initDb());
beforeEach(() => {
  for (const t of ['whatsapp_salida', 'whatsapp_messages', 'whatsapp_conversations', 'whatsapp_intentos', 'whatsapp_avisos', 'whatsapp_numbers', 'captacion_oportunidades', 'captacion_bajas']) negocioRun(`DELETE FROM ${t}`);
  guardarAjustesWhatsapp({ ...AJUSTES_POR_DEFECTO, activo: true, adminNumber: ADMIN });
});

describe('un negocio contesta a su propuesta', () => {
  it('va a una persona desde el primer mensaje y el bot calla', () => {
    negocio('lopez', '600 11 22 33');
    const r = escribe('34600112233', 'Hola, he visto la web. ¿Cuánto cuesta al mes?');
    expect(r.conversacion).toMatchObject({ estado: 'persona', pendiente: false });
    expect(getCaptacionOportunidad('lopez')?.respondio_at).toBe(T0);
    expect(avisos()).toHaveLength(1);
    expect(avisos()[0].texto).toMatch(/^🔔 \*Bar lopez\*, sin cuenta\n\n\*Motivo:\* .+\.\n\n\*Mensaje:\*\nHola, he visto la web\. ¿Cuánto cuesta al mes\?$/);
    expect(vistaConversacion(getConversacion(r.conversacion.id)!)).toMatchObject({ negocio: 'Bar lopez', cuenta: null });
    // Días después sigue con la persona, y nunca se le dice que está pendiente.
    const luego = escribe('34600112233', '¿Seguís ahí?', T0 + 72 * HORA);
    expect(luego.conversacion).toMatchObject({ estado: 'persona', pendiente: false });
    expect(paraEl('34600112233')).toHaveLength(0);
  });

  it('se reconoce también por el teléfono de su web', () => {
    negocio('gomez', '912 34 56 78', 'presentada', { auditoria: { contenido: { telefonos: ['+34600445566'] } } });
    expect(escribe('34600445566', 'Buenas').conversacion.estado).toBe('persona');
  });

  it('un «no» registra la baja, no avisa y no contesta; si vuelve a escribir, una persona', () => {
    negocio('ruiz', '600112244');
    const r = escribe('34600112244', 'No me interesa, gracias.');
    expect(r.conversacion.estado).toBe('persona');
    expect(getConversacion(r.conversacion.id)!.estado).toBe('cerrada');
    expect(getCaptacionOportunidad('ruiz')).toMatchObject({ no_contactar: 1, estado: 'descartada' });
    expect(avisos()).toHaveLength(0);
    expect(paraEl('34600112244')).toHaveLength(0);
    expect(escribe('34600112244', 'Bueno, ¿y si solo quiero el correo?').conversacion.estado).toBe('persona');
    expect(avisos()).toHaveLength(1);
  });

  it('una baja con una queja o una pregunta se registra y además la lee una persona', () => {
    negocio('sanz', '600112255');
    const r = escribe('34600112255', 'No me escribáis más. ¿De dónde habéis sacado mi número?');
    expect(getCaptacionOportunidad('sanz')?.no_contactar).toBe(1);
    expect(getConversacion(r.conversacion.id)!.estado).toBe('persona');
    expect(avisos()[0].texto).toContain('Ha solicitado la baja y añade más información');
  });

  it('un «no» a lo que le ha preguntado una persona no es una baja; pedir que no se le escriba, sí', () => {
    negocio('vera', '600112266');
    const { conversacion } = escribe('34600112266', 'Me gusta la propuesta');
    responderACliente(conversacion.id, '¿Quieres que cambiemos las fotografías?', T0 + 1000);
    escribe('34600112266', 'No, gracias', T0 + 2000);
    expect(getCaptacionOportunidad('vera')?.no_contactar).toBe(0);
    escribe('34600112266', 'No me escribáis más', T0 + 3000);
    expect(getCaptacionOportunidad('vera')?.no_contactar).toBe(1);
    expect(getConversacion(conversacion.id)!.estado).toBe('cerrada');
  });

  it('cerrarla no se la da al bot; elegir «menú» o dar su código, sí', async () => {
    negocio('mora', '600112277');
    const { conversacion } = escribe('34600112277', 'Hola');
    cerrarConversacion(conversacion.id, 'cerrada', T0);
    expect(escribe('34600112277', 'Otra pregunta').conversacion.estado).toBe('persona');
    volverAlAsistente('34600112277', T0);
    expect(escribe('34600112277', 'Hola').conversacion.estado).toBe('bot');

    negocio('nieto', '600112288');
    escribe('34600112288', 'Hola');
    const ws = createWorkspaceRow('Bar nieto', { billing_email: 'hola@nieto.test' });
    updateWorkspace(ws.id, { contact_phone: '600112288' });
    const codigo = getWorkspace(ws.id)!.client_code!;
    expect(escribe('34600112288', `Mi código es ${codigo}`).conversacion.estado).toBe('bot');
    expect(await verificarNumero('34600112288', codigo)).toBe('vinculado');
    expect(getConversacion(escribe('34600112288', 'Hola').conversacion.id)).toMatchObject({ estado: 'bot', negocio_slug: null, persona_fija: null });
  });

  it('si dice que no le escriban antes de que le contesten, se avisa a quien atiende', () => {
    negocio('lopez', '600112233');
    escribe('34600112233', 'Hola, ¿cuánto cuesta?');
    escribe('34600112233', 'No me escribáis más', T0 + 60_000);
    expect(avisos()).toHaveLength(2);
    expect(avisos()[1].texto).toContain('No le respondas');
  });

  it('una baja que lleva un número no se toma por un código', () => {
    negocio('lopez', '600112233');
    escribe('34600112233', 'No me escribáis más. Expediente 123456');
    expect(getCaptacionOportunidad('lopez')?.no_contactar).toBe(1);
    expect(escribe('34611000003', 'No me escribáis más. Expediente 123456').conversacion.estado).toBe('persona');
    expect(avisos().at(-1)!.texto).toContain('falta registrar la baja');
    expect(escribe('34611000004', '123 456').conversacion.estado).toBe('bot');
  });

  it('con el mismo teléfono en dos negocios, la baja la registra una persona y el aviso lo dice', () => {
    negocio('lopez', '600112233');
    negocio('perez', '600112233');
    escribe('34600112233', 'Hola, ¿cuánto cuesta?');
    escribe('34600112233', 'No me escribáis más', T0 + 60_000);
    expect(getCaptacionOportunidad('lopez')?.no_contactar).toBeFalsy();
    expect(getCaptacionOportunidad('perez')?.no_contactar).toBeFalsy();
    expect(avisos()).toHaveLength(2);
    expect(avisos()[1].texto).toContain('varios negocios');
    expect(avisos()[1].texto).toContain('falta registrarla');
    expect(escribe('34600112233', 'Hola', T0 + 120_000).conversacion.estado).toBe('persona');
  });

  it('tras volver al asistente, un «no» suelto no es una baja', () => {
    negocio('lopez', '600112233');
    escribe('34600112233', 'Buenas');
    volverAlAsistente('34600112233', T0 + 1000);
    expect(escribe('34600112233', 'no', T0 + 2000).conversacion.estado).toBe('bot');
    expect(getCaptacionOportunidad('lopez')?.no_contactar).toBeFalsy();
  });

  it('quien ha visto nubimio.com no viene de una propuesta', () => {
    expect(escribe('34611000001', 'Hola, he visto vuestra web y quiero información').conversacion.estado).toBe('bot');
    expect(escribe('34611000002', 'He visto la web que me habéis preparado').conversacion.estado).toBe('persona');
  });

  it('sin propuesta enviada, o ya cliente, lo atiende el bot', () => {
    negocio('nueva', '600112299', 'maqueta');
    negocio('firmada', '600112300', 'aceptada');
    expect(escribe('34600112299', 'Hola').conversacion.estado).toBe('bot');
    expect(escribe('34600112300', 'Hola').conversacion.estado).toBe('bot');
  });
});

describe('un número que no consta', () => {
  it('si habla de la propuesta, dice que no de entrada o pregunta por sus datos, va a una persona', () => {
    const casos = ['Hola, he recibido vuestro correo con la web', 'He recibido una propuesta para mi bar', 'Me habéis escrito y quiero saber más', 'No me interesa, gracias', '¿De dónde habéis sacado mi número?'];
    for (const [i, texto] of casos.entries()) expect(escribe(`3461100000${i}`, texto).conversacion.estado, texto).toBe('persona');
    expect(avisos()).toHaveLength(casos.length);
  });

  it('lo demás lo atiende el bot', () => {
    const casos = ['Hola', 'Quiero una propuesta para mi web', '¿Qué servicios ofrecéis?', 'Me habéis enviado una factura, soy cliente', 'He recibido un correo con una factura'];
    for (const [i, texto] of casos.entries()) expect(escribe(`3461200000${i}`, texto).conversacion.estado, texto).toBe('bot');
    expect(avisos()).toHaveLength(0);
  });

  it('a quien ya ha contestado una persona no le vuelve a hablar el bot hasta que se le devuelva', () => {
    const { conversacion } = escribe('34613000001', 'Hola');
    responderACliente(conversacion.id, 'Hola, ¿en qué te ayudo?', T0);
    expect(escribe('34613000001', 'Por el recibo de la luz', T0 + 72 * HORA).conversacion.estado).toBe('persona');
    cerrarConversacion(conversacion.id, 'cerrada', T0 + 72 * HORA);
    expect(escribe('34613000001', 'Hola', T0 + 73 * HORA).conversacion.estado).toBe('bot');
  });
});

describe('avisos a quien atiende', () => {
  it('recibe cada mensaje de la conversación, con un tope por hora, y un archivo se dice', () => {
    negocio('lopez', '600112233');
    for (let i = 0; i < 30; i++) escribe('34600112233', `Mensaje ${i}`);
    // El primero, como derivada; después, veinte.
    expect(avisos()).toHaveLength(21);
    expect(avisos()[20].texto).toContain('solo se mostrarán en la bandeja');
    expect(JSON.parse(avisos()[20].botones!)[0].titulo).toBe('Finalizar chat');
    escribe('34600112233', '', T0 + 2 * HORA, 'otro');
    expect(avisos()[21].texto).toMatch(/^📎 \*Bar lopez\*, sin cuenta\n\nHa enviado un archivo/);
  });

  it('alternar «persona» y «menú» no llena el teléfono, y de noche solo suena por un cliente', () => {
    const noche = Date.parse('2027-01-12T23:30:00Z');
    vi.useFakeTimers({ now: noche });
    for (let i = 0; i < 5; i++) {
      derivar('34614000001', 'Pide una persona', noche + i);
      volverAlAsistente('34614000001', noche + i);
    }
    vi.useRealTimers();
    expect(avisos()).toHaveLength(2);
    expect(avisos()[0].no_antes_de).toBeGreaterThan(noche + 6 * HORA);
  });

  it('vuelve al asistente a las 24 h sin atender, con aviso; atendida, a las 48 h', () => {
    const ws = createWorkspaceRow('Panadería', { billing_email: 'hola@panaderia.test' });
    negocioRun("INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES ('wan_1', ?, '34615000001', 'correo', 0, 0)", ws.id);
    escribe('34615000001', 'Hola');
    derivar('34615000001', 'Pide una persona', T0);
    expect(escribe('34615000001', '¿Hay novedades?', T0 + 20 * HORA).conversacion.estado).toBe('persona');
    expect(escribe('34615000001', 'Hola', T0 + 45 * HORA).conversacion.estado).toBe('bot');
    expect(avisos().some((a) => a.texto.includes('sin que el personal haya respondido'))).toBe(true);
    derivar('34615000001', 'Pide una persona', T0 + 46 * HORA);
    const conv = getConversacion(escribe('34615000001', 'Hola', T0 + 46 * HORA).conversacion.id)!;
    // En la cola todavía: cuenta igual.
    responderACliente(conv.id, 'Lo miro mañana.', T0 + 47 * HORA);
    expect(escribe('34615000001', 'Gracias', T0 + 72 * HORA).conversacion.estado).toBe('persona');
    expect(escribe('34615000001', 'Hola', T0 + 121 * HORA).conversacion.estado).toBe('bot');
  });
});

describe('fuera de las 24 horas', () => {
  it('la respuesta va en su plantilla y sin saltos de línea; una demasiado larga no se corta', () => {
    const { conversacion } = escribe('34616000001', 'Hola');
    const luego = T0 + 30 * HORA;
    expect(() => responderACliente(conversacion.id, 'Ya está', luego)).toThrow('Meta todavía no ha aprobado');
    plantillasAprobadas();
    responderACliente(conversacion.id, 'Hola:\n\nYa está.\t    Un saludo', luego);
    const [m] = tomarSalida(5, luego, true);
    expect(m.plantilla).toEqual({ nombre: 'respuesta_nubimio', idioma: 'es', variables: ['Hola: · Ya está. Un saludo'] });
    expect(() => responderACliente(conversacion.id, 'a'.repeat(901), luego)).toThrow(/24 horas/);
    expect(() => responderACliente(conversacion.id, 'a'.repeat(901), T0 + HORA)).not.toThrow();
  });

  it('si Meta la rechaza del todo, se avisa a quien la escribió', () => {
    const { conversacion } = escribe('34616000002', 'Hola');
    responderACliente(conversacion.id, 'Te llamo mañana', T0);
    for (let i = 0; i < 3; i++) {
      const at = T0 + i * HORA;
      const m = tomarSalida(5, at, true).find((x) => x.waId === '34616000002')!;
      marcarSalida(m.id, { estado: 'fallido', envioId: m.envioId, error: 'rechazo_meta' }, at);
    }
    expect(avisos().at(-1)?.texto).toMatch(/^⚠️ \*Respuesta no entregada\*\n\n\*Para:\* .+\n\*Tu mensaje:\* «Te llamo mañana»\n\nEscríbele por correo\.$/);
  });
});
